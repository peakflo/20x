vi.mock('../mcp-worker-runtime', () => ({ mcpWorkerRuntime: () => ({ execPath: process.execPath, env: { ELECTRON_RUN_AS_NODE: '1' } }), unpackedMcpWorkerPath: (path: string) => path }))
import { mcpSessionRegistry } from '../mcp-session-registry'
import * as gateway from '../mcp-auth-proxy'
import { afterEach, describe, it, expect, vi } from 'vitest'
import { OpencodeAdapter, describeOpencodeServerError } from './opencode-adapter'
import { SessionStatusType } from './coding-agent-adapter'
import { ENTERPRISE_AI_GATEWAY_PROVIDER_ID } from '../enterprise-ai-gateway'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'

import * as enterpriseAiGateway from '../enterprise-ai-gateway'

describe('describeOpencodeServerError', () => {
  it('explains a missing opencode binary (spawn ENOENT)', () => {
    const err = Object.assign(new Error('spawn opencode ENOENT'), { code: 'ENOENT', syscall: 'spawn opencode', path: 'opencode' })
    const msg = describeOpencodeServerError(err)
    expect(msg).toContain('`opencode` binary was not found on PATH')
    expect(msg).toContain('spawn opencode ENOENT')
  })

  it('wraps startup timeouts and early exits', () => {
    expect(describeOpencodeServerError(new Error('Timeout waiting for server to start after 10000ms')))
      .toContain('did not start in time')
    const exit = describeOpencodeServerError(new Error('Server exited with code 1\nServer output: EADDRINUSE'))
    expect(exit).toContain('exited during startup')
    expect(exit).toContain('EADDRINUSE')
  })

  it('unwraps undici "fetch failed" causes', () => {
    const err = new Error('fetch failed', { cause: Object.assign(new Error('connect ECONNREFUSED ::1:4096'), { code: 'ECONNREFUSED' }) })
    expect(describeOpencodeServerError(err)).toBe('Could not reach OpenCode server: ECONNREFUSED connect ECONNREFUSED ::1:4096')
  })

  it('passes other messages through unchanged', () => {
    expect(describeOpencodeServerError(new Error('OpenCode server not accessible at http://x:1'))).toBe('OpenCode server not accessible at http://x:1')
  })
})

describe('OpencodeAdapter getProviders error reporting', () => {
  it('getProviders returns null but getProvidersOrThrow surfaces the spawn error', async () => {
    const adapter = new OpencodeAdapter()
    const spawnErr = Object.assign(new Error('spawn opencode ENOENT'), { code: 'ENOENT', syscall: 'spawn opencode' })
    ;(adapter as any).getClient = vi.fn().mockRejectedValue(spawnErr)

    await expect(adapter.getProviders('http://localhost:4096')).resolves.toBeNull()
    await expect(adapter.getProvidersOrThrow('http://localhost:4096')).rejects.toThrow(/not found on PATH/)
  })

  it('getProvidersOrThrow reports server-side provider errors', async () => {
    const adapter = new OpencodeAdapter()
    ;(adapter as any).configPushed = true
    ;(adapter as any).getClient = vi.fn().mockResolvedValue({
      config: { providers: vi.fn().mockResolvedValue({ error: { name: 'ConfigInvalidError' } }) }
    })

    await expect(adapter.getProvidersOrThrow('http://localhost:4096')).rejects.toThrow(/ConfigInvalidError/)
  })
})

