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
 * Opening a task and messaging its agent skip the model: rules split the user's
 * own words into target and message (voice-standalone-target.ts), the target
 * comes from a lookup, and an unclear one is asked about.
 *
 * What LFM3 cannot do is offered to Mastermind (voice-standalone-handoff.ts):
 * the card shows the user's own words, and nothing is sent without a click.
 *
 * The loop has no handle on the agent manager: its only side-effecting
 * dependencies are `callTool` and `mastermind.send`, and every call goes through
 * the allow-list and the schema check in `voice-standalone-tools.ts` first. Mutating tools stop the
 * loop and keep the existing confirmation card, so a single spoken sentence can
 * change at most one task. A message is always confirmed, and goes only to an
 * agent that has worked on the task and is not waiting for an approval.
 */

import type { ToolCallResult } from '../mcp-servers/task-management-core'
import type { VoiceActionOutcome, VoiceIntentProposal, VoiceMastermindResult } from '../../shared/voice'
import {
  STANDALONE_AGENT_REFUSAL,
  STANDALONE_CAPABILITIES,
  STANDALONE_HANDOFF_TOOL,
  STANDALONE_MESSAGE_TOOL,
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
  spokenTitle,
  standaloneToolsForModel,
  tasksInModelView,
  toolCallPrefix,
} from './voice-standalone-tools'
import {
  classifyOther,
  classifyRequest,
  hintsAtChange,
  isApproval,
  isUntrueWithoutTool,
  normaliseRequest,
  readMastermind,
  readMessage,
  refersBack,
  wantsDetails,
  type StandaloneRequestKind,
} from './voice-standalone-intent'
import { asksAdvice, continuesHandoff, handoffText, isBeyondLfm3, isFiller, possibleTask, replySignal } from './voice-standalone-handoff'
import {
  inTitleOrder,
  matchTasks,
  parseOpen,
  parseTaskRef,
  searchWords,
  stripSendCommand,
  tidy,
  type MessageOption,
  type TaskHit,
  type TaskRef,
} from './voice-standalone-target'

/** A question the assistant asked, so that "the second one" answers it. */
export interface StandaloneQuestion {
  action: 'open' | 'message' | 'handoff'
  /**
   * `yes`: the task it offered. `target`: which task. `text`: what to say.
   * `nothing`: it only did something, but "no, I meant ..." can still correct it.
   */
  need: 'yes' | 'target' | 'text' | 'nothing'
  tasks: TaskHit[]
  text?: string
}

export interface StandaloneChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool'
  content: string
  /** Kept in the history only. The model does not see it. */
  ask?: StandaloneQuestion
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

/**
 * Whether a message can go to the agent on a task. `none`: no agent ever worked
 * on it, so a message would start one. `waiting`: it waits for an approval.
 */
export type StandaloneAgentState = 'ready' | 'waiting' | 'none'

/**
 * Whether Mastermind can take a request. `waiting`: it has asked something or
 * waits for an approval, and a new text would be taken for the answer.
 */
export type StandaloneMastermindState = 'ready' | 'waiting' | 'no_agent'

export interface StandaloneMastermind {
  state: () => StandaloneMastermindState
  /** Shows its drawer. Sends nothing. */
  open: () => void
  /** Shows its drawer, starts it if needed, and sends the text once. */
  send: (text: string) => Promise<VoiceMastermindResult>
}

export interface StandaloneLoopDeps {
  generate: StandaloneGenerate
  /** In-process task-management MCP dispatcher. */
  callTool: (name: string, args: Record<string, unknown>) => Promise<ToolCallResult>
  /** Read-only. Without it no message can be sent. */
  agentState?: (taskId: string) => StandaloneAgentState
  /** Without it nothing can be handed to Mastermind. */
  mastermind?: StandaloneMastermind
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
const READ_FAILED = 'I could not check your tasks. Please try again.'
const CHANGE_FAILED = 'That did not work. Nothing was changed.'
const NOTHING_SENT = 'Nothing was sent.'
const CANNOT = 'I can\'t do that.'
const MASTERMIND_WAITS = 'Mastermind is waiting for your answer.'
const MASTERMIND_NO_AGENT = 'Mastermind has no agent yet. Add one in Settings.'
const MASTERMIND_IS = 'Mastermind is the main agent in 20x. I can pass it a request.'
const ON_THE_CARD = 'Use the buttons on the card.'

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
  /** With a confirmation card: the sentence that goes with it. */
  say?: string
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
    options: { speak?: boolean; signal?: AbortSignal; cardOpen?: boolean } = {}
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
    const remember = (outcome: StandaloneOutcome, ask?: StandaloneQuestion): StandaloneOutcome => {
      if (outcome.status === 'executed' || outcome.status === 'rejected') {
        outcome.history = [...turn, { role: 'assistant', content: outcome.message, ...(ask ? { ask } : {}) }]
      }
      return outcome
    }

