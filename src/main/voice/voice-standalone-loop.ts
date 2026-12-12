/**
 * Standalone LFM3 voice conversation with task-management tools.
 *
 *   transcript (+ recent conversation) -> rules decide whether a tool is
 *   required (voice-standalone-intent.ts) -> LFM3 picks the tool and its
 *   arguments, or answers directly -> validate -> run the task-management MCP
 *   tool in process -> the result is spoken from the data itself.
 *
 * A request about tasks never ends in an answer the model made up: it gets a
 * tool result, a fixed refusal, or a message that it failed.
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
  STANDALONE_CAPABILITIES,
  STANDALONE_SYSTEM_PROMPT,
  alignFilters,
  checkStandaloneToolCall,
  clampSpoken,
  compactToolResultForModel,
  dropUnaskedDetails,
  findStandaloneTool,
  formatToolResultForSpeech,
  isAgentControlTool,
  parseModelOutput,
  standaloneToolsForModel,
  tasksInModelView,
  toolCallPrefix,
} from './voice-standalone-tools'
import {
  classifyRequest,
  hintsAtChange,
  isUntrueWithoutTool,
  refersBack,
  wantsDetails,
} from './voice-standalone-intent'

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
  /** A tool is required: the reply is made to start with this text. */
  prefix?: string
  /** No tool may be called any more: just answer. */
  answerOnly?: boolean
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
  /** Model turns per request. Bounded; defaults to 4. */
  maxSteps?: number
  /** What happened to the tools, for the voice log. Names and reasons only. */
  onEvent?: (event: string, fields?: Record<string, unknown>) => void
}

export const STANDALONE_DEFAULT_MAX_STEPS = 4
const STANDALONE_HARD_MAX_STEPS = 5

