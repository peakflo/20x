/**
 * Standalone LFM3 voice conversation with task-management tools.
 *
 *   transcript (+ recent conversation) -> LFM3 answers directly (most turns:
 *   questions, chat, follow-ups) or picks a tool -> validate -> run the
 *   task-management MCP tool in process -> LFM3 speaks the result.
 *
 * The loop has no handle on the agent manager at all: its only side-effecting
 * dependency is `callTool`, and every call goes through the allow-list and the
 * schema check in `voice-standalone-tools.ts` first. Mutating tools stop the
 * loop and keep the existing confirmation card, so a single spoken sentence can
 * change at most one task.
 */

import type { ToolCallResult } from '../mcp-servers/task-management-core'
import type { VoiceActionOutcome, VoiceIntentProposal } from '../../shared/voice'
import {
  STANDALONE_SYSTEM_PROMPT,
  checkStandaloneToolCall,
  clampSpoken,
  compactToolResultForModel,
  formatToolResultForSpeech,
  parseModelOutput,
  standaloneToolsForModel,
} from './voice-standalone-tools'

export interface StandaloneChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool'
  content: string
  tool_calls?: Array<{ type: 'function'; function: { name: string; arguments: Record<string, unknown> } }>
}

export interface StandaloneGenerateRequest {
  messages: StandaloneChatMessage[]
  tools: ReturnType<typeof standaloneToolsForModel>
  /**
   * A direct answer may be spoken by the model as it is generated. The
   * generator then returns a `StandaloneSpokenReply` instead of the raw text.
   */
  speak?: boolean
}

/** A direct answer the model already spoke (audio was streamed to the user). */
export interface StandaloneSpokenReply {
  kind: 'spoken'
  text: string
}

/**
 * Runs the local model once. Returns its raw text reply (a tool call or a
 * plain answer), or a spoken reply when it answered out loud.
 */
export type StandaloneGenerate = (request: StandaloneGenerateRequest) => Promise<string | StandaloneSpokenReply>

export interface StandaloneLoopDeps {
  generate: StandaloneGenerate
  /** In-process task-management MCP dispatcher. */
  callTool: (name: string, args: Record<string, unknown>) => Promise<ToolCallResult>
  /** Mirrors the "create a task without a confirmation" voice setting. */
  quickCreate: () => boolean
  /** Model turns per request. Bounded; defaults to 3. */
  maxSteps?: number
}

export const STANDALONE_DEFAULT_MAX_STEPS = 3
const STANDALONE_HARD_MAX_STEPS = 5

/** One executed step, kept for the outcome and for tests. */
export interface StandaloneStep {
  tool: string
  arguments: Record<string, unknown>
  isError: boolean
  spoken: string
}

export type StandaloneOutcome = VoiceActionOutcome & {
  steps?: StandaloneStep[]
  /** True when the model already spoke `message`; nothing more to say. */
  spoken?: boolean
  /**
   * What this turn adds to the conversation history: the user's words, any
   * tool call and compact result, and the reply. Absent while a confirmation
   * is pending. A cancelled turn has no reply, only what happened before it.
   */
  history?: StandaloneChatMessage[]
}

export class VoiceStandaloneToolLoop {
  private readonly maxSteps: number

  constructor(private deps: StandaloneLoopDeps) {
    this.maxSteps = Math.max(1, Math.min(deps.maxSteps ?? STANDALONE_DEFAULT_MAX_STEPS, STANDALONE_HARD_MAX_STEPS))
  }

  /**
   * One user turn. `history` is the recent conversation (already bounded by the
   * caller), so follow-ups like "and which of them is high priority?" work.
   */
  async run(
    turnId: string,
    transcript: string,
    history: readonly StandaloneChatMessage[] = [],
    options: { speak?: boolean; signal?: AbortSignal } = {}
  ): Promise<StandaloneOutcome> {
    const tools = standaloneToolsForModel()
    const user: StandaloneChatMessage = { role: 'user', content: transcript }
    const messages: StandaloneChatMessage[] = [
      { role: 'system', content: STANDALONE_SYSTEM_PROMPT },
      ...history.filter((m) => m.role !== 'system'),
      user,
    ]
    const turn: StandaloneChatMessage[] = [user]
    const steps: StandaloneStep[] = []
    let previousCallKey: string | null = null
    const cancelled = (): StandaloneOutcome => ({
      status: 'cancelled',
      turnId,
      history: [...turn],
      steps: steps.map(publicStep),
    })
    const remember = (outcome: StandaloneOutcome): StandaloneOutcome => {
      if (outcome.status === 'executed' || outcome.status === 'rejected') {
        outcome.history = [...turn, { role: 'assistant', content: outcome.message }]
      }
      return outcome
    }

    for (let step = 0; step < this.maxSteps; step++) {
      if (options.signal?.aborted) return cancelled()
      let reply: string | StandaloneSpokenReply
      try {
        reply = await this.deps.generate({ messages, tools, ...(options.speak ? { speak: true } : {}) })
      } catch (err) {
        if (options.signal?.aborted) return cancelled()
        return remember(this.rejected(turnId, 'failed', `LFM3 could not answer${errorSuffix(err)}`, steps))
      }

      // Stopped while the model was deciding: nothing is run or proposed.
      if (options.signal?.aborted) return cancelled()

      if (typeof reply !== 'string') {
        // Spoken already, as it was generated. Keep the words for the overlay
        // and for the next turn's context.
        const text = clampSpoken(reply.text) || steps[steps.length - 1]?.spoken || '(spoken reply)'
        return remember({ ...this.executed(turnId, text, steps), spoken: true })
      }
      const raw = reply

      const parsed = parseModelOutput(raw)
      if (parsed.kind === 'invalid') {
        console.warn('[voice] LFM3 reply rejected:', parsed.error)
        return remember(this.rejected(turnId, 'unrecognized', 'I did not understand that. Nothing was changed.', steps))
      }

      if (parsed.kind === 'answer') {
        // After a tool ran, the model's answer is grounded on the compact
        // result it was shown; it still falls back to the formatter if empty.
        const text = clampSpoken(parsed.text) || steps[steps.length - 1]?.spoken || 'Done.'
        return remember(this.executed(turnId, text, steps))
      }

      const check = checkStandaloneToolCall(parsed.name, parsed.arguments)
      if (!check.ok) {
        return remember(this.rejected(turnId, check.reason === 'invalid_arguments' ? 'failed' : 'unrecognized', check.message, steps))
      }

      const callKey = `${check.tool.name}:${stableStringify(check.arguments)}`
      if (callKey === previousCallKey && steps.length) {
        // The model is repeating itself; the last result already answers.
        return remember(this.executed(turnId, steps[steps.length - 1].spoken, steps))
      }
      previousCallKey = callKey

      if (check.tool.mutating && this.needsConfirmation(check.tool.name)) {
        const proposal: VoiceIntentProposal = {
          intent: { type: 'lfm3_tool', tool: check.tool.name, arguments: check.arguments },
          confidence: 1,
          transcript,
          source: 'lfm3',
          summary: check.tool.summarize(check.arguments),
        }
        return { status: 'needs_confirmation', turnId, proposal, reason: 'policy', steps }
      }

      const done = await this.execute(check.tool.name, check.arguments, check.tool.prepare)
      steps.push(done)
      // A change ends the request: one spoken sentence changes one thing.
      if (check.tool.mutating || done.isError) return remember(this.finish(turnId, steps))

      const call: StandaloneChatMessage = {
        role: 'assistant',
        content: '',
        tool_calls: [{ type: 'function', function: { name: check.tool.name, arguments: check.arguments } }],
      }
      const response: StandaloneChatMessage = { role: 'tool', content: done.modelView }
      messages.push(call, response)
      turn.push(call, response)
    }

    return remember(this.finish(turnId, steps))
  }

