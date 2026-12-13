/**
 * Turns a validated voice intent into a task action (design §5.5 and §5.6).
 *
 * Safety rules that this file enforces:
 *  - Only members of the closed `VoiceIntent` union run. Everything else is
 *    rejected before any database or agent call.
 *  - A task or an agent is never addressed by a fuzzy match without an explicit
 *    confirmation from the user.
 *  - Approve and reject always need a visible pending approval and a second
 *    confirmation. A mis-heard "reject" can therefore never approve.
 *  - The main process stays the only mutation writer. Each mutation emits one
 *    canonical event, which the desktop and the mobile clients both consume.
 */

import type { DatabaseManager, TaskRecord } from '../database'
import type { AgentManager } from '../agent-manager'
import {
  VOICE_CONFIRM_CONFIDENCE,
  VOICE_EVENTS,
  VOICE_MAX_CANDIDATES,
  VOICE_SETTING_KEYS,
  type VoiceActionOutcome,
  type VoiceCandidate,
  type VoiceConfirmReason,
  type VoiceIntent,
  type VoiceIntentProposal,
  type VoiceTargetRef,
  type VoiceUiContext,
} from '../../shared/voice'
import { isVoiceIntent } from '../../shared/voice-intent-parser'
import type { ToolCallResult } from '../mcp-servers/task-management-core'

/** The narrow slices of the managers this service is allowed to touch. */
export type VoiceActionDb = Pick<
  DatabaseManager,
  | 'getTasks'
  | 'getTask'
  | 'createTask'
  | 'updateTask'
  | 'getAgents'
  | 'getSetting'
  // Reading the last answer must work after the session has been released from
  // memory, so the durable transcript is the second source.
  | 'getTranscriptParts'
  // Whether Mastermind has asked something that is not answered yet.
  | 'getTranscriptPartsSinceLastUserMessage'
>

export type VoiceActionAgents = Pick<
  AgentManager,
  'startTask' | 'sendByTaskId' | 'respondToPermission' | 'findSessionByTaskId' | 'getSessionStatus' | 'getLastAssistantMessage'
> & Partial<Pick<AgentManager, 'noteUserTaskActivity'>>

export interface VoiceActionDeps {
  db: VoiceActionDb
  agents: VoiceActionAgents
  /** Broadcasts one canonical event to the desktop renderer and mobile clients. */
  notify: (channel: string, data: unknown) => void
  /** Optional MCP-backed execution for the unified LFM3 voice mode. */
  taskMcpCall?: (name: string, args: Record<string, unknown>) => Promise<ToolCallResult>
}

/**
 * `exact` covers an ID, the task on screen, and a full title match. `fuzzy`
 * covers a partial title match: it is usable, but design §5.6 forbids running a
 * task-changing action on it without a confirmation.
 */
type MatchQuality = 'exact' | 'fuzzy'

type Resolution<T> =
  | { ok: true; value: T; match: MatchQuality }
  | { ok: false; reason: 'not_found' | 'no_target' }
  | { ok: false; reason: 'ambiguous'; candidates: VoiceCandidate[] }

const ACTIVE_STATUSES = new Set(['triaging', 'agent_working', 'ready_for_review', 'agent_learning'])

function readMcpRecord(result: ToolCallResult): Record<string, unknown> | null {
  const text = result.content.find((item) => item.type === 'text')?.text
  if (!text) return null
  try {
    const value: unknown = JSON.parse(text)
    if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>
  } catch {
    return null
  }
  return null
}

export class VoiceActionService {
  constructor(private deps: VoiceActionDeps) {}