/** `required` value: some tool, the model picks which. */
const ANY_TOOL = '*'
const AGENT_REFUSAL = 'I cannot start or message a coding agent.'
const READ_FAILED = 'I could not check your tasks. Please try again.'
const CHANGE_FAILED = 'That did not work. Nothing was changed.'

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
    const base: StandaloneChatMessage[] = [
      { role: 'system', content: STANDALONE_SYSTEM_PROMPT },
      ...withoutUntrueReplies(history.filter((m) => m.role !== 'system')),
      user,
    ]
    const messages = [...base]
    const turn: StandaloneChatMessage[] = [user]
    const steps: StandaloneStep[] = []
    let previousCallKey: string | null = null
    const event = this.deps.onEvent ?? (() => undefined)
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

    const kind = classifyRequest(transcript)
    event('tools offered', { count: tools.length, request: kind })
    if (kind === 'capabilities') {
      event('direct answer', { afterTool: false })
      const yesNo = /^\W*(?:do|can|could|are|have)\b/i.test(transcript)
      return remember(this.executed(turnId, `${yesNo ? 'Yes. ' : ''}${STANDALONE_CAPABILITIES}`, steps))
    }
    if (kind === 'agent') {
      event('tool rejected', { reason: 'agent request' })
      return remember(this.rejected(turnId, 'unrecognized', AGENT_REFUSAL, steps))
    }

    /** Tasks the model has really seen. No other ID may be changed. */
    const seen = (): Map<string, string> =>
      new Map(messages.filter((m) => m.role === 'tool').flatMap((m) => tasksInModelView(m.content).map((t) => [t.id, t.title])))

    /** The tool this step must call. Undefined: the model decides. */
    let required: string | undefined =
      kind === 'read'
        ? ANY_TOOL
        : kind === 'create'
          ? 'create_task'
          : kind === 'update'
            ? refersBack(transcript) && seen().size
              ? 'update_task'
              : 'find_similar_tasks'
            : undefined
    let answerOnly = false
    let retried = false
    /** One more try at a required call, then an honest failure. */
    const failedCall = (reason: string, tool?: string): StandaloneOutcome | null => {
      event('tool rejected', { reason, ...(tool ? { tool: loggableTool(tool) } : {}) })
      if (kind === 'other') return null
      if (!retried) {
        retried = true
        if (kind === 'read') required = 'list_tasks'
        return null
      }
      return remember(this.rejected(turnId, 'failed', kind === 'read' ? READ_FAILED : CHANGE_FAILED, steps))
    }

    for (let step = 0; step < this.maxSteps; step++) {
      if (options.signal?.aborted) return cancelled()
      let reply: string | StandaloneSpokenReply
      try {
        reply = await this.deps.generate({
          messages,
          tools,
          ...(options.speak ? { speak: true } : {}),
          ...(answerOnly ? { answerOnly } : required ? { prefix: toolCallPrefix(required === ANY_TOOL ? undefined : required) } : {}),
        })
      } catch (err) {
        if (options.signal?.aborted) return cancelled()
        event('tool step failed')
        return remember(this.rejected(turnId, 'failed', `LFM3 could not answer${errorSuffix(err)}`, steps))
      }

      // Stopped while the model was deciding: nothing is run or proposed.
      if (options.signal?.aborted) return cancelled()

      if (typeof reply !== 'string') {
        // Spoken already, as it was generated. Keep the words for the overlay
        // and for the next turn's context.
        const text = clampSpoken(reply.text) || steps[steps.length - 1]?.spoken || '(spoken reply)'
        event('direct answer', { afterTool: steps.length > 0 })
        return remember({ ...this.executed(turnId, text, steps), spoken: true })
      }

      const parsed = parseModelOutput(reply)
      if (parsed.kind === 'invalid') {
        console.warn('[voice] LFM3 reply rejected:', parsed.error)
        const failed = failedCall('unreadable')
        if (failed) return failed
        if (kind !== 'other') continue
        return remember(this.rejected(turnId, 'unrecognized', 'I did not understand that. Nothing was changed.', steps))
      }

      if (parsed.kind === 'answer') {
        if (required && !answerOnly) {
          const failed = failedCall('no tool call')
          if (failed) return failed
          continue
        }
        const text = clampSpoken(parsed.text) || steps[steps.length - 1]?.spoken || 'Done.'
        event('direct answer', { afterTool: steps.length > 0 })
        return remember(this.executed(turnId, text, steps))
      }

      const check = checkStandaloneToolCall(parsed.name, parsed.arguments)
      if (!check.ok) {
        const retry = check.reason !== 'blocked_agent_tool'
        if (retry) {
          const failed = failedCall(check.reason, parsed.name)
          if (failed) return failed
          if (kind !== 'other') continue
        } else {
          event('tool rejected', { reason: check.reason, tool: loggableTool(parsed.name) })
        }
        return remember(this.rejected(turnId, check.reason === 'invalid_arguments' ? 'failed' : 'unrecognized', check.message, steps))
      }
      const { tool } = check
      const args = tool.mutating
        ? dropUnaskedDetails(check.arguments, transcript)
        : tool.name === 'list_tasks'
          ? alignFilters(check.arguments, transcript, previousList(messages))
          : check.arguments

      if (tool.mutating && (kind === 'read' || (kind === 'other' && !hintsAtChange(transcript)))) {
        // Nobody asked for a change.
        const failed = failedCall('change not asked for', tool.name)
        if (failed) return failed
        if (kind === 'other') answerOnly = true
        continue
      }
      event('tool called', { tool: tool.name })

      const callKey = `${tool.name}:${stableStringify(args)}`
      if (callKey === previousCallKey && steps.length) {
        // The model is repeating itself; the last result already answers.
        return remember(this.executed(turnId, steps[steps.length - 1].spoken, steps))
      }
      previousCallKey = callKey

      if (tool.name === 'update_task') {
        if (!seen().has(String(args.task_id))) {
          event('tool rejected', { reason: 'unknown task', tool: tool.name })
          return remember(this.rejected(turnId, 'failed', 'I could not tell which task you mean. Nothing was changed.', steps))
        }
        if (Object.keys(args).length < 2) {
          event('tool rejected', { reason: 'no change given', tool: tool.name })
          return remember(this.rejected(turnId, 'failed', 'I did not catch what to change. Nothing was changed.', steps))
        }
      }

      // A change the rules did not recognise as one always asks first.
      if (tool.mutating && (kind === 'other' || this.needsConfirmation(tool.name))) {
        const proposal: VoiceIntentProposal = {
          intent: { type: 'lfm3_tool', tool: tool.name, arguments: args },
          confidence: 1,
          transcript,
          source: 'lfm3',
          summary: tool.summarize(args, seen().get(String(args.task_id))),
        }
        return { status: 'needs_confirmation', turnId, proposal, reason: 'policy', steps }
      }

      const done = await this.execute(tool.name, args, tool.prepare)
      steps.push(done)
      // A change ends the request: one spoken sentence changes one thing.
      if (tool.mutating || done.isError) return remember(this.finish(turnId, steps))

      const found = tasksInModelView(done.modelView)
      if (kind === 'other' && !found.length) {
        // A general question that only looked like a search ("who wrote …").
        steps.pop()
        messages.splice(0, messages.length, ...base)
        answerOnly = true
        continue
      }

      const call: StandaloneChatMessage = {
        role: 'assistant',
        content: '',
        tool_calls: [{ type: 'function', function: { name: tool.name, arguments: args } }],
      }
      const response: StandaloneChatMessage = { role: 'tool', content: done.modelView }
      messages.push(call, response)
      turn.push(call, response)

      if (kind === 'update') {
        if (!found.length) {
          return remember(this.rejected(turnId, 'failed', 'I could not find that task. Nothing was changed.', steps))
        }
        required = 'update_task'
      } else if (wantsDetails(transcript) && found.length && tool.name !== 'list_tasks') {
        // Only a description needs the model's own words.
        if (tool.name === 'get_task') answerOnly = true
        else required = 'get_task'
      } else {
        return remember(this.finish(turnId, steps))
      }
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
    if (!check.ok) {
      this.deps.onEvent?.('tool rejected', { reason: check.reason, tool: loggableTool(proposal.intent.tool) })
      return this.rejected(turnId, 'unrecognized', check.message, [])
    }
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
    this.deps.onEvent?.('tool result', { tool: name, result: result.isError ? 'error' : 'ok' })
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

/** The filters of the list the conversation was last about. */
function previousList(messages: readonly StandaloneChatMessage[]): Record<string, unknown> {
  const calls = messages.flatMap((m) => m.tool_calls ?? []).map((call) => call.function)
  const last = calls[calls.length - 1]
  return last?.name === 'list_tasks' ? last.arguments : {}
}

/** Names the model invented may contain the user's words, so only known ones are logged. */
function loggableTool(name: string): string {
  return findStandaloneTool(name) || isAgentControlTool(name) && /^[a-z_]{1,40}$/.test(name) ? name : 'unknown'
}

/**
 * Leaves out turns in which the model, without a tool, denied its access to the
 * tasks or claimed a change. It believes its own history and would say it again.
 */
export function withoutUntrueReplies(history: readonly StandaloneChatMessage[]): StandaloneChatMessage[] {
  const turns: StandaloneChatMessage[][] = []
  for (const message of history) {
    if (message.role === 'user' || !turns.length) turns.push([])
    turns[turns.length - 1].push(message)
  }
  return turns
    .filter((turn) => turn.some((m) => m.role === 'tool') || !turn.some((m) => m.role === 'assistant' && isUntrueWithoutTool(m.content)))
    .flat()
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