    /** The card that hands this request to Mastermind, or why there is none. */
    const offer = (lead: string, fallback = lead): StandaloneOutcome => {
      const text = handoffText(stripSendCommand(tidy(transcript)), saidBefore(history))
      return remember(this.handoff(turnId, transcript, text, steps, { lead, fallback }))
    }

    let kind = classifyRequest(transcript)
    event('tools offered', { count: tools.length, request: kind })
    if (options.cardOpen && (CARD_TALK.test(tidy(transcript)) || (kind === 'mastermind' && isBareHandoff(transcript)))) {
      // A card is confirmed by a click, never by speech.
      return remember(this.executed(turnId, ON_THE_CARD, steps))
    }
    if (kind === 'mastermind') return this.runMastermind(turnId, transcript, history, steps, remember)
    const asked = history[history.length - 1]?.ask
    if (asked?.action === 'handoff' && !isFiller(transcript) && !NO.test(tidy(transcript))) {
      // The answer to "What should I ask Mastermind?"
      const text = handoffText(stripSendCommand(tidy(transcript)), saidBefore(history))
      return remember(this.handoff(turnId, transcript, text, steps))
    }
    const before = saidBefore(history).filter((words) => !isFiller(words)).pop()
    if (kind === 'other' && before && ['beyond', 'mastermind'].includes(classifyRequest(before)) && continuesHandoff(normaliseRequest(transcript))) kind = 'beyond'
    const act = new ActRequest(
      this.deps,
      turnId,
      transcript,
      history,
      turn,
      steps,
      (name, args) => {
        const check = checkStandaloneToolCall(name, args)
        if (!check.ok) return Promise.reject(new Error(check.message))
        return this.execute(check.tool.name, check.arguments, check.tool.prepare)
      },
      offer
    )
    if (kind === 'beyond') {
      // "Tell me about the database backup" is about a task, if there is one.
      const topic = possibleTask(normaliseRequest(transcript))
      if (!topic || !(await act.names(topic))) return offer(CANNOT)
      kind = 'read'
    }
    if (kind === 'capabilities') {
      event('direct answer', { afterTool: false })
      const yesNo = /^(?:do|can|could|are|have)\b/.test(normaliseRequest(transcript))
      return remember(this.executed(turnId, `${yesNo ? 'Yes. ' : ''}${STANDALONE_CAPABILITIES}`, steps))
    }
    if (kind === 'agent') {
      event('tool rejected', { reason: 'agent request' })
      if (!isApproval(transcript)) return offer(CANNOT, STANDALONE_AGENT_REFUSAL)
      return remember(this.rejected(turnId, 'unrecognized', STANDALONE_AGENT_REFUSAL, steps))
    }