  /**
   * First pass over a proposal. Either asks for a confirmation or runs the
   * action. `confirmed` is set only by an explicit user confirmation.
   */
  async apply(
    turnId: string,
    proposal: VoiceIntentProposal,
    context: VoiceUiContext,
    confirmed = false
  ): Promise<VoiceActionOutcome> {
    if (!isVoiceIntent(proposal.intent)) {
      return { status: 'rejected', turnId, reason: 'unrecognized', message: 'That command is not supported.' }
    }

    const intent = proposal.intent
    if (intent.type === 'cancel') return { status: 'cancelled', turnId }

    // Resolve the target first: an ambiguous target must be settled before the
    // confirmation policy runs, so the user always sees what will change.
    const target = this.resolveTarget(intent, context)
    if (target && !target.ok) {
      if (target.reason === 'ambiguous') {
        return {
          status: 'needs_confirmation',
          turnId,
          proposal,
          candidates: target.candidates,
          reason: 'ambiguous_task',
        }
      }
      return {
        status: 'rejected',
        turnId,
        reason: target.reason,
        message:
          target.reason === 'no_target'
            ? 'Open a task first, or say the task name.'
            : 'No task with that name was found.',
      }
    }
    const task = target?.ok ? target.value : null
    const match = target?.ok ? target.match : 'exact'

    if (!confirmed) {
      const needed = this.confirmationReason(intent, proposal, task, match)
      if (needed) return { status: 'needs_confirmation', turnId, proposal, reason: needed }
    }

    try {
      return await this.execute(turnId, intent, context, task)
    } catch (err) {
      return {
        status: 'rejected',
        turnId,
        reason: 'failed',
        message: err instanceof Error ? err.message : 'The action failed.',
      }
    }
  }

  // ── Confirmation policy (design §5.5) ─────────────────────

  private confirmationReason(
    intent: VoiceIntent,
    proposal: VoiceIntentProposal,
    task: TaskRecord | null,
    match: MatchQuality
  ): VoiceConfirmReason | null {
    if (proposal.confidence < VOICE_CONFIRM_CONFIDENCE) return 'low_confidence'

    // A task-changing action never runs on a partial title match (design §5.6).
    if (
      match === 'fuzzy' &&
      (intent.type === 'assign_agent' ||
        intent.type === 'start_task' ||
        intent.type === 'approve_checkpoint' ||
        intent.type === 'reject_checkpoint')
    ) {
      return 'ambiguous_task'
    }

    switch (intent.type) {
      // Destructive or security-sensitive: always a second confirmation.
      case 'approve_checkpoint':
      case 'reject_checkpoint':
        return 'destructive'
      case 'create_task':
        return this.quickCreateEnabled() ? null : 'policy'
      case 'start_task':
        // Starting without an assigned agent can trigger triage, which can
        // change the scope of the task.
        return task && task.agent_id ? null : 'policy'
      case 'assign_agent': {
        const agent = this.resolveAgent(intent.agentName)
        return agent.ok ? null : 'ambiguous_agent'
      }
      default:
        return null
    }
  }

  private quickCreateEnabled(): boolean {
    return this.deps.db.getSetting(VOICE_SETTING_KEYS.quickCreate) === 'true'
  }

  // ── Execution ─────────────────────────────────────────────

