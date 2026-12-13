/**
 * "Suggest next prompt" bookkeeping, independent of any one harness.
 *
 * Adapters (Claude Code, Codex, Pi) hand over a predicted next user message
 * after a finished turn. This service decides whether it may be shown and keeps
 * the latest one per session, in memory only:
 *  - never for unattended work (delegated children, heartbeat, triage, auto-start)
 *  - held until the run that produced it goes idle, then published; dropped if a
 *    newer run starts first, so it only shows for the latest completed run
 *  - never a repeat of a previous prompt that carried attachments
 *  - cleared on send, new turn, session end, /clear and agent/harness switch
 *  - never for a task that runs on an enterprise runner, even one already held
 */

import { PROMPT_SUGGESTION_CHANNEL, type PromptSuggestionEvent } from '../shared/prompt-suggestion'

const MAX_SESSIONS = 256
const MAX_SUGGESTION_CHARS = 500

type RunStatus = 'idle' | 'working' | 'error' | 'waiting_approval'

/** Unique for the life of the process, so run ids (and Escape dismissals keyed on them) never repeat. */
let runSerial = 0

interface RunState {
  taskId: string
  /** Process-unique serial of the latest run. */
  seq: number
  working: boolean
  /** `seq` of the latest run that finished cleanly, or 0. */
  completedSeq: number
}

interface StoredSuggestion extends PromptSuggestionEvent {
  text: string
}

export interface OfferInput {
  sessionId: string
  text: string
  /** Prompt the user sent for the turn that produced the suggestion. */
  lastPrompt?: { text: string; hasAttachments: boolean } | null
  /** True when the finished turn was an automatic continuation, not a user message. */
  automatic?: boolean
}

export interface TaskLike {
  parent_task_id?: string | null
  auto_start_agent?: boolean | null
  status?: string | null
}

/** Task statuses that mean the session is not a user conversation. */
const UNATTENDED_STATUSES = new Set(['triaging', 'agent_learning'])

/**
 * Nobody is typing in background or unattended sessions: delegated children,
 * heartbeat and recurring runs, triage/learning sessions and auto-started tasks.
 * The Mastermind chat has no task row but a user types there, so it is allowed.
 * A session that runs on an enterprise runner (`onRunner`, from the same
 * routing that picks its adapter) gets none.
 */
export function isAttendedTask(taskId: string, task: TaskLike | null | undefined, onRunner = false): boolean {
  if (onRunner) return false
  if (taskId.startsWith('heartbeat-')) return false
  if (taskId === 'mastermind-session') return true
  if (!task) return false
  if (task.parent_task_id) return false
  if (task.auto_start_agent) return false
  if (task.status && UNATTENDED_STATUSES.has(task.status)) return false
  return true
}

const normalize = (text: string): string => text.trim().toLowerCase()

/** Looks like a real key: long, mixes letters and digits, not a hyphenated phrase. */
function looksLikeKey(body: string): boolean {
  if (body.length < 20) return false
  if (!/[0-9]/.test(body) || !/[A-Za-z]/.test(body)) return false
  return new Set(body).size >= 10
}

/** Known secret values plus common token shapes, replaced before text leaves the main process. */
export function scrubSuggestionText(text: string, secretValues: readonly string[] = []): string {
  let out = text
  for (const value of secretValues) {
    if (value && value.length >= 6) out = out.split(value).join('[redacted]')
  }
  return out
    .replace(/\b(?:sk|pk|rk)-([A-Za-z0-9_-]{16,})/g, (match, body: string) => (looksLikeKey(body) ? '[redacted]' : match))
    .replace(/\b(?:ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{20,}/g, '[redacted]')
    .replace(/\bxox[abprs]-[A-Za-z0-9-]{10,}/g, '[redacted]')
    .replace(/\bAKIA[0-9A-Z]{16}\b/g, '[redacted]')
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, '[redacted]')
    .replace(/\b(Bearer)\s+[A-Za-z0-9._~+/-]{16,}=*/gi, '$1 [redacted]')
}

export class PromptSuggestionService {
  private runs = new Map<string, RunState>()
  /** Latest suggestion per session, oldest first (insertion order) for the 256 cap. */
  private suggestions = new Map<string, StoredSuggestion>()
  /** One suggestion per session that arrived while its run was still finishing. */
  private pending = new Map<string, { seq: number; input: OfferInput }>()

  constructor(
    private readonly emit: (channel: string, event: PromptSuggestionEvent) => void,
    private readonly scrub: (text: string, sessionId: string) => string = (text) => scrubSuggestionText(text),
    private readonly runsOnRunner: (taskId: string, sessionId: string) => boolean = () => false
  ) {}

