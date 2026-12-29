export enum SessionStatus {
  IDLE = 'idle',
  WORKING = 'working',
  ERROR = 'error',
  WAITING_APPROVAL = 'waiting_approval',
}

export enum TaskStatus {
  NotStarted = 'not_started',
  Triaging = 'triaging',
  AgentWorking = 'agent_working',
  ReadyForReview = 'ready_for_review',
  AgentLearning = 'agent_learning',
  Completed = 'completed',
  Cancelled = 'cancelled',
  Expired = 'expired',
  /**
   * The agent session for this task stopped because of a model/provider
   * error (API error, rate limit, overloaded, auth failure, context
   * overflow, quota exhausted, ...) rather than because the work is done.
   * Set automatically by AgentManager when polling observes a terminal
   * session error (see `markTaskModelError`); cleared automatically back to
   * `AgentWorking` the moment the user sends a new message or restarts the
   * agent. Deliberately NOT a closed/terminal status (see `isTaskClosed`) —
   * the task still needs attention and can resume normally.
   */
  ModelError = 'model_error'
}

/** Closed/terminal statuses — see `isTaskClosed`. Exported for SQL `IN (...)` filters. */
export const CLOSED_TASK_STATUSES = [TaskStatus.Completed, TaskStatus.Cancelled, TaskStatus.Expired] as const

export function isTaskClosed(status: string): boolean {
  return status === TaskStatus.Completed || status === TaskStatus.Cancelled || status === TaskStatus.Expired
}

/**
 * Statuses a person can choose locally. Workflo owns cancelled and expired
 * states. `ModelError` is normally set automatically (see its enum doc) but
 * is included here too so a person can manually flag/clear it, consistent
 * with the other normally-automatic statuses in this list (AgentWorking,
 * ReadyForReview, AgentLearning).
 */
export const TASK_STATUSES: { value: TaskStatus; label: string }[] = [
  { value: TaskStatus.NotStarted, label: 'Not Started' },
  { value: TaskStatus.Triaging, label: 'Triaging' },
  { value: TaskStatus.AgentWorking, label: 'Agent Working' },
  { value: TaskStatus.ReadyForReview, label: 'Ready for Review' },
  { value: TaskStatus.AgentLearning, label: 'Agent Learning' },
  { value: TaskStatus.ModelError, label: 'Model Error' },
  { value: TaskStatus.Completed, label: 'Completed' }
]

// ── Plugin Action IDs ───────────────────────────────────────

/** Action IDs used across task source plugins */
export enum PluginActionId {
  // Common actions shared across multiple plugins
  Complete = 'complete',
  AddComment = 'add_comment',
  ChangeStatus = 'change_status',
  UpdatePriority = 'update_priority',
  // GitHub Issues
  CloseIssue = 'close_issue',
  ReopenIssue = 'reopen_issue',
  // YouTrack
  OpenInYouTrack = 'open_in_youtrack',
  ChangeState = 'change_state',
  // HubSpot
  AddNote = 'add_note',
  // Peakflo
  Approve = 'approve',
  Reject = 'reject'
}

// ── Heartbeat types ─────────────────────────────────────────

export enum HeartbeatStatus {
  Ok = 'ok',
  Info = 'info',
  AttentionNeeded = 'attention_needed',
  Error = 'error'
}

export const HEARTBEAT_OK_TOKEN = 'HEARTBEAT_OK'
export const HEARTBEAT_INFO_TOKEN = 'HEARTBEAT_INFO'

export const HEARTBEAT_DEFAULTS = {
  intervalMinutes: 30,
  maxConsecutiveErrors: 3,
  checkIntervalMs: 60_000, // scheduler tick every 60s
} as const
