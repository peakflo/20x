import { afterEach, expect, it } from 'vitest'
import { claudeMcpTimeouts } from './claude-mcp-timeout'
import { mcpSessionRegistry } from '../mcp-session-registry'

afterEach(() => mcpSessionRegistry.revokeAll())
it('gives host HTTP entries the native overall tool budget with default environment', () => {
  const c = mcpSessionRegistry.issue({ agentId: 'synthetic', taskId: 'synthetic', scope: { taskId: 'synthetic', parentTaskId: null, artifactTaskId: null } })
  const task = { type: 'http' as const, url: `http://127.0.0.1:1234/mcp?session=${c.sessionId}`, headers: { Authorization: c.authorization } }
  const servers = { 'task-management': task, gateway: { ...task, url: 'http://127.0.0.1:1234/gateway' }, relay: { ...task, url: 'http://127.0.0.1:1234/relay' }, native: { type: 'stdio' as const, command: 'synthetic' }, external: { type: 'http' as const, url: 'https://example.invalid/mcp' } }
  const result = claudeMcpTimeouts(servers, {})
  for (const name of ['task-management', 'gateway', 'relay']) expect(result[name].timeout).toBe(100_000_000)
  expect(result.native).not.toHaveProperty('timeout')
  expect(result.external).not.toHaveProperty('timeout')
  expect(claudeMcpTimeouts(servers, { MCP_TOOL_TIMEOUT: '450000' }).relay.timeout).toBe(450000)
})
