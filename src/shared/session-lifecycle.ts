/** A replacement must name the operation that authorized it. */
export type FreshSessionReason = 'user_restart' | 'agent_changed' | 'thread_missing' | 'thread_incompatible' | 'triage_handoff'
export interface FreshSessionIntent { reason: FreshSessionReason; caller: string }

export type SessionErrorClass = 'thread_missing' | 'thread_incompatible' | 'lock' | 'auth' | 'capacity' | 'transient' | 'unknown'

/** Only adapter-specific missing/incompatible signals authorize replacement. */
export function sessionErrorClass(error: unknown): SessionErrorClass {
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : ''
  if (/active writer|thread-store conflict|locked|writer.lock/i.test(message)) return 'lock'
  if (/auth|unauthorized|forbidden|api.?key|credentials|permission.denied|token (?:expired|invalid|not found)|401|403/i.test(message)) return 'auth'
  if (/capacity|overload|rate.limit|429/i.test(message)) return 'capacity'
  if (/timeout|timed out|ECONN|fetch failed|network|50[0234]/i.test(message)) return 'transient'
  if (message.startsWith('INCOMPATIBLE_SESSION_ID')) return 'thread_incompatible'
  if (/^(SESSION_FILE_NOT_FOUND|THREAD_NOT_FOUND|No conversation found|Session no longer exists on server)/.test(message)) return 'thread_missing'
  return 'unknown'
}
