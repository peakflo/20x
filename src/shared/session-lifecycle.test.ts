import { describe, it, expect } from 'vitest'
import { sessionErrorClass } from './session-lifecycle'

describe('session resume error classification', () => {
  it.each([
    ['THREAD_NOT_FOUND: thread not found', 'thread_missing'],
    ['No conversation found for ID', 'thread_missing'],
    ['SESSION_FILE_NOT_FOUND: deleted', 'thread_missing'],
    ['INCOMPATIBLE_SESSION_ID: different harness', 'thread_incompatible'],
    ['already has an active writer', 'lock'],
    ['thread-store conflict', 'lock'],
    ['INCOMPATIBLE_SESSION_ID: authentication failed', 'auth'],
    ['INCOMPATIBLE_SESSION_ID: server timeout', 'transient'],
    ['INCOMPATIBLE_SESSION_ID: at capacity', 'capacity'],
    ['credentials not found', 'auth'],
    ['Cannot resume OpenCode session (HTTP 403)', 'auth'],
    ['Cannot resume OpenCode session (HTTP 503)', 'transient'],
    ['Session not found: local-runtime-only', 'unknown'],
    ['INCOMPATIBLE_SESSION_ID: session token not found', 'auth'],
  ])('classifies %s as %s', (message, expected) => {
    expect(sessionErrorClass(new Error(message))).toBe(expected)
  })
})
