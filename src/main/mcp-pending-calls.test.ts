import { afterEach, expect, it, vi } from 'vitest'
import { pendingMcpCalls } from './mcp-pending-calls'
import { mcpSessionRegistry } from './mcp-session-registry'
afterEach(() => mcpSessionRegistry.revokeAll())
it('counts only authenticated tool calls and releases concurrent calls independently', () => {
  const c = mcpSessionRegistry.issue({ agentId: 'synthetic', taskId: 'synthetic', scope: { taskId: 'synthetic', parentTaskId: null, artifactTaskId: null } })
  const body = JSON.stringify({ id: 1, method: 'tools/call' })
  pendingMcpCalls.begin('Bearer wrong', c.sessionId, body)
  pendingMcpCalls.begin(c.authorization, c.sessionId, '{}')
  pendingMcpCalls.begin(c.authorization, c.sessionId, JSON.stringify({ method: 'tools/list', id: 1 }))
  expect(pendingMcpCalls.has(c.sessionId)).toBe(false)
  const a = pendingMcpCalls.begin(c.authorization, c.sessionId, body)
  const b = pendingMcpCalls.begin(c.authorization, c.sessionId, body)
  a(); a(); expect(pendingMcpCalls.has(c.sessionId)).toBe(true)
  b(); expect(pendingMcpCalls.has(c.sessionId)).toBe(false)
  pendingMcpCalls.begin(c.authorization, c.sessionId, body)
  mcpSessionRegistry.revoke(c.sessionId)
  expect(pendingMcpCalls.has(c.sessionId)).toBe(false)
})

it('a second cleanup of a completed call cannot delete a newer session map', () => {
  const c = mcpSessionRegistry.issue({ agentId: 'synthetic', taskId: 'synthetic', scope: { taskId: 'synthetic', parentTaskId: null, artifactTaskId: null } })
  const body = JSON.stringify({ id: 1, method: 'tools/call' })
  const old = pendingMcpCalls.begin(c.authorization, c.sessionId, body)
  old()
  const current = pendingMcpCalls.begin(c.authorization, c.sessionId, body)
  const started = pendingMcpCalls.oldest(c.sessionId)
  old()
  expect(pendingMcpCalls.has(c.sessionId)).toBe(true)
  expect(pendingMcpCalls.oldest(c.sessionId)).toBe(started)
  current()
  expect(pendingMcpCalls.has(c.sessionId)).toBe(false)
})

it('bounds remote result delivery grace and clears it on revocation', () => {
  const c = mcpSessionRegistry.issue({ agentId: 'a', taskId: 't', scope: { taskId: 't', parentTaskId: null, artifactTaskId: null } })
  const old = Date.now()
  const clock = vi.spyOn(Date, 'now').mockReturnValue(old)
  try {
    const done = pendingMcpCalls.begin(c.authorization, c.sessionId, JSON.stringify({ id: 1, method: 'tools/call' }), true)
    done()
    expect(pendingMcpCalls.hasRemote(c.sessionId)).toBe(false)
    expect(pendingMcpCalls.hasRemoteDelivery(c.sessionId)).toBe(true)
    clock.mockReturnValue(old + 31_000)
    expect(pendingMcpCalls.hasRemoteDelivery(c.sessionId)).toBe(false)
    pendingMcpCalls.begin(c.authorization, c.sessionId, JSON.stringify({ id: 2, method: 'tools/call' }), true)()
    mcpSessionRegistry.revoke(c.sessionId)
    expect(pendingMcpCalls.hasRemoteDelivery(c.sessionId)).toBe(false)
  } finally { clock.mockRestore() }
})
