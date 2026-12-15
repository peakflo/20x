import { describe, it, expect } from 'vitest'
import { sessionErrorClass } from './session-lifecycle'

describe('session resume error classification', () => {
  it.each([
    ['Unauthorized: No conversation found', 'auth'],
    ['401 Unauthorized: Session no longer exists on server', 'auth'],
    ['thread-store conflict: No conversation found', 'lock'],
    ['The session is locked: No conversation found', 'lock'],
    ['Unauthorized: THREAD_NOT_FOUND: id 7f3a401b', 'thread_missing']
  ])('does not authorize replacement from generic auth or lock prose (%s)', (message, expected) => {
    expect(sessionErrorClass(message)).toBe(expected)
  })

  it.each(['401', '403', '429', '503', 'author'])('does not classify ID fragments as errors: %s', fragment => {
    const id = `01a27${fragment}b-7f3a-${fragment}ed`
    expect(sessionErrorClass(`THREAD_NOT_FOUND: no rollout found for thread id ${id}`)).toBe('thread_missing')
    expect(sessionErrorClass(`RPC failed: THREAD_NOT_FOUND: ${id}`)).toBe('thread_missing')
    expect(sessionErrorClass(`RPC failed: No conversation found with session ID: ${id}`)).toBe('thread_missing')
    expect(sessionErrorClass(`wrapped INCOMPATIBLE_SESSION_ID: ${id}`)).toBe('thread_incompatible')
    expect(sessionErrorClass(`Cannot resume session ${id}`)).toBe('unknown')
  })

  it.each([
    ['THREAD_NOT_FOUND: thread not found', 'thread_missing'],
    ['No conversation found for ID', 'thread_missing'],
    ['SESSION_FILE_NOT_FOUND: deleted', 'thread_missing'],
    ['INCOMPATIBLE_SESSION_ID: different harness', 'thread_incompatible'],
    ['already has an active writer', 'lock'],
    ['thread-store conflict', 'lock'],
    ['INCOMPATIBLE_SESSION_ID: authentication failed', 'thread_incompatible'],
    ['INCOMPATIBLE_SESSION_ID: server timeout', 'thread_incompatible'],
    ['INCOMPATIBLE_SESSION_ID: at capacity', 'thread_incompatible'],
    ['credentials not found', 'auth'],
    ['Cannot resume OpenCode session (HTTP 403)', 'auth'],
    ['Cannot resume OpenCode session (HTTP 503)', 'transient'],
    ['Session not found: local-runtime-only', 'unknown'],
    ['INCOMPATIBLE_SESSION_ID: session token not found', 'thread_incompatible'],
  ])('classifies %s as %s', (message, expected) => {
    expect(sessionErrorClass(new Error(message))).toBe(expected)
  })
})