  private async execute(
    turnId: string,
    intent: VoiceIntent,
    context: VoiceUiContext,
    task: TaskRecord | null
  ): Promise<VoiceActionOutcome> {
    switch (intent.type) {
      case 'create_task': {
        if (this.deps.taskMcpCall) {
          const result = await this.deps.taskMcpCall('create_task', {
            title: intent.title,
            description: intent.description ?? '',
            ...(intent.priority ? { priority: intent.priority } : {}),
          })
          const response = readMcpRecord(result)
          const created = response?.task && typeof response.task === 'object' ? response.task as Record<string, unknown> : response
          if (result.isError || response?.success === false || !created || typeof created.id !== 'string') {
            return { status: 'rejected', turnId, reason: 'failed', message: 'The task was not created.' }
          }
          return { status: 'executed', turnId, intent: intent.type, message: `Created “${String(created.title ?? intent.title)}”.`, taskId: created.id }
        }
        const created = this.deps.db.createTask({
          title: intent.title,
          description: intent.description ?? '',
          ...(intent.priority ? { priority: intent.priority } : {}),
        })
        if (!created) {
          return { status: 'rejected', turnId, reason: 'failed', message: 'The task was not created.' }
        }
        // One canonical event. The renderer store must not add the record itself.
        this.deps.notify('task:created', { task: created })
        return {
          status: 'executed',
          turnId,
          intent: intent.type,
          message: `Created “${created.title}”.`,
          taskId: created.id,
        }
      }

      case 'assign_agent': {
        if (!task) return this.noTarget(turnId)
        const agent = this.resolveAgent(intent.agentName)
        if (!agent.ok) {
          return agent.reason === 'ambiguous'
            ? {
                status: 'needs_confirmation',
                turnId,
                proposal: {
                  intent,
                  confidence: 1,
                  transcript: '',
                  source: 'deterministic',
                  summary: `Assign “${task.title}”`,
                },
                candidates: agent.candidates,
                reason: 'ambiguous_agent',
              }
            : { status: 'rejected', turnId, reason: 'not_found', message: 'No agent with that name was found.' }
        }
        if (this.deps.taskMcpCall) {
          const result = await this.deps.taskMcpCall('update_task', { task_id: task.id, agent_id: agent.value.id })
          if (result.isError) return { status: 'rejected', turnId, reason: 'failed', message: 'The task was not updated.' }
          return { status: 'executed', turnId, intent: intent.type, message: `Assigned “${task.title}” to ${agent.value.name}.`, taskId: task.id }
        }
        const updated = this.deps.db.updateTask(task.id, { agent_id: agent.value.id })
        if (!updated) {
          return { status: 'rejected', turnId, reason: 'failed', message: 'The task was not updated.' }
        }
        this.deps.notify('task:updated', { taskId: task.id, updates: { agent_id: agent.value.id } })
        return {
          status: 'executed',
          turnId,
          intent: intent.type,
          message: `Assigned “${task.title}” to ${agent.value.name}.`,
          taskId: task.id,
        }
      }

      case 'start_task': {
        if (!task) return this.noTarget(turnId)
        if (this.deps.taskMcpCall) {
          const result = await this.deps.taskMcpCall('start_task', { task_id: task.id, prefer_subtasks: false })
          if (result.isError || readMcpRecord(result)?.success === false) return { status: 'rejected', turnId, reason: 'failed', message: 'The task could not be started.' }
          return { status: 'executed', turnId, intent: intent.type, message: `Started “${task.title}”.`, taskId: task.id }
        }
        const result = await this.deps.agents.startTask(task.id)
        const message =
          result.action === 'already_running'
            ? `“${task.title}” is already running.`
            : result.action === 'no_action'
              ? `“${task.title}” could not be started.`
              : `Started “${task.title}”.`
        return { status: 'executed', turnId, intent: intent.type, message, taskId: task.id }
      }

      case 'reply_to_agent': {
        if (!task) return this.noTarget(turnId)
        if (this.deps.taskMcpCall) {
          const result = await this.deps.taskMcpCall('send_message', { task_id: task.id, text: intent.message })
          if (result.isError) return { status: 'rejected', turnId, reason: 'failed', message: 'The message could not be sent.' }
          return { status: 'executed', turnId, intent: intent.type, message: `Sent to the agent on “${task.title}”.`, taskId: task.id }
        }
        // A spoken reply is the user acting on the task (cancels any scheduled limit continuation).
        this.deps.agents.noteUserTaskActivity?.(task.id)
        await this.deps.agents.sendByTaskId(task.id, intent.message)
        return {
          status: 'executed',
          turnId,
          intent: intent.type,
          message: `Sent to the agent on “${task.title}”.`,
          taskId: task.id,
        }
      }

      case 'approve_checkpoint':
      case 'reject_checkpoint': {
        const approved = intent.type === 'approve_checkpoint'
        const pending = this.validatePendingApproval(context, task)
        if (!pending) {
          return {
            status: 'rejected',
            turnId,
            reason: 'no_pending_approval',
            message: 'There is no checkpoint waiting for an answer.',
          }
        }
        if (this.deps.taskMcpCall) {
          const result = await this.deps.taskMcpCall('respond_to_checkpoint', {
            task_id: pending.taskId,
            approved,
            ...(intent.message ? { message: intent.message } : {}),
          })
          if (result.isError) return { status: 'rejected', turnId, reason: 'failed', message: 'The checkpoint response failed.' }
          return { status: 'executed', turnId, intent: intent.type, message: approved ? 'Checkpoint approved.' : 'Checkpoint rejected.', taskId: pending.taskId }
        }
        await this.deps.agents.respondToPermission(pending.sessionId, approved, intent.message)
        return {
          status: 'executed',
          turnId,
          intent: intent.type,
          message: approved ? 'Checkpoint approved.' : 'Checkpoint rejected.',
          taskId: pending.taskId,
        }
      }

      case 'navigate': {
        this.deps.notify(VOICE_EVENTS.navigate, {
          destination: intent.destination,
          taskId: task?.id ?? context.selectedTaskId ?? null,
        })
        return {
          status: 'executed',
          turnId,
          intent: intent.type,
          message: `Opened ${intent.destination}.`,
          ...(task ? { taskId: task.id } : {}),
        }
      }

      case 'read_last_answer': {
        if (!task) return this.noTarget(turnId)
        const text = this.lastAnswerFor(task.id)
        if (!text) {
          return { status: 'rejected', turnId, reason: 'not_found', message: 'There is no answer to read yet.' }
        }
        // The session manager speaks this message aloud and the renderer also
        // shows it, so the answer is never only sound.
        return { status: 'executed', turnId, intent: intent.type, message: text, taskId: task.id }
      }

      case 'cancel':
        return { status: 'cancelled', turnId }

      // Standalone LFM3 tool calls never run here: `isVoiceIntent` already
      // refuses them, and this case keeps the switch exhaustive.
      case 'lfm3_tool':
        return { status: 'rejected', turnId, reason: 'unrecognized', message: 'That command is not supported.' }
    }
  }