  /**
   * Runs a mutating call the user confirmed on screen. The call is checked
   * again: the confirmation only stands in for the policy check, never for
   * the allow-list or the schema.
   */
  async runConfirmed(turnId: string, proposal: VoiceIntentProposal): Promise<StandaloneOutcome> {
    if (proposal.intent.type !== 'lfm3_tool') {
      return this.rejected(turnId, 'unrecognized', 'That command is not supported.', [])
    }
    const check = checkStandaloneToolCall(proposal.intent.tool, proposal.intent.arguments)
    if (!check.ok) return this.rejected(turnId, 'unrecognized', check.message, [])
    const done = await this.execute(check.tool.name, check.arguments, check.tool.prepare)
    const outcome = this.finish(turnId, [done])
    outcome.history = [
      { role: 'user', content: proposal.transcript },
      { role: 'assistant', content: outcome.status === 'executed' || outcome.status === 'rejected' ? outcome.message : '' },
    ]
    return outcome
  }

  private needsConfirmation(tool: string): boolean {
    if (tool === 'create_task') return !this.deps.quickCreate()
    return true
  }

  private async execute(
    name: string,
    args: Record<string, unknown>,
    prepare?: (args: Record<string, unknown>) => Record<string, unknown>
  ): Promise<StandaloneStep & { modelView: string }> {
    const callArgs = prepare ? prepare(args) : args
    let result: ToolCallResult
    try {
      result = await this.deps.callTool(name, callArgs)
    } catch (err) {
      result = {
        content: [{ type: 'text', text: JSON.stringify({ error: err instanceof Error ? err.message : 'failed' }) }],
        isError: true,
      }
    }
    return {
      tool: name,
      arguments: callArgs,
      isError: Boolean(result.isError),
      spoken: formatToolResultForSpeech(name, callArgs, result),
      modelView: compactToolResultForModel(name, result),
    }
  }

  private finish(turnId: string, steps: StandaloneStep[]): StandaloneOutcome {
    const last = steps[steps.length - 1]
    if (!last) return this.rejected(turnId, 'unrecognized', 'Nothing was done.', steps)
    if (last.isError) return this.rejected(turnId, 'failed', last.spoken, steps)
    return this.executed(turnId, last.spoken, steps)
  }

  private executed(turnId: string, message: string, steps: StandaloneStep[]): StandaloneOutcome {
    const taskId = taskIdFromSteps(steps)
    return {
      status: 'executed',
      turnId,
      intent: 'lfm3_tool',
      message,
      ...(taskId ? { taskId } : {}),
      steps: steps.map(publicStep),
    }
  }

  private rejected(
    turnId: string,
    reason: 'unrecognized' | 'failed',
    message: string,
    steps: StandaloneStep[]
  ): StandaloneOutcome {
    return { status: 'rejected', turnId, reason, message: clampSpoken(message), steps: steps.map(publicStep) }
  }
}

function publicStep(step: StandaloneStep): StandaloneStep {
  return { tool: step.tool, arguments: step.arguments, isError: step.isError, spoken: step.spoken }
}

function taskIdFromSteps(steps: StandaloneStep[]): string | undefined {
  const last = steps[steps.length - 1]
  const id = last?.arguments.task_id
  return typeof id === 'string' ? id : undefined
}

function errorSuffix(err: unknown): string {
  const message = err instanceof Error ? err.message.trim() : ''
  return message ? `: ${message.slice(0, 160)}` : '.'
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`)
      .join(',')}}`
  }
  return JSON.stringify(value)
}
