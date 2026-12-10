/**
 * "Suggest next prompt" bookkeeping, independent of any one harness.
 *
 * Adapters (Claude Code, Codex, Pi) hand over a predicted next user message
 * after a finished turn. This service decides whether it may be shown and keeps
 * the latest one per session, in memory only:
 *  - never for unattended work (delegated children, heartbeat, auto-start, runners)
 *  - only while the run that produced it is the session's latest completed run
 *  - never a repeat of a previous prompt that carried attachments
 *  - cleared on send, new turn, session end, /clear and agent/harness switch
 */

import { PROMPT_SUGGESTION_CHANNEL, type PromptSuggestionEvent } from '../shared/prompt-suggestion'

const MAX_SESSIONS = 256
const MAX_SUGGESTION_CHARS = 500

type RunStatus = 'idle' | 'working' | 'error' | 'waiting_approval'

interface RunState {
  taskId: string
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
}

/**
 * Nobody is typing in background or unattended sessions: delegated children,
 * heartbeat and recurring runs, auto-started tasks and enterprise-runner sessions.
 */
export function isAttendedTask(
  taskId: string,
  task: TaskLike | null | undefined,
  isRunnerSession?: (taskId: string) => boolean
): boolean {
  if (!task) return false
  if (taskId === 'mastermind-session' || taskId.startsWith('heartbeat-')) return false
  if (task.parent_task_id) return false
  if (task.auto_start_agent) return false
  if (isRunnerSession?.(taskId)) return false
  return true
}

const normalize = (text: string): string => text.trim().toLowerCase()

/** Known secret values plus common token shapes, replaced before text leaves the main process. */
export function scrubSuggestionText(text: string, secretValues: readonly string[] = []): string {
  let out = text
  for (const value of secretValues) {
    if (value && value.length >= 6) out = out.split(value).join('[redacted]')
  }
  return out
    .replace(/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}/g, '[redacted]')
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

  constructor(
    private readonly emit: (channel: string, event: PromptSuggestionEvent) => void,
    private readonly scrub: (text: string, sessionId: string) => string = (text) => scrubSuggestionText(text)
  ) {}

  /** Feeds agent status changes so each suggestion can be tied to its run. */
  noteStatus(sessionId: string, taskId: string, status: string): void {
    if (!sessionId || !taskId) return
    const run = this.runs.get(sessionId) ?? { taskId, seq: 0, working: false, completedSeq: 0 }
    run.taskId = taskId
    const next = status as RunStatus
    if (next === 'working') {
      if (!run.working) {
        run.seq++
        run.working = true
        this.clearSession(sessionId)
      }
    } else if (next === 'idle') {
      if (run.working) run.completedSeq = run.seq
      run.working = false
    } else if (next === 'error' || next === 'waiting_approval') {
      run.working = false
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

  /** Returns true when the suggestion was accepted and emitted. */
  offer(input: OfferInput): boolean {
    const runId = this.currentRunId(input.sessionId)
    if (!runId || input.automatic) return false
    const run = this.runs.get(input.sessionId)!
    let text = (input.text ?? '').trim()
    if (!text) return false
    // Accepting inserts text only, so attachments of a repeated prompt would be lost.
    if (input.lastPrompt?.hasAttachments && normalize(input.lastPrompt.text) === normalize(text)) return false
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
      if (suggestion.taskId === taskId && suggestion.runId === this.currentRunId(suggestion.sessionId)) return suggestion
    }
    return null
  }

  /** The user sent, `/clear` ran, or the agent/harness changed. */
  clearTask(taskId: string): void {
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
    this.clearSession(sessionId)
    this.runs.delete(sessionId)
  }

  /** The adapter replaced a temporary session id with the real one. */
  renameSession(oldId: string, newId: string): void {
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