    const acted = await act.run(kind, options.signal)
    if (options.signal?.aborted) return cancelled()
    if (kind === 'open' && acted?.outcome.status !== 'executed' && acted?.outcome.status !== 'needs_confirmation' && isBeyondLfm3(normaliseRequest(transcript), 'other')) {
      return offer(CANNOT)
    }
    if (acted) return remember(acted.outcome, acted.ask)
    // "Open" was only a word in some other request.
    if (kind === 'open') kind = classifyOther(normaliseRequest(transcript))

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
    let answerOnly = kind === 'other' && asksAdvice(normaliseRequest(transcript))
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
      return kind === 'read' ? offer('I could not check your tasks.', READ_FAILED) : offer('That did not work.', CHANGE_FAILED)
    }

    for (let step = 0; step < this.maxSteps; step++) {
      if (options.signal?.aborted) return cancelled()
      let reply: string | StandaloneSpokenReply
      try {
        reply = await this.deps.generate({
          messages: messages.map(({ ask: _ask, ...message }) => message),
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
        const signal = steps.length ? null : replySignal(text)
        // Corrects out loud what was just promised.
        if (signal === 'promise') return offer(CANNOT)
        if (signal) {
          const offered = offer(text)
          return offered.status === 'needs_confirmation' ? { ...offered, spoken: true } : remember({ ...this.executed(turnId, text, steps), spoken: true })
        }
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
        const signal = steps.length ? null : replySignal(text)
        if (signal) return offer(signal === 'promise' ? CANNOT : text)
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
        // It looked for a tool it does not have.
        if (check.reason !== 'invalid_arguments') return offer(CANNOT, check.message)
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
      if (tool.byRuleOnly) {
        // Only the rules open a task or write a message. The model made this up.
        const failed = failedCall('not asked for', tool.name)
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
          ...(seen().has(String(args.task_id)) ? { target: seen().get(String(args.task_id)) } : {}),
        }
        return { status: 'needs_confirmation', turnId, proposal, reason: 'policy', steps }
      }

      const done = await this.execute(tool.name, args, tool.prepare)
      steps.push(done)
      // A change ends the request: one spoken sentence changes one thing.
      if (tool.mutating || done.isError) {
        if (done.isError) return offer('That did not work.', done.spoken)
        turn.push(...callAndResult(tool.name, args, done.modelView))
        return remember(this.finish(turnId, steps))
      }

      const found = tasksInModelView(done.modelView)
      const searched = args.title_keywords
      const unrelated = (): boolean => {
        if (typeof searched !== 'string') return false
        const { exact, near } = matchTasks(searched, found, 0.6)
        return !exact.length && !near.length
      }
      if (kind === 'other' && (!found.length || unrelated())) {
        // A general question that only looked like a search ("who wrote …").
        steps.pop()
        messages.splice(0, messages.length, ...base)
        answerOnly = true
        continue
      }

      const result = callAndResult(tool.name, args, done.modelView)
      messages.push(...result)
      turn.push(...result)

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
    if (check.tool.name === STANDALONE_HANDOFF_TOOL) return this.runHandoff(turnId, proposal.transcript, String(check.arguments.text))
    if (check.tool.name === STANDALONE_MESSAGE_TOOL) {
      // Things may have changed while the card was open.
      const refusal = messageRefusal(this.deps, { id: String(check.arguments.task_id), title: proposal.target ?? '' })
      if (refusal) {
        this.deps.onEvent?.('tool rejected', { reason: refusal.reason, tool: check.tool.name })
        const outcome = this.rejected(turnId, 'failed', refusal.message, [])
        outcome.history = [
          { role: 'user', content: proposal.transcript },
          { role: 'assistant', content: clampSpoken(refusal.message), ...(refusal.ask ? { ask: refusal.ask } : {}) },
        ]
        return outcome
      }
    }
    const done = await this.execute(check.tool.name, check.arguments, check.tool.prepare)
    const outcome = this.finish(turnId, [done])
    // A message returns no title, and "it" in the next request needs one.
    const view =
      check.tool.name === STANDALONE_MESSAGE_TOOL
        ? JSON.stringify({ id: check.arguments.task_id, title: proposal.target })
        : done.modelView
    outcome.history = [
      { role: 'user', content: proposal.transcript },
      ...(done.isError ? [] : callAndResult(check.tool.name, check.arguments, view)),
      { role: 'assistant', content: outcome.status === 'executed' || outcome.status === 'rejected' ? outcome.message : '' },
    ]
    return outcome
  }

  // ── Mastermind ────────────────────────────────────────────

  private runMastermind(
    turnId: string,
    transcript: string,
    history: readonly StandaloneChatMessage[],
    steps: StandaloneStep[],
    remember: (outcome: StandaloneOutcome, ask?: StandaloneQuestion) => StandaloneOutcome
  ): StandaloneOutcome {
    const request = readMastermind(transcript)
    if (request?.do === 'ask') {
      const text = handoffText(request.text, saidBefore(history))
      if (text) return remember(this.handoff(turnId, transcript, text, steps))
      if (this.deps.mastermind?.state() !== 'ready') return remember(this.handoff(turnId, transcript, text, steps))
      return remember(this.executed(turnId, 'What should I ask Mastermind?', steps), { action: 'handoff', need: 'text', tasks: [] })
    }
    if (request?.do === 'open') {
      this.deps.mastermind?.open()
      return remember(this.executed(turnId, 'Opened Mastermind.', steps))
    }
    if (request?.do === 'look') {
      return remember(this.rejected(turnId, 'failed', 'I can only pass requests to Mastermind. Say “open Mastermind” to see it.', steps))
    }
    return remember(this.executed(turnId, MASTERMIND_IS, steps))
  }

  /** The card with the exact text. Nothing is sent here. */
  private handoff(
    turnId: string,
    transcript: string,
    text: string | null,
    steps: StandaloneStep[],
    offered?: { lead: string; fallback: string }
  ): StandaloneOutcome {
    const event = this.deps.onEvent ?? (() => undefined)
    const state = this.deps.mastermind?.state() ?? 'no_agent'
    const refuse = (reason: string, message: string): StandaloneOutcome => {
      event('tool rejected', { reason, tool: STANDALONE_HANDOFF_TOOL })
      return this.rejected(turnId, 'failed', message, steps)
    }
    if (state === 'no_agent') return refuse('no agent', offered?.fallback ?? MASTERMIND_NO_AGENT)
    if (state === 'waiting') {
      this.deps.mastermind?.open()
      return refuse('waiting for the user', offered ? `${offered.lead} ${MASTERMIND_WAITS}` : `${MASTERMIND_WAITS} ${NOTHING_SENT}`)
    }
    const check = checkStandaloneToolCall(STANDALONE_HANDOFF_TOOL, { text })
    if (!check.ok) return refuse(check.reason, offered?.fallback ?? 'That is too long to send.')
    event('tool called', { tool: STANDALONE_HANDOFF_TOOL, offered: Boolean(offered) })
    return {
      status: 'needs_confirmation',
      turnId,
      proposal: {
        intent: { type: 'lfm3_tool', tool: STANDALONE_HANDOFF_TOOL, arguments: check.arguments },
        confidence: 1,
        transcript,
        source: 'lfm3',
        summary: check.tool.summarize(check.arguments),
      },
      reason: 'policy',
      steps: steps.map(publicStep),
      ...(offered ? { say: `${offered.lead} Ask Mastermind?` } : {}),
    }
  }

  /** Sends the confirmed text. It is said to be sent only after Mastermind's session took it. */
  private async runHandoff(turnId: string, transcript: string, text: string): Promise<StandaloneOutcome> {
    let result: VoiceMastermindResult
    const state = this.deps.mastermind?.state() ?? 'no_agent'
    if (state === 'ready') {
      result = await this.deps.mastermind!.send(text).catch((): VoiceMastermindResult => 'unknown')
    } else {
      if (state === 'waiting') this.deps.mastermind?.open()
      result = state
    }
    this.deps.onEvent?.('tool result', { tool: STANDALONE_HANDOFF_TOOL, result })
    const failures: Record<Exclude<VoiceMastermindResult, 'sent'>, string> = {
      waiting: `${MASTERMIND_WAITS} ${NOTHING_SENT}`,
      no_agent: MASTERMIND_NO_AGENT,
      failed: `Mastermind did not start. ${NOTHING_SENT}`,
      unknown: 'I am not sure that was sent. Check Mastermind.',
    }
    const outcome = result === 'sent' ? this.executed(turnId, 'Sent to Mastermind.', []) : this.rejected(turnId, 'failed', failures[result], [])
    if (outcome.status === 'executed' || outcome.status === 'rejected') {
      outcome.history = [
        { role: 'user', content: transcript },
        { role: 'assistant', content: outcome.message },
      ]
    }
    return outcome
  }

  /** Only a new task can skip the card. A message never does. */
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

function callAndResult(name: string, args: Record<string, unknown>, view: string): StandaloneChatMessage[] {
  return [
    { role: 'assistant', content: '', tool_calls: [{ type: 'function', function: { name, arguments: args } }] },
    { role: 'tool', content: view },
  ]
}

// ── Handing over to Mastermind ──────────────────────────────

/** What the user said before, oldest first. */
const saidBefore = (history: readonly StandaloneChatMessage[]): string[] => history.filter((m) => m.role === 'user').map((m) => m.content)

const isBareHandoff = (transcript: string): boolean => {
  const request = readMastermind(transcript)
  return request?.do === 'ask' && !request.text
}

/** Words for an open card: "yes", "send it", "cancel". */
const CARD_TALK =
  /^(?:(?:yes|yeah|yep|yup|sure|ok(?:ay)?|right|please|no|nope|and|just)[\s,.!]*)*(?:(?:send|confirm|cancel|do|approve|dismiss)(?: (?:it|that|this))?|go ahead|never ?mind|ask (?:it|them))?(?:[\s,.!]*(?:please|now|thanks|thank you))*[\s,.!]*$/i

// ── Opening a task, messaging its agent ─────────────────────

interface Acted {
  outcome: StandaloneOutcome
  ask?: StandaloneQuestion
}

type Resolved =
  | { found: 'one'; task: TaskHit }
  | { found: 'many' | 'near'; tasks: TaskHit[] }
  /** `unknown`: nothing was named. `none`: no such task. */
  | { found: 'none' | 'unknown' | 'error' }

const isReal = (found: Resolved): boolean => found.found === 'one' || found.found === 'many'
const followsTitle = (ref: TaskRef | null, found: Resolved): boolean =>
  ref?.kind === 'words' && found.found === 'one' && inTitleOrder(ref.words, found.task.title)

/** Why no message can go to this task now. Checked for the card and again when it is confirmed. */
function messageRefusal(
  deps: StandaloneLoopDeps,
  task: TaskHit
): { reason: string; message: string; ask?: StandaloneQuestion; /** Mastermind can start one. */ lead?: string } | null {
  const state = deps.agentState?.(task.id) ?? 'none'
  const on = task.title ? ` on ${spokenTitle(task.title)}` : ''
  if (state === 'none') {
    const lead = `No agent has worked${on} yet.`
    return { reason: 'no agent session', message: `${lead} ${NOTHING_SENT}`, lead }
  }
  if (state === 'waiting') {
    return {
      reason: 'waiting for approval',
      message: `The agent${on} is waiting for your approval, so ${NOTHING_SENT.toLowerCase()} Open the task?`,
      ask: { action: 'open', need: 'yes', tasks: [task] },
    }
  }
  return null
}

interface Shown {
  /** In the order they were named. */
  tasks: TaskHit[]
  /** What "it" means, if that is clear. */
  current: TaskHit | null
  /** They are from the turn just before. */
  recent: boolean
}

/** The tasks the conversation was last about. */
function shownTasks(history: readonly StandaloneChatMessage[]): Shown | null {
  const lastUser = history.map((m) => m.role).lastIndexOf('user')
  for (let i = history.length - 1; i >= 0; i--) {
    const message = history[i]
    const recent = i > lastUser
    if (message.ask?.tasks.length) {
      const { tasks } = message.ask
      return { tasks, current: tasks.length === 1 ? tasks[0] : null, recent }
    }
    if (message.role !== 'tool') continue
    const all = tasksInModelView(message.content)
    if (!all.length) continue
    if (all.length === 1) return { tasks: all, current: all[0], recent }
    const reply = history[i + 1]?.role === 'assistant' ? history[i + 1].content : ''
    const named = all
      .map((task) => ({ task, at: reply.indexOf(spokenTitle(task.title)) }))
      .filter(({ at }) => at >= 0)
      .sort((a, b) => a.at - b.at)
      .map(({ task }) => task)
    const keywords = history[i - 1]?.tool_calls?.[0]?.function.arguments.title_keywords
    const exact = typeof keywords === 'string' ? matchTasks(keywords, all).exact : []
    const tasks = named.length ? named : all
    return { tasks, current: exact.length === 1 ? exact[0] : tasks.length === 1 ? tasks[0] : null, recent }
  }
  return null
}

const YES = /^(?:yes|yeah|yep|yup|sure|ok(?:ay)?|right|correct|exactly|please|that one|that's (?:it|the one|right)|do it|go ahead|open it)\b[^?]{0,30}$/i
const NO = /^(?:no|nope|never ?mind|cancel|forget (?:it|about it)|nothing|neither|none(?: of (?:them|those))?|stop|leave it)(?:[\s,.!]+(?:thanks|thank you|never ?mind|forget it|cancel))*[\s.!]*$/i
const withoutTalk = (words: string): string =>
  words
    .replace(/^(?:(?:no|nope|yes|uh+|um+|well|so|sorry|okay|ok|wait|actually|not that(?: one)?)\b[\s,.]*)+/i, '')
    .replace(/^(?:(?:it's|i mean(?:t)?|i want(?:ed)?|i'd like|send it|to|for|on|about|the agent on)\s+)+/i, '')
const PRIORITY_REF = /^(?:the |that )?(critical|urgent|high|medium|low)(?:[- ]priority)? (?:one|task)$/i
const NAMED_AT_ONCE = 3

/** One "open ..." or "tell the agent ..." request. */
class ActRequest {
  private readonly shown: Shown | null
  private readonly lookups = new Map<string, TaskHit[] | null>()

  constructor(
    private readonly deps: StandaloneLoopDeps,
    private readonly turnId: string,
    private readonly transcript: string,
    private readonly history: readonly StandaloneChatMessage[],
    private readonly turn: StandaloneChatMessage[],
    private readonly steps: StandaloneStep[],
    private readonly call: (name: string, args: Record<string, unknown>) => Promise<StandaloneStep & { modelView: string }>,
    /** Offers Mastermind instead. `fallback` is said when Mastermind has no agent. */
    private readonly offer: (lead: string, fallback?: string) => StandaloneOutcome
  ) {
    this.shown = shownTasks(history)
  }

  /** Null: this is some other request, and the model handles it. */
  async run(kind: StandaloneRequestKind, signal?: AbortSignal): Promise<Acted | null> {
    const ask = this.history[this.history.length - 1]?.ask
    if (ask && ask.action !== 'handoff' && kind === 'other') {
      const answered = await this.answer({ ...ask, action: ask.action })
      if (answered) return answered
    }
    if (kind === 'message') return this.runMessage()
    const open = kind === 'open' || kind === 'update' ? parseOpen(this.transcript) : null
    if (!open) return null
    if (!open.ref) return this.say('rejected', 'I can only open tasks.')
    const found = await this.resolve(open.ref)
    if (signal?.aborted) return null
    if (kind === 'update') {
      // "Open the task Update the docs and mark them done" only sounds like a change.
      if (found.found === 'one' && open.ref.kind === 'words') return this.open(found.task)
      this.forget()
      return null
    }
    if (open.bare) {
      return found.found === 'one'
        ? this.question(`Did you mean ${spokenTitle(found.task.title)}?`, { action: 'open', need: 'yes', tasks: [found.task] })
        : this.say('rejected', 'I can only open tasks.')
    }
    if (open.loose && found.found !== 'one' && found.found !== 'many' && !(open.pointed && found.found === 'near')) {
      this.forget()
      return null
    }
    if (found.found !== 'one') return this.unclear('open', found)
    const opened = await this.open(found.task)
    if (open.more && opened.outcome.status === 'executed') opened.outcome.message += ' I do one thing at a time.'
    return opened
  }

  /** Whether these words name a task. */
  async names(words: string): Promise<boolean> {
    const found = await this.resolve({ kind: 'words', words, listed: false })
    this.forget()
    return isReal(found)
  }

  private async runMessage(): Promise<Acted> {
    const request = readMessage(this.transcript)
    if (request?.to !== 'agent') return { outcome: this.offer('I can only message the agent on one task.') }
    // The shortest target that is a task. A longer one counts only if it goes on
    // as the title does: "... API docs to create a task" is not the target.
    let best: { option: MessageOption; found: Resolved } | null = null
    for (const option of [...request.options].reverse()) {
      const found = await this.resolveOption(option)
      if (!best || (isReal(found) && (!isReal(best.found) || followsTitle(option.ref, found)))) best = { option, found }
    }
    const { option, found } = best!
    if (found.found !== 'one') return this.unclear('message', found, option.text)
    return this.message(found.task, option.text)
  }

  private async resolveOption(option: MessageOption): Promise<Resolved> {
    const current = this.shown?.recent ? this.shown.current : null
    if (!option.ref) {
      if (current) return { found: 'one', task: current }
      return this.shown?.recent && this.shown.tasks.length > 1 ? { found: 'many', tasks: this.shown.tasks } : { found: 'unknown' }
    }
    const found = await this.resolve(option.ref)
    // "Tell the agent to copy it on the login task" while talking about another task.
    if (option.inside && current && !(found.found === 'one' && found.task.id === current.id)) {
      return { found: 'many', tasks: found.found === 'one' ? [current, found.task] : [current] }
    }
    return found
  }

  /** Reads the reply to a question. Null: the user talks about something else. */
  private async answer(ask: StandaloneQuestion & { action: 'open' | 'message' }): Promise<Acted | null> {
    const words = tidy(this.transcript)
    if (ask.need === 'nothing') return this.correct(ask, words)
    if (NO.test(words)) return this.say('executed', 'Okay.')
    const go = (task: TaskHit): Promise<Acted> | Acted => (ask.action === 'open' ? this.open(task) : this.message(task, ask.text ?? ''))
    if (ask.need === 'text') return /\?$/.test(words) ? null : this.message(ask.tasks[0], stripSendCommand(words).replace(/^"(.+)"$/, '$1'))
    if (ask.need === 'yes' && YES.test(words)) return go(ask.tasks[0])
    const phrase = withoutTalk(words)
    const ref = parseTaskRef(phrase)
    if (!ref || ref.kind === 'back') return null
    if (ref.kind === 'nth' || PRIORITY_REF.test(phrase)) {
      const found = await this.resolve(ref)
      return found.found === 'one' ? go(found.task) : this.unclear(ask.action, found, ask.text)
    }
    const listed = matchTasks(ref.words, ask.tasks).exact
    if (listed.length === 1) return go(listed[0])
    if (listed.length > 1) return this.unclear(ask.action, { found: 'many', tasks: listed }, ask.text)
    // Only words that name a task: a question is not an answer.
    if (!/^(?:the|my|that)\b[^?]*\b(?:task|ticket|one)[\s.!]*$/i.test(phrase)) return null
    const found = await this.resolve(ref)
    return found.found === 'one' ? go(found.task) : this.unclear(ask.action, found, ask.text)
  }

  /** "No, I meant the email one": the same request for another task. */
  private async correct(ask: StandaloneQuestion & { action: 'open' | 'message' }, words: string): Promise<Acted | null> {
    if (!/^(?:no|nope|wait|sorry|actually|not that|i mean(?:t)?)\b/i.test(words) || /\?$/.test(words)) return null
    const ref = parseTaskRef(withoutTalk(words).replace(/\bother\s+/i, ''))
    if (ref?.kind !== 'words') return null
    const found = await this.resolve({ ...ref, listed: false })
    const others = 'tasks' in found ? found.tasks.filter((task) => task.id !== ask.tasks[0]?.id) : []
    const task = found.found === 'one' ? found.task : found.found === 'many' && others.length === 1 ? others[0] : null
    if (task) return ask.action === 'open' ? this.open(task) : this.message(task, ask.text ?? '')
    if (found.found === 'many' || found.found === 'near') return this.unclear(ask.action, found, ask.text)
    this.forget()
    return null
  }

  private async resolve(ref: TaskRef): Promise<Resolved> {
    const shown = this.shown
    if (ref.kind === 'back') {
      if (shown?.current) return { found: 'one', task: shown.current }
      return shown ? { found: 'many', tasks: shown.tasks } : { found: 'unknown' }
    }
    if (ref.kind === 'nth') {
      const task = shown && (ref.n > 0 ? shown.tasks[ref.n - 1] : shown.tasks[Math.min(shown.tasks.length, NAMED_AT_ONCE) - 1])
      if (task) return { found: 'one', task }
      return shown ? { found: 'many', tasks: shown.tasks } : { found: 'unknown' }
    }
    if (shown) {
      const priority = PRIORITY_REF.exec(ref.words)?.[1].replace('urgent', 'critical')
      const listed = priority
        ? shown.tasks.filter((task) => task.priority === priority)
        : ref.listed
          ? matchTasks(ref.words, shown.tasks).exact
          : []
      if (listed.length === 1) return { found: 'one', task: listed[0] }
      if (listed.length > 1) return { found: 'many', tasks: listed }
    }
    const tasks = await this.lookup(searchWords(ref.words))
    if (!tasks) return { found: 'error' }
    const { exact, near } = matchTasks(ref.words, tasks)
    if (exact.length === 1) return { found: 'one', task: exact[0] }
    if (exact.length > 1) return { found: 'many', tasks: exact }
    return near.length ? { found: 'near', tasks: near } : { found: 'none' }
  }

  private async lookup(keywords: string): Promise<TaskHit[] | null> {
    const known = this.lookups.get(keywords)
    if (known !== undefined) return known
    this.deps.onEvent?.('tool called', { tool: 'find_similar_tasks' })
    const done = await this.call('find_similar_tasks', { title_keywords: keywords, limit: 25 })
    const tasks = done.isError ? null : (tasksInModelView(done.modelView) as TaskHit[])
    this.steps.push(done)
    this.lookups.set(keywords, tasks)
    return tasks
  }

  /** The lookup led nowhere, so the model starts with a clean turn. */
  private forget(): void {
    this.steps.length = 0
  }

  async open(task: TaskHit): Promise<Acted> {
    this.deps.onEvent?.('tool called', { tool: 'open_task' })
    const args = { task_id: task.id }
    const done = await this.call('open_task', args)
    this.steps.push(done)
    if (done.isError) return this.say('rejected', done.spoken)
    this.turn.push(...callAndResult('open_task', args, done.modelView))
    return { ...this.say('executed', done.spoken, task.id), ask: { action: 'open', need: 'nothing', tasks: [task] } }
  }

  /** The card for one message, or why there is none. Nothing is sent here. */
  message(task: TaskHit, text: string): Acted {
    const refusal = messageRefusal(this.deps, task)
    if (refusal) {
      this.deps.onEvent?.('tool rejected', { reason: refusal.reason, tool: STANDALONE_MESSAGE_TOOL })
      if (refusal.lead) return { outcome: this.offer(refusal.lead, refusal.message) }
      return refusal.ask ? this.question(refusal.message, refusal.ask, 'rejected') : this.say('rejected', refusal.message)
    }
    if (!text) {
      return this.question(`What should I tell the agent on ${spokenTitle(task.title)}?`, { action: 'message', need: 'text', tasks: [task] })
    }
    const check = checkStandaloneToolCall(STANDALONE_MESSAGE_TOOL, { task_id: task.id, text })
    if (!check.ok) return this.say('rejected', check.message)
    this.deps.onEvent?.('tool called', { tool: STANDALONE_MESSAGE_TOOL })
    return {
      outcome: {
        status: 'needs_confirmation',
        turnId: this.turnId,
        proposal: {
          intent: { type: 'lfm3_tool', tool: STANDALONE_MESSAGE_TOOL, arguments: check.arguments },
          confidence: 1,
          transcript: this.transcript,
          source: 'lfm3',
          summary: check.tool.summarize(check.arguments, task.title),
          target: task.title,
        },
        reason: 'policy',
        steps: this.steps.map(publicStep),
      },
    }
  }

  /** Not exactly one task: ask, or say that there is none. */
  private unclear(action: 'open' | 'message', found: Resolved, text?: string): Acted {
    const sent = action === 'message' ? ` ${NOTHING_SENT}` : ''
    const ask = (need: 'yes' | 'target', tasks: TaskHit[]): StandaloneQuestion => ({ action, need, tasks, ...(text ? { text } : {}) })
    switch (found.found) {
      case 'many':
      case 'near': {
        const tasks = found.tasks.slice(0, 10)
        if (tasks.length === 1) return this.question(`Did you mean ${spokenTitle(tasks[0].title)}?`, ask('yes', tasks))
        const names = tasks.slice(0, NAMED_AT_ONCE).map((task) =>
          tasks.some((other) => other !== task && other.title === task.title) && task.status
            ? `${spokenTitle(task.title)}, ${task.status.replace(/_/g, ' ')}`
            : spokenTitle(task.title)
        )
        const lead = tasks.length > NAMED_AT_ONCE ? 'Several tasks match. ' : ''
        return this.question(`${lead}Which one: ${names.slice(0, -1).join(', ')} or ${names[names.length - 1]}?`, ask('target', tasks))
      }
      case 'unknown':
        return this.question('Which task do you mean?', ask('target', []))
      case 'error':
        return { outcome: this.offer('I could not check your tasks.', READ_FAILED) }
      default:
        return this.say('rejected', `I could not find that task.${sent}`)
    }
  }

  private question(message: string, ask: StandaloneQuestion, status: 'executed' | 'rejected' = 'executed'): Acted {
    // The model may hear about these tasks next ("mark the second one as done").
    const lookup = this.steps[this.steps.length - 1]
    if (lookup && ask.tasks.length) this.turn.push(...callAndResult(lookup.tool, lookup.arguments, JSON.stringify(ask.tasks)))
    return { ...this.say(status, message), ask }
  }

  private say(status: 'executed' | 'rejected', message: string, taskId?: string): Acted {
    const steps = this.steps.map(publicStep)
    const text = clampSpoken(message)
    return {
      outcome:
        status === 'executed'
          ? { status, turnId: this.turnId, intent: 'lfm3_tool', message: text, ...(taskId ? { taskId } : {}), steps }
          : { status, turnId: this.turnId, reason: 'failed', message: text, steps },
    }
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
 * tasks or claimed a change, and those about a handoff. It believes its own
 * history and would say it again: "Sent to Mastermind", with nothing sent.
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
