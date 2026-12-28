import { afterEach, expect, it, vi } from 'vitest'
import { mcpSessionRegistry } from '../mcp-session-registry'
import { routeMcpCommands } from './mcp-command-config'
import { registerMcpCommandTarget } from '../mcp-auth-proxy'

vi.mock('../mcp-auth-proxy', () => ({ registerMcpCommandTarget: vi.fn(() => 'http://127.0.0.1:1234/command') }))
afterEach(() => { mcpSessionRegistry.revokeAll(); vi.clearAllMocks() })

it.skipIf(process.platform === 'win32')('preserves command, args, cwd, inherited environment and server overrides without exposing them to the harness', () => {
  const credential = mcpSessionRegistry.issue({ agentId: 'synthetic', taskId: 'synthetic', scope: {
    taskId: 'synthetic', parentTaskId: null, artifactTaskId: 'synthetic'
  } })
  const servers = {
    'task-management': { type: 'http' as const, url: `http://127.0.0.1:1234/mcp?session=${credential.sessionId}`, headers: { Authorization: credential.authorization } },
    synthetic: { type: 'stdio' as const, command: 'synthetic-command', args: ['literal argument'],
      env: { PATH: '/synthetic/bin', SYNTHETIC_SECRET: 'synthetic-secret' } }
  }
  const result = routeMcpCommands(servers, { PATH: '/inherited/bin', INHERITED: 'synthetic' }, '/synthetic/workspace')!
  expect(registerMcpCommandTarget).toHaveBeenCalledWith(credential.sessionId, 'synthetic', {
    command: 'synthetic-command', args: ['literal argument'], cwd: '/synthetic/workspace',
    env: { PATH: '/synthetic/bin', INHERITED: 'synthetic', SYNTHETIC_SECRET: 'synthetic-secret' }
  }, expect.any(Object))
  expect(result.synthetic).toEqual({ type: 'http', url: 'http://127.0.0.1:1234/command', headers: { Authorization: credential.authorization } })
  expect(JSON.stringify(result)).not.toContain('synthetic-secret')
  expect(servers.synthetic.type).toBe('stdio')
})

it('keeps an explicit plain stdio fallback and removes host-only fields', () => {
  const result = routeMcpCommands({ synthetic: { type: 'stdio', command: 'synthetic', args: [],
    stdioMode: 'direct', isAllowed: () => true } }, { PATH: '/synthetic' }, '/synthetic')!
  expect(result.synthetic).toEqual({ type: 'stdio', command: 'synthetic', args: [] })
  expect(registerMcpCommandTarget).not.toHaveBeenCalled()
})