  /**
   * The last thing the agent said on one task.
   *
   * The live session is asked first, because it holds the newest text. It is
   * released from memory after a while and it never survives a restart, so the
   * stored transcript answers whenever it cannot.
   */
  lastAnswerFor(taskId: string): string | null {
    const found = this.deps.agents.findSessionByTaskId(taskId)
    const live = found ? this.deps.agents.getLastAssistantMessage(found.sessionId) : null
    if (live && live.trim()) return live
    return lastAssistantTextFromTranscript(this.deps.db.getTranscriptParts(taskId))
  }

  private noTarget(turnId: string): VoiceActionOutcome {
    return {
      status: 'rejected',
      turnId,
      reason: 'no_target',
      message: 'Open a task first, or say the task name.',
    }
  }

  /**
   * An approval runs only against the request that is on screen and that the
   * session still reports as waiting. A stale or unrelated session is refused.
   */
  private validatePendingApproval(
    context: VoiceUiContext,
    task: TaskRecord | null
  ): { taskId: string; sessionId: string } | null {
    const pending = context.pendingApproval
    if (!pending?.sessionId || !pending.taskId) return null
    if (task && task.id !== pending.taskId) return null
    const status = this.deps.agents.getSessionStatus(pending.sessionId)
    if (!status || status.status !== 'waiting_approval') return null
    if (status.taskId !== pending.taskId) return null
    return { taskId: pending.taskId, sessionId: pending.sessionId }
  }

  // ── Target resolution (design §5.6) ───────────────────────

  /** Returns null for intents that do not address a task. */
  private resolveTarget(intent: VoiceIntent, context: VoiceUiContext): Resolution<TaskRecord> | null {
    if (intent.type === 'create_task' || intent.type === 'cancel') return null
    if (intent.type === 'navigate' && !intent.taskRef) return null
    const ref = 'taskRef' in intent ? intent.taskRef : undefined
    if (!ref) return null
    return this.resolveTask(ref, context)
  }