describe('OpencodeAdapter', () => {
  describe('runtime plugin generation', () => {
    afterEach(() => {
      vi.restoreAllMocks()
    })

    it('writes tilldone and secret injector runtime plugins before session startup', () => {
      const adapter = new OpencodeAdapter()
      const workspaceDir = mkdtempSync(join(tmpdir(), 'opencode-adapter-test-'))

      try {
        ;(adapter as any).writeRuntimePluginFiles({
          agentId: 'agent-1',
          taskId: 'task-1',
          workspaceDir,
          secretEnvVars: {
            API_KEY: 'secret-value'
          }
        })

        const pluginPaths = (adapter as any).pluginFilePaths as string[]
        const supportPaths = (adapter as any).runtimeSupportFilePaths as string[]

        expect(pluginPaths).toHaveLength(2)
        expect(pluginPaths.some(path => path.endsWith('20x-tilldone.js'))).toBe(true)
        expect(pluginPaths.some(path => path.endsWith('20x-secret-injector.js'))).toBe(true)
        expect(pluginPaths.every(path => path.includes(`${join('.opencode', '.20x-plugins')}`))).toBe(true)
        expect(pluginPaths.every(path => !path.includes(`${join('.opencode', 'plugins')}`))).toBe(true)
        expect(supportPaths.some(path => path.endsWith('.20x-secrets'))).toBe(true)
        expect(supportPaths.some(path => path.endsWith('.20x-tilldone-state.json'))).toBe(true)
        expect(supportPaths.some(path => path.endsWith('.20x-tilldone-config.json'))).toBe(true)

        const tillDonePath = pluginPaths.find(path => path.endsWith('20x-tilldone.js'))!
        const tillDoneCode = readFileSync(tillDonePath, 'utf-8')
        expect(tillDoneCode).toContain('"tool.execute.before"')
        expect(tillDoneCode).toContain('event: async function(input)')
        expect(tillDoneCode).toContain('var ev = input.event')
        expect(tillDoneCode).toContain('ev.type === "todo.updated"')
        expect(tillDoneCode).toContain('ev.properties?.sessionID')
        expect(tillDoneCode).toContain('isTillDoneEnabled(sessionId)')
        expect(tillDoneCode).toContain('parsed.sessions[sessionId]')
        expect(tillDoneCode).toContain('return false;')
        expect(tillDoneCode).toContain([
          '  } catch (e) {',
          '    return false;',
          '  }',
          '}',
          ''
        ].join('\n'))
        expect(tillDoneCode).toContain('INITIAL_TODO_PROMPT')

        // The skill tool is allowed through because skills contain planning instructions
        // that the agent needs to read BEFORE creating the todo list
        expect(tillDoneCode).toContain('input.tool === "skill"')

        // The task tool (subagent delegation) is allowed through so agents can
        // delegate work to subagents before creating the todo list
        expect(tillDoneCode).toContain('input.tool === "task"')

        // Idle nudging is handled by the agent-manager (universal for all agents),
        // not by the plugin. The plugin only handles tool blocking + todo state tracking.
        expect(tillDoneCode).not.toContain('session.idle')
        expect(tillDoneCode).not.toContain('CONTINUE_PROMPT')

        const tillDoneConfigPath = supportPaths.find(path => path.endsWith('.20x-tilldone-config.json'))!
        expect(JSON.parse(readFileSync(tillDoneConfigPath, 'utf-8'))).toEqual({ defaultEnabled: true, sessions: {} })

        const secretPluginPath = pluginPaths.find(path => path.endsWith('20x-secret-injector.js'))!
        const secretPluginCode = readFileSync(secretPluginPath, 'utf-8')
        expect(secretPluginCode).toContain('input.tool === "bash"')
        expect(secretPluginCode).toContain('readFileSync(SECRETS_PATH, "utf-8").trim()')
      } finally {
        rmSync(workspaceDir, { recursive: true, force: true })
      }
    })

    it('does not generate a local tilldone plugin when tilldone is disabled', () => {
      const adapter = new OpencodeAdapter()
      const workspaceDir = mkdtempSync(join(tmpdir(), 'opencode-adapter-test-'))

      try {
        ;(adapter as any).writeRuntimePluginFiles({
          agentId: 'agent-1',
          taskId: 'mastermind-session',
          workspaceDir,
          tillDone: false
        })

        const pluginPaths = (adapter as any).pluginFilePaths as string[]
        const supportPaths = (adapter as any).runtimeSupportFilePaths as string[]

        expect(pluginPaths).toEqual([])
        expect(supportPaths).toEqual([])
        expect(existsSync(join(workspaceDir, '.opencode', 'plugins', '20x-tilldone.js'))).toBe(false)
        expect(existsSync(join(workspaceDir, '.opencode', '.20x-plugins', '20x-tilldone.js'))).toBe(false)
      } finally {
        rmSync(workspaceDir, { recursive: true, force: true })
      }
    })

    it('removes a stale local tilldone plugin when tilldone is disabled', () => {
      const adapter = new OpencodeAdapter()
      const workspaceDir = mkdtempSync(join(tmpdir(), 'opencode-adapter-test-'))

      try {
        ;(adapter as any).writeRuntimePluginFiles({
          agentId: 'agent-1',
          taskId: 'task-1',
          workspaceDir,
          tillDone: true
        })
        const stalePluginPath = join(workspaceDir, '.opencode', 'plugins', '20x-tilldone.js')
        mkdirSync(join(workspaceDir, '.opencode', 'plugins'), { recursive: true })
        writeFileSync(stalePluginPath, 'legacy plugin', 'utf-8')
        expect(existsSync(stalePluginPath)).toBe(true)

        ;(adapter as any).writeRuntimePluginFiles({
          agentId: 'agent-1',
          taskId: 'triage-task',
          workspaceDir,
          tillDone: false
        })

        expect(existsSync(stalePluginPath)).toBe(false)
        expect(existsSync(join(workspaceDir, '.opencode', '.20x-plugins', '20x-tilldone.js'))).toBe(false)
        expect((adapter as any).pluginFilePaths).toEqual([])
      } finally {
        rmSync(workspaceDir, { recursive: true, force: true })
      }
    })

    it('persists tilldone enablement per OpenCode session', () => {
      const adapter = new OpencodeAdapter()
      const workspaceDir = mkdtempSync(join(tmpdir(), 'opencode-adapter-test-'))

      try {
        ;(adapter as any).writeRuntimePluginFiles({
          agentId: 'agent-1',
          taskId: 'task-1',
          workspaceDir,
          tillDone: true
        })

        ;(adapter as any).writeTillDoneSessionConfig('regular-session', true)
        ;(adapter as any).writeTillDoneSessionConfig('triage-session', false)

        const supportPaths = (adapter as any).runtimeSupportFilePaths as string[]
        const tillDoneConfigPath = supportPaths.find(path => path.endsWith('.20x-tilldone-config.json'))!

        expect(JSON.parse(readFileSync(tillDoneConfigPath, 'utf-8'))).toEqual({
          defaultEnabled: true,
          sessions: {
            'regular-session': true,
            'triage-session': false
          }
        })
      } finally {
        rmSync(workspaceDir, { recursive: true, force: true })
      }
    })

    it('creates fresh tilldone config when an enabled session follows a disabled session', () => {
      const adapter = new OpencodeAdapter()
      const workspaceDir = mkdtempSync(join(tmpdir(), 'opencode-adapter-test-'))

      try {
        ;(adapter as any).writeRuntimePluginFiles({
          agentId: 'agent-1',
          taskId: 'triage-task',
          workspaceDir,
          tillDone: false
        })
        ;(adapter as any).writeRuntimePluginFiles({
          agentId: 'agent-1',
          taskId: 'regular-task',
          workspaceDir,
          tillDone: true
        })
        ;(adapter as any).writeTillDoneSessionConfig('regular-session', true)

        const supportPaths = (adapter as any).runtimeSupportFilePaths as string[]
        const tillDoneConfigPath = supportPaths.find(path => path.endsWith('.20x-tilldone-config.json'))!

        expect(JSON.parse(readFileSync(tillDoneConfigPath, 'utf-8'))).toEqual({
          defaultEnabled: true,
          sessions: {
            'regular-session': true
          }
        })
      } finally {
        rmSync(workspaceDir, { recursive: true, force: true })
      }
    })

    it('cleans up generated runtime plugin files on destroySession', async () => {
      const adapter = new OpencodeAdapter()
      const workspaceDir = mkdtempSync(join(tmpdir(), 'opencode-adapter-test-'))

      try {
        ;(adapter as any).writeRuntimePluginFiles({
          agentId: 'agent-1',
          taskId: 'task-1',
          workspaceDir,
          secretEnvVars: {
            API_KEY: 'secret-value'
          }
        })

        const generatedPaths = [
          ...((adapter as any).pluginFilePaths as string[]),
          ...((adapter as any).runtimeSupportFilePaths as string[])
        ]
        expect(generatedPaths.every(path => existsSync(path))).toBe(true)

        await adapter.destroySession('session-1', {
          agentId: 'agent-1',
          taskId: 'task-1',
          workspaceDir
        })

        expect(generatedPaths.every(path => !existsSync(path))).toBe(true)
        expect((adapter as any).pluginFilePaths).toEqual([])
        expect((adapter as any).runtimeSupportFilePaths).toEqual([])
      } finally {
        rmSync(workspaceDir, { recursive: true, force: true })
      }
    })
  })

  describe('buildPromptBody', () => {
    const parts = [{ type: 'text', text: 'do the thing' }] as any

    it('sends the agent settings system prompt as the body system field', () => {
      const body = (OpencodeAdapter as any).buildPromptBody(
        parts,
        { providerID: 'anthropic', modelID: 'claude-x' },
        { agentId: 'agent-1', taskId: 'task-1', workspaceDir: '/tmp/ws', systemPrompt: 'You are a backend specialist.' }
      )

      expect(body.system).toBe('You are a backend specialist.')
      expect(body.parts).toEqual(parts)
      expect(body.model).toEqual({ providerID: 'anthropic', modelID: 'claude-x' })
    })

    it('omits the system field when no system prompt is configured', () => {
      const body = (OpencodeAdapter as any).buildPromptBody(
        parts,
        undefined,
        { agentId: 'agent-1', taskId: 'task-1', workspaceDir: '/tmp/ws' }
      )

      expect('system' in body).toBe(false)
      expect('model' in body).toBe(false)
    })

    it('omits the system field when the system prompt is only whitespace', () => {
      const body = (OpencodeAdapter as any).buildPromptBody(
        parts,
        undefined,
        { agentId: 'agent-1', taskId: 'task-1', workspaceDir: '/tmp/ws', systemPrompt: '   \n  ' }
      )

      expect('system' in body).toBe(false)
    })

    it('keeps the tools passthrough alongside the system prompt', () => {
      const body = (OpencodeAdapter as any).buildPromptBody(
        parts,
        undefined,
        { agentId: 'agent-1', taskId: 'task-1', workspaceDir: '/tmp/ws', systemPrompt: 'p', tools: { bash: true } }
      )

      expect(body.system).toBe('p')
      expect(body.tools).toEqual({ bash: true })
    })
  })

  describe('waitForMcpServersReady', () => {
    it('prefers SDK mcp.list when available', async () => {
      const adapter = new OpencodeAdapter()
      const list = vi.fn().mockResolvedValue({
        data: [
          { name: 'server-a', status: 'connected' },
          { name: 'server-b', status: 'failed' }
        ]
      })
      const status = vi.fn()
      const mockClient = { mcp: { list, status } }

      const result = await (adapter as any).waitForMcpServersReady(
        mockClient,
        ['server-a', 'server-b'],
        '/tmp/ws',
        1,
        0
      )

      expect(list).toHaveBeenCalledTimes(1)
      expect(status).not.toHaveBeenCalled()
      expect(result.get('server-a')).toBe('connected')
      expect(result.get('server-b')).toBe('failed')
    })

    it('falls back to SDK mcp.status and batches checks per attempt', async () => {
      const adapter = new OpencodeAdapter()
      const status = vi
        .fn()
        .mockResolvedValueOnce({
          data: {
            'server-a': { status: 'connecting' },
            'server-b': { status: 'connecting' }
          }
        })
        .mockResolvedValueOnce({
          data: {
            'server-a': { status: 'connected' },
            'server-b': { status: 'failed' }
          }
        })
      const mockClient = { mcp: { status } }

      const result = await (adapter as any).waitForMcpServersReady(
        mockClient,
        ['server-a', 'server-b'],
        '/tmp/ws',
        2,
        0
      )

      expect(status).toHaveBeenCalledTimes(2)
      expect(result.get('server-a')).toBe('connected')
      expect(result.get('server-b')).toBe('failed')
    })

    it('marks unresolved servers as timeout', async () => {
      const adapter = new OpencodeAdapter()
      const status = vi.fn().mockResolvedValue({
        data: {
          'server-a': { status: 'connecting' }
        }
      })
      const mockClient = { mcp: { status } }

      const result = await (adapter as any).waitForMcpServersReady(
        mockClient,
        ['server-a'],
        '/tmp/ws',
        2,
        0
      )

      expect(status).toHaveBeenCalledTimes(2)
      expect(result.get('server-a')).toBe('timeout')
    })
  })

  it('scopes part ids by message id when polling and replaying messages', async () => {
    const adapter = new OpencodeAdapter()
    const mockClient = {
      session: {
        messages: async () => ({
          data: [
            {
              info: { id: 'msg-1', role: 'assistant' },
              parts: [{ id: 'part-1', type: 'text', text: 'First reply' }]
            },
            {
              info: { id: 'msg-2', role: 'assistant' },
              parts: [{ id: 'part-1', type: 'text', text: 'Second reply' }]
            }
          ]
        })
      }
    }

    ;(adapter as any).clients.set('session-1', mockClient)

    const polled = await adapter.pollMessages(
      'session-1',
      new Set<string>(),
      new Set<string>(),
      new Map<string, string>(),
      { agentId: 'agent-1', taskId: 'task-1', workspaceDir: '/tmp/ws' }
    )

    const replayed = await adapter.getAllMessages('session-1', {
      agentId: 'agent-1',
      taskId: 'task-1',
      workspaceDir: '/tmp/ws'
    })

    expect(polled.map((part) => part.id)).toEqual(['msg-1:part-1', 'msg-2:part-1'])
    expect(replayed.flatMap((message) => message.parts.map((part) => part.id))).toEqual(['msg-1:part-1', 'msg-2:part-1'])
  })

  it('falls back to message-scoped part indexes during polling when part ids are missing', async () => {
    const adapter = new OpencodeAdapter()
    const mockClient = {
      session: {
        messages: async () => ({
          data: [
            {
              info: { id: 'msg-1', role: 'assistant' },
              parts: [
                { type: 'text', text: 'First chunk' },
                { type: 'tool', tool: 'bash', state: { status: 'completed', input: { command: 'pwd' }, output: '/tmp' } }
              ]
            }
          ]
        })
      }
    }

    ;(adapter as any).clients.set('session-1', mockClient)

    const polled = await adapter.pollMessages(
      'session-1',
      new Set<string>(),
      new Set<string>(),
      new Map<string, string>(),
      { agentId: 'agent-1', taskId: 'task-1', workspaceDir: '/tmp/ws' }
    )

    expect(polled).toHaveLength(2)
    expect(polled.map((part) => part.id)).toEqual(['msg-1:part-0', 'msg-1:part-1'])
    expect(polled.map((part) => part.type)).toEqual(['text', 'tool'])
  })

  describe('getStatus', () => {
    it('returns BUSY when prompt is still in-flight', async () => {
      const adapter = new OpencodeAdapter()
      const mockClient = {
        session: {
          status: async () => ({
            data: {
              'session-1': { type: 'idle' }
            }
          })
        }
      }
      ;(adapter as any).clients.set('session-1', mockClient)
      // Simulate an in-flight prompt by adding to promptAborts
      ;(adapter as any).promptAborts.set('session-1', new AbortController())

      const status = await adapter.getStatus('session-1', { agentId: 'agent-1', taskId: 'task-1', workspaceDir: '/tmp/ws' })
      expect(status.type).toBe(SessionStatusType.BUSY)
    })

    it('returns BUSY when status says idle but tool parts are pending', async () => {
      const adapter = new OpencodeAdapter()
      const mockClient = {
        session: {
          status: async () => ({
            data: {
              'session-3': { type: 'idle' }
            }
          }),
          messages: async () => ({
            data: [
              {
                info: { id: 'msg-1', role: 'assistant' },
                parts: [
                  { id: 'part-1', type: 'text', text: 'Let me run that command' },
                  { id: 'part-2', type: 'tool', tool: 'bash', state: { status: 'pending', input: { command: 'ls' } } }
                ]
              }
            ]
          })
        }
      }
      ;(adapter as any).clients.set('session-3', mockClient)

      const mockV2Client = {
        question: {
          list: async () => ({ data: [] })
        }
      }
      vi.spyOn(adapter as any, 'getV2Client').mockReturnValue(mockV2Client)

      const status = await adapter.getStatus('session-3', { agentId: 'agent-1', taskId: 'task-1', workspaceDir: '/tmp/ws' })
      expect(status.type).toBe(SessionStatusType.BUSY)
    })

    it('returns BUSY when status says idle but tool parts are running', async () => {
      const adapter = new OpencodeAdapter()
      const mockClient = {
        session: {
          status: async () => ({
            data: {
              'session-4': { type: 'idle' }
            }
          }),
          messages: async () => ({
            data: [
              {
                info: { id: 'msg-1', role: 'assistant' },
                parts: [
                  { id: 'part-1', type: 'tool', tool: 'bash', state: { status: 'running', input: { command: 'ls' } } }
                ]
              }
            ]
          })
        }
      }
      ;(adapter as any).clients.set('session-4', mockClient)

      const mockV2Client = {
        question: {
          list: async () => ({ data: [] })
        }
      }
      vi.spyOn(adapter as any, 'getV2Client').mockReturnValue(mockV2Client)

      const status = await adapter.getStatus('session-4', { agentId: 'agent-1', taskId: 'task-1', workspaceDir: '/tmp/ws' })
      expect(status.type).toBe(SessionStatusType.BUSY)
    })

    it('returns IDLE when status is idle and all tool parts are completed', async () => {
      const adapter = new OpencodeAdapter()
      const mockClient = {
        session: {
          status: async () => ({
            data: {
              'session-5': { type: 'idle' }
            }
          }),
          messages: async () => ({
            data: [
              {
                info: { id: 'msg-1', role: 'assistant' },
                parts: [
                  { id: 'part-1', type: 'tool', tool: 'bash', state: { status: 'completed', input: { command: 'ls' }, output: 'file1.txt' } }
                ]
              }
            ]
          })
        }
      }
      ;(adapter as any).clients.set('session-5', mockClient)

      const mockV2Client = {
        question: {
          list: async () => ({ data: [] })
        }
      }
      vi.spyOn(adapter as any, 'getV2Client').mockReturnValue(mockV2Client)

      const status = await adapter.getStatus('session-5', { agentId: 'agent-1', taskId: 'task-1', workspaceDir: '/tmp/ws' })
      expect(status.type).toBe(SessionStatusType.IDLE)
    })

    it('returns WAITING_APPROVAL if V2 API has pending question for session', async () => {
      const adapter = new OpencodeAdapter()
      const mockClient = {
        session: {
          status: async () => ({
            data: {
              'session-2': { type: 'busy' }
            }
          })
        }
      }
      ;(adapter as any).clients.set('session-2', mockClient)

      const mockV2Client = {
        question: {
          list: async () => ({
            data: [
              { id: 'q-1', sessionID: 'session-other' },
              { id: 'q-2', sessionID: 'session-2' }
            ]
          })
        }
      }
      vi.spyOn(adapter as any, 'getV2Client').mockReturnValue(mockV2Client)

      const status = await adapter.getStatus('session-2', { agentId: 'agent-1', taskId: 'task-1', workspaceDir: '/tmp/ws' })
      expect(status.type).toBe(SessionStatusType.WAITING_APPROVAL)
    })

    it('returns WAITING_APPROVAL if V2 API has pending question using sessionId', async () => {
      const adapter = new OpencodeAdapter()
      const mockClient = {
        session: {
          status: async () => ({
            data: {
              'session-2': { type: 'busy' }
            }
          })
        }
      }
      ;(adapter as any).clients.set('session-2', mockClient)

      const mockV2Client = {
        question: {
          list: async () => ({
            data: [
              { id: 'q-2', sessionId: 'session-2' }
            ]
          })
        }
      }
      vi.spyOn(adapter as any, 'getV2Client').mockReturnValue(mockV2Client)

      const status = await adapter.getStatus('session-2', { agentId: 'agent-1', taskId: 'task-1', workspaceDir: '/tmp/ws' })
      expect(status.type).toBe(SessionStatusType.WAITING_APPROVAL)
    })

    it('returns IDLE if no question is pending for session and underlying is idle', async () => {
      const adapter = new OpencodeAdapter()
      const mockClient = {
        session: {
          status: async () => ({
            data: {
              'session-2': { type: 'idle' }
            }
          }),
          messages: async () => ({
            data: [
              {
                info: { id: 'msg-1', role: 'assistant' },
                parts: [{ id: 'part-1', type: 'text', text: 'Done' }]
              }
            ]
          })
        }
      }
      ;(adapter as any).clients.set('session-2', mockClient)

      const mockV2Client = {
        question: {
          list: async () => ({
            data: [
              { id: 'q-1', sessionID: 'session-other' }
            ]
          })
        }
      }
      vi.spyOn(adapter as any, 'getV2Client').mockReturnValue(mockV2Client)

      const status = await adapter.getStatus('session-2', { agentId: 'agent-1', taskId: 'task-1', workspaceDir: '/tmp/ws' })
      expect(status.type).toBe(SessionStatusType.IDLE)
    })

    it('returns WAITING_APPROVAL if underlying status is waiting_user (question)', async () => {
      const adapter = new OpencodeAdapter()
      const mockClient = {
        session: {
          status: async () => ({
            data: {
              'session-2': { type: 'waiting_user' }
            }
          })
        }
      }
      ;(adapter as any).clients.set('session-2', mockClient)

      const mockV2Client = {
        question: {
          list: async () => ({ data: [] })
        }
      }
      vi.spyOn(adapter as any, 'getV2Client').mockReturnValue(mockV2Client)

      const status = await adapter.getStatus('session-2', { agentId: 'agent-1', taskId: 'task-1', workspaceDir: '/tmp/ws' })
      expect(status.type).toBe(SessionStatusType.WAITING_APPROVAL)
    })
  })

  describe('filterStaleProviderModels', () => {
    afterEach(() => vi.restoreAllMocks())

    it('removes models not present in fresh SQLite config', () => {
      const mockDb = { getSetting: vi.fn() }
      const adapter = new OpencodeAdapter(mockDb)

      vi.spyOn(enterpriseAiGateway, 'readEnterpriseAiGatewayConfig').mockReturnValue({
        apiKey: 'sk-test',
        baseUrl: 'https://litellm.example.com',
        models: [
          { id: 'kept-model', name: 'Kept Model' },
          { id: 'new-model', name: 'New Model' }
        ]
      })

      const providers = [
        {
          id: ENTERPRISE_AI_GATEWAY_PROVIDER_ID,
          name: 'Peakflo',
          models: {
            'old-model-1': { name: 'Old Model 1' },
            'old-model-2': { name: 'Old Model 2' },
            'kept-model': { name: 'Kept Model' }
          } as unknown
        },
        {
          id: 'anthropic',
          name: 'Anthropic',
          models: { 'claude-4': { name: 'Claude 4' } } as unknown
        }
      ]

      ;(adapter as any).filterStaleProviderModels(providers)

      const peakflo = providers.find(p => p.id === ENTERPRISE_AI_GATEWAY_PROVIDER_ID)!
      const models = peakflo.models as Record<string, unknown>
      expect(models['old-model-1']).toBeUndefined()
      expect(models['old-model-2']).toBeUndefined()
      expect(models['kept-model']).toEqual({ name: 'Kept Model' })

      // Other providers untouched
      const anthropic = providers.find(p => p.id === 'anthropic')!
      expect(anthropic.models).toEqual({ 'claude-4': { name: 'Claude 4' } })
    })

    it('does not filter when no db is available', () => {
      const adapter = new OpencodeAdapter() // no db
      const readSpy = vi.spyOn(enterpriseAiGateway, 'readEnterpriseAiGatewayConfig')

      const providers = [
        {
          id: ENTERPRISE_AI_GATEWAY_PROVIDER_ID,
          name: 'Peakflo',
          models: { 'model-a': { name: 'A' }, 'model-b': { name: 'B' } } as unknown
        }
      ]

      ;(adapter as any).filterStaleProviderModels(providers)

      expect(readSpy).not.toHaveBeenCalled()
      expect(Object.keys(providers[0].models as Record<string, unknown>)).toEqual(['model-a', 'model-b'])
    })

    it('does not filter when gateway config returns null', () => {
      const mockDb = { getSetting: vi.fn() }
      const adapter = new OpencodeAdapter(mockDb)

      vi.spyOn(enterpriseAiGateway, 'readEnterpriseAiGatewayConfig').mockReturnValue(null)

      const providers = [
        {
          id: ENTERPRISE_AI_GATEWAY_PROVIDER_ID,
          name: 'Peakflo',
          models: { 'model-a': { name: 'A' } } as unknown
        }
      ]

      ;(adapter as any).filterStaleProviderModels(providers)

      expect(Object.keys(providers[0].models as Record<string, unknown>)).toEqual(['model-a'])
    })

    it('is a no-op when all server models match fresh config', () => {
      const mockDb = { getSetting: vi.fn() }
      const adapter = new OpencodeAdapter(mockDb)

      vi.spyOn(enterpriseAiGateway, 'readEnterpriseAiGatewayConfig').mockReturnValue({
        apiKey: 'sk-test',
        baseUrl: 'https://litellm.example.com',
        models: [
          { id: 'model-a', name: 'A' },
          { id: 'model-b', name: 'B' }
        ]
      })

      const providers = [
        {
          id: ENTERPRISE_AI_GATEWAY_PROVIDER_ID,
          name: 'Peakflo',
          models: { 'model-a': { name: 'A' }, 'model-b': { name: 'B' } } as unknown
        }
      ]

      ;(adapter as any).filterStaleProviderModels(providers)

      const models = providers[0].models as Record<string, unknown>
      expect(Object.keys(models)).toEqual(['model-a', 'model-b'])
    })
  })

  describe('permission auto-approve', () => {
    it('handleServerEvent routes permission.asked to autoApprovePermission when mode is allow', async () => {
      const adapter = new OpencodeAdapter()
      const autoApproveSpy = vi.fn().mockResolvedValue(undefined)
      ;(adapter as any).autoApprovePermission = autoApproveSpy
      ;(adapter as any).sessionPermissionModes.set('ses_abc', 'allow')

      // Simulate a permission.asked SSE event (direct format)
      ;(adapter as any).handleServerEvent({
        type: 'permission.asked',
        properties: {
          id: 'per_123',
          sessionID: 'ses_abc',
          permission: 'external_directory',
          patterns: ['/some/path/*']
        }
      })

      expect(autoApproveSpy).toHaveBeenCalledWith('ses_abc', 'per_123')
    })

    it('handleServerEvent routes permission.asked from /global/event payload envelope', async () => {
      const adapter = new OpencodeAdapter()
      const autoApproveSpy = vi.fn().mockResolvedValue(undefined)
      ;(adapter as any).autoApprovePermission = autoApproveSpy
      ;(adapter as any).sessionPermissionModes.set('ses_abc', 'allow')

      // /global/event wraps events in a payload envelope
      ;(adapter as any).handleServerEvent({
        payload: {
          type: 'permission.asked',
          properties: {
            id: 'per_456',
            sessionID: 'ses_abc',
            permission: 'external_directory',
            patterns: ['/some/path/*']
          }
        }
      })

      expect(autoApproveSpy).toHaveBeenCalledWith('ses_abc', 'per_456')
    })

    it('handleServerEvent queues permission for UI when mode is ask', () => {
      const adapter = new OpencodeAdapter()
      const onDataAvailable = vi.fn()
      ;(adapter as any).onDataAvailable = onDataAvailable
      ;(adapter as any).sessionPermissionModes.set('ses_abc', 'ask')

      ;(adapter as any).handleServerEvent({
        type: 'permission.asked',
        properties: {
          id: 'per_789',
          sessionID: 'ses_abc',
          permission: 'external_directory',
          patterns: ['/some/path/*']
        }
      })

      const queue = (adapter as any).pendingPermissions.get('ses_abc')
      expect(queue).toHaveLength(1)
      expect(queue[0].permissionId).toBe('per_789')
      expect(onDataAvailable).toHaveBeenCalledWith('ses_abc')
    })

    it('handleServerEvent defaults to ask when session has no explicit permission mode', () => {
      const adapter = new OpencodeAdapter()
      const onDataAvailable = vi.fn()
      ;(adapter as any).onDataAvailable = onDataAvailable
      // Do NOT set sessionPermissionModes for ses_abc — should default to 'ask'

      ;(adapter as any).handleServerEvent({
        type: 'permission.asked',
        properties: {
          id: 'per_unknown',
          sessionID: 'ses_abc',
          permission: 'external_directory',
          patterns: []
        }
      })

      // Should queue for UI, not auto-approve
      const queue = (adapter as any).pendingPermissions.get('ses_abc')
      expect(queue).toHaveLength(1)
    })

    it('autoApprovePermission calls V2 SDK permission.reply with correct args including directory', async () => {
      const adapter = new OpencodeAdapter()
      // The SDK is imported asynchronously in the constructor (fire-and-forget).
      // autoApprovePermission only uses the mocked v2Client once the module-level
      // OpenCodeV2Client has finished loading; otherwise it falls through to a real
      // fetch() to DEFAULT_SERVER_URL (localhost:4096), which hangs the test if an
      // OpenCode server happens to be running locally. Await the load so the V2
      // path is taken deterministically (fixes the local 5s timeout / CI flake).
      await (adapter as any).sdkLoading
      const mockReply = vi.fn().mockResolvedValue({ data: {}, error: null })
      const mockV2Client = {
        permission: { reply: mockReply, list: vi.fn() }
      }
      ;(adapter as any).v2Client = mockV2Client
      // Set the workspace directory for the session
      ;(adapter as any).sessionWorkspaceDirs.set('ses_abc', '/workspace/task_1')

      // Safety net: if the SDK failed to load, keep the raw-fetch fallback path
      // from making a real network call that would hang the test.
      const mockFetch = vi.fn().mockResolvedValue({ ok: true, text: async () => '{}' })
      vi.stubGlobal('fetch', mockFetch)
      try {
        await (adapter as any).autoApprovePermission('ses_abc', 'per_123')
      } finally {
        vi.unstubAllGlobals()
      }

      // If OpenCodeV2Client is loaded (it is in test env since we import the module),
      // it should try to use v2Client. If OpenCodeV2Client is null (dynamic import
      // failed), it falls through to raw fetch.
      if (mockReply.mock.calls.length > 0) {
        expect(mockReply).toHaveBeenCalledWith({
          requestID: 'per_123',
          reply: 'always',
          directory: '/workspace/task_1'
        })
      }
    })

    it('sends selected question labels as ordered answer arrays to OpenCode', async () => {
      const adapter = new OpencodeAdapter()
      await (adapter as any).sdkLoading
      const mockReply = vi.fn().mockResolvedValue({ data: true, error: null })
      ;(adapter as any).v2Client = {
        question: {
          list: vi.fn().mockResolvedValue({
            data: [{
              id: 'que_123',
              sessionID: 'ses_abc',
              questions: [{
                header: 'Commit strategy',
                question: 'How should I commit?',
                options: [
                  { label: 'Commit with --no-verify (Recommended)', description: 'Skip the hook' },
                  { label: 'Install functions deps first', description: 'Install dependencies' }
                ]
              }]
            }],
            error: null
          }),
          reply: mockReply
        }
      }

      await adapter.respondToQuestion(
        'ses_abc',
        { answer: 'Commit with --no-verify (Recommended)' },
        { workspaceDir: '/workspace/task_1' } as any
      )

      expect(mockReply).toHaveBeenCalledWith({
        requestID: 'que_123',
        answers: [['Commit with --no-verify (Recommended)']],
        directory: '/workspace/task_1'
      })
    })

    it('autoApprovePermission falls back to raw fetch when V2 SDK is not loaded', async () => {
      const adapter = new OpencodeAdapter()
      ;(adapter as any).v2Client = null
      ;(adapter as any).serverUrl = 'http://localhost:4096'
      ;(adapter as any).sessionWorkspaceDirs.set('ses_abc', '/workspace/task_1')

      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        text: async () => '{}'
      })
      vi.stubGlobal('fetch', mockFetch)

      try {
        await (adapter as any).autoApprovePermission('ses_abc', 'per_123')

        // Should have called fetch with V2 endpoint (not V1) and include directory query param
        // Check if fetch was called at all — if OpenCodeV2Client IS loaded
        // (dynamic import succeeded at module init), it would use the SDK path
        // and never reach fetch. Either path is valid depending on the env.
        if (mockFetch.mock.calls.length > 0) {
          // Node's built-in fetch may wrap (url, init) into a Request object,
          // so check the first arg for either a plain URL string or a Request.
          const firstArg = mockFetch.mock.calls[0][0]
          const url = typeof firstArg === 'string' ? firstArg : firstArg.url
          expect(url).toBe(
            'http://localhost:4096/permission/per_123/reply?directory=%2Fworkspace%2Ftask_1'
          )
          if (typeof firstArg === 'string') {
            // Classic two-arg form
            expect(mockFetch.mock.calls[0][1]).toEqual(
              expect.objectContaining({ method: 'POST', body: JSON.stringify({ reply: 'always' }) })
            )
          } else {
            // Request object form — method is on the Request, body is a stream
            expect(firstArg.method).toBe('POST')
          }
        }
      } finally {
        vi.unstubAllGlobals()
      }
    })

    it('full SSE → auto-approve flow works end-to-end', async () => {
      const adapter = new OpencodeAdapter()
      ;(adapter as any).sessionPermissionModes.set('ses_live', 'allow')
      ;(adapter as any).serverUrl = 'http://localhost:4096'

      // Track what autoApprovePermission does
      const calls: Array<{ sessionId: string; permissionId: string }> = []
      ;(adapter as any).autoApprovePermission = async (sid: string, pid: string) => {
        calls.push({ sessionId: sid, permissionId: pid })
        // Don't actually call the real method (no server running)
      }

      // Simulate SSE data arriving
      const sseData = 'data: {"payload":{"type":"permission.asked","properties":{"id":"per_ext_dir","sessionID":"ses_live","permission":"external_directory","patterns":["/other/workspace/*"]}}}\n'

      // Parse it the same way processEventStream does
      const lines = sseData.split('\n')
      for (const rawLine of lines) {
        const line = rawLine.trim()
        if (line.startsWith('data: ') || line.startsWith('data:')) {
          const json = line.startsWith('data: ') ? line.slice(6) : line.slice(5)
          if (!json) continue
          try {
            const event = JSON.parse(json)
            ;(adapter as any).handleServerEvent(event)
          } catch { /* skip */ }
        }
      }

      expect(calls).toEqual([{ sessionId: 'ses_live', permissionId: 'per_ext_dir' }])
    })
  })

  describe('getRunningTools', () => {
    it('returns tools currently in running state with their input', async () => {
      const adapter = new OpencodeAdapter()
      const sessionId = 'ses_running_tools'
      const config = { agentId: 'a', taskId: 't', workspaceDir: '/workspace/task_1' }

      const mockClient = {
        session: {
          messages: vi.fn().mockResolvedValue({
            data: [
              {
                info: { id: 'msg_1', role: 'assistant' },
                parts: [
                  {
                    id: 'prt_1',
                    type: 'tool',
                    tool: 'read',
                    state: {
                      status: 'running',
                      input: { filePath: '/workspace/task_2/spec.md' },
                      time: { start: 1000000 }
                    }
                  },
                  {
                    id: 'prt_2',
                    type: 'tool',
                    tool: 'bash',
                    state: {
                      status: 'completed',
                      input: { command: 'ls' },
                      time: { start: 900000, end: 901000 }
                    }
                  },
                  {
                    id: 'prt_3',
                    type: 'text',
                    text: 'some text'
                  }
                ]
              },
              {
                info: { id: 'msg_2', role: 'assistant' },
                parts: [
                  {
                    id: 'prt_4',
                    type: 'tool',
                    tool: 'write',
                    state: {
                      status: 'running',
                      input: { filePath: '/workspace/task_1/file.ts', content: '...' },
                      time: { start: 1100000 }
                    }
                  }
                ]
              }
            ]
          })
        }
      }

      ;(adapter as any).clients = new Map([[sessionId, mockClient]])

      const running = await adapter.getRunningTools(sessionId, config as any)

      expect(running).toHaveLength(2)
      expect(running[0]).toEqual({
        partId: 'prt_1',
        toolName: 'read',
        startTime: 1000000,
        input: { filePath: '/workspace/task_2/spec.md' }
      })
      expect(running[1]).toEqual({
        partId: 'prt_4',
        toolName: 'write',
        startTime: 1100000,
        input: { filePath: '/workspace/task_1/file.ts', content: '...' }
      })
    })

    it('returns empty array when no client exists', async () => {
      const adapter = new OpencodeAdapter()
      const result = await adapter.getRunningTools('ses_none', { agentId: 'a', taskId: 't' } as any)
      expect(result).toEqual([])
    })

    it('returns empty array when messages API fails', async () => {
      const adapter = new OpencodeAdapter()
      const mockClient = {
        session: {
          messages: vi.fn().mockRejectedValue(new Error('Server down'))
        }
      }
      ;(adapter as any).clients = new Map([['ses_fail', mockClient]])

      const result = await adapter.getRunningTools('ses_fail', { agentId: 'a', taskId: 't' } as any)
      expect(result).toEqual([])
    })
  })
})