  /** Feeds agent status changes so each suggestion can be tied to its run. */
  noteStatus(sessionId: string, taskId: string, status: string): void {
    if (!sessionId || !taskId) return
    const run = this.runs.get(sessionId) ?? { taskId, seq: 0, working: false, completedSeq: 0 }
    run.taskId = taskId
    const next = status as RunStatus
    if (next === 'working') {
      if (!run.working) {
        run.seq = ++runSerial
        run.working = true
        this.pending.delete(sessionId)
        this.clearSession(sessionId)
      }
    } else if (next === 'idle') {
      if (run.working) run.completedSeq = run.seq
      run.working = false
      this.runs.set(sessionId, run)
      const held = this.pending.get(sessionId)
      this.pending.delete(sessionId)
      if (held && held.seq === run.completedSeq) this.publish(held.input)
    } else if (next === 'error' || next === 'waiting_approval') {
      run.working = false
      this.pending.delete(sessionId)
    }
    this.runs.delete(sessionId)
    this.runs.set(sessionId, run)
    this.evictOverflow()
  }

  /** The run an offered suggestion would belong to, if it is the latest completed one. */
  currentRunId(sessionId: string): string | null {
    const run = this.runs.get(sessionId)
    if (!run || run.working || run.completedSeq === 0 || run.completedSeq !== run.seq) return null
    return `${sessionId}:${run.seq}`
  }

  /**
   * Accepts a suggestion. Harnesses produce it before the manager declares the
   * run idle (idle waits out a grace period), so while the run is still working
   * it is held and published when that same run goes idle. A newer run starting
   * first discards it. Returns true when emitted now or held for that run.
   */
  offer(input: OfferInput): boolean {
    if (input.automatic) return false
    const run = this.runs.get(input.sessionId)
    if (!run) return false
    if (run.working) {
      if (!this.passesFilters(input)) return false
      this.pending.set(input.sessionId, { seq: run.seq, input })
      return true
    }
    if (!this.currentRunId(input.sessionId)) return false
    return this.publish(input)
  }

  private passesFilters(input: OfferInput): boolean {
    const text = (input.text ?? '').trim()
    if (!text) return false
    // Accepting inserts text only, so attachments of a repeated prompt would be lost.
    return !(input.lastPrompt?.hasAttachments && normalize(input.lastPrompt.text) === normalize(text))
  }

  private publish(input: OfferInput): boolean {
    const runId = this.currentRunId(input.sessionId)
    if (!runId) return false
    const run = this.runs.get(input.sessionId)!
    // A held suggestion whose task has since moved to a runner is dropped here.
    if (this.runsOnRunner(run.taskId, input.sessionId)) return false
    let text = (input.text ?? '').trim()
    if (!text) return false
    if (!this.passesFilters(input)) return false
    text = this.scrub(text, input.sessionId).trim().slice(0, MAX_SUGGESTION_CHARS)
    if (!text) return false

    const event: StoredSuggestion = { taskId: run.taskId, sessionId: input.sessionId, runId, text }
    this.suggestions.delete(input.sessionId)
    this.suggestions.set(input.sessionId, event)
    while (this.suggestions.size > MAX_SESSIONS) {
      const oldest = this.suggestions.keys().next().value as string
      this.clearSession(oldest)
    }
    this.emit(PROMPT_SUGGESTION_CHANNEL, event)
    return true
  }

  /** Latest live suggestion for a task, for a renderer that mounted after the event. */
  getForTask(taskId: string): PromptSuggestionEvent | null {
    for (const suggestion of this.suggestions.values()) {
      if (suggestion.taskId === taskId && suggestion.runId === this.currentRunId(suggestion.sessionId)) {
        return this.runsOnRunner(taskId, suggestion.sessionId) ? null : suggestion
      }
    }
    return null
  }

  /** The user sent, `/clear` ran, or the agent/harness changed. */
  clearTask(taskId: string): void {
    for (const sessionId of [...this.pending.keys()]) {
      if (this.runs.get(sessionId)?.taskId === taskId) this.pending.delete(sessionId)
    }
    for (const [sessionId, suggestion] of [...this.suggestions]) {
      if (suggestion.taskId === taskId) this.clearSession(sessionId)
    }
  }

  clearSession(sessionId: string): void {
    const existing = this.suggestions.get(sessionId)
    if (!existing) return
    this.suggestions.delete(sessionId)
    this.emit(PROMPT_SUGGESTION_CHANNEL, { taskId: existing.taskId, sessionId, runId: existing.runId, text: null })
  }

  /** The session ended: forget its runs and suggestion. */
  endSession(sessionId: string): void {
    this.pending.delete(sessionId)
    this.clearSession(sessionId)
    this.runs.delete(sessionId)
  }

  /** The adapter replaced a temporary session id with the real one. */
  renameSession(oldId: string, newId: string): void {
    this.pending.delete(oldId)
    const run = this.runs.get(oldId)
    if (run) {
      this.runs.delete(oldId)
      this.runs.set(newId, run)
    }
    this.clearSession(oldId)
  }

  private evictOverflow(): void {
    while (this.runs.size > MAX_SESSIONS * 2) {
      const oldest = this.runs.keys().next().value as string
      this.endSession(oldest)
    }
  }
}
