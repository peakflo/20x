/** A replacement must name the operation that authorized it. */
export type FreshSessionReason = 'user_restart' | 'agent_changed' | 'thread_missing' | 'thread_incompatible' | 'triage_handoff'
export interface FreshSessionIntent { reason: FreshSessionReason; caller: string }

export type SessionErrorClass = 'thread_missing' | 'thread_incompatible' | 'lock' | 'auth' | 'capacity' | 'transient' | 'unknown'

/** Explicit adapter markers take precedence over words or digits in a thread ID. */
export function sessionErrorClass(error: unknown): SessionErrorClass {
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : ''
  const lock = /\b(?:active writer|thread-store conflict|locked|writer[.-]lock)\b/i.test(message)
  const auth = /\b(?:auth(?:entication|orization)?|unauthorized|forbidden|api[ ._-]?key|credentials|permission.denied|token (?:expired|invalid|not found)|401|403)\b/i.test(message)
  const adapterPrefix = /\b(?:INCOMPATIBLE_SESSION_ID|SESSION_FILE_NOT_FOUND|THREAD_NOT_FOUND)\b/.test(message)
  // Generic prose is not an adapter classification. An auth/lock failure wins.
  if (!adapterPrefix && lock) return 'lock'
  if (!adapterPrefix && auth) return 'auth'
  if (message.includes('INCOMPATIBLE_SESSION_ID')) return 'thread_incompatible'
  if (['SESSION_FILE_NOT_FOUND', 'THREAD_NOT_FOUND', 'No conversation found', 'Session no longer exists on server'].some(marker => message.includes(marker))) return 'thread_missing'
  if (lock) return 'lock'
  if (auth) return 'auth'
  if (/\b(?:capacity|overload(?:ed)?|rate.limit|429)\b/i.test(message)) return 'capacity'
  if (/\b(?:timeout|timed out|ECONN\w*|fetch failed|network|50[0234])\b/i.test(message)) return 'transient'
  return 'unknown'
}