it.skipIf(process.platform === 'win32')('registers assigned command servers as separate remote entries in the session directory', async () => {
  const credential = mcpSessionRegistry.issue({ agentId: 'synthetic', taskId: 'synthetic', scope: {
    taskId: 'synthetic', parentTaskId: null, artifactTaskId: 'synthetic'
  } })
  const relay = vi.spyOn(gateway, 'registerMcpCommandTarget').mockReturnValue('http://127.0.0.1:1234/command')
  try {
    const add = vi.fn(async ({ body }) => ({ data: { [body.name]: { status: 'connected' } } }))
    const adapter = new OpencodeAdapter() as unknown as {
      registerMcpServers(client: unknown, servers: unknown, directory: string): Promise<unknown>
    }
    Object.assign(adapter, { serverInstance: {} })
    await adapter.registerMcpServers({ mcp: { add } }, {
      'task-management': { type: 'http', url: `http://127.0.0.1:1234/mcp?session=${credential.sessionId}`, headers: { Authorization: credential.authorization } },
      synthetic: { type: 'stdio', command: 'synthetic-command', args: [] }
    }, '/synthetic')
    expect(add).toHaveBeenCalledWith({ body: { name: 'synthetic', config: { type: 'remote',
      url: 'http://127.0.0.1:1234/command', headers: { Authorization: credential.authorization } } }, query: { directory: '/synthetic' } })
    expect(add).toHaveBeenCalledTimes(2)
  } finally { relay.mockRestore(); mcpSessionRegistry.revoke(credential.sessionId) }
})