  resolveTask(ref: VoiceTargetRef, context: VoiceUiContext): Resolution<TaskRecord> {
    // 1. An explicit ID.
    if (ref.kind === 'id') {
      const task = this.deps.db.getTask(ref.id)
      return task ? { ok: true, value: task, match: 'exact' } : { ok: false, reason: 'not_found' }
    }

    // 2. The task the user is looking at.
    if (ref.kind === 'current') {
      if (!context.selectedTaskId) return { ok: false, reason: 'no_target' }
      const task = this.deps.db.getTask(context.selectedTaskId)
      return task ? { ok: true, value: task, match: 'exact' } : { ok: false, reason: 'not_found' }
    }

    const spoken = ref.text.trim().toLowerCase()
    if (!spoken) return { ok: false, reason: 'not_found' }
    const tasks = this.deps.db.getTasks()

    // 3. One unique exact title.
    const exact = tasks.filter((t) => t.title.trim().toLowerCase() === spoken)
    if (exact.length === 1) return { ok: true, value: exact[0], match: 'exact' }
    if (exact.length > 1) return { ok: false, reason: 'ambiguous', candidates: taskCandidates(exact) }

    // 4. One unique partial title, active tasks ranked first.
    const partial = tasks.filter((t) => t.title.toLowerCase().includes(spoken))
    if (partial.length === 1) return { ok: true, value: partial[0], match: 'fuzzy' }
    if (partial.length === 0) return { ok: false, reason: 'not_found' }

    const active = partial.filter((t) => ACTIVE_STATUSES.has(t.status))
    if (active.length === 1) return { ok: true, value: active[0], match: 'fuzzy' }

    const ranked = [...partial].sort((a, b) => {
      const visible = (t: TaskRecord): number => (context.visibleTaskIds?.includes(t.id) ? 0 : 1)
      const activeRank = (t: TaskRecord): number => (ACTIVE_STATUSES.has(t.status) ? 0 : 1)
      return visible(a) - visible(b) || activeRank(a) - activeRank(b) || b.updated_at.localeCompare(a.updated_at)
    })
    // 5. Ask the user to pick.
    return { ok: false, reason: 'ambiguous', candidates: taskCandidates(ranked) }
  }

  resolveAgent(spokenName: string): Resolution<{ id: string; name: string }> {
    const spoken = spokenName.trim().toLowerCase().replace(/[.?!]$/, '')
    if (!spoken) return { ok: false, reason: 'not_found' }
    const agents = this.deps.db.getAgents()

    const exact = agents.filter((a) => a.name.trim().toLowerCase() === spoken)
    if (exact.length === 1) return { ok: true, value: { id: exact[0].id, name: exact[0].name }, match: 'exact' }
    if (exact.length > 1) return { ok: false, reason: 'ambiguous', candidates: agentCandidates(exact) }

    const partial = agents.filter((a) => a.name.toLowerCase().includes(spoken))
    if (partial.length === 1) return { ok: true, value: { id: partial[0].id, name: partial[0].name }, match: 'fuzzy' }
    if (partial.length === 0) return { ok: false, reason: 'not_found' }
    return { ok: false, reason: 'ambiguous', candidates: agentCandidates(partial) }
  }
}

/**
 * The last thing the agent said, taken from the stored transcript.
 *
 * Only a plain assistant text part counts. Tool output, a question, an error
 * and hidden reasoning are all skipped, because design §5.7 forbids speaking
 * any of them.
 */
export function lastAssistantTextFromTranscript(
  parts: Array<{ role: string; content: string; partType?: string }>
): string | null {
  for (let i = parts.length - 1; i >= 0; i--) {
    const part = parts[i]
    if (part.role !== 'assistant') continue
    if (part.partType && part.partType !== 'text') continue
    const text = (part.content ?? '').trim()
    if (text) return text
  }
  return null
}

function taskCandidates(tasks: TaskRecord[]): VoiceCandidate[] {
  return tasks.slice(0, VOICE_MAX_CANDIDATES).map((t) => ({ id: t.id, label: t.title, kind: 'task' as const }))
}

function agentCandidates(agents: Array<{ id: string; name: string }>): VoiceCandidate[] {
  return agents.slice(0, VOICE_MAX_CANDIDATES).map((a) => ({ id: a.id, label: a.name, kind: 'agent' as const }))
}
