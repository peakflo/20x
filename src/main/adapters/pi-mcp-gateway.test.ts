vi.mock('../mcp-worker-runtime', () => ({ mcpWorkerRuntime: () => ({ execPath: process.execPath, env: { ELECTRON_RUN_AS_NODE: '1' } }), unpackedMcpWorkerPath: (path: string) => path }))
import { afterEach, expect, it, vi } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { mcpSessionRegistry } from '../mcp-session-registry'
import * as gateway from '../mcp-auth-proxy'
import { PiAdapter } from './pi-adapter'
import type { SessionConfig } from './coding-agent-adapter'

const home = vi.hoisted(() => ({ path: '' }))
vi.mock('os', async original => ({ ...await original<typeof import('os')>(), homedir: () => home.path }))
afterEach(() => { if (home.path) rmSync(home.path, { recursive: true, force: true }); mcpSessionRegistry.revokeAll(); vi.restoreAllMocks() })
it.skipIf(process.platform === 'win32')('writes named gateway entries with the Pi tool mode and a private config file', () => {
  home.path = mkdtempSync(join(tmpdir(), '20x-pi-mcp-test-'))
  const credential = mcpSessionRegistry.issue({ agentId: 'synthetic', taskId: 'synthetic', scope: {
    taskId: 'synthetic', parentTaskId: null, artifactTaskId: 'synthetic'
  } })
  vi.spyOn(gateway, 'registerMcpCommandTarget').mockReturnValue('http://127.0.0.1:1234/command')
  const adapter = new PiAdapter({ getSetting: () => undefined }) as unknown as {
    buildMcpConfig(config: SessionConfig, env: NodeJS.ProcessEnv): string
  }
  const file = adapter.buildMcpConfig({ agentId: 'synthetic', taskId: 'synthetic', workspaceDir: home.path,
    mcpServers: {
      'task-management': { type: 'http', url: `http://127.0.0.1:1234/mcp?session=${credential.sessionId}`, headers: { Authorization: credential.authorization } },
      synthetic: { type: 'stdio', command: 'synthetic-command', args: [] },
      expansion: { type: 'stdio', command: 'node', args: ['${HOME}/server.js'] }
    }
  }, { PATH: '/synthetic/bin' })
  expect(file.startsWith(home.path)).toBe(true)
  const document = JSON.parse(readFileSync(file, 'utf8'))
  expect(document.settings.directTools).toBe(false)
  expect(document.mcpServers.synthetic).toMatchObject({ url: 'http://127.0.0.1:1234/command', headers: { Authorization: credential.authorization } })
  expect(Object.keys(document.mcpServers)).toHaveLength(3)
  expect(statSync(file).mode & 0o777).toBe(0o600)
  expect(readFileSync(file, 'utf8')).not.toContain('synthetic-command')
  expect(document.mcpServers.expansion).toMatchObject({ command: 'node', args: ['${HOME}/server.js'] })
})
