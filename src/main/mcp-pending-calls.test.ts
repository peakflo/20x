import { afterEach, expect, it } from 'vitest'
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