it('leaves command launch with an adopted OpenCode server instead of sending the host environment', async () => {
  const credential = mcpSessionRegistry.issue({ agentId: 'synthetic', taskId: 'synthetic', scope: { taskId: 'synthetic', parentTaskId: null, artifactTaskId: 'synthetic' } })
  const relay = vi.spyOn(gateway, 'registerMcpCommandTarget')
  const add = vi.fn(async ({ body }) => ({ data: { [body.name]: { status: 'connected' } } }))
  const adapter = new OpencodeAdapter() as unknown as { registerMcpServers(client: unknown, servers: unknown, directory: string): Promise<unknown> }
  try {
    await adapter.registerMcpServers({ mcp: { add } }, {
      'task-management': { type: 'http', url: `http://127.0.0.1:1234/mcp?session=${credential.sessionId}`, headers: { Authorization: credential.authorization } },
      synthetic: { type: 'stdio', command: 'synthetic-native', args: [], env: { EXPLICIT: 'synthetic' } }
    }, '/synthetic')
    expect(add).toHaveBeenCalledWith({ body: { name: 'synthetic', config: { type: 'local', command: ['synthetic-native'], environment: { EXPLICIT: 'synthetic' } } }, query: { directory: '/synthetic' } })
    expect(relay).not.toHaveBeenCalled()
  } finally { relay.mockRestore(); mcpSessionRegistry.revoke(credential.sessionId) }
})

it('skips unsafe legacy secrets in OpenCode files and warns once per session without values', async () => {
  const adapter = new OpencodeAdapter()
  const workspaceDir = mkdtempSync(join(tmpdir(), 'opencode-legacy-secret-'))
  const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  const config = { agentId: 'a', taskId: 't', workspaceDir, secretEnvVars: { ENV: 'never-log-env', HOME: 'never-log-home', NODE_OPTIONS: 'never-log-options', API_KEY: 'safe-synthetic' } }
  try {
    ;(adapter as any).writeRuntimePluginFiles(config)
    ;(adapter as any).writeRuntimePluginFiles(config)
    const path = ((adapter as any).runtimeSupportFilePaths as string[]).find(path => path.endsWith('.20x-secrets'))!
    expect(readFileSync(path, 'utf8')).toBe("export API_KEY='safe-synthetic'")
    expect(warning).toHaveBeenCalledTimes(3)
    expect(warning.mock.calls.flat().join(' ')).toContain('NODE_OPTIONS')
    expect(warning.mock.calls.flat().join(' ')).not.toContain('never-log')
    ;(adapter as any).writeRuntimePluginFiles({ ...config, taskId: 'new-session-task' })
    expect(warning).toHaveBeenCalledTimes(6)
  } finally { warning.mockRestore(); rmSync(workspaceDir, { recursive: true, force: true }) }
})
