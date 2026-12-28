import { pendingMcpCalls } from './mcp-pending-calls'
vi.mock('./mcp-worker-runtime', () => ({ primeMcpWorkerRuntime: async () => null, mcpWorkerRuntime: () => null }))
import { registerMcpProxyTarget, getMcpAuthProxyPort } from './mcp-auth-proxy'
import { mcpSessionRegistry } from './mcp-session-registry'
/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { join } from 'path'
import { AgentManager, isSessionGoneMessage } from './agent-manager'
import { SessionStatus, TaskStatus } from '../shared/constants'
import { MessagePartType, MessageRole, SessionStatusType } from './adapters/coding-agent-adapter'
import { unregisterSecretSession } from './secret-broker'
import { sendMobilePush } from './mobile-push'
import { MAX_OVERLOAD_RETRY_ATTEMPTS, OVERLOAD_RETRY_BASE_DELAY_MS } from './overload-retry'

describe('startTask startup failure', () => {
  it('restores triage task status when the CLI cannot start', async () => {
    const task = { id: 'task-1', status: TaskStatus.NotStarted, agent_id: null, parent_task_id: null }
    const manager = Object.create(AgentManager.prototype) as any
    manager.assertLocalHelpAllowed = vi.fn()
    manager.db = { getTask: vi.fn(() => task), getSubtasks: vi.fn(() => []) }
    manager.resolveDefaultAgentId = vi.fn(() => 'cursor-agent-id')
    manager.findSessionByTaskId = vi.fn(() => null)
    manager.updateTaskFromLocalAgent = vi.fn()
    manager.sendToRenderer = vi.fn()
    manager.startSession = vi.fn().mockRejectedValue(new Error('CURSOR_CLI_MISSING: cursor-agent'))

    await expect(manager.startTask('task-1', { preferSubtasks: false })).rejects.toThrow('CURSOR_CLI_MISSING')
    expect(manager.updateTaskFromLocalAgent).toHaveBeenLastCalledWith('task-1', { status: TaskStatus.NotStarted })
    expect(manager.sendToRenderer).toHaveBeenLastCalledWith('task:updated', {
      taskId: 'task-1', updates: { status: TaskStatus.NotStarted }
    })
  })
})

vi.mock('./mobile-push', () => ({ sendMobilePush: vi.fn(async () => ({ sent: 1, failed: 0 })) }))

/** Path join that matches production `path.join` on this platform. */
const p = (...parts: string[]) => join(...parts)
/** Slash-normalize for substring assertions. */
const asPosix = (path: string) => path.replace(/\\/g, '/')

// Mock filesystem operations
vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>()
  return {
    ...actual,
    mkdirSync: vi.fn(),
    writeFileSync: vi.fn(),
    copyFileSync: vi.fn(),
    readFileSync: vi.fn(() => ''),
    existsSync: vi.fn(() => false),
  }
})
vi.mock('fs/promises', () => ({
  mkdir: vi.fn(async () => undefined),
  writeFile: vi.fn(async () => undefined),
}))

// Mock heavy dependencies to avoid loading electron/native modules
vi.mock('child_process', () => ({ spawn: vi.fn(), execFile: vi.fn() }))
const notificationInstances: Array<{ show: ReturnType<typeof vi.fn>; on: ReturnType<typeof vi.fn>; _listeners: Map<string, () => void>; opts: { title: string; body: string } }> = []

vi.mock('electron', () => {
  class MockNotification {
    show = vi.fn()
    on = vi.fn((event: string, cb: () => void) => { this._listeners.set(event, cb) })
    _listeners = new Map<string, () => void>()
    constructor(public opts: { title: string; body: string }) {
      notificationInstances.push(this)
    }
    static isSupported = vi.fn(() => true)
  }
  return {
    app: { getPath: vi.fn(() => '/tmp') },
    Notification: MockNotification,
    powerSaveBlocker: {
      start: vi.fn(() => 1),
      stop: vi.fn(),
      isStarted: vi.fn(() => false),
    },
  }
})
vi.mock('./adapters/opencode-adapter', () => ({ OpencodeAdapter: vi.fn() }))
vi.mock('./adapters/claude-code-adapter', () => ({ ClaudeCodeAdapter: vi.fn() }))
vi.mock('./adapters/acp-adapter', () => ({ AcpAgentAdapter: vi.fn() }))
vi.mock('./adapters/cursor-sdk-adapter', () => ({ CursorSdkAdapter: vi.fn() }))
vi.mock('./adapters/codex-app-server-adapter', () => ({ CodexAppServerAdapter: vi.fn() }))
vi.mock('./adapters/pi-adapter', () => ({ PiAdapter: vi.fn() }))
vi.mock('./mcp-auth-proxy', () => ({
  getMcpAuthProxyPort: vi.fn(() => 4567),
  waitForMcpSessionCleanup: vi.fn(async () => undefined),
  registerMcpProxyTarget: vi.fn((key: string) => `http://127.0.0.1:4567/${key}`),
}))
vi.mock('./task-api-server', () => ({ getTaskApiPort: vi.fn(), getTaskApiToken: vi.fn(() => 'test-task-api-token'), waitForTaskApiServer: vi.fn() }))
vi.mock('./secret-broker', () => ({
  registerSecretSession: vi.fn(),
  unregisterSecretSession: vi.fn(),
  getSecretBrokerPort: vi.fn(),
  writeSecretShellWrapper: vi.fn(),
}))

import { mkdir as mkdirAsync, writeFile as writeFileAsync } from 'fs/promises'
import { existsSync, copyFileSync, mkdirSync, readFileSync } from 'fs'
import { AcpAgentAdapter } from './adapters/acp-adapter'
import { ClaudeCodeAdapter } from './adapters/claude-code-adapter'
import { CursorSdkAdapter } from './adapters/cursor-sdk-adapter'
import { CodexAppServerAdapter } from './adapters/codex-app-server-adapter'
import { PiAdapter } from './adapters/pi-adapter'
import { getTaskApiPort } from './task-api-server'

const mockedMkdirAsync = vi.mocked(mkdirAsync)
const mockedWriteFileAsync = vi.mocked(writeFileAsync)
const mockedExistsSync = vi.mocked(existsSync)
const mockedCopyFileSync = vi.mocked(copyFileSync)
const mockedMkdirSync = vi.mocked(mkdirSync)
const mockedReadFileSync = vi.mocked(readFileSync)

function makeSkillRecord(overrides: Partial<{
  id: string; name: string; description: string; content: string;
  confidence: number; uses: number; last_used: string; tags: string[];
  version: number; is_deleted: boolean; created_at: string; updated_at: string;
}> = {}) {
  return {
    id: 'skill-1',
    name: 'test-skill',
    description: 'A test skill',
    content: '# Test\nDo the thing.',
    confidence: 0.9,
    uses: 3,
    last_used: '2026-03-06',
    tags: ['testing'],
    version: 1,
    is_deleted: false,
    created_at: '2026-03-01',
    updated_at: '2026-03-06',
    ...overrides,
  }
}

function createMockDb(agentConfig: Record<string, unknown> = {}) {
  return {
    // Mirrors DatabaseManager: same rows as getTranscriptParts (worker read in production).
    getTranscriptPartsAsync: vi.fn(function (this: { getTranscriptParts: (taskId: string, sinceSeq?: number) => unknown }, taskId: string, sinceSeq?: number) {
      return Promise.resolve(this.getTranscriptParts(taskId, sinceSeq))
    }),
    getTask: vi.fn(() => ({
      id: 'task-1',
      title: 'Test Task',
      repos: ['org/repo'],
      skill_ids: ['skill-1'],
    })),
    getTasks: vi.fn(() => []),
    getSubtasks: vi.fn(() => []),
    getAgent: vi.fn(() => ({
      id: 'agent-1',
      name: 'Test Agent',
      config: agentConfig,
    })),
    getAgents: vi.fn(() => ([{
      id: 'agent-1',
      name: 'Test Agent',
      is_default: true,
      config: agentConfig,
    }])),
    getSkills: vi.fn(() => [makeSkillRecord()]),
    getSkillsByIds: vi.fn(() => [makeSkillRecord()]),
    getSkillByName: vi.fn(() => null),
    getMcpServer: vi.fn(() => null),
    getSecretsByIds: vi.fn(() => []),
    getSetting: vi.fn(() => null),
    setSetting: vi.fn(),
    deleteSetting: vi.fn(),
    getWorkspaceDir: vi.fn(() => '/tmp/test-workspace'),
    updateTask: vi.fn(),
    // agent_run_intervals ("my multiplier") — not under test here, stubbed so
    // the status-transition/session-destroy hooks in agent-manager.ts (which
    // call these unconditionally, not just best-effort) don't throw.
    getOpenAgentRunIntervals: vi.fn(() => []),
    getOpenAgentRunIntervalForSession: vi.fn(() => undefined),
    openAgentRunInterval: vi.fn(),
    closeOpenAgentRunInterval: vi.fn(() => null),
    renameOpenAgentRunIntervalSession: vi.fn(),
    getAgentRunIntervalsOverlapping: vi.fn(() => []),
    getEarliestAgentRunIntervalStart: vi.fn(() => null),
    getTasksShippedCount: vi.fn(() => 0),
    getLatestTranscriptActivityAfter: vi.fn(() => null),
  } as unknown as ConstructorParameters<typeof AgentManager>[0]
}

let manager: AgentManager

describe('AgentManager heartbeat file appearance', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockedExistsSync.mockReturnValue(true)
    mockedReadFileSync.mockReturnValue('- [ ] Check the pull request')
  })
  afterEach(() => {
    mockedExistsSync.mockReturnValue(false)
    mockedReadFileSync.mockReturnValue('')
  })

  function setup(fileWasPresent: boolean, disableVersion?: string) {
    const db = createMockDb()
    vi.mocked(db.getTask).mockReturnValue({
      id: 'task-1', status: TaskStatus.ReadyForReview, parent_task_id: null
    } as never)
    vi.mocked(db.getSetting).mockImplementation((key: string) =>
      key === 'heartbeat-manual-disable:task-1' ? disableVersion : undefined
    )
    const mgr = new AgentManager(db)
    const session = {
      taskId: 'task-1', heartbeatFilePresentAtTurnStart: fileWasPresent,
      heartbeatDisableVersionAtTurnStart: undefined
    }
    return { db, mgr, session }
  }

  it('enables heartbeat when useful instructions first appear during a turn', () => {
    const { db, mgr, session } = setup(false)
    ;(mgr as any).autoEnableHeartbeat(session)
    expect(db.updateTask).toHaveBeenCalledWith('task-1', expect.objectContaining({ heartbeat_enabled: true }))
  })

  it('keeps heartbeat off when the file was already present', () => {
    const { db, mgr, session } = setup(true)
    ;(mgr as any).autoEnableHeartbeat(session)
    expect(db.updateTask).not.toHaveBeenCalled()
  })

  it('counts a header-only file as present before the turn', () => {
    const { db, mgr, session } = setup(false)
    mockedReadFileSync.mockReturnValue('# Heartbeat\n')
    session.heartbeatFilePresentAtTurnStart = (mgr as any).hasHeartbeatFile('task-1')
    mockedReadFileSync.mockReturnValue('- [ ] Check the pull request')

    ;(mgr as any).autoEnableHeartbeat(session)
    expect(db.updateTask).not.toHaveBeenCalled()
  })

  it('keeps heartbeat off when the user disables it during the turn', () => {
    const { db, mgr, session } = setup(false, 'new-disable')
    ;(mgr as any).autoEnableHeartbeat(session)
    expect(db.updateTask).not.toHaveBeenCalled()
  })

  it('keeps heartbeat off for a completed task', () => {
    const { db, mgr, session } = setup(false)
    vi.mocked(db.getTask).mockReturnValue({ id: 'task-1', status: TaskStatus.Completed } as never)
    ;(mgr as any).autoEnableHeartbeat(session)
    expect(db.updateTask).not.toHaveBeenCalled()
  })

  it('does not send a heartbeat prompt for a completed task', async () => {
    const { db, mgr } = setup(false)
    vi.mocked(db.getTask).mockReturnValue({
      id: 'task-1', status: TaskStatus.Completed, heartbeat_enabled: true
    } as never)

    await expect(mgr.sendHeartbeatViaMastermind('agent-1', 'task-1', 'Check')).rejects.toThrow('inactive')
    await expect(mgr.startHeartbeatSession('agent-1', 'task-1', 'Act')).rejects.toThrow('inactive')
  })
})

describe('AgentManager skill file paths', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    delete process.env.CODEX_APP_SERVER
  })

  describe('getAdapter', () => {
    it('forwards Claude workspace events to the renderer', () => {
      const mockDb = createMockDb({ coding_agent: 'claude-code' })
      manager = new AgentManager(mockDb)
      const send = vi.spyOn(manager as any, 'sendToRenderer').mockImplementation(() => undefined)

      const adapter = (manager as any).getAdapter('agent-1') as ClaudeCodeAdapter
      const event = { taskId: 'task-1', kind: 'vcs' } as const
      adapter.onWorkspaceEvent?.(event)

      expect(send).toHaveBeenCalledWith('agent:workspace-event', event)
    })

    it('uses Codex app-server by default for Codex agents', () => {
      const mockDb = createMockDb({ coding_agent: 'codex' })
      manager = new AgentManager(mockDb)

      const adapter = (manager as any).getAdapter('agent-1')

      expect(adapter).toBeInstanceOf(CodexAppServerAdapter)
      expect(CodexAppServerAdapter).toHaveBeenCalledOnce()
      expect(AcpAgentAdapter).not.toHaveBeenCalled()
    })

    it('uses the app server even if the old ACP override is set', () => {
      process.env.CODEX_APP_SERVER = '0'
      const mockDb = createMockDb({ coding_agent: 'codex' })
      manager = new AgentManager(mockDb)

      const adapter = (manager as any).getAdapter('agent-1')

      expect(adapter).toBeInstanceOf(CodexAppServerAdapter)
      expect(CodexAppServerAdapter).toHaveBeenCalledOnce()
      expect(AcpAgentAdapter).not.toHaveBeenCalled()
    })

    it('uses the native Cursor SDK adapter for Cursor agents', () => {
      const mockDb = createMockDb({ coding_agent: 'cursor' })
      manager = new AgentManager(mockDb)

      const adapter = (manager as any).getAdapter('agent-1')

      expect(adapter).toBeInstanceOf(CursorSdkAdapter)
      expect(CursorSdkAdapter).toHaveBeenCalledWith({ db: mockDb })
      expect(AcpAgentAdapter).not.toHaveBeenCalled()
    })

    it('uses the Pi RPC adapter for Pi agents', () => {
      const mockDb = createMockDb({ coding_agent: 'pi' })
      manager = new AgentManager(mockDb)

      const adapter = (manager as any).getAdapter('agent-1')

      expect(adapter).toBeInstanceOf(PiAdapter)
      expect(PiAdapter).toHaveBeenCalledOnce()
    })
  })

  describe('shouldEnableTillDone', () => {
    it('disables tillDone for Mastermind sessions', () => {
      const mockDb = createMockDb({ coding_agent: 'opencode' })
      manager = new AgentManager(mockDb)

      expect((manager as any).shouldEnableTillDone('mastermind-session', null)).toBe(false)
    })

    it('disables tillDone for non-work orchestration sessions', () => {
      const mockDb = createMockDb({ coding_agent: 'opencode' })
      manager = new AgentManager(mockDb)

      expect((manager as any).shouldEnableTillDone('heartbeat-task-1', null)).toBe(false)
      expect((manager as any).shouldEnableTillDone('task-1', { status: TaskStatus.Triaging })).toBe(false)
      expect((manager as any).shouldEnableTillDone('task-1', { status: TaskStatus.NotStarted, agent_id: null })).toBe(false)
      expect((manager as any).shouldEnableTillDone('task-1', { status: TaskStatus.AgentLearning })).toBe(false)
    })

    it('enables tillDone for regular task sessions', () => {
      const mockDb = createMockDb({ coding_agent: 'opencode' })
      manager = new AgentManager(mockDb)

      expect((manager as any).shouldEnableTillDone('task-1', { status: TaskStatus.NotStarted, agent_id: 'agent-1' })).toBe(true)
    })
  })

  describe('writeSkillFiles', () => {
    it('merges task and agent skill selections, removes duplicates, and excludes unselected skills', async () => {
      const taskSkill = makeSkillRecord({ id: 'task-skill', name: 'task-skill' })
      const sharedSkill = makeSkillRecord({ id: 'shared-skill', name: 'shared-skill' })
      const agentSkill = makeSkillRecord({ id: 'agent-skill', name: 'agent-skill' })
      const unselectedSkill = makeSkillRecord({ id: 'unselected', name: 'unselected-skill' })
      const mockDb = {
        ...createMockDb({
          coding_agent: 'codex',
          skill_ids: ['shared-skill', 'agent-skill'],
        }),
        getTask: vi.fn(() => ({
          id: 'task-1',
          title: 'Test Task',
          repos: ['org/repo'],
          skill_ids: ['task-skill', 'shared-skill'],
        })),
        getSkills: vi.fn(() => [taskSkill, sharedSkill, agentSkill, unselectedSkill]),
        getSkillsByIds: vi.fn(() => [taskSkill, sharedSkill, agentSkill]),
      } as unknown as ConstructorParameters<typeof AgentManager>[0]
      manager = new AgentManager(mockDb)

      await (manager as any).writeSkillFiles('task-1', 'agent-1', '/tmp/test-workspace')

      const writes = mockedWriteFileAsync.mock.calls
      const writeFilePaths = writes.map(c => c[0] as string)
      expect(writeFilePaths).toContain(p('/tmp/test-workspace', '.agents', 'skills', 'task-skill', 'SKILL.md'))
      expect(writeFilePaths).toContain(p('/tmp/test-workspace', '.agents', 'skills', 'shared-skill', 'SKILL.md'))
      expect(writeFilePaths).toContain(p('/tmp/test-workspace', '.agents', 'skills', 'agent-skill', 'SKILL.md'))
      expect(writeFilePaths).not.toContain(p('/tmp/test-workspace', '.agents', 'skills', 'unselected-skill', 'SKILL.md'))
      expect((mockDb as any).getSkillsByIds).toHaveBeenCalledWith([
        'task-skill',
        'shared-skill',
        'agent-skill',
      ])
      expect((mockDb as any).getSkills).not.toHaveBeenCalled()

      const agentsMd = writes.find(c => asPosix(String(c[0])) === '/tmp/test-workspace/AGENTS.md')?.[1] as string
      const claudeMd = writes.find(c => asPosix(String(c[0])) === '/tmp/test-workspace/CLAUDE.md')?.[1] as string
      expect(agentsMd).toContain('task-skill')
      expect(agentsMd).toContain('shared-skill')
      expect(agentsMd).toContain('agent-skill')
      expect(agentsMd).not.toContain('unselected-skill')
      expect(claudeMd).toContain('task-skill')
      expect(claudeMd).toContain('shared-skill')
      expect(claudeMd).toContain('agent-skill')
      expect(claudeMd).not.toContain('unselected-skill')
    })

    it('does not write or document any skills when none are selected', async () => {
      const mockDb = {
        ...createMockDb({ coding_agent: 'codex' }),
        getTask: vi.fn(() => ({
          id: 'task-1',
          title: 'Test Task',
          repos: ['org/repo'],
          skill_ids: null,
        })),
        getSkills: vi.fn(() => [makeSkillRecord()]),
        getSkillsByIds: vi.fn(() => [makeSkillRecord()]),
      } as unknown as ConstructorParameters<typeof AgentManager>[0]
      manager = new AgentManager(mockDb)

      await (manager as any).writeSkillFiles('task-1', 'agent-1', '/tmp/test-workspace')

      const writes = mockedWriteFileAsync.mock.calls
      expect(writes.some(c => asPosix(String(c[0])).endsWith('/SKILL.md'))).toBe(false)
      expect((mockDb as any).getSkills).not.toHaveBeenCalled()
      expect((mockDb as any).getSkillsByIds).not.toHaveBeenCalled()

      const agentsMd = writes.find(c => asPosix(String(c[0])) === '/tmp/test-workspace/AGENTS.md')?.[1] as string
      const claudeMd = writes.find(c => asPosix(String(c[0])) === '/tmp/test-workspace/CLAUDE.md')?.[1] as string
      expect(agentsMd).toContain('No skills configured for this session.')
      expect(claudeMd).toContain('No skills are available for this session.')
    })

    it('writes SKILL.md files to .claude/skills/ for Claude Code agents', async () => {
      const mockDb = createMockDb({ coding_agent: 'claude-code' })
      manager = new AgentManager(mockDb)

      const workspaceDir = '/tmp/test-workspace'
      await (manager as any).writeSkillFiles('task-1', 'agent-1', workspaceDir)

      // Verify SKILL.md was written under .claude/skills/ (now uses async fs/promises)
      const mkdirCalls = mockedMkdirAsync.mock.calls.map(c => c[0])
      expect(mkdirCalls).toContainEqual(p('/tmp/test-workspace', '.claude', 'skills', 'test-skill'))

      const writeFilePaths = mockedWriteFileAsync.mock.calls.map(c => c[0] as string)
      expect(writeFilePaths).toContainEqual(
        p('/tmp/test-workspace', '.claude', 'skills', 'test-skill', 'SKILL.md')
      )

      // Verify it was NOT written to .agents/skills/
      const agentsWrites = writeFilePaths.filter(path => path.includes('.agents/skills/') || path.includes('.agents\\skills\\'))
      expect(agentsWrites).toHaveLength(0)
    })

    it('writes SKILL.md files to .agents/skills/ for OpenCode agents', async () => {
      const mockDb = createMockDb({ coding_agent: 'opencode' })
      manager = new AgentManager(mockDb)

      const workspaceDir = '/tmp/test-workspace'
      await (manager as any).writeSkillFiles('task-1', 'agent-1', workspaceDir)

      const writeFilePaths = mockedWriteFileAsync.mock.calls.map(c => c[0] as string)
      expect(writeFilePaths).toContainEqual(
        p('/tmp/test-workspace', '.agents', 'skills', 'test-skill', 'SKILL.md')
      )

      // Verify it was NOT written to .claude/skills/
      const claudeWrites = writeFilePaths.filter(path => path.includes('.claude/skills/') || path.includes('.claude\\skills\\'))
      expect(claudeWrites).toHaveLength(0)
    })

    it('writes SKILL.md files to .agents/skills/ for Codex agents', async () => {
      const mockDb = createMockDb({ coding_agent: 'codex' })
      manager = new AgentManager(mockDb)

      const workspaceDir = '/tmp/test-workspace'
      await (manager as any).writeSkillFiles('task-1', 'agent-1', workspaceDir)

      const writeFilePaths = mockedWriteFileAsync.mock.calls.map(c => c[0] as string)
      expect(writeFilePaths).toContainEqual(
        p('/tmp/test-workspace', '.agents', 'skills', 'test-skill', 'SKILL.md')
      )

      // Verify it was NOT written to .claude/skills/
      const claudeWrites = writeFilePaths.filter(path => path.includes('.claude/skills/') || path.includes('.claude\\skills\\'))
      expect(claudeWrites).toHaveLength(0)
    })

    it('defaults to .agents/skills/ when no coding_agent is configured', async () => {
      const mockDb = createMockDb({})
      manager = new AgentManager(mockDb)

      const workspaceDir = '/tmp/test-workspace'
      await (manager as any).writeSkillFiles('task-1', 'agent-1', workspaceDir)

      const writeFilePaths = mockedWriteFileAsync.mock.calls.map(c => c[0] as string)
      expect(writeFilePaths).toContainEqual(
        p('/tmp/test-workspace', '.agents', 'skills', 'test-skill', 'SKILL.md')
      )
    })

    it('wraps YAML frontmatter values in double quotes to handle special characters', async () => {
      const mockDb = {
        ...createMockDb({ coding_agent: 'codex' }),
        getSkillsByIds: vi.fn(() => [
          makeSkillRecord({
            name: '[Workflo] gh-pr-base-branch-check',
            description: 'Check base branch {details}: see #docs',
          }),
        ]),
      } as unknown as ConstructorParameters<typeof AgentManager>[0]
      manager = new AgentManager(mockDb)

      await (manager as any).writeSkillFiles('task-1', 'agent-1', '/tmp/test-workspace')

      const writeFileCall = mockedWriteFileAsync.mock.calls.find(c =>
        (c[0] as string).endsWith('SKILL.md')
      )
      expect(writeFileCall).toBeDefined()
      const writtenContent = writeFileCall![1] as string
      // Values are wrapped in double quotes so special chars (brackets, colons, hashes)
      // are treated as literal YAML string content instead of breaking the parser.
      expect(writtenContent).toContain('name: "[Workflo] gh-pr-base-branch-check"')
      expect(writtenContent).toContain('description: "Check base branch {details}: see #docs"')
    })
  })

  describe('writeAgentsDocumentation', () => {
    it('writes AGENTS.md and CLAUDE.md to workspace root, not .agents/', async () => {
      const mockDb = createMockDb({ coding_agent: 'claude-code' })
      manager = new AgentManager(mockDb)

      const workspaceDir = '/tmp/test-workspace'
      const skills = [makeSkillRecord()]
      const repos = ['org/repo']

      await (manager as any).writeAgentsDocumentation(workspaceDir, skills, repos, 'agent-1')

      const writeFilePaths = mockedWriteFileAsync.mock.calls.map(c => c[0] as string)

      // Both files should be written to workspace root
      expect(writeFilePaths.map(asPosix)).toContain('/tmp/test-workspace/AGENTS.md')
      expect(writeFilePaths.map(asPosix)).toContain('/tmp/test-workspace/CLAUDE.md')

      // Neither should be written inside .agents/
      const agentsDirWrites = writeFilePaths.filter(
        p => p.includes('.agents/AGENTS.md') || p.includes('.agents/CLAUDE.md')
      )
      expect(agentsDirWrites).toHaveLength(0)
    })

    it('does not create .agents/ directory for documentation files', async () => {
      const mockDb = createMockDb({})
      manager = new AgentManager(mockDb)

      const workspaceDir = '/tmp/test-workspace'
      await (manager as any).writeAgentsDocumentation(workspaceDir, [], [], 'agent-1')

      // mkdir (async) should NOT be called for .agents/ directory
      const mkdirCalls = mockedMkdirAsync.mock.calls.map(c => c[0] as string)
      const agentsDirCreates = mkdirCalls.filter(p => p.endsWith('.agents'))
      expect(agentsDirCreates).toHaveLength(0)
    })
  })

  describe('generateClaudeMd', () => {
    it('generates skill links with .claude/skills/ paths', () => {
      const mockDb = createMockDb({})
      manager = new AgentManager(mockDb)

      const skills = [makeSkillRecord({ name: 'code-testing' })]
      const result: string = (manager as any).generateClaudeMd(skills, ['org/repo'], '/tmp/ws')

      // One index line. The skill body stays in SKILL.md and is read only when it applies.
      expect(result).toContain('[code-testing](.claude/skills/code-testing/SKILL.md)')
      expect(result).not.toContain('### Detailed Skills')
      // Should NOT use bare skills/ paths (old behavior)
      expect(result).not.toMatch(/\(skills\/code-testing\/SKILL\.md\)/)
      // Should NOT reference .agents/skills/
      expect(result).not.toContain('.agents/skills/')
    })

    it('generates valid markdown with no skills', () => {
      const mockDb = createMockDb({})
      manager = new AgentManager(mockDb)

      const result: string = (manager as any).generateClaudeMd([], ['org/repo'], '/tmp/ws')
      expect(result).toContain('No skills are available for this session.')
      expect(result).not.toContain('.claude/skills/')
      expect(result).not.toContain('.agents/skills/')
    })
  })

  describe('generateAgentsMd', () => {
    it('generates skill links with .agents/skills/ paths', () => {
      const mockDb = createMockDb({})
      manager = new AgentManager(mockDb)

      const skills = [makeSkillRecord({ name: 'code-testing' })]
      const result: string = (manager as any).generateAgentsMd(skills, ['org/repo'], '/tmp/ws')

      // Should use .agents/skills/ paths
      expect(result).toContain('(.agents/skills/code-testing/SKILL.md)')
      // Should NOT use bare skills/ paths (old behavior)
      expect(result).not.toMatch(/\(skills\/code-testing\/SKILL\.md\)/)
      // Should NOT reference .claude/skills/
      expect(result).not.toContain('.claude/skills/')
    })

    it('generates valid markdown with no skills', () => {
      const mockDb = createMockDb({})
      manager = new AgentManager(mockDb)

      const result: string = (manager as any).generateAgentsMd([], ['org/repo'], '/tmp/ws')
      expect(result).toContain('No skills configured for this session.')
      expect(result).not.toContain('.agents/skills/')
      expect(result).not.toContain('.claude/skills/')
    })
  })

  describe('MCP server documentation', () => {
    // The session documentation must describe the servers the session really
    // gets. The agent configuration is wrong in both directions: task-management
    // is force-added for every real task, and a configured server can be absent
    // from the session.
    function makeMcpDb() {
      const configured = {
        id: 'srv-configured',
        name: 'configured-server',
        type: 'local',
        command: '/bin/configured',
        args: ['a.js'],
        tools: [{ name: 'configured_tool', description: 'From the agent config' }]
      }
      const forced = {
        id: 'srv-task-management',
        name: 'task-management',
        type: 'local',
        command: '/bin/Electron',
        args: ['task-management-mcp.js'],
        tools: [{ name: 'list_tasks', description: 'List all tasks' }]
      }
      const mockDb = createMockDb({ mcp_servers: ['srv-configured'] }) as any
      mockDb.getMcpServer = vi.fn((id: string) => (id === 'srv-configured' ? configured : undefined))
      mockDb.getMcpServers = vi.fn(() => [configured, forced])
      return mockDb
    }

    it('documents a force-added server that the agent config does not list', () => {
      manager = new AgentManager(makeMcpDb())

      const md: string = (manager as any).generateAgentsMd([], [], '/tmp/ws', 'agent-1', {
        'configured-server': { type: 'stdio', command: '/bin/configured', args: ['a.js'] },
        'task-management': { type: 'http', url: 'http://127.0.0.1:5555/mcp?task=t1&parent=p1' }
      })

      expect(md).toContain('### task-management')
      expect(md).toContain('`list_tasks`')
      expect(md).toContain('### configured-server')
    })

    it('names MCP tools without copying their descriptions into either memory file', () => {
      manager = new AgentManager(makeMcpDb())
      const injected = {
        'task-management': { type: 'http' as const, url: 'http://127.0.0.1:5555/mcp' }
      }

      const agentsMd: string = (manager as any).generateAgentsMd([], [], '/tmp/ws', 'agent-1', injected)
      const claudeMd: string = (manager as any).generateClaudeMd([], [], '/tmp/ws', 'agent-1', injected)

      for (const md of [agentsMd, claudeMd]) {
        expect(md).toContain('`list_tasks`')
        expect(md).not.toContain('List all tasks')
      }
    })

    it('keeps memory documents unchanged when a resumed session gets a new route', () => {
      manager = new AgentManager(makeMcpDb())
      for (const method of ['generateAgentsMd', 'generateClaudeMd']) {
        const generate = (session: string) => (manager as any)[method]([], [], '/tmp/ws', 'agent-1', {
          'task-management': { type: 'http', url: `http://127.0.0.1:5555/mcp?session=${session}` }
        })
        expect(generate('first')).toBe(generate('resumed'))
        expect(generate('first')).not.toContain('?session=')
      }
    })

    it('omits a configured server that is not attached to the session', () => {
      manager = new AgentManager(makeMcpDb())

      const md: string = (manager as any).generateAgentsMd([], [], '/tmp/ws', 'agent-1', {
        'task-management': { type: 'http', url: 'http://127.0.0.1:5555/mcp' }
      })

      expect(md).toContain('### task-management')
      expect(md).not.toContain('configured-server')
      expect(md).not.toContain('configured_tool')
    })

    it('omits the MCP section when no server is attached', () => {
      manager = new AgentManager(makeMcpDb())

      const md: string = (manager as any).generateAgentsMd([], [], '/tmp/ws', 'agent-1', {})

      expect(md).not.toContain('Available MCP Servers & Tools')
    })

    it('documents the in-process HTTP endpoint, not a command that never runs', () => {
      // The stored record still describes an Electron command, because the stdio
      // entry point survives for a direct run. A session reaches the server over
      // HTTP in this process, so the documentation must say that instead.
      manager = new AgentManager(makeMcpDb())

      const md: string = (manager as any).generateAgentsMd([], [], '/tmp/ws', 'agent-1', {
        'task-management': { type: 'http', url: 'http://127.0.0.1:5555/mcp?task=t1&parent=p1' }
      })

      expect(md).toContain('**Type:** Local (HTTP, in-process)')
      expect(md).toContain('Provided through the session MCP configuration')
      expect(md).not.toContain('/bin/Electron')
      expect(md).not.toContain('**Command:**')
    })

    it('falls back to the agent config when the caller gives no server list', () => {
      manager = new AgentManager(makeMcpDb())

      const md: string = (manager as any).generateAgentsMd([], [], '/tmp/ws', 'agent-1')

      expect(md).toContain('### configured-server')
      expect(md).not.toContain('### task-management')
    })

    it('applies the same rule to CLAUDE.md', () => {
      manager = new AgentManager(makeMcpDb())

      const md: string = (manager as any).generateClaudeMd([], [], '/tmp/ws', 'agent-1', {
        'task-management': { type: 'http', url: 'http://127.0.0.1:5555/mcp' }
      })

      expect(md).toContain('task-management (1 tools)')
      expect(md).not.toContain('configured-server')
    })

    it('adds Workflo discovery guidance even when the cached tool list is empty', () => {
      const workflo = {
        id: 'srv-workflo',
        name: '[Workflo] Organisation Workspace',
        type: 'remote',
        url: 'https://api.peakflo.ai/api/mcp/dev/mcp',
        headers: {},
        tools: [],
        source: 'enterprise'
      }
      const mockDb = createMockDb({ mcp_servers: ['srv-workflo'] }) as any
      mockDb.getMcpServer = vi.fn(() => workflo)
      mockDb.getMcpServers = vi.fn(() => [workflo])
      manager = new AgentManager(mockDb)
      const injected = {
        '[Workflo] Organisation Workspace': { type: 'http', url: 'http://127.0.0.1:5555/proxy-id' }
      }

      const agentsMd: string = (manager as any).generateAgentsMd([], [], '/tmp/ws', 'agent-1', injected)
      const claudeMd: string = (manager as any).generateClaudeMd([], [], '/tmp/ws', 'agent-1', injected)

      for (const md of [agentsMd, claudeMd]) {
        expect(md).toContain('Organisation Workspace discovery')
        expect(md).toContain('do a short read-only discovery pass')
        expect(md).toContain('Permissions, toolset settings, and connected services can hide')
        expect(md).toContain('not evidence that the data does not exist')
        expect(md).toContain('`integrations_list`')
        expect(md).toContain('`workflow_list`')
        expect(md).toContain('`report_schema`')
      }
      const priorBrand = process.env.BRAND_SPACES
      process.env.BRAND_SPACES = 'true'
      try {
        const brandedMd: string = (manager as any).generateAgentsMd([], [], '/tmp/ws', 'agent-1', injected)
        expect(brandedMd).toContain(
          '### [Spaces] Organisation Workspace (runtime: [Workflo] Organisation Workspace; tool prefix: workflo)'
        )
        mockDb.getMcpServer = vi.fn(() => ({
          ...workflo,
          tools: [{ name: 'workflow_list' }]
        }))
        const brandedClaudeMd: string = (manager as any).generateClaudeMd([], [], '/tmp/ws', 'agent-1', injected)
        expect(brandedClaudeMd).toContain(
          '### [Spaces] Organisation Workspace (runtime: [Workflo] Organisation Workspace; Pi prefix: workflo; Claude Code prefix: mcp___Workflo__Organisation_Workspace__) (1 tools)'
        )
      } finally {
        if (priorBrand === undefined) delete process.env.BRAND_SPACES
        else process.env.BRAND_SPACES = priorBrand
      }
    })

    it('does not add Workflo discovery guidance for unrelated MCP servers', () => {
      manager = new AgentManager(makeMcpDb())

      const md: string = (manager as any).generateAgentsMd([], [], '/tmp/ws', 'agent-1', {
        'configured-server': { type: 'stdio', command: '/bin/configured', args: ['a.js'] }
      })

      expect(md).not.toContain('Organisation Workspace discovery')
    })
  })

  describe('getMemoryFileName', () => {
    it('returns CLAUDE.md for Claude Code agents', () => {
      const mockDb = createMockDb({ coding_agent: 'claude-code' })
      manager = new AgentManager(mockDb)

      const result: string = (manager as any).getMemoryFileName('agent-1')
      expect(result).toBe('CLAUDE.md')
    })

    it('returns AGENTS.md for OpenCode agents', () => {
      const mockDb = createMockDb({ coding_agent: 'opencode' })
      manager = new AgentManager(mockDb)

      const result: string = (manager as any).getMemoryFileName('agent-1')
      expect(result).toBe('AGENTS.md')
    })

    it('returns AGENTS.md for Codex agents', () => {
      const mockDb = createMockDb({ coding_agent: 'codex' })
      manager = new AgentManager(mockDb)

      const result: string = (manager as any).getMemoryFileName('agent-1')
      expect(result).toBe('AGENTS.md')
    })

    it('returns AGENTS.md when no coding_agent is configured', () => {
      const mockDb = createMockDb({})
      manager = new AgentManager(mockDb)

      const result: string = (manager as any).getMemoryFileName('agent-1')
      expect(result).toBe('AGENTS.md')
    })
  })

  describe('lean task context for follow-up messages (not system prompts)', () => {
    const longDescription = 'VERY_LONG_TASK_BRIEF_' + 'x'.repeat(400)

    function makeTaskDb() {
      const mockDb = createMockDb({ system_prompt: 'You are helpful.' }) as any
      mockDb.getTask = vi.fn(() => ({
        id: 'task-1',
        title: 'Ship the feature',
        description: longDescription,
        repos: [],
        skill_ids: [],
        status: 'agent_working',
        agent_id: 'agent-1',
      }))
      mockDb.getMcpServers = vi.fn(() => [])
      return mockDb
    }

    it('buildTaskContextReminder lean omits the full description', () => {
      manager = new AgentManager(makeTaskDb())
      const lean: string = (manager as any).buildTaskContextReminder(
        { id: 'task-1', title: 'Ship the feature', description: longDescription },
        'lean'
      )
      const full: string = (manager as any).buildTaskContextReminder(
        { id: 'task-1', title: 'Ship the feature', description: longDescription },
        'full'
      )

      expect(lean).toContain('Task id: task-1')
      expect(lean).toContain('Ship the feature')
      expect(lean).toContain('get_task')
      expect(lean).toContain('If task-management tools are available')
      expect(lean).not.toContain(longDescription)
      expect(lean).not.toContain('[Workspace Deliverables]')
      expect(lean).toContain('create_artifact')

      expect(full).toContain(longDescription)
      expect(full).toContain('[Workspace Deliverables]')
      expect(full.length).toBeGreaterThan(lean.length)
    })

    // buildSessionConfig's systemPrompt must stay byte-identical for the life of
    // the session so it (and anything positioned after it) stays cache-eligible
    // — see the doc comment on buildSessionConfig / buildTaskContextReminder.
    // It must never vary by task, mode, or call site.
    it('buildSessionConfig never puts task context in systemPrompt — it stays frozen to the agent config', async () => {
      manager = new AgentManager(makeTaskDb())
      vi.mocked(getTaskApiPort).mockReturnValue(4321)

      const config = await (manager as any).buildSessionConfig('agent-1', 'task-1', '/tmp/ws')

      expect(config.systemPrompt).toBe('You are helpful.')
      expect(config.systemPrompt).not.toContain('Task id: task-1')
      expect(config.systemPrompt).not.toContain('Ship the feature')
      expect(config.systemPrompt).not.toContain(longDescription)
      expect(config.systemPrompt).not.toContain('[Workspace Deliverables]')
    })

    describe('doSendAdapterMessage', () => {
      function makeSession(overrides: Record<string, unknown> = {}) {
        return {
          agentId: 'agent-1',
          taskId: 'task-1',
          status: 'idle',
          workspaceDir: undefined,
          adapter: {
            sendPrompt: vi.fn(async () => undefined),
            getStatus: vi.fn(async () => ({ type: 'working' })),
          },
          isTriageSession: false,
          seenMessageIds: new Set<string>(),
          seenPartIds: new Set<string>(),
          partContentLengths: new Map<string, string>(),
          assistantTextKeys: new Set<string>(),
          ...overrides,
        }
      }

      it('notifies task lists when a follow-up message moves a task out of review', async () => {
        const db = makeTaskDb() as any
        const task = { ...db.getTask(), status: TaskStatus.ReadyForReview }
        db.getTask = vi.fn(() => ({ ...task }))
        db.updateTask = vi.fn((_id: string, updates: Record<string, unknown>) => {
          Object.assign(task, updates)
          return { ...task }
        })
        manager = new AgentManager(db)
        vi.mocked(getTaskApiPort).mockReturnValue(4321)
        const events: Array<[string, unknown]> = []
        vi.spyOn(manager as any, 'sendToRenderer').mockImplementation((channel: unknown, data: unknown) => {
          events.push([channel as string, data])
        })

        const session = makeSession()
        ;(manager as any).sessions.set('session-1', session)
        await (manager as any).doSendAdapterMessage(session, 'session-1', 'continue')

        expect(task.status).toBe(TaskStatus.AgentWorking)
        expect(events).toContainEqual(['task:updated', {
          taskId: 'task-1', updates: expect.objectContaining({ status: TaskStatus.AgentWorking })
        }])
      })

      it('appends the lean reminder to the outgoing message, and keeps systemPrompt frozen', async () => {
        manager = new AgentManager(makeTaskDb())
        vi.mocked(getTaskApiPort).mockReturnValue(4321)
        vi.spyOn(manager as any, 'sendToRenderer').mockImplementation(() => undefined)

        const session = makeSession()
        ;(manager as any).sessions.set('session-1', session)

        await (manager as any).doSendAdapterMessage(session, 'session-1', 'hello')

        expect(session.adapter.sendPrompt).toHaveBeenCalledOnce()
        const [, parts, sessionConfig] = (session.adapter.sendPrompt as any).mock.calls[0] as [
          string, Array<{ text: string }>, { systemPrompt?: string }
        ]

        // The reminder travels with the message, not the system prompt.
        expect(parts[0].text).toContain('hello')
        expect(parts[0].text).toContain('Task id: task-1')
        expect(parts[0].text).toContain('get_task')
        expect(parts[0].text).not.toContain(longDescription)

        expect(sessionConfig.systemPrompt).toBe('You are helpful.')
        expect(sessionConfig.systemPrompt).not.toContain('Task id: task-1')

        expect((session as any).taskContextMode).toBe('lean')
      })

      it('escalates to the full reminder in the message when task-management MCP failed to attach — still without touching systemPrompt', async () => {
        manager = new AgentManager(makeTaskDb())
        vi.mocked(getTaskApiPort).mockReturnValue(4321)
        vi.spyOn(manager as any, 'sendToRenderer').mockImplementation(() => undefined)

        const session = makeSession({
          adapter: {
            sendPrompt: vi.fn(async () => undefined),
            getStatus: vi.fn(async () => ({ type: 'working' })),
            getMcpAttachFailures: vi.fn(() => ['task-management']),
          },
        })
        ;(manager as any).sessions.set('session-1', session)

        await (manager as any).doSendAdapterMessage(session, 'session-1', 'hello')

        const [, parts, sessionConfig] = (session.adapter.sendPrompt as any).mock.calls[0] as [
          string, Array<{ text: string }>, { systemPrompt?: string }
        ]

        expect(parts[0].text).toContain('hello')
        expect(parts[0].text).toContain(longDescription)
        expect(parts[0].text).toContain('[Workspace Deliverables]')

        expect(sessionConfig.systemPrompt).toBe('You are helpful.')
        expect(sessionConfig.systemPrompt).not.toContain(longDescription)

        expect((session as any).taskContextMode).toBe('full')
      })
    })
  })
})

describe('AgentManager worktree setup', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockedExistsSync.mockReturnValue(false)
  })

  it('sets up missing repo folders on start even while task is still triaging for GitHub', async () => {
    const mockDb = {
      getTask: vi.fn(() => ({
        id: 'task-1',
        title: 'Triaged Task',
        repos: ['peakflo/20x'],
        status: TaskStatus.Triaging,
        session_id: null,
      })),
      getSetting: vi.fn((key: string) => {
        if (key === 'git_provider') return 'github'
        if (key === 'github_org') return 'peakflo'
        return null
      }),
      getWorkspaceDir: vi.fn(() => '/tmp/workspaces/task-1'),
    } as unknown as ConstructorParameters<typeof AgentManager>[0]

    const manager = new AgentManager(mockDb)
    const githubManager = {
      fetchOrgRepos: vi.fn().mockResolvedValue([{ fullName: 'peakflo/20x', defaultBranch: 'main' }]),
    }
    const worktreeManager = {
      setupWorkspaceForTask: vi.fn().mockResolvedValue('/tmp/workspaces/task-1'),
    }

    manager.setManagers(githubManager as any, worktreeManager as any)

    const workspaceDir = await (manager as any).setupWorktreeIfNeeded('task-1')

    expect(workspaceDir).toBe('/tmp/workspaces/task-1')
    expect(githubManager.fetchOrgRepos).toHaveBeenCalledWith('peakflo')
    expect(worktreeManager.setupWorkspaceForTask).toHaveBeenCalledWith(
      'task-1',
      [{ fullName: 'peakflo/20x', defaultBranch: 'main' }],
      'peakflo',
      'github'
    )
  })

  it('uses GitLab repo discovery when repairing missing repo folders during triage', async () => {
    const mockDb = {
      getTask: vi.fn(() => ({
        id: 'task-1',
        title: 'Triaged Task',
        repos: ['peakflo/20x'],
        status: TaskStatus.Triaging,
        session_id: null,
      })),
      getSetting: vi.fn((key: string) => {
        if (key === 'git_provider') return 'gitlab'
        if (key === 'github_org') return 'peakflo'
        return null
      }),
      getWorkspaceDir: vi.fn(() => '/tmp/workspaces/task-1'),
    } as unknown as ConstructorParameters<typeof AgentManager>[0]

    const manager = new AgentManager(mockDb)
    const githubManager = {
      fetchOrgRepos: vi.fn(),
    }
    const gitlabManager = {
      fetchOrgRepos: vi.fn().mockResolvedValue([{ fullName: 'peakflo/20x', defaultBranch: 'main' }]),
    }
    const worktreeManager = {
      setupWorkspaceForTask: vi.fn().mockResolvedValue('/tmp/workspaces/task-1'),
    }

    manager.setManagers(githubManager as any, worktreeManager as any, gitlabManager as any)

    const workspaceDir = await (manager as any).setupWorktreeIfNeeded('task-1')

    expect(workspaceDir).toBe('/tmp/workspaces/task-1')
    expect(gitlabManager.fetchOrgRepos).toHaveBeenCalledWith('peakflo')
    expect(githubManager.fetchOrgRepos).not.toHaveBeenCalled()
    expect(worktreeManager.setupWorkspaceForTask).toHaveBeenCalledWith(
      'task-1',
      [{ fullName: 'peakflo/20x', defaultBranch: 'main' }],
      'peakflo',
      'gitlab'
    )
  })

  it('falls back to task repo names when fetched repo metadata does not match', async () => {
    const mockDb = {
      getTask: vi.fn(() => ({
        id: 'task-1',
        title: 'Triaged Task',
        repos: ['peakflo/20x'],
        status: TaskStatus.Triaging,
        session_id: null,
      })),
      getSetting: vi.fn((key: string) => {
        if (key === 'git_provider') return 'github'
        if (key === 'github_org') return 'peakflo'
        return null
      }),
      getWorkspaceDir: vi.fn(() => '/tmp/workspaces/task-1'),
    } as unknown as ConstructorParameters<typeof AgentManager>[0]

    const manager = new AgentManager(mockDb)
    const githubManager = {
      fetchOrgRepos: vi.fn().mockResolvedValue([{ fullName: 'peakflo/other-repo', defaultBranch: 'develop' }]),
    }
    const worktreeManager = {
      setupWorkspaceForTask: vi.fn().mockResolvedValue('/tmp/workspaces/task-1'),
    }

    manager.setManagers(githubManager as any, worktreeManager as any)

    const workspaceDir = await (manager as any).setupWorktreeIfNeeded('task-1')

    expect(workspaceDir).toBe('/tmp/workspaces/task-1')
    expect(worktreeManager.setupWorkspaceForTask).toHaveBeenCalledWith(
      'task-1',
      [{ fullName: 'peakflo/20x', defaultBranch: 'main' }],
      'peakflo',
      'github'
    )
  })

  it('uses configured org when task repo tag omits the org prefix', async () => {
    const mockDb = {
      getTask: vi.fn(() => ({
        id: 'task-1',
        title: 'Triaged Task',
        repos: ['20x'],
        status: TaskStatus.Triaging,
        session_id: null,
      })),
      getSetting: vi.fn((key: string) => {
        if (key === 'git_provider') return 'github'
        if (key === 'github_org') return 'peakflo'
        return null
      }),
      getWorkspaceDir: vi.fn(() => '/tmp/workspaces/task-1'),
    } as unknown as ConstructorParameters<typeof AgentManager>[0]

    const manager = new AgentManager(mockDb)
    const githubManager = {
      fetchOrgRepos: vi.fn().mockResolvedValue([]),
    }
    const worktreeManager = {
      setupWorkspaceForTask: vi.fn().mockResolvedValue('/tmp/workspaces/task-1'),
    }

    manager.setManagers(githubManager as any, worktreeManager as any)

    const workspaceDir = await (manager as any).setupWorktreeIfNeeded('task-1')

    expect(workspaceDir).toBe('/tmp/workspaces/task-1')
    expect(worktreeManager.setupWorkspaceForTask).toHaveBeenCalledWith(
      'task-1',
      [{ fullName: 'peakflo/20x', defaultBranch: 'main' }],
      'peakflo',
      'github'
    )
  })
})

describe('AgentManager OS notifications', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    notificationInstances.length = 0
  })

  function createManagerWithWindow(opts: { isFocused: boolean; isDestroyed?: boolean }) {
    const mockDb = createMockDb({})
    const mgr = new AgentManager(mockDb)
    const mockWindow = {
      isDestroyed: vi.fn(() => opts.isDestroyed ?? false),
      isFocused: vi.fn(() => opts.isFocused),
      show: vi.fn(),
      focus: vi.fn(),
      webContents: { send: vi.fn() },
    }
    mgr.setMainWindow(mockWindow as any)
    return { mgr, mockWindow }
  }

  it('shows notification when status transitions from working to idle and window is not focused', () => {
    const { mgr } = createManagerWithWindow({ isFocused: false })

    ;(mgr as any).sendToRenderer('agent:status', {
      sessionId: 's1', agentId: 'a1', taskId: 'task-1', status: SessionStatus.WORKING
    })
    ;(mgr as any).sendToRenderer('agent:status', {
      sessionId: 's1', agentId: 'a1', taskId: 'task-1', status: SessionStatus.IDLE
    })

    expect(notificationInstances).toHaveLength(1)
    expect(notificationInstances[0].opts.title).toBe('Agent finished')
    expect(notificationInstances[0].opts.body).toContain('Test Task')
    expect(notificationInstances[0].show).toHaveBeenCalled()
  })

  it('sends one question push and a question (not finished) desktop alert when the turn ends on a question', () => {
    const { mgr } = createManagerWithWindow({ isFocused: false })
    vi.spyOn(mgr as any, 'persistTranscriptEvent').mockImplementation(() => undefined)
    ;(mgr as any).sendToRenderer('agent:status', { sessionId: 's1', taskId: 'task-1', status: SessionStatus.WORKING })
    const question = { id: 'tool-1', partType: 'question', tool: { name: 'AskUserQuestion', status: 'pending' } }
    ;(mgr as any).sendToRenderer('agent:output-batch', { sessionId: 's1', taskId: 'task-1', messages: [question] })
    ;(mgr as any).sendToRenderer('agent:output-batch', { sessionId: 's1', taskId: 'task-1', messages: [question, { ...question, update: true, tool: { ...question.tool, status: 'completed' } }] })
    ;(mgr as any).sendToRenderer('agent:status', { sessionId: 's1', taskId: 'task-1', status: SessionStatus.IDLE })
    expect(sendMobilePush).toHaveBeenCalledTimes(1)
    expect(sendMobilePush).toHaveBeenCalledWith(expect.anything(), 'question', 'task-1', 'Test Task')
    expect(notificationInstances).toHaveLength(1)
    expect(notificationInstances[0].opts.title).toBe('Agent has a question')
    expect(notificationInstances[0].opts.body).toContain('Test Task')
  })

  it('keeps phone notifications quiet while the desktop window is focused', () => {
    const { mgr } = createManagerWithWindow({ isFocused: true })
    vi.spyOn(mgr as any, 'persistTranscriptEvent').mockImplementation(() => undefined)
    ;(mgr as any).sendToRenderer('agent:status', { sessionId: 's1', taskId: 'task-1', status: SessionStatus.WORKING })
    ;(mgr as any).sendToRenderer('agent:output', { sessionId: 's1', taskId: 'task-1', data: { id: 'tool-1', partType: 'question', tool: { name: 'AskUserQuestion', status: 'pending' } } })
    ;(mgr as any).sendToRenderer('agent:status', { sessionId: 's1', taskId: 'task-1', status: SessionStatus.IDLE })
    expect(sendMobilePush).not.toHaveBeenCalled()
  })

  it('shows notification when status transitions from working to waiting_approval and window is not focused', () => {
    const { mgr } = createManagerWithWindow({ isFocused: false })

    ;(mgr as any).sendToRenderer('agent:status', {
      sessionId: 's1', agentId: 'a1', taskId: 'task-1', status: SessionStatus.WORKING
    })
    ;(mgr as any).sendToRenderer('agent:status', {
      sessionId: 's1', agentId: 'a1', taskId: 'task-1', status: SessionStatus.WAITING_APPROVAL
    })

    expect(notificationInstances).toHaveLength(1)
    expect(notificationInstances[0].opts.title).toBe('Agent needs approval')
    expect(notificationInstances[0].opts.body).toContain('Test Task')
    expect(notificationInstances[0].show).toHaveBeenCalled()
  })

  it('does NOT show notification when window is focused', () => {
    const { mgr } = createManagerWithWindow({ isFocused: true })

    ;(mgr as any).sendToRenderer('agent:status', {
      sessionId: 's1', agentId: 'a1', taskId: 'task-1', status: SessionStatus.WORKING
    })
    ;(mgr as any).sendToRenderer('agent:status', {
      sessionId: 's1', agentId: 'a1', taskId: 'task-1', status: SessionStatus.IDLE
    })

    expect(notificationInstances).toHaveLength(0)
  })

  it('does NOT show notification when status does not transition from working', () => {
    const { mgr } = createManagerWithWindow({ isFocused: false })

    ;(mgr as any).sendToRenderer('agent:status', {
      sessionId: 's1', agentId: 'a1', taskId: 'task-1', status: SessionStatus.IDLE
    })
    ;(mgr as any).sendToRenderer('agent:status', {
      sessionId: 's1', agentId: 'a1', taskId: 'task-1', status: SessionStatus.IDLE
    })

    expect(notificationInstances).toHaveLength(0)
  })

  it('does NOT show notification for subtask of a completed parent task', () => {
    const mockDb = createMockDb({})
    // Override getTask to return a subtask with a completed parent
    mockDb.getTask = vi.fn((id: string) => {
      if (id === 'subtask-1') {
        return { id: 'subtask-1', title: 'Subtask', parent_task_id: 'parent-1', repos: [], skill_ids: [] }
      }
      if (id === 'parent-1') {
        return { id: 'parent-1', title: 'Parent Task', status: TaskStatus.Completed, repos: [], skill_ids: [] }
      }
      return null
    }) as any
    const mgr = new AgentManager(mockDb)
    const mockWindow = {
      isDestroyed: vi.fn(() => false),
      isFocused: vi.fn(() => false),
      show: vi.fn(),
      focus: vi.fn(),
      webContents: { send: vi.fn() },
    }
    mgr.setMainWindow(mockWindow as any)

    ;(mgr as any).sendToRenderer('agent:status', {
      sessionId: 's1', agentId: 'a1', taskId: 'subtask-1', status: SessionStatus.WORKING
    })
    ;(mgr as any).sendToRenderer('agent:status', {
      sessionId: 's1', agentId: 'a1', taskId: 'subtask-1', status: SessionStatus.IDLE
    })

    expect(notificationInstances).toHaveLength(0)
  })

  it('shows notification for subtask of a non-completed parent task', () => {
    const mockDb = createMockDb({})
    mockDb.getTask = vi.fn((id: string) => {
      if (id === 'subtask-1') {
        return { id: 'subtask-1', title: 'Subtask', parent_task_id: 'parent-1', repos: [], skill_ids: [] }
      }
      if (id === 'parent-1') {
        return { id: 'parent-1', title: 'Parent Task', status: TaskStatus.AgentWorking, repos: [], skill_ids: [] }
      }
      return null
    }) as any
    const mgr = new AgentManager(mockDb)
    const mockWindow = {
      isDestroyed: vi.fn(() => false),
      isFocused: vi.fn(() => false),
      show: vi.fn(),
      focus: vi.fn(),
      webContents: { send: vi.fn() },
    }
    mgr.setMainWindow(mockWindow as any)

    ;(mgr as any).sendToRenderer('agent:status', {
      sessionId: 's1', agentId: 'a1', taskId: 'subtask-1', status: SessionStatus.WORKING
    })
    ;(mgr as any).sendToRenderer('agent:status', {
      sessionId: 's1', agentId: 'a1', taskId: 'subtask-1', status: SessionStatus.IDLE
    })

    expect(notificationInstances).toHaveLength(1)
    expect(notificationInstances[0].opts.title).toBe('Agent finished')
    expect(notificationInstances[0].opts.body).toContain('Subtask')
  })

  it('clicking notification brings the window to focus', () => {
    const { mgr, mockWindow } = createManagerWithWindow({ isFocused: false })

    ;(mgr as any).sendToRenderer('agent:status', {
      sessionId: 's1', agentId: 'a1', taskId: 'task-1', status: SessionStatus.WORKING
    })
    ;(mgr as any).sendToRenderer('agent:status', {
      sessionId: 's1', agentId: 'a1', taskId: 'task-1', status: SessionStatus.IDLE
    })

    expect(notificationInstances).toHaveLength(1)
    const clickHandler = notificationInstances[0]._listeners.get('click')
    expect(clickHandler).toBeDefined()
    clickHandler!()

    expect(mockWindow.show).toHaveBeenCalled()
    expect(mockWindow.focus).toHaveBeenCalled()
  })
})

describe('AgentManager implicit resume behavior', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('preserves the conversation when resume fails with an active writer', async () => {
    const task = { id: 'task-1', agent_id: 'agent-1', session_id: 'original-session' }
    const db = {
      ...createMockDb(),
      getTask: vi.fn(() => task),
      updateTask: vi.fn(),
    } as unknown as ConstructorParameters<typeof AgentManager>[0]
    const manager = new AgentManager(db)
    vi.spyOn(manager as any, 'getAdapter').mockReturnValue({})
    vi.spyOn(manager as any, 'resumeAdapterSession').mockRejectedValue(
      new Error('thread-store conflict: thread original-session already has an active writer')
    )
    const start = vi.spyOn(manager, 'startSession')
    const send = vi.spyOn(manager as any, 'doSendAdapterMessage')

    await expect(manager.sendMessage('original-session', 'continue', 'task-1', 'agent-1'))
      .rejects.toThrow('The existing session has been preserved')

    expect(start).not.toHaveBeenCalled()
    expect(send).not.toHaveBeenCalled()
    expect(db.updateTask).not.toHaveBeenCalled()
    expect(task.session_id).toBe('original-session')
  })

  it('does NOT push a transcript replay to the renderer when sendMessage implicitly resumes a session', async () => {
    const mockDb = {
      getTask: vi.fn(() => ({
        id: 'task-1',
        title: 'Test Task',
        agent_id: 'agent-1',
        session_id: 'persisted-session-id',
      })),
      getAgent: vi.fn(() => ({
        id: 'agent-1',
        name: 'Test Agent',
        config: { coding_agent: 'codex' },
      })),
      getWorkspaceDir: vi.fn(() => '/tmp/test-workspace'),
      updateTask: vi.fn(),
      getMcpServer: vi.fn(() => null),
      getSecretsByIds: vi.fn(() => []),
      getSecretsWithValues: vi.fn(() => []),
      getSetting: vi.fn(() => null),
      setSetting: vi.fn(),
      deleteSetting: vi.fn(),
    } as unknown as ConstructorParameters<typeof AgentManager>[0]

    const manager = new AgentManager(mockDb)
    const adapter = {
      initialize: vi.fn(async () => undefined),
      resumeSession: vi.fn(async () => ([
        { id: 'msg-1', role: 'assistant', parts: [{ id: 'part-1', type: 'text', text: 'Hello' }] }
      ]))
    }

    vi.spyOn(manager as any, 'getAdapter').mockReturnValue(adapter)
    vi.spyOn(manager as any, 'buildMcpServersForAdapter').mockResolvedValue({})
    vi.spyOn(manager as any, 'setupSecretSession').mockReturnValue(null)
    vi.spyOn(manager as any, 'buildSecretsSystemPrompt').mockReturnValue('')

    const sendToRendererSpy = vi.spyOn(manager as any, 'sendToRenderer').mockImplementation(() => undefined)
    const doSendAdapterMessageSpy = vi.spyOn(manager as any, 'doSendAdapterMessage').mockResolvedValue(undefined)

    await manager.sendMessage('missing-live-session', 'root cause ?', 'task-1', 'agent-1')

    expect(adapter.resumeSession).toHaveBeenCalledOnce()
    expect(doSendAdapterMessageSpy).toHaveBeenCalledOnce()

    // Resume no longer replays the transcript to clients. Clients render the
    // durable projection (snapshot + `transcript:changed` deltas), so a resume
    // must not re-emit historical messages as a stream (which caused reorder /
    // duplication on send-after-idle).
    const outputBatchEvents = sendToRendererSpy.mock.calls.filter(([channel]) => channel === 'agent:output-batch')
    expect(outputBatchEvents).toHaveLength(0)
  })

  it('does NOT push a transcript replay during explicit resume', async () => {
    const mockDb = {
      getTask: vi.fn(() => ({
        id: 'task-1',
        title: 'Test Task',
      })),
      getAgent: vi.fn(() => ({
        id: 'agent-1',
        name: 'Test Agent',
        config: { coding_agent: 'codex' },
      })),
      getWorkspaceDir: vi.fn(() => '/tmp/test-workspace'),
      updateTask: vi.fn(),
      getMcpServer: vi.fn(() => null),
      getSecretsByIds: vi.fn(() => []),
      getSecretsWithValues: vi.fn(() => []),
      getSetting: vi.fn(() => null),
      setSetting: vi.fn(),
    } as unknown as ConstructorParameters<typeof AgentManager>[0]

    const manager = new AgentManager(mockDb)
    const adapter = {
      initialize: vi.fn(async () => undefined),
      resumeSession: vi.fn(async () => ([{
        id: 'msg-1',
        role: MessageRole.ASSISTANT,
        parts: [{ id: 'part-1', type: MessagePartType.TEXT, text: 'Earlier reply' }]
      }]))
    }

    vi.spyOn(manager as any, 'getAdapter').mockReturnValue(adapter)
    vi.spyOn(manager as any, 'buildMcpServersForAdapter').mockResolvedValue({})
    vi.spyOn(manager as any, 'setupSecretSession').mockReturnValue(null)
    vi.spyOn(manager as any, 'buildSecretsSystemPrompt').mockReturnValue('')

    const sendToRendererSpy = vi.spyOn(manager as any, 'sendToRenderer').mockImplementation(() => undefined)

    await manager.resumeSession('agent-1', 'task-1', 'persisted-session-id')

    // Resume seeds only the in-memory dedup state; it never streams historical
    // messages to clients. The projection (snapshot + deltas) is the render source.
    const outputBatchEvents = sendToRendererSpy.mock.calls.filter(([channel]) => channel === 'agent:output-batch')
    expect(outputBatchEvents).toHaveLength(0)
  })
})

describe('AgentManager MCP server routing', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  function makeTaskManagementDb(): ConstructorParameters<typeof AgentManager>[0] {
    return {
      getTask: vi.fn((id: string) => ({ id, parent_task_id: id === 'task-child' ? 'task-parent' : null })),
      getAgent: vi.fn(() => ({ id: 'agent-1', name: 'Agent', config: { mcp_servers: ['task-management-id'] } })),
      getMcpServer: vi.fn(() => ({
        id: 'task-management-id',
        name: 'task-management',
        type: 'local',
        command: 'node',
        args: ['task-management-mcp.js'],
        environment: {}
      })),
      getMcpServers: vi.fn(() => ([{
        id: 'task-management-id',
        name: 'task-management',
        type: 'local',
        command: 'node',
        args: ['task-management-mcp.js'],
        environment: {}
      }]))
    } as unknown as ConstructorParameters<typeof AgentManager>[0]
  }

  it('pins artifact MCP tools to the current task without restricting task orchestration', async () => {
    vi.mocked(getTaskApiPort).mockReturnValue(4321)
    const manager = new AgentManager(makeTaskManagementDb())

    const mcpServers = await (manager as any).buildMcpServersForAdapter('agent-1', {
      sessionTaskId: 'task-current',
      artifactTaskId: 'task-current'
    })

    // The scope now travels in the URL. No child process is spawned, so there is
    // no command and no environment to carry it.
    const entry = mcpServers['task-management']
    expect(entry.type).toBe('http')
    expect(entry.command).toBeUndefined()
    const url = new URL(entry.url)
    expect(url.pathname).toBe('/mcp')
    expect(url.searchParams.get('artifact')).toBeNull()
    expect(url.searchParams.get('session')).toBeTruthy()
    expect(entry.headers.Authorization).not.toBe('Bearer test-task-api-token')
    expect(url.searchParams.get('task')).toBeNull()
    expect(url.searchParams.get('parent')).toBeNull()
  })

  it('keeps the subtask scope in the token registry, outside the URL', async () => {
    vi.mocked(getTaskApiPort).mockReturnValue(4321)
    const manager = new AgentManager(makeTaskManagementDb())

    const mcpServers = await (manager as any).buildMcpServersForAdapter('agent-1', {
      sessionTaskId: 'task-child',
      taskScope: { taskId: 'task-child', parentTaskId: 'task-parent' },
      artifactTaskId: 'task-child'
    })

    const url = new URL(mcpServers['task-management'].url)
    expect(url.searchParams.get('task')).toBeNull()
    expect(url.searchParams.get('session')).toBeTruthy()
    expect(url.searchParams.get('parent')).toBeNull()
    // Redundant when it equals the task, so it is left out.
    expect(url.searchParams.get('artifact')).toBeNull()
  })

  it('probes the built-in task-management server over HTTP instead of spawning its stored node command', async () => {
    vi.mocked(getTaskApiPort).mockReturnValue(4321)
    const { waitForTaskApiServer } = await import('./task-api-server')
    vi.mocked(waitForTaskApiServer).mockResolvedValue(4321)
    const { spawn } = await import('child_process')
    const jsonResponse = (body: unknown): Response => new Response(JSON.stringify(body), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    })
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const { method } = JSON.parse(String(init?.body))
      if (method === 'initialize') return jsonResponse({ jsonrpc: '2.0', id: 1, result: {} })
      if (method === 'tools/list') {
        return jsonResponse({ jsonrpc: '2.0', id: 2, result: { tools: [{ name: 'list_tasks', description: 'List tasks' }] } })
      }
      return new Response(null, { status: 202 })
    })
    vi.stubGlobal('fetch', fetchMock)
    try {
      const manager = new AgentManager(makeTaskManagementDb())
      const result = await manager.testMcpServer({
        name: 'task-management',
        type: 'local',
        command: 'node',
        args: ['/Applications/20x.app/Contents/Resources/app.asar.unpacked/out/main/mcp-servers/task-management-mcp.js'],
        environment: {}
      })

      expect(spawn).not.toHaveBeenCalled()
      expect(fetchMock.mock.calls[0][0]).toBe('http://127.0.0.1:4321/mcp')
      expect(result).toEqual({
        status: 'connected',
        toolCount: 1,
        tools: [{ name: 'list_tasks', description: 'List tasks' }]
      })
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('reports the built-in task-management server as failed when the Task API server is down', async () => {
    vi.mocked(getTaskApiPort).mockReturnValue(null)
    const { waitForTaskApiServer } = await import('./task-api-server')
    vi.mocked(waitForTaskApiServer).mockResolvedValue(null)
    const { spawn } = await import('child_process')
    const manager = new AgentManager(makeTaskManagementDb())

    const result = await manager.testMcpServer({ name: 'task-management', type: 'local', command: 'node', args: [] })

    expect(spawn).not.toHaveBeenCalled()
    expect(result).toEqual({ status: 'failed', error: 'Task API server is not running' })
  })

  it('builds the identical config on every call, so a resume does not change it', async () => {
    vi.mocked(getTaskApiPort).mockReturnValue(4321)
    const manager = new AgentManager(makeTaskManagementDb())
    const opts = { sessionTaskId: 'task-child', taskScope: { taskId: 'task-child', parentTaskId: 'task-parent' } }

    const first = await (manager as any).buildMcpServersForAdapter('agent-1', opts)
    const second = await (manager as any).buildMcpServersForAdapter('agent-1', opts)

    expect(first['task-management']).toEqual(second['task-management'])
  })

  it('omits task-management when the task API has no port, instead of offering a broken server', async () => {
    vi.mocked(getTaskApiPort).mockReturnValue(undefined as unknown as number)
    const manager = new AgentManager(makeTaskManagementDb())

    const mcpServers = await (manager as any).buildMcpServersForAdapter('agent-1', { ensureTaskManagement: true })

    expect(mcpServers['task-management']).toBeUndefined()
  })

  it('gives OAuth and static-header servers only the session credential, with no direct fallback', async () => {
    const db = makeTaskManagementDb() as any
    const row = { id: 'oauth-row', name: 'Synthetic OAuth', type: 'remote', url: 'https://example.invalid/mcp',
      headers: { Authorization: 'Bearer stale-real-token', 'X-Api-Key': 'synthetic-static-secret' }, oauth_metadata: { resource_url: 'https://example.invalid/mcp' } }
    db.getAgent.mockReturnValue({ id: 'agent-1', config: { mcp_servers: [row.id] } })
    db.getMcpServer.mockReturnValue(row)
    const getToken = vi.fn(async () => 'synthetic-live-oauth-token')
    const manager = new AgentManager(db)
    manager.setOAuthManager({ getValidMcpServerToken: getToken } as any)
    const servers = await (manager as any).buildMcpServersForAdapter('agent-1', { sessionTaskId: 'task-current' })
    expect(servers['Synthetic OAuth'].url).toBe('http://127.0.0.1:4567/oauth-row')
    expect(JSON.stringify(servers)).not.toMatch(/stale-real-token|synthetic-static-secret|synthetic-live-oauth-token/)
    expect(getToken).not.toHaveBeenCalled()
    const registration = vi.mocked(registerMcpProxyTarget).mock.lastCall!
    expect(registration[4]).toEqual({ 'X-Api-Key': 'synthetic-static-secret' })
    await registration[3]!('synthetic-rejected-token')
    expect(getToken).toHaveBeenCalledWith('oauth-row', 'synthetic-rejected-token')
    vi.mocked(getMcpAuthProxyPort).mockReturnValueOnce(null)
    const output = vi.spyOn(manager as any, 'sendToRenderer')
    expect(await (manager as any).buildMcpServersForAdapter('agent-1', { sessionTaskId: 'task-current' })).not.toHaveProperty('Synthetic OAuth')
    vi.mocked(registerMcpProxyTarget).mockReturnValueOnce(null)
    expect(await (manager as any).buildMcpServersForAdapter('agent-1', { sessionTaskId: 'task-current' })).not.toHaveProperty('Synthetic OAuth')
    expect(output).toHaveBeenCalledWith('agent:output', expect.objectContaining({ taskId: 'task-current', data: expect.objectContaining({ content: expect.stringContaining('not attached') }) }))
    expect(output.mock.calls.filter(([channel]) => channel === 'agent:output')).toHaveLength(1)
    ;(manager as any).revokeMcpCredential('agent-1', 'task-current')
    vi.mocked(registerMcpProxyTarget).mockReturnValueOnce(null)
    await (manager as any).buildMcpServersForAdapter('agent-1', { sessionTaskId: 'task-current' })
    expect(output.mock.calls.filter(([channel]) => channel === 'agent:output')).toHaveLength(2)
  })

  it('canonicalizes [Workflo] server URLs with the flag off', async () => {
    const mockDb = {
      getTask: vi.fn(() => ({ id: 'synthetic-task', parent_task_id: null })),
      getAgent: vi.fn(() => ({
        id: 'agent-1',
        name: 'OPS L2',
        config: { mcp_servers: ['workflo-stage-server'] }
      })),
      getMcpServer: vi.fn(() => ({
        id: 'workflo-stage-server',
        name: '[Workflo] Organisation Workspace',
        type: 'remote',
        url: 'https://stage-api.peakflo.ai/api/mcp/dev/mcp',
        headers: {},
        oauth_metadata: {},
        source: 'enterprise'
      }))
    } as unknown as ConstructorParameters<typeof AgentManager>[0]
    const manager = new AgentManager(mockDb)
    manager.setEnterpriseAuth({
      getApiUrl: vi.fn(() => 'https://api.peakflo.ai'),
      getJwt: vi.fn(async () => 'fresh-prod-jwt')
    } as any)

    const servers = await (manager as any).buildMcpServersForAdapter('agent-1', { sessionTaskId: 'synthetic-task' })
    expect(servers['[Workflo] Organisation Workspace']).toMatchObject({
      type: 'http',
      url: 'http://127.0.0.1:4567/workflo-stage-server',
      headers: { Authorization: expect.stringMatching(/^Bearer /) }
    })
  })

  it('keeps the workflo tool namespace after the enterprise MCP label becomes Spaces', async () => {
    const mockDb = {
      getTask: vi.fn(() => ({ id: 'synthetic-task', parent_task_id: null })),
      getAgent: vi.fn(() => ({
        id: 'agent-1',
        name: 'OPS L2',
        config: {
          mcp_servers: ['workflo-stage-server']
        }
      })),
      getMcpServer: vi.fn(() => ({
        id: 'workflo-stage-server',
        name: '[Spaces] Organisation Workspace',
        type: 'remote',
        url: 'https://stage-api.peakflo.ai/api/mcp/dev/mcp',
        headers: {},
        oauth_metadata: {},
        source: 'enterprise',
      })),
    } as unknown as ConstructorParameters<typeof AgentManager>[0]

    const manager = new AgentManager(mockDb)
    manager.setEnterpriseAuth({
      getApiUrl: vi.fn(() => 'https://api.peakflo.ai'),
      getJwt: vi.fn(async () => 'fresh-prod-jwt'),
    } as any)

    const mcpServers = await (manager as any).buildMcpServersForAdapter('agent-1', { sessionTaskId: 'synthetic-task' })

    expect(mcpServers['[Workflo] Organisation Workspace']).toMatchObject({
      type: 'http',
      url: 'http://127.0.0.1:4567/workflo-stage-server',
      headers: { Authorization: expect.stringMatching(/^Bearer /) },
    })
    expect(mcpServers['[Spaces] Organisation Workspace']).toBeUndefined()
  })

  it('does NOT auto-manage a user-sourced MCP, even when name and URL look like the enterprise one (provenance check)', async () => {
    // Regression — the primary tenant-leak fix.
    // A user-added MCP whose `source` is 'user' must never be hijacked, no
    // matter what its name or URL looks like. Before Phase 1 this was a
    // name/path heuristic and any "*workflo*" name + /api/mcp/dev/mcp path
    // got auto-managed → tenant leak. Now identification is provenance-only.
    const mockDb = {
      getTask: vi.fn(() => ({ id: 'synthetic-task', parent_task_id: null })),
      getAgent: vi.fn(() => ({
        id: 'agent-1',
        name: 'OPS L2',
        config: {
          mcp_servers: ['tan-insurance-workflo'],
        },
      })),
      getMcpServer: vi.fn(() => ({
        id: 'tan-insurance-workflo',
        name: '[Workflo] Organisation Workspace',  // user copied the canonical name
        type: 'remote',
        url: 'https://stage-api.peakflo.ai/api/mcp/dev/mcp',  // and the canonical URL
        headers: {},
        oauth_metadata: {},
        source: 'user',  // but it was added by the user, not by enterprise sync
      })),
    } as unknown as ConstructorParameters<typeof AgentManager>[0]

    const manager = new AgentManager(mockDb)
    manager.setEnterpriseAuth({
      getApiUrl: vi.fn(() => 'https://api.peakflo.ai'),
      getJwt: vi.fn(async () => 'fresh-prod-jwt-for-tenant-b'),
    } as any)

    const mcpServers = await (manager as any).buildMcpServersForAdapter('agent-1', { sessionTaskId: 'synthetic-task' })

    expect(mcpServers['[Workflo] Organisation Workspace']).toMatchObject({
      type: 'http',
      // URL is NOT rewritten — user pointed at stage, request goes to stage
      url: 'https://stage-api.peakflo.ai/api/mcp/dev/mcp',
    })
    // No Authorization injected — user didn't set one and the proxy is not invoked
    expect(mcpServers['[Workflo] Organisation Workspace'].headers).not.toHaveProperty('Authorization')
  })

  it('respects a user-supplied Authorization header even when an enterprise-sourced row carries one (defence-in-depth)', async () => {
    // Defence-in-depth: even if a row is somehow mislabelled as 'enterprise'
    // but the user/sync wrote an Authorization header, honour their explicit
    // credential and skip the auto-manage path.
    const mockDb = {
      getTask: vi.fn(() => ({ id: 'synthetic-task', parent_task_id: null })),
      getAgent: vi.fn(() => ({
        id: 'agent-1',
        name: 'OPS L2',
        config: {
          mcp_servers: ['tan-insurance-workflo'],
        },
      })),
      getMcpServer: vi.fn(() => ({
        id: 'tan-insurance-workflo',
        name: 'Tan Insurance MCP workflo',
        type: 'remote',
        url: 'https://stage-api.peakflo.ai/api/mcp/dev/mcp',
        headers: { Authorization: 'Bearer pfwf_tenant_a_key' },
        oauth_metadata: {},
        source: 'enterprise',
      })),
    } as unknown as ConstructorParameters<typeof AgentManager>[0]

    const manager = new AgentManager(mockDb)
    manager.setEnterpriseAuth({
      getApiUrl: vi.fn(() => 'https://api.peakflo.ai'),
      getJwt: vi.fn(async () => 'fresh-prod-jwt-for-tenant-b'),
    } as any)

    const mcpServers = await (manager as any).buildMcpServersForAdapter('agent-1', { sessionTaskId: 'synthetic-task' })

    expect(mcpServers['Tan Insurance MCP workflo']).toMatchObject({
      type: 'http',
      url: 'http://127.0.0.1:4567/tan-insurance-workflo',
      headers: { Authorization: expect.not.stringContaining('pfwf_tenant_a_key') },
    })
  })
})

/**
 * A task told to finish without review must finish with no window open.
 *
 * This used to be done by the renderer, watching for ready_for_review — so a
 * task could only self-resolve while a window happened to be open. An agent
 * driving 20x through MCP would leave it in review for ever.
 */
describe('AgentManager transitionToIdle — completing without review', () => {
  function makeDb(taskOverrides: Record<string, unknown> = {}) {
    const task = {
      id: 'task-1',
      title: 'Self-resolving task',
      repos: [],
      skill_ids: [],
      status: TaskStatus.AgentWorking,
      source_id: null,
      output_fields: [],
      auto_complete_without_review: true,
      ...taskOverrides,
    }
    return {
      getTask: vi.fn(() => task),
      getAgent: vi.fn(() => ({ id: 'agent-1', name: 'Test Agent', config: {} })),
      getWorkspaceDir: vi.fn(() => '/tmp/test-workspace'),
      getSkills: vi.fn(() => []),
      getSkillsByIds: vi.fn(() => []),
      getSkillByName: vi.fn(() => null),
      getMcpServer: vi.fn(() => null),
      getSecretsByIds: vi.fn(() => []),
      getSetting: vi.fn(() => null),
      updateTask: vi.fn(),
      getTranscriptParts: vi.fn(() => [] as Array<{ role: string; content: string }>),
      // A parent is never completed while a child is unfinished, so the
      // completion path always asks for subtasks.
      getSubtasks: vi.fn(() => [] as unknown[]),
    } as unknown as ConstructorParameters<typeof AgentManager>[0]
  }

  function setup(mockDb: ReturnType<typeof makeDb>) {
    const mgr = new AgentManager(mockDb)
    vi.spyOn(mgr as any, 'sendToRenderer').mockImplementation(() => undefined)
    vi.spyOn(mgr as any, 'extractOutputValues').mockResolvedValue(undefined)
    vi.spyOn(mgr as any, 'autoEnableHeartbeat').mockImplementation(() => undefined)
    const session = {
      id: 'session-1',
      agentId: 'agent-1',
      taskId: 'task-1',
      status: 'working',
      createdAt: new Date(),
      seenMessageIds: new Set<string>(),
      seenPartIds: new Set<string>(),
      partContentLengths: new Map<string, string>(),
    }
    ;(mgr as any).sessions.set('session-1', session)
    return { mgr, session }
  }

  it('completes a source-less task in main when the flag is set', async () => {
    const mockDb = makeDb({ auto_complete_without_review: true })
    const { mgr, session } = setup(mockDb)
    await (mgr as any).transitionToIdle('session-1', session)
    expect(mockDb.updateTask).toHaveBeenCalledWith('task-1', { status: TaskStatus.Completed })
    expect(mockDb.updateTask).not.toHaveBeenCalledWith('task-1', { status: TaskStatus.ReadyForReview })
  })
  it('leaves a source-less task in review when the flag is off', async () => {
    const mockDb = makeDb({ auto_complete_without_review: false })
    const { mgr, session } = setup(mockDb)
    await (mgr as any).transitionToIdle('session-1', session)
    expect(mockDb.updateTask).toHaveBeenCalledWith('task-1', { status: TaskStatus.ReadyForReview })
    expect(mockDb.updateTask).not.toHaveBeenCalledWith('task-1', { status: TaskStatus.Completed })
  })
  it('leaves a source-linked task in review even with the flag set', async () => {
    const mockDb = makeDb({ source_id: 'source-1' })
    const { mgr, session } = setup(mockDb)
    const executeAction = vi.fn(); mgr.setSyncManager({ executeAction } as never)
    await (mgr as any).transitionToIdle('session-1', session)
    expect(mockDb.updateTask).toHaveBeenCalledWith('task-1', { status: TaskStatus.ReadyForReview })
    expect(mockDb.updateTask).not.toHaveBeenCalledWith('task-1', { status: TaskStatus.Completed })
    expect(executeAction).not.toHaveBeenCalled()
  })
  /** The same completion has to be reachable without a session.
   *
   * A task can land in ready_for_review by routes that never run
   * transitionToIdle — a coordinator marking its parent once every subtask is
   * done, an MCP client setting the status, the mobile API. Those routes used
   * to ignore auto_complete_without_review entirely, which is why a recurring
   * task could reach review and then sit there for ever.
   */
  describe('completeTaskWithoutReview — no session required', () => {
    it('completes a source-less task that no session is attached to', async () => {
      const mockDb = makeDb({ status: TaskStatus.ReadyForReview })
      const mgr = new AgentManager(mockDb)
      vi.spyOn(mgr as any, 'sendToRenderer').mockImplementation(() => undefined)

      await expect(mgr.completeTaskWithoutReview('task-1')).resolves.toBe(true)

      expect(mockDb.updateTask).toHaveBeenCalledWith('task-1', { status: TaskStatus.Completed })
    })

    it('refuses a source-linked task and touches nothing', async () => {
      const mockDb = makeDb({ status: TaskStatus.ReadyForReview, source_id: 'source-1' })
      const mgr = new AgentManager(mockDb)
      vi.spyOn(mgr as any, 'sendToRenderer').mockImplementation(() => undefined)

      await expect(mgr.completeTaskWithoutReview('task-1')).resolves.toBe(false)

      expect(mockDb.updateTask).not.toHaveBeenCalled()
    })

    it('does nothing for a task that no longer exists', async () => {
      const mockDb = makeDb()
      ;(mockDb.getTask as any).mockReturnValue(undefined)
      const mgr = new AgentManager(mockDb)
      vi.spyOn(mgr as any, 'sendToRenderer').mockImplementation(() => undefined)

      await expect(mgr.completeTaskWithoutReview('task-gone')).resolves.toBe(false)

      expect(mockDb.updateTask).not.toHaveBeenCalled()
    })
  })
})

describe('AgentManager transitionToIdle — enterprise task completion after feedback', () => {
  function createEnterpriseTaskDb(taskOverrides: Record<string, unknown> = {}) {
    const task = {
      id: 'task-1',
      title: 'Enterprise Task',
      repos: [],
      skill_ids: [],
      status: TaskStatus.AgentLearning,
      source_id: 'source-1',
      output_fields: [],
      ...taskOverrides,
    }
    return {
      getTask: vi.fn(() => task),
      getAgent: vi.fn(() => ({ id: 'agent-1', name: 'Test Agent', config: {} })),
      getWorkspaceDir: vi.fn(() => '/tmp/test-workspace'),
      getSkills: vi.fn(() => []),
      getSkillsByIds: vi.fn(() => []),
      getSkillByName: vi.fn(() => null),
      getMcpServer: vi.fn(() => null),
      getSecretsByIds: vi.fn(() => []),
      getSetting: vi.fn(() => null),
      updateTask: vi.fn(),
      getTranscriptParts: vi.fn(() => [] as Array<{ role: string; content: string }>),
      // A parent is never completed while a child is unfinished, so the
      // completion path always asks for subtasks.
      getSubtasks: vi.fn(() => [] as unknown[]),
    } as unknown as ConstructorParameters<typeof AgentManager>[0]
  }

  function setupManager(mockDb: ReturnType<typeof createEnterpriseTaskDb>) {
    const mgr = new AgentManager(mockDb)
    // Mock sendToRenderer
    vi.spyOn(mgr as any, 'sendToRenderer').mockImplementation(() => undefined)
    // Mock syncSkillsFromWorkspace
    vi.spyOn(mgr as any, 'syncSkillsFromWorkspace').mockResolvedValue(undefined)
    // Create a session in working state
    const session = {
      id: 'session-1',
      agentId: 'agent-1',
      taskId: 'task-1',
      status: 'working',
      createdAt: new Date(),
      seenMessageIds: new Set<string>(),
      seenPartIds: new Set<string>(),
      partContentLengths: new Map<string, string>(),
    }
    ;(mgr as any).sessions.set('session-1', session)
    return { mgr, session }
  }

  it.each([true, false])('completes only after learning and honors the user source choice %s', async completeAtSource => {
    const mockDb = createEnterpriseTaskDb({complete_at_source: completeAtSource})
    const {mgr, session} = setupManager(mockDb)
    const task = mockDb.getTask('task-1')!
    vi.mocked(mockDb.getSetting).mockImplementation(key => key === 'session-feedback-completion:task-1' ? JSON.stringify({completeAtSource}) : undefined)
    mockDb.deleteSetting = vi.fn()
    vi.mocked(mockDb.updateTask).mockImplementation((_id, updates) => Object.assign(task, updates))
    let finishSkills!: () => void
    const syncSkills = vi.spyOn(mgr as any, 'syncSkillsFromWorkspace').mockImplementation(() => new Promise(resolve => {
      finishSkills = () => resolve({created: [], updated: [], unchanged: []})
    }))
    const executeAction = vi.fn().mockResolvedValue({success: true})
    mgr.setSyncManager({executeAction} as never)
    const idle = (mgr as any).transitionToIdle('session-1', session)
    await vi.waitFor(() => expect(syncSkills).toHaveBeenCalled())
    expect(task.status).toBe(TaskStatus.AgentLearning)
    expect(executeAction).not.toHaveBeenCalled()
    finishSkills()
    await idle
    expect(task.status).toBe(TaskStatus.Completed)
    expect(executeAction).toHaveBeenCalledTimes(completeAtSource ? 1 : 0)
  })

  it('learning never completes with the human credential',async()=>{
    const mockDb=createEnterpriseTaskDb();const {mgr,session}=setupManager(mockDb)
    const executeAction=vi.fn();mgr.setSyncManager({executeAction} as never)
    await (mgr as any).transitionToIdle('session-1',session)
    expect(executeAction).not.toHaveBeenCalled()
    expect(mockDb.updateTask).not.toHaveBeenCalledWith('task-1',{status:TaskStatus.Completed})
  })

  it('replays missed transcript parts before transitioning idle', async () => {
    const mockDb = createEnterpriseTaskDb({
      status: TaskStatus.AgentWorking,
      output_fields: [],
      source_id: null,
    })
    const { mgr, session } = setupManager(mockDb)
    const adapter = {
      getAllMessages: vi.fn(async () => ([
        {
          id: 'msg-1',
          role: MessageRole.ASSISTANT,
          parts: [
            { id: 'seen-part', type: MessagePartType.TEXT, text: 'Earlier reply', content: 'Earlier reply' },
            { id: 'final-part', type: MessagePartType.TEXT, text: 'Final persisted reply', content: 'Final persisted reply' }
          ]
        }
      ]))
    }

    const sessionWithAdapter = {
      ...session,
      adapter: adapter as any
    }
    sessionWithAdapter.seenPartIds.add('seen-part')
    vi.spyOn(mgr as any, 'extractOutputValues').mockResolvedValue(undefined)

    const sendSpy = vi.spyOn(mgr as any, 'sendToRenderer')

    await (mgr as any).transitionToIdle('session-1', sessionWithAdapter)

    const replayCall = sendSpy.mock.calls.find(
      ([channel, payload]) => channel === 'agent:output-batch'
        && (payload as any)?.messages?.some((msg: any) => msg.id === 'final-part' && msg.content === 'Final persisted reply')
    )

    expect(adapter.getAllMessages).toHaveBeenCalledOnce()
    expect(replayCall).toBeDefined()
    expect(sessionWithAdapter.seenPartIds.has('final-part')).toBe(true)
  })

  it('recovers a longer final answer under the streaming id without regressing a newer answer', async () => {
    const mockDb = createEnterpriseTaskDb({ status: TaskStatus.AgentWorking, output_fields: [], source_id: null })
    ;(mockDb as any).getTranscriptParts = vi.fn(() => [
      { partId: 'a1', role: 'assistant', content: 'Almost' },
      { partId: 'a2', role: 'assistant', content: 'Already complete' },
    ])
    const { mgr, session } = setupManager(mockDb)
    const adapter = { getAllMessages: async () => [{
      role: MessageRole.ASSISTANT,
      parts: [
        { id: 'a1', type: MessagePartType.TEXT, text: 'Almost done' },
        { id: 'a2', type: MessagePartType.TEXT, text: 'Already' },
      ]
    }] }
    session.seenPartIds.add('a1')
    session.seenPartIds.add('a2')
    const send = vi.spyOn(mgr as any, 'sendToRenderer')
    await (mgr as any).replayMissedTranscriptPartsBeforeIdle('session-1', { ...session, adapter })
    expect(send).toHaveBeenCalledWith('agent:output-batch', expect.objectContaining({
      messages: [expect.objectContaining({ id: 'a1', content: 'Almost done' })]
    }))
  })

  it('does NOT re-emit a message already persisted under a different part id (codex id-scheme mismatch)', async () => {
    const mockDb = createEnterpriseTaskDb({ status: TaskStatus.AgentWorking, output_fields: [], source_id: null })
    // The projection already has this assistant message — captured live under a
    // codex streaming id (agent-msg_...). getAllMessages returns the SAME text
    // under the finalized item id (agent-item-42), which is NOT in seenPartIds.
    ;(mockDb as any).getTranscriptParts = vi.fn(() => [
      { role: 'assistant', content: 'I confirmed the production path has more than one worker.' }
    ])
    const { mgr, session } = setupManager(mockDb)
    const adapter = {
      getAllMessages: vi.fn(async () => ([
        {
          id: 'msg-1',
          role: MessageRole.ASSISTANT,
          parts: [
            { id: 'agent-item-42', type: MessagePartType.TEXT, text: 'I confirmed the production path has more than one worker.', content: 'I confirmed the production path has more than one worker.' },
            { id: 'agent-item-43', type: MessagePartType.TEXT, text: 'Brand new content not seen before.', content: 'Brand new content not seen before.' }
          ]
        }
      ]))
    }
    const sessionWithAdapter = { ...session, adapter: adapter as any }
    vi.spyOn(mgr as any, 'extractOutputValues').mockResolvedValue(undefined)
    const sendSpy = vi.spyOn(mgr as any, 'sendToRenderer')

    await (mgr as any).transitionToIdle('session-1', sessionWithAdapter)

    const batch = sendSpy.mock.calls.find(([channel]) => channel === 'agent:output-batch')?.[1] as
      | { messages: Array<{ id: string; content: string }> }
      | undefined
    const emittedIds = batch?.messages.map((m) => m.id) ?? []
    // The already-persisted message (different id) must NOT be re-emitted…
    expect(emittedIds).not.toContain('agent-item-42')
    // …but genuinely new content still is.
    expect(emittedIds).toContain('agent-item-43')
    // The skipped part's id is remembered so it isn't reconsidered next idle.
    expect(sessionWithAdapter.seenPartIds.has('agent-item-42')).toBe(true)
  })

  it('does not replay the final assistant text after idle when only the persisted part id changed (assistantTextKeys dedup)', async () => {
    const mockDb = createEnterpriseTaskDb({
      status: TaskStatus.AgentWorking,
      output_fields: [],
      source_id: null,
    })
    const { mgr, session } = setupManager(mockDb)
    const finalText = 'Investigation complete. The requested list contains 74 IDs, not 73. Root cause is documented.'
    const adapter = {
      getAllMessages: vi.fn(async () => ([
        {
          id: 'msg-1',
          role: MessageRole.ASSISTANT,
          parts: [
            { id: 'persisted-final-different-id', type: MessagePartType.TEXT, text: finalText, content: finalText }
          ]
        }
      ]))
    }

    const sessionWithAdapter = {
      ...session,
      adapter: adapter as any,
      seenPartIds: new Set<string>(['live-final-id']),
      assistantTextKeys: new Set<string>([finalText])
    }
    vi.spyOn(mgr as any, 'extractOutputValues').mockResolvedValue(undefined)

    const sendSpy = vi.spyOn(mgr as any, 'sendToRenderer')

    await (mgr as any).transitionToIdle('session-1', sessionWithAdapter)

    const replayCalls = sendSpy.mock.calls.filter(
      ([channel, payload]) => channel === 'agent:output-batch'
        && (payload as any)?.messages?.some((msg: any) => msg.content === finalText)
    )

    expect(adapter.getAllMessages).toHaveBeenCalledOnce()
    expect(replayCalls).toHaveLength(0)
    expect(sessionWithAdapter.seenPartIds.has('persisted-final-different-id')).toBe(true)
  })

  it('keeps polling and does not mark ready when adapter is still busy after transcript replay', async () => {
    const mockDb = createEnterpriseTaskDb({
      status: TaskStatus.AgentWorking,
      output_fields: [],
      source_id: null,
    })
    const { mgr, session } = setupManager(mockDb)
    const adapter = {
      getAllMessages: vi.fn(async () => ([
        {
          id: 'msg-1',
          role: MessageRole.ASSISTANT,
          parts: [
            { id: 'late-progress', type: MessagePartType.TEXT, text: 'Still verifying', content: 'Still verifying' }
          ]
        }
      ])),
      getStatus: vi.fn(async () => ({ type: SessionStatusType.BUSY })),
      pollMessages: vi.fn(async () => [] as any[]),
    }

    const sessionWithAdapter = {
      ...session,
      adapter: adapter as any,
      workspaceDir: '/tmp/test-workspace'
    }
    vi.spyOn(mgr as any, 'extractOutputValues').mockResolvedValue(undefined)
    vi.spyOn(mgr as any, 'ensurePollingCoordinator').mockImplementation(() => undefined)

    await (mgr as any).transitionToIdle('session-1', sessionWithAdapter)

    expect(adapter.getAllMessages).toHaveBeenCalledOnce()
    expect(adapter.getStatus).toHaveBeenCalledOnce()
    expect(mockDb.updateTask).not.toHaveBeenCalledWith('task-1', { status: TaskStatus.ReadyForReview })
    expect((mgr as any).pollingEntries.has('session-1')).toBe(true)
    expect(sessionWithAdapter.status).toBe('working')
  })

  it('stores actual text content in partContentLengths, not string length (regression: number prefix bug)', async () => {
    // Regression: partContentLengths stored String(text.length) (e.g. "133")
    // instead of actual text. When chunk accumulation read it back, the number
    // was prepended to the next streamed chunk: "133Fixed and pushed..."
    const mockDb = createEnterpriseTaskDb({
      status: TaskStatus.AgentWorking,
      output_fields: [],
      source_id: null,
    })
    const { mgr, session } = setupManager(mockDb)
    const partText = 'This is the actual message content that should be stored'
    const adapter = {
      getAllMessages: vi.fn(async () => ([
        {
          id: 'msg-1',
          role: MessageRole.ASSISTANT,
          parts: [
            { id: 'text-part-1', type: MessagePartType.TEXT, text: partText, content: partText }
          ]
        }
      ]))
    }

    const sessionWithAdapter = {
      ...session,
      adapter: adapter as any
    }
    vi.spyOn(mgr as any, 'extractOutputValues').mockResolvedValue(undefined)
    vi.spyOn(mgr as any, 'sendToRenderer')

    await (mgr as any).transitionToIdle('session-1', sessionWithAdapter)

    // partContentLengths should store the ACTUAL text, not its length
    const storedValue = sessionWithAdapter.partContentLengths.get('text-part-1')
    expect(storedValue).toBe(partText)
    // Must NOT be the string representation of the length
    expect(storedValue).not.toBe(String(partText.length))
  })

  it('resumeAdapterSession seeds dedup state from resumed history without replaying to clients', async () => {
    // Resume builds the in-memory dedup state (seenMessageIds / seenPartIds) so
    // adapter polling won't re-emit historical parts as new streaming output.
    // It must NOT push a transcript batch to clients — the projection (snapshot
    // + `transcript:changed` deltas) is the sole render source.
    const mockDb = createMockDb({})
    const mgr = new AgentManager(mockDb)
    const sendSpy = vi.spyOn(mgr as any, 'sendToRenderer')

    const adapter = {
      initialize: vi.fn(async () => {}),
      resumeSession: vi.fn(async () => [
        {
          id: 'msg-1',
          role: MessageRole.ASSISTANT,
          parts: [
            // Part WITHOUT an id — triggers random ID generation
            { type: MessagePartType.TEXT, text: 'Hello world', content: 'Hello world' },
          ]
        },
        {
          id: 'msg-2',
          role: MessageRole.ASSISTANT,
          parts: [
            // Part WITH an id — uses stable id
            { id: 'stable-part-id', type: MessagePartType.TEXT, text: 'Stable', content: 'Stable' },
          ]
        }
      ]),
    }

    vi.spyOn(mgr as any, 'getAdapter').mockReturnValue(adapter)
    vi.spyOn(mgr as any, 'db', 'get').mockReturnValue({
      ...mockDb,
      getWorkspaceDir: vi.fn(() => '/tmp/ws'),
      getMcpServers: vi.fn(() => []),
    })

    await (mgr as any).resumeAdapterSession(adapter, 'agent-1', 'task-1', 'session-1')

    // No transcript batch is pushed to clients on resume.
    const batchCall = sendSpy.mock.calls.find(
      ([channel]) => channel === 'agent:output-batch'
    )
    expect(batchCall).toBeUndefined()

    // The session's dedup state is seeded from the resumed history.
    const session = (mgr as any).sessions.get('session-1')
    expect(session).toBeDefined()

    // Both parts are tracked: the id-less part gets a generated id, the stable
    // part keeps its own id → two entries total.
    expect(session.seenPartIds.size).toBe(2)
    expect(session.seenPartIds.has('stable-part-id')).toBe(true)

    // Message-level IDs are tracked for codex-style message dedup.
    expect(session.seenMessageIds.has('msg-1')).toBe(true)
    expect(session.seenMessageIds.has('msg-2')).toBe(true)
  })
})

describe('AgentManager shutdown', () => {
  it('stopAllSessions waits for all stopSession promises', async () => {
    const mockDb = createMockDb({})
    const mgr = new AgentManager(mockDb)

    ;(mgr as any).sessions.set('s1', { taskId: 'task-1' })
    ;(mgr as any).sessions.set('s2', { taskId: 'task-2' })

    let pendingStops = 0
    vi.spyOn(mgr, 'stopSession').mockImplementation(async () => {
      pendingStops += 1
      await new Promise(resolve => setTimeout(resolve, 0))
      pendingStops -= 1
    })

    await mgr.stopAllSessions()

    expect(mgr.stopSession).toHaveBeenCalledTimes(2)
    expect(mgr.stopSession).toHaveBeenCalledWith('s1', false)
    expect(mgr.stopSession).toHaveBeenCalledWith('s2', false)
    expect(pendingStops).toBe(0)
  })
})

describe('AgentManager session ID re-keying redirect', () => {
  function createManagerWithSession() {
    const mockDb = {
      getTask: vi.fn(() => ({ id: 'task-1', title: 'Test', agent_id: 'agent-1' })),
      getAgent: vi.fn(() => ({ id: 'agent-1', name: 'Agent', config: {} })),
      getWorkspaceDir: vi.fn(() => '/tmp/ws'),
      updateTask: vi.fn(),
      getMcpServer: vi.fn(() => null),
      getSecretsByIds: vi.fn(() => []),
      getSecretsWithValues: vi.fn(() => []),
      getSetting: vi.fn(() => null),
      setSetting: vi.fn(),
    } as unknown as ConstructorParameters<typeof AgentManager>[0]

    const mgr = new AgentManager(mockDb)
    vi.spyOn(mgr as any, 'sendToRenderer').mockImplementation(() => undefined)

    // Create session with temp ID
    const session = {
      agentId: 'agent-1',
      taskId: 'task-1',
      status: 'working',
      adapter: {
        respondToQuestion: vi.fn(async () => undefined),
        getStatus: vi.fn(async () => ({ type: 'working' })),
        sendPrompt: vi.fn(async () => undefined),
        abortPrompt: vi.fn(async () => undefined),
      },
      pollingStarted: true,
      createdAt: new Date(),
      seenMessageIds: new Set<string>(),
      seenPartIds: new Set<string>(),
      partContentLengths: new Map<string, string>(),
    }
    ;(mgr as any).sessions.set('temp-id', session)

    return { mgr, session }
  }

  it('respondToPermission resolves re-keyed session via redirect map', async () => {
    const { mgr, session } = createManagerWithSession()

    // Simulate re-keying: move session from temp-id to real-id
    ;(mgr as any).sessions.delete('temp-id')
    ;(mgr as any).sessions.set('real-id', session)
    ;(mgr as any).sessionIdRedirects.set('temp-id', 'real-id')

    // This would throw "Session not found: temp-id" before the fix
    await expect(mgr.respondToPermission('temp-id', true, 'Yes')).resolves.not.toThrow()
  })

  it('respondToPermission still throws for truly unknown session IDs', async () => {
    const { mgr } = createManagerWithSession()

    await expect(mgr.respondToPermission('unknown-id', true)).rejects.toThrow('Session not found: unknown-id')
  })

  it('routes an explicit question response to the question method when the adapter also handles permissions', async () => {
    const { mgr, session } = createManagerWithSession()
    const dualAdapter = {
      ...session.adapter,
      respondToQuestion: vi.fn(async () => undefined),
      respondToApproval: vi.fn(async () => true),
    }
    session.adapter = dualAdapter
    vi.spyOn(mgr as any, 'getAdapter').mockReturnValue(dualAdapter)
    vi.spyOn(mgr as any, 'buildSessionConfig').mockResolvedValue({ workspaceDir: '/tmp/ws' })

    await mgr.respondToPermission('temp-id', true, 'Deployment: Staging', undefined, 'question')

    expect(dualAdapter.respondToQuestion).toHaveBeenCalledWith(
      'temp-id',
      { Deployment: 'Staging' },
      { workspaceDir: '/tmp/ws' }
    )
    expect(dualAdapter.respondToApproval).not.toHaveBeenCalled()
  })

  it('keeps an untyped response on the permission method for a dual-purpose adapter', async () => {
    const { mgr, session } = createManagerWithSession()
    const dualAdapter = {
      ...session.adapter,
      respondToQuestion: vi.fn(async () => undefined),
      respondToApproval: vi.fn(async () => true),
    }
    session.adapter = dualAdapter
    vi.spyOn(mgr as any, 'getAdapter').mockReturnValue(dualAdapter)

    await mgr.respondToPermission('temp-id', true, 'Yes')

    expect(dualAdapter.respondToApproval).toHaveBeenCalledWith('temp-id', true, 'approved', undefined)
    expect(dualAdapter.respondToQuestion).not.toHaveBeenCalled()
  })

  it('closes a stale request-scoped approval without sending a continuation', async () => {
    const { mgr, session } = createManagerWithSession()
    const dualAdapter = {
      ...session.adapter,
      respondToQuestion: vi.fn(async () => undefined),
      respondToApproval: vi.fn(async () => false),
    }
    session.adapter = dualAdapter
    const sendToRenderer = vi.spyOn(mgr as any, 'sendToRenderer')
    const doSendAdapterMessage = vi.spyOn(mgr as any, 'doSendAdapterMessage')
    vi.spyOn(mgr as any, 'getAdapter').mockReturnValue(dualAdapter)

    await mgr.respondToPermission('temp-id', true, 'Yes', undefined, 'permission', 'stale-request')

    expect(dualAdapter.respondToApproval).toHaveBeenCalledWith(
      'temp-id',
      true,
      'approved',
      'stale-request'
    )
    expect(sendToRenderer).toHaveBeenCalledWith('agent:output', expect.objectContaining({
      data: expect.objectContaining({
        id: 'question-stale-request',
        partType: 'question',
        update: true,
        tool: expect.objectContaining({
          name: 'permission',
          status: 'cancelled',
          requestId: 'stale-request'
        })
      })
    }))
    expect(doSendAdapterMessage).not.toHaveBeenCalled()
  })

  it('does not publish an answer when the adapter rejects a stale question request', async () => {
    const { mgr, session } = createManagerWithSession()
    const resolutionPart = {
      id: 'pi-question-stale-request',
      type: 'tool',
      update: true,
      tool: { name: 'question', status: 'cancelled' },
    }
    const adapter = {
      ...session.adapter,
      respondToQuestion: vi.fn(async () => ({ handled: false, resolutionPart })),
    }
    ;(session as any).adapter = adapter
    const sendToRenderer = vi.spyOn(mgr as any, 'sendToRenderer')
    vi.spyOn(mgr as any, 'getAdapter').mockReturnValue(adapter)
    vi.spyOn(mgr as any, 'buildSessionConfig').mockResolvedValue({ workspaceDir: '/tmp/ws' })

    await mgr.respondToPermission('temp-id', true, 'Yes', undefined, 'question', 'stale-request')

    expect(adapter.respondToQuestion).toHaveBeenCalledWith(
      'temp-id',
      { answer: 'Yes' },
      { workspaceDir: '/tmp/ws' },
      'stale-request'
    )
    expect(sendToRenderer).toHaveBeenCalledWith('agent:output', {
      sessionId: 'temp-id',
      taskId: 'task-1',
      type: 'message',
      data: {
        id: 'pi-question-stale-request',
        role: 'assistant',
        content: '',
        partType: 'tool',
        tool: { name: 'question', status: 'cancelled' },
        update: true,
      },
    })
  })

  it('abortSession resolves re-keyed session via redirect map', async () => {
    const { mgr, session } = createManagerWithSession()

    // Simulate re-keying
    ;(mgr as any).sessions.delete('temp-id')
    ;(mgr as any).sessions.set('real-id', session)
    ;(mgr as any).sessionIdRedirects.set('temp-id', 'real-id')

    vi.spyOn(mgr as any, 'stopAdapterPolling').mockImplementation(() => undefined)
    vi.spyOn(mgr as any, 'getAdapter').mockReturnValue(session.adapter)
    vi.spyOn(mgr as any, 'buildSessionConfig').mockResolvedValue({})

    // Should not silently return — should actually abort the re-keyed session
    await mgr.abortSession('temp-id')
    expect(session.status).toBe('idle')
  })

  it('sendMessage resolves re-keyed session via redirect map', async () => {
    const { mgr, session } = createManagerWithSession()

    // Simulate re-keying
    ;(mgr as any).sessions.delete('temp-id')
    ;(mgr as any).sessions.set('real-id', session)
    ;(mgr as any).sessionIdRedirects.set('temp-id', 'real-id')

    const doSendSpy = vi.spyOn(mgr as any, 'doSendAdapterMessage').mockResolvedValue(undefined)

    const result = await mgr.sendMessage('temp-id', 'hello')
    expect(doSendSpy).toHaveBeenCalledOnce()
    // Should not return a newSessionId since session was found via redirect
    expect(result.newSessionId).toBeUndefined()
  })

  it('stopSession cleans up redirect entries pointing to destroyed session', async () => {
    const { mgr, session } = createManagerWithSession()

    // Set up redirect and session under real-id
    ;(mgr as any).sessions.delete('temp-id')
    ;(mgr as any).sessions.set('real-id', session)
    ;(mgr as any).sessionIdRedirects.set('temp-id', 'real-id')

    vi.spyOn(mgr as any, 'stopAdapterPolling').mockImplementation(() => undefined)
    vi.spyOn(mgr as any, 'getAdapter').mockReturnValue(null)

    const credential = (mgr as any).mcpCredential('agent-1', session.taskId)
    expect(mcpSessionRegistry.resolve(credential.authorization, credential.sessionId)).not.toBeNull()
    await mgr.stopSession('real-id')
    expect(mcpSessionRegistry.resolve(credential.authorization, credential.sessionId)).toBeNull()

    // Redirect should be cleaned up
    expect((mgr as any).sessionIdRedirects.has('temp-id')).toBe(false)
    expect((mgr as any).sessions.has('real-id')).toBe(false)
  })

  it('cleanupHeartbeatSession fully tears down heartbeat sessions without resetting task status', async () => {
    const mockDb = createMockDb()
    const mgr = new AgentManager(mockDb)
    const destroySession = vi.fn(async () => undefined)
    const heartbeatSession = {
      id: 'real-id',
      agentId: 'agent-1',
      taskId: 'heartbeat-task-1',
      status: 'idle',
      workspaceDir: '/tmp/workspace/task-1',
      adapter: { destroySession },
      pollingStarted: true,
      createdAt: new Date(),
      seenMessageIds: new Set<string>(),
      seenPartIds: new Set<string>(),
      partContentLengths: new Map<string, string>(),
      secretSessionToken: 'secret-token',
    }

    ;(mgr as any).sessions.set('real-id', heartbeatSession)
    ;(mgr as any).sessionIdRedirects.set('temp-id', 'real-id')

    vi.spyOn(mgr as any, 'stopAdapterPolling').mockImplementation(() => undefined)
    vi.spyOn(mgr as any, 'getAdapter').mockReturnValue({ destroySession })
    vi.spyOn(mgr as any, 'buildSessionConfig').mockResolvedValue({})

    await mgr.cleanupHeartbeatSession('task-1')

    expect(destroySession).toHaveBeenCalledWith('real-id', expect.objectContaining({ taskId: 'heartbeat-task-1', workspaceDir: '/tmp/workspace/task-1' }))
    expect(unregisterSecretSession).toHaveBeenCalledWith('secret-token')
    expect((mgr as any).sessionIdRedirects.has('temp-id')).toBe(false)
    expect((mgr as any).sessions.has('real-id')).toBe(false)
    expect(mockDb.updateTask).not.toHaveBeenCalled()
  })
})

describe('AgentManager resumeAdapterSession preserves the saved anchor', () => {
  it.each([TaskStatus.ReadyForReview, TaskStatus.AgentLearning])('returns an ended session for %s with user feedback intent', async (status) => {
    const mockDb = {
      getTask: vi.fn(() => ({
        id: 'task-1',
        title: 'Test',
        agent_id: 'agent-1',
        status,
      })),
      getAgent: vi.fn(() => ({
        id: 'agent-1',
        name: 'Agent',
        config: { coding_agent: 'claude-code' },
      })),
      getWorkspaceDir: vi.fn(() => '/tmp/ws'),
      updateTask: vi.fn(),
      getMcpServer: vi.fn(() => null),
      getSecretsByIds: vi.fn(() => []),
      getSecretsWithValues: vi.fn(() => []),
      setSetting: vi.fn(),
      getSetting: vi.fn((key: string) => key === 'session-feedback-completion:task-1' ? '{"completeAtSource":false}' : null),
    } as unknown as ConstructorParameters<typeof AgentManager>[0]

    const mgr = new AgentManager(mockDb)
    vi.spyOn(mgr as any, 'sendToRenderer').mockImplementation(() => undefined)

    const adapter = {
      initialize: vi.fn(async () => undefined),
      resumeSession: vi.fn(async () => {
        throw new Error('INCOMPATIBLE_SESSION_ID: session expired')
      }),
    }

    vi.spyOn(mgr as any, 'getAdapter').mockReturnValue(adapter)
    vi.spyOn(mgr as any, 'buildMcpServersForAdapter').mockResolvedValue({})
    vi.spyOn(mgr as any, 'setupSecretSession').mockReturnValue(null)
    vi.spyOn(mgr as any, 'buildSecretsSystemPrompt').mockReturnValue('')

    // Should NOT throw — returns empty string to signal session ended
    const result = await mgr.resumeSession('agent-1', 'task-1', 'old-session-id')
    expect(result).toBe('')

    // Attach alone must not drop the resume anchor.
    expect(mockDb.updateTask).not.toHaveBeenCalledWith('task-1', { session_id: null })
  })

  it('reports unavailable without clearing non-completed tasks', async () => {
    const mockDb = {
      getTask: vi.fn(() => ({
        id: 'task-1',
        title: 'Test',
        agent_id: 'agent-1',
        status: TaskStatus.AgentWorking,
      })),
      getAgent: vi.fn(() => ({
        id: 'agent-1',
        name: 'Agent',
        config: { coding_agent: 'claude-code' },
      })),
      getWorkspaceDir: vi.fn(() => '/tmp/ws'),
      updateTask: vi.fn(),
      getMcpServer: vi.fn(() => null),
      getSecretsByIds: vi.fn(() => []),
      getSecretsWithValues: vi.fn(() => []),
      setSetting: vi.fn(),
      getSetting: vi.fn(() => null),
    } as unknown as ConstructorParameters<typeof AgentManager>[0]

    const mgr = new AgentManager(mockDb)
    vi.spyOn(mgr as any, 'sendToRenderer').mockImplementation(() => undefined)

    const adapter = {
      initialize: vi.fn(async () => undefined),
      resumeSession: vi.fn(async () => {
        throw new Error('INCOMPATIBLE_SESSION_ID: session expired')
      }),
    }

    vi.spyOn(mgr as any, 'getAdapter').mockReturnValue(adapter)
    vi.spyOn(mgr as any, 'buildMcpServersForAdapter').mockResolvedValue({})
    vi.spyOn(mgr as any, 'setupSecretSession').mockReturnValue(null)
    vi.spyOn(mgr as any, 'buildSecretsSystemPrompt').mockReturnValue('')

    // Should still throw for non-completed tasks
    await expect(mgr.resumeSession('agent-1', 'task-1', 'old-session-id')).resolves.toBe('')
    expect(mockDb.updateTask).not.toHaveBeenCalledWith('task-1', { session_id: null })
  })
})

describe('syncAttachmentsToWorkspace', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('copies task attachments from DB storage to workspace/attachments/', () => {
    const mockDb = {
      ...createMockDb(),
      getTask: vi.fn(() => ({
        id: 'task-1',
        title: 'Test Task',
        attachments: [
          { id: 'att-1', filename: 'design.png', size: 1024, mime_type: 'image/png', added_at: '2026-04-01' },
          { id: 'att-2', filename: 'spec.pdf', size: 2048, mime_type: 'application/pdf', added_at: '2026-04-02' },
        ],
      })),
      getAttachmentsDir: vi.fn(() => '/data/attachments/task-1'),
    } as unknown as ConstructorParameters<typeof AgentManager>[0]

    const mgr = new AgentManager(mockDb)

    // All source files exist
    mockedExistsSync.mockImplementation((p: any) => {
      const path = String(p)
      if (path.includes('att-1-design.png') || path.includes('att-2-spec.pdf')) return true
      // destDir doesn't exist yet
      if (asPosix(path).endsWith('/attachments')) return false
      return false
    })

    const refs = (mgr as any).syncAttachmentsToWorkspace('task-1', '/tmp/ws')

    // Should create the destination directory
    expect(mockedMkdirSync).toHaveBeenCalledWith(p('/tmp/ws', 'attachments'), { recursive: true })

    // Should copy both files
    expect(mockedCopyFileSync).toHaveBeenCalledWith(
      p('/data/attachments/task-1', 'att-1-design.png'),
      p('/tmp/ws', 'attachments', 'design.png')
    )
    expect(mockedCopyFileSync).toHaveBeenCalledWith(
      p('/data/attachments/task-1', 'att-2-spec.pdf'),
      p('/tmp/ws', 'attachments', 'spec.pdf')
    )

    // Should return references
    expect(refs).toEqual([
      '- attachments/design.png',
      '- attachments/spec.pdf',
    ])
  })

  it('returns empty array when task has no attachments', () => {
    const mockDb = {
      ...createMockDb(),
      getTask: vi.fn(() => ({
        id: 'task-1',
        title: 'Test Task',
        attachments: [],
      })),
    } as unknown as ConstructorParameters<typeof AgentManager>[0]

    const mgr = new AgentManager(mockDb)

    const refs = (mgr as any).syncAttachmentsToWorkspace('task-1', '/tmp/ws')
    expect(refs).toEqual([])
    expect(mockedCopyFileSync).not.toHaveBeenCalled()
  })

  it('skips missing source files gracefully', () => {
    const mockDb = {
      ...createMockDb(),
      getTask: vi.fn(() => ({
        id: 'task-1',
        title: 'Test Task',
        attachments: [
          { id: 'att-1', filename: 'exists.txt', size: 100, mime_type: 'text/plain', added_at: '2026-04-01' },
          { id: 'att-2', filename: 'missing.txt', size: 200, mime_type: 'text/plain', added_at: '2026-04-02' },
        ],
      })),
      getAttachmentsDir: vi.fn(() => '/data/attachments/task-1'),
    } as unknown as ConstructorParameters<typeof AgentManager>[0]

    const mgr = new AgentManager(mockDb)

    mockedExistsSync.mockImplementation((p: any) => {
      const path = String(p)
      if (path.includes('att-1-exists.txt')) return true
      if (path.includes('att-2-missing.txt')) return false
      if (asPosix(path).endsWith('/attachments')) return true // destDir already exists
      return false
    })

    const refs = (mgr as any).syncAttachmentsToWorkspace('task-1', '/tmp/ws')

    // Only the existing file should be copied
    expect(mockedCopyFileSync).toHaveBeenCalledTimes(1)
    expect(mockedCopyFileSync).toHaveBeenCalledWith(
      p('/data/attachments/task-1', 'att-1-exists.txt'),
      p('/tmp/ws', 'attachments', 'exists.txt')
    )
    expect(refs).toEqual(['- attachments/exists.txt'])
  })
})

describe('buildMessageWithAttachmentContext', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('includes attachment references and a bounded preview for small text files', () => {
    const mgr = new AgentManager(createMockDb({}))
    const session = { workspaceDir: '/tmp/ws' } as { workspaceDir: string }

    mockedExistsSync.mockImplementation((path: any) => asPosix(String(path)).includes('/tmp/ws/attachments/spec.md'))
    mockedReadFileSync.mockImplementation(() => 'A'.repeat(1500))

    const result = (mgr as any).buildMessageWithAttachmentContext(
      session,
      'Please use attached context',
      [{ id: 'att-1', filename: 'spec.md', size: 1024, mime_type: 'text/markdown' }]
    ) as string

    expect(result).toContain('Please use attached context')
    expect(result).toContain('- attachments/spec.md (text/markdown, 1.0 KB)')
    expect(result).toContain('Small text previews')
    expect(result).toContain('...[truncated]')
    expect(result.length).toBeLessThan(2600)
  })

  it('caps attachment references and reports omitted items', () => {
    const mgr = new AgentManager(createMockDb({}))
    const session = { workspaceDir: '/tmp/ws' } as { workspaceDir: string }
    const attachments = Array.from({ length: 12 }, (_, i) => ({
      id: `att-${i + 1}`,
      filename: `file-${i + 1}.txt`,
      size: 100,
      mime_type: 'text/plain'
    }))

    mockedExistsSync.mockReturnValue(false)
    const result = (mgr as any).buildMessageWithAttachmentContext(session, 'Use files', attachments) as string

    expect(result).toContain('... and 2 more attachment(s) omitted')
    expect((result.match(/- attachments\/file-/g) || []).length).toBe(10)
  })
})

describe('AgentManager startAdapterPolling — IDLE grace period for follow-up messages', () => {
  // Regression test for: "opencode transitions to idle without any response".
  // When a follow-up message is sent, startAdapterPolling is invoked with an
  // existingSession so that dedup state (seenMessageIds / seenPartIds) is
  // preserved. Previously `hasSeenWork` was pre-set to true whenever an
  // existingSession was passed, which caused the IDLE grace period to be
  // skipped. Because opencode's sendPrompt is fire-and-forget, the first poll
  // after a follow-up can briefly observe IDLE while the server is still
  // ingesting the request. Skipping the grace period meant transitionToIdle
  // ran immediately and the session flipped to idle without any response.

  function buildManager() {
    const mockDb = createMockDb({})
    const mgr = new AgentManager(mockDb)
    vi.spyOn(mgr as any, 'sendToRenderer').mockImplementation(() => undefined)
    vi.spyOn(mgr as any, 'ensurePollingCoordinator').mockImplementation(() => undefined)
    return mgr
  }

  function buildAdapter() {
    return {
      pollMessages: vi.fn(async () => [] as any[]),
      getStatus: vi.fn(async () => ({ type: SessionStatusType.IDLE })),
    }
  }

  it('creates a PollingEntry with hasSeenWork=false when existingSession is provided', () => {
    const mgr = buildManager()
    const adapter = buildAdapter()

    const existingSession = {
      seenMessageIds: new Set(['msg-1']),
      seenPartIds: new Set(['part-1']),
      partContentLengths: new Map([['part-1', '10']]),
    } as any

    ;(mgr as any).startAdapterPolling(
      'session-1',
      adapter,
      { agentId: 'agent-1', taskId: 'task-1', workspaceDir: '/tmp/ws' },
      undefined,
      existingSession
    )

    const entry = (mgr as any).pollingEntries.get('session-1')
    expect(entry).toBeDefined()
    // hasSeenWork MUST start false so the IDLE grace period applies to every
    // new prompt — not just brand-new sessions.
    expect(entry.hasSeenWork).toBe(false)
    // Dedup state from the existing session should still be preserved so
    // historical messages aren't re-sent to the renderer.
    expect(entry.seenMessageIds.has('msg-1')).toBe(true)
    expect(entry.seenPartIds.has('part-1')).toBe(true)
    expect(entry.partContentLengths.get('part-1')).toBe('10')
  })

  it('pollSingleSession skips transitionToIdle during grace period on follow-up (regression: premature idle)', async () => {
    const mgr = buildManager()
    const adapter = buildAdapter()

    // Simulate a real session in memory
    const session = {
      agentId: 'agent-1',
      taskId: 'task-1',
      status: 'working',
      createdAt: new Date(),
      seenMessageIds: new Set<string>(['msg-1']),
      seenPartIds: new Set<string>(['part-1']),
      partContentLengths: new Map<string, string>(),
      adapter,
    }
    ;(mgr as any).sessions.set('session-1', session)

    // Start polling as if a follow-up message was just sent. Pre-fix this
    // would set hasSeenWork=true and skip the grace period.
    ;(mgr as any).startAdapterPolling(
      'session-1',
      adapter,
      { agentId: 'agent-1', taskId: 'task-1', workspaceDir: '/tmp/ws' },
      undefined,
      session
    )

    const entry = (mgr as any).pollingEntries.get('session-1')
    expect(entry).toBeDefined()
    // Keep it fresh so sessionAge stays under the 15s grace window
    entry.createdAt = Date.now()

    // Fail loudly if the regression returns and transitionToIdle fires before
    // any work has been observed.
    const transitionSpy = vi.spyOn(mgr as any, 'transitionToIdle').mockResolvedValue(undefined)

    // Run one poll cycle — adapter reports IDLE (prompt not yet ingested)
    await (mgr as any).pollSingleSession(entry)

    expect(transitionSpy).not.toHaveBeenCalled()
    // Entry must still be registered so subsequent polls can observe BUSY
    // once the backend actually picks up the prompt.
    expect((mgr as any).pollingEntries.has('session-1')).toBe(true)
  })

  it('pollSingleSession keeps polling when the adapter buffers data after the poll (regression: last message stranded)', async () => {
    const mgr = buildManager()
    const adapter = buildAdapter() as any

    const session = {
      agentId: 'agent-1',
      taskId: 'task-1',
      status: 'working',
      createdAt: new Date(),
      seenMessageIds: new Set<string>(),
      seenPartIds: new Set<string>(),
      partContentLengths: new Map<string, string>(),
      adapter,
    }
    ;(mgr as any).sessions.set('session-1', session)
    ;(mgr as any).startAdapterPolling(
      'session-1',
      adapter,
      { agentId: 'agent-1', taskId: 'task-1', workspaceDir: '/tmp/ws' },
      undefined,
      session
    )

    const entry = (mgr as any).pollingEntries.get('session-1')
    // Past both idle grace windows, so only the new guard can hold IDLE off.
    entry.createdAt = Date.now() - 60_000
    entry.hasSeenWork = true
    entry.lastPartReceivedAt = Date.now() - 60_000

    // The real race: the agent's closing message and its `result` land in the
    // adapter buffer AFTER pollMessages() ran and BEFORE getStatus() is asked.
    // `result` is what makes the adapter report IDLE.
    adapter.getStatus = vi.fn(async () => {
      adapter.onDataAvailable('session-1')
      return { type: SessionStatusType.IDLE }
    })

    const transitionSpy = vi.spyOn(mgr as any, 'transitionToIdle').mockResolvedValue(undefined)

    await (mgr as any).pollSingleSession(entry)

    // Unregistering here would strand the buffered message until the next prompt.
    expect(transitionSpy).not.toHaveBeenCalled()
    expect((mgr as any).pollingEntries.has('session-1')).toBe(true)
  })

  it('pollSingleSession still transitions to idle when nothing was buffered after the poll', async () => {
    const mgr = buildManager()
    const adapter = buildAdapter() as any

    const session = {
      agentId: 'agent-1',
      taskId: 'task-1',
      status: 'working',
      createdAt: new Date(),
      seenMessageIds: new Set<string>(),
      seenPartIds: new Set<string>(),
      partContentLengths: new Map<string, string>(),
      adapter,
    }
    ;(mgr as any).sessions.set('session-1', session)
    ;(mgr as any).startAdapterPolling(
      'session-1',
      adapter,
      { agentId: 'agent-1', taskId: 'task-1', workspaceDir: '/tmp/ws' },
      undefined,
      session
    )

    const entry = (mgr as any).pollingEntries.get('session-1')
    entry.createdAt = Date.now() - 60_000
    entry.hasSeenWork = true
    entry.lastPartReceivedAt = Date.now() - 60_000

    const transitionSpy = vi.spyOn(mgr as any, 'transitionToIdle').mockResolvedValue(undefined)

    await (mgr as any).pollSingleSession(entry)

    expect(transitionSpy).toHaveBeenCalledOnce()
    expect((mgr as any).pollingEntries.has('session-1')).toBe(false)
  })

  it('pollSingleSession does NOT set hasSeenWork from message content — only from BUSY status (root cause: stale parts)', async () => {
    // ROOT CAUSE regression test: pollMessages can return stale assistant tool
    // parts (fingerprint updates from the previous turn) or user echoes.  The
    // old code set hasSeenWork=true on any non-user part, which disabled the
    // grace period.  On the same poll cycle getStatus returned IDLE (backend
    // still ingesting the prompt), so transitionToIdle fired with no response.
    //
    // Fix: hasSeenWork is set ONLY when getStatus returns BUSY/WAITING_APPROVAL.
    const mgr = buildManager()
    const adapter = buildAdapter()

    // pollMessages returns stale assistant parts (fingerprint update from
    // a previous tool call) — NOT new work from the current prompt
    adapter.pollMessages.mockResolvedValueOnce([
      { id: 'tool-1', role: 'assistant', content: 'done', type: 'tool', update: true }
    ])
    // Backend still reports IDLE while ingesting the prompt
    adapter.getStatus.mockResolvedValueOnce({ type: SessionStatusType.IDLE })

    const session = {
      agentId: 'agent-1',
      taskId: 'task-1',
      status: 'working',
      createdAt: new Date(),
      seenMessageIds: new Set<string>(),
      seenPartIds: new Set<string>(),
      partContentLengths: new Map<string, string>(),
      adapter,
    }
    ;(mgr as any).sessions.set('session-1', session)

    ;(mgr as any).startAdapterPolling(
      'session-1',
      adapter,
      { agentId: 'agent-1', taskId: 'task-1', workspaceDir: '/tmp/ws' }
    )

    const entry = (mgr as any).pollingEntries.get('session-1')
    entry.createdAt = Date.now()

    const transitionSpy = vi.spyOn(mgr as any, 'transitionToIdle').mockResolvedValue(undefined)

    await (mgr as any).pollSingleSession(entry)

    // hasSeenWork must stay false — message content never sets it
    expect(entry.hasSeenWork).toBe(false)
    // Grace period should prevent transition
    expect(transitionSpy).not.toHaveBeenCalled()
    expect((mgr as any).pollingEntries.has('session-1')).toBe(true)
  })

  it('pollSingleSession sets hasSeenWork=true when getStatus returns BUSY', async () => {
    const mgr = buildManager()
    const adapter = buildAdapter()

    adapter.pollMessages.mockResolvedValueOnce([])
    adapter.getStatus.mockResolvedValueOnce({ type: SessionStatusType.BUSY })

    const session = {
      agentId: 'agent-1',
      taskId: 'task-1',
      status: 'working',
      createdAt: new Date(),
      seenMessageIds: new Set<string>(),
      seenPartIds: new Set<string>(),
      partContentLengths: new Map<string, string>(),
      adapter,
    }
    ;(mgr as any).sessions.set('session-1', session)

    ;(mgr as any).startAdapterPolling(
      'session-1',
      adapter,
      { agentId: 'agent-1', taskId: 'task-1', workspaceDir: '/tmp/ws' }
    )

    const entry = (mgr as any).pollingEntries.get('session-1')
    entry.createdAt = Date.now()

    await (mgr as any).pollSingleSession(entry)

    // BUSY status is the authoritative signal → hasSeenWork must be true
    expect(entry.hasSeenWork).toBe(true)
  })

  it('does not spam auto-abort messages when a stuck running tool remains visible after polling restarts', async () => {
    const mgr = buildManager()
    const startedAt = Date.now() - 31 * 60_000
    const abortPrompt = vi.fn(async () => undefined)
    const adapter = {
      pollMessages: vi.fn(async () => [] as any[]),
      getStatus: vi.fn(async () => ({ type: SessionStatusType.BUSY })),
      getRunningTools: vi.fn(async () => [{
        partId: 'tool-call-1',
        toolName: 'commandExecution',
        startTime: startedAt,
        input: {}
      }]),
      abortPrompt,
    }

    const session = {
      agentId: 'agent-1',
      taskId: 'task-1',
      status: 'working',
      createdAt: new Date(),
      seenMessageIds: new Set<string>(),
      seenPartIds: new Set<string>(),
      partContentLengths: new Map<string, string>(),
      adapter,
      pollingStarted: true,
    }
    ;(mgr as any).sessions.set('session-1', session)

    ;(mgr as any).startAdapterPolling(
      'session-1',
      adapter,
      { agentId: 'agent-1', taskId: 'task-1', workspaceDir: '/tmp/ws' },
      undefined,
      session
    )

    const firstEntry = (mgr as any).pollingEntries.get('session-1')
    await (mgr as any).pollSingleSession(firstEntry)

    expect(abortPrompt).toHaveBeenCalledOnce()

    // Reproduce the reported spam path: polling starts again while the same
    // App Server running tool is still visible. The new PollingEntry has a
    // fresh watchdogFired=false, so the session-level one-shot guard must
    // suppress another chat error and abort attempt.
    ;(mgr as any).startAdapterPolling(
      'session-1',
      adapter,
      { agentId: 'agent-1', taskId: 'task-1', workspaceDir: '/tmp/ws' },
      undefined,
      session
    )

    const secondEntry = (mgr as any).pollingEntries.get('session-1')
    await (mgr as any).pollSingleSession(secondEntry)

    const sendSpy = vi.mocked((mgr as any).sendToRenderer)
    const autoAbortMessages = sendSpy.mock.calls.filter(([channel, payload]) => (
      channel === 'agent:output' &&
      String((payload as any).data?.content || '').startsWith('Session auto-aborted:')
    ))

    expect(autoAbortMessages).toHaveLength(1)
    expect(autoAbortMessages[0][1]).toMatchObject({
      data: {
        content: expect.stringContaining('Tool "commandExecution" has been running')
      }
    })
    expect(abortPrompt).toHaveBeenCalledOnce()
  })

  it('suppresses auto-abort transcript messages for Codex app-server tools', async () => {
    const mgr = buildManager()
    const abortPrompt = vi.fn(async () => undefined)
    const adapter = {
      pollMessages: vi.fn(async () => [] as any[]),
      getStatus: vi.fn(async () => ({ type: SessionStatusType.BUSY })),
      getRunningTools: vi.fn(async () => [{
        partId: 'tool-call-1',
        toolName: 'commandExecution',
        startTime: Date.now() - 31 * 60_000,
        input: {}
      }]),
      abortPrompt,
    }
    Object.defineProperty(adapter, 'constructor', {
      value: { name: 'CodexAppServerAdapter' },
    })

    const session = {
      agentId: 'agent-1',
      taskId: 'task-1',
      status: 'working',
      createdAt: new Date(),
      seenMessageIds: new Set<string>(),
      seenPartIds: new Set<string>(),
      partContentLengths: new Map<string, string>(),
      adapter,
      pollingStarted: true,
    }
    ;(mgr as any).sessions.set('session-1', session)

    ;(mgr as any).startAdapterPolling(
      'session-1',
      adapter,
      { agentId: 'agent-1', taskId: 'task-1', workspaceDir: '/tmp/ws' },
      undefined,
      session
    )

    const entry = (mgr as any).pollingEntries.get('session-1')
    await (mgr as any).pollSingleSession(entry)

    const sendSpy = vi.mocked((mgr as any).sendToRenderer)
    const autoAbortMessages = sendSpy.mock.calls.filter(([channel, payload]) => (
      channel === 'agent:output' &&
      String((payload as any).data?.content || '').startsWith('Session auto-aborted:')
    ))

    expect(autoAbortMessages).toHaveLength(0)
    expect(abortPrompt).toHaveBeenCalledOnce()
  })

  it('pollSingleSession does not inject a duplicate status error when the poll already emitted the same error text', async () => {
    const mgr = buildManager()
    const errorMessage = 'API Error: Server is temporarily limiting requests (not your usage limit) - Rate limited'
    const adapter = {
      pollMessages: vi.fn(async () => [
        {
          id: 'provider-error',
          role: 'assistant',
          type: MessagePartType.ERROR,
          content: errorMessage,
          receivedAt: Date.now(),
        }
      ] as any[]),
      getStatus: vi.fn(async () => ({ type: SessionStatusType.ERROR, message: errorMessage })),
    }

    const session = {
      agentId: 'agent-1',
      taskId: 'task-1',
      status: 'working',
      createdAt: new Date(),
      seenMessageIds: new Set<string>(),
      seenPartIds: new Set<string>(),
      partContentLengths: new Map<string, string>(),
      adapter,
      pollingStarted: true,
    }
    ;(mgr as any).sessions.set('session-1', session)

    ;(mgr as any).startAdapterPolling(
      'session-1',
      adapter,
      { agentId: 'agent-1', taskId: 'task-1', workspaceDir: '/tmp/ws' },
      undefined,
      session
    )

    const entry = (mgr as any).pollingEntries.get('session-1')
    await (mgr as any).pollSingleSession(entry)

    const sendSpy = vi.mocked((mgr as any).sendToRenderer)
    const outputBatchCalls = sendSpy.mock.calls.filter(([channel]) => channel === 'agent:output-batch')
    const outputCalls = sendSpy.mock.calls.filter(([channel]) => channel === 'agent:output')
    const statusCalls = sendSpy.mock.calls.filter(([channel]) => channel === 'agent:status')

    expect(outputBatchCalls).toHaveLength(1)
    expect((outputBatchCalls[0][1] as any).messages).toEqual([
      expect.objectContaining({ id: 'provider-error', content: errorMessage })
    ])
    expect(outputCalls).toHaveLength(0)
    expect(statusCalls).toEqual([
      ['agent:status', expect.objectContaining({ status: 'error' })]
    ])
  })

  it('pollSingleSession transitions to idle after BUSY then IDLE (work completed)', async () => {
    const mgr = buildManager()
    const adapter = buildAdapter()
    const finalText = 'Investigation complete. The final assistant answer was emitted from live polling before idle replay.'

    // First poll: BUSY
    adapter.pollMessages.mockResolvedValueOnce([
      { id: 'resp-1', role: 'assistant', content: finalText, type: 'text' }
    ])
    adapter.getStatus.mockResolvedValueOnce({ type: SessionStatusType.BUSY })

    const session = {
      agentId: 'agent-1',
      taskId: 'task-1',
      status: 'working',
      createdAt: new Date(),
      seenMessageIds: new Set<string>(),
      seenPartIds: new Set<string>(),
      partContentLengths: new Map<string, string>(),
      adapter,
      lastAssistantText: '',
    }
    ;(mgr as any).sessions.set('session-1', session)

    ;(mgr as any).startAdapterPolling(
      'session-1',
      adapter,
      { agentId: 'agent-1', taskId: 'task-1', workspaceDir: '/tmp/ws' }
    )

    const entry = (mgr as any).pollingEntries.get('session-1')
    entry.createdAt = Date.now()

    const transitionSpy = vi.spyOn(mgr as any, 'transitionToIdle').mockResolvedValue(undefined)

    // First poll: BUSY → hasSeenWork=true, no transition
    await (mgr as any).pollSingleSession(entry)
    expect(entry.hasSeenWork).toBe(true)
    expect(transitionSpy).not.toHaveBeenCalled()

    // Second poll: IDLE after real work → transition.
    // Move lastPartReceivedAt into the past so the POST_DATA_GRACE_MS
    // (5 s) check doesn't block the transition.
    entry.lastPartReceivedAt = Date.now() - 10_000
    adapter.pollMessages.mockResolvedValueOnce([])
    adapter.getStatus.mockResolvedValueOnce({ type: SessionStatusType.IDLE })
    await (mgr as any).pollSingleSession(entry)
    expect(transitionSpy).toHaveBeenCalledOnce()
    const transitionSession = transitionSpy.mock.calls[0][1] as { assistantTextKeys: Set<string> }
    expect(transitionSession.assistantTextKeys.has(finalText)).toBe(true)
  })

  it('pollSingleSession transitions to idle after grace period expires without work (new session stuck)', async () => {
    const mgr = buildManager()
    const adapter = buildAdapter()

    const session = {
      agentId: 'agent-1',
      taskId: 'task-1',
      status: 'working',
      createdAt: new Date(),
      seenMessageIds: new Set<string>(),
      seenPartIds: new Set<string>(),
      partContentLengths: new Map<string, string>(),
      adapter,
    }
    ;(mgr as any).sessions.set('session-1', session)

    ;(mgr as any).startAdapterPolling(
      'session-1',
      adapter,
      { agentId: 'agent-1', taskId: 'task-1', workspaceDir: '/tmp/ws' }
    )

    // Backdate the entry so the 15s grace period has elapsed.
    const entry = (mgr as any).pollingEntries.get('session-1')
    entry.createdAt = Date.now() - 30_000

    const transitionSpy = vi.spyOn(mgr as any, 'transitionToIdle').mockResolvedValue(undefined)

    await (mgr as any).pollSingleSession(entry)

    expect(transitionSpy).toHaveBeenCalledOnce()
  })
})

describe('AgentManager tillDone nudge on idle', () => {
  function buildManager() {
    const mockDb = createMockDb({})
    const mgr = new AgentManager(mockDb)
    vi.spyOn(mgr as any, 'sendToRenderer').mockImplementation(() => undefined)
    vi.spyOn(mgr as any, 'ensurePollingCoordinator').mockImplementation(() => undefined)
    return mgr
  }

  it('sends a nudge instead of transitioning to idle when session has incomplete todos', async () => {
    const mgr = buildManager()
    const adapter = {
      pollMessages: vi.fn(async () => []),
      getStatus: vi.fn(async () => ({ type: SessionStatusType.IDLE })),
    }

    const session = {
      agentId: 'agent-1',
      taskId: 'task-1',
      status: 'working' as const,
      createdAt: new Date(),
      seenMessageIds: new Set<string>(),
      seenPartIds: new Set<string>(),
      partContentLengths: new Map<string, string>(),
      adapter,
      pollingStarted: true,
      // Todos captured from todowrite tool calls during polling
      todos: [
        { content: 'fix bug', status: 'in_progress' },
        { content: 'write tests', status: 'pending' },
        { content: 'setup CI', status: 'completed' }
      ]
    }
    ;(mgr as any).sessions.set('session-1', session)

    ;(mgr as any).startAdapterPolling(
      'session-1',
      adapter,
      { agentId: 'agent-1', taskId: 'task-1', workspaceDir: '/tmp/ws' },
      undefined,
      session
    )

    const entry = (mgr as any).pollingEntries.get('session-1')
    // Make the session old enough to pass grace periods
    entry.createdAt = Date.now() - 30_000
    entry.hasSeenWork = true

    const transitionSpy = vi.spyOn(mgr as any, 'transitionToIdle').mockResolvedValue(undefined)
    const sendSpy = vi.spyOn(mgr as any, 'doSendAdapterMessage').mockResolvedValue(undefined)

    await (mgr as any).pollSingleSession(entry)

    // Should NOT transition to idle
    expect(transitionSpy).not.toHaveBeenCalled()
    // Should send a nudge message containing the incomplete items
    expect(sendSpy).toHaveBeenCalledOnce()
    const nudgeText = sendSpy.mock.calls[0][2] as string
    expect(nudgeText).toContain('fix bug')
    expect(nudgeText).toContain('write tests')
    expect(nudgeText).toContain('Remaining items')
    expect(nudgeText).toContain('1/3 completed')
    // Completed items should not appear in remaining
    expect(nudgeText).not.toContain('setup CI')
    // Nudge count should be incremented
    expect(entry.tillDoneNudgeCount).toBe(1)
  })

  it('transitions to idle normally when all todos are completed', async () => {
    const mgr = buildManager()
    const adapter = {
      pollMessages: vi.fn(async () => []),
      getStatus: vi.fn(async () => ({ type: SessionStatusType.IDLE })),
    }

    const session = {
      agentId: 'agent-1',
      taskId: 'task-1',
      status: 'working' as const,
      createdAt: new Date(),
      seenMessageIds: new Set<string>(),
      seenPartIds: new Set<string>(),
      partContentLengths: new Map<string, string>(),
      adapter,
      pollingStarted: true,
      todos: [
        { content: 'fix bug', status: 'completed' },
        { content: 'write tests', status: 'done' }
      ]
    }
    ;(mgr as any).sessions.set('session-1', session)

    ;(mgr as any).startAdapterPolling(
      'session-1',
      adapter,
      { agentId: 'agent-1', taskId: 'task-1', workspaceDir: '/tmp/ws' },
      undefined,
      session
    )

    const entry = (mgr as any).pollingEntries.get('session-1')
    entry.createdAt = Date.now() - 30_000
    entry.hasSeenWork = true

    const transitionSpy = vi.spyOn(mgr as any, 'transitionToIdle').mockResolvedValue(undefined)
    vi.spyOn(mgr as any, 'stopAdapterPolling').mockImplementation(() => undefined)
    const sendSpy = vi.spyOn(mgr as any, 'doSendAdapterMessage').mockResolvedValue(undefined)

    await (mgr as any).pollSingleSession(entry)

    expect(transitionSpy).toHaveBeenCalledOnce()
    expect(sendSpy).not.toHaveBeenCalled()
  })

  it('stops nudging after MAX_TILLDONE_NUDGES and transitions to idle', async () => {
    const mgr = buildManager()
    const adapter = {
      pollMessages: vi.fn(async () => []),
      getStatus: vi.fn(async () => ({ type: SessionStatusType.IDLE })),
    }

    const session = {
      agentId: 'agent-1',
      taskId: 'task-1',
      status: 'working' as const,
      createdAt: new Date(),
      seenMessageIds: new Set<string>(),
      seenPartIds: new Set<string>(),
      partContentLengths: new Map<string, string>(),
      adapter,
      pollingStarted: true,
      todos: [{ content: 'stuck task', status: 'pending' }]
    }
    ;(mgr as any).sessions.set('session-1', session)

    ;(mgr as any).startAdapterPolling(
      'session-1',
      adapter,
      { agentId: 'agent-1', taskId: 'task-1', workspaceDir: '/tmp/ws' },
      undefined,
      session
    )

    const entry = (mgr as any).pollingEntries.get('session-1')
    entry.createdAt = Date.now() - 30_000
    entry.hasSeenWork = true
    // Simulate having already nudged the max number of times
    entry.tillDoneNudgeCount = (AgentManager as any).MAX_TILLDONE_NUDGES

    const transitionSpy = vi.spyOn(mgr as any, 'transitionToIdle').mockResolvedValue(undefined)
    vi.spyOn(mgr as any, 'stopAdapterPolling').mockImplementation(() => undefined)
    const sendSpy = vi.spyOn(mgr as any, 'doSendAdapterMessage').mockResolvedValue(undefined)

    await (mgr as any).pollSingleSession(entry)

    // Should transition to idle since nudge limit is reached
    expect(transitionSpy).toHaveBeenCalledOnce()
    expect(sendSpy).not.toHaveBeenCalled()
  })

  it('resets tillDoneNudgeCount when session goes back to BUSY', async () => {
    const mgr = buildManager()
    const adapter = {
      pollMessages: vi.fn(async () => []),
      getStatus: vi.fn(async () => ({ type: SessionStatusType.BUSY })),
    }

    const session = {
      agentId: 'agent-1',
      taskId: 'task-1',
      status: 'working' as const,
      createdAt: new Date(),
      seenMessageIds: new Set<string>(),
      seenPartIds: new Set<string>(),
      partContentLengths: new Map<string, string>(),
      adapter,
      pollingStarted: true,
      todos: [{ content: 'some task', status: 'pending' }]
    }
    ;(mgr as any).sessions.set('session-1', session)

    ;(mgr as any).startAdapterPolling(
      'session-1',
      adapter,
      { agentId: 'agent-1', taskId: 'task-1', workspaceDir: '/tmp/ws' },
      undefined,
      session
    )

    const entry = (mgr as any).pollingEntries.get('session-1')
    entry.tillDoneNudgeCount = 3

    await (mgr as any).pollSingleSession(entry)

    // BUSY resets the nudge counter
    expect(entry.tillDoneNudgeCount).toBe(0)
  })

  it('end-to-end: captures todos from polled messages, nudges on idle, then transitions when done', async () => {
    const mgr = buildManager()

    // Step 1: Agent is working and creates a todo list via todowrite
    let statusType = SessionStatusType.BUSY
    const adapter = {
      pollMessages: vi.fn(async () => []),
      getStatus: vi.fn(async () => ({ type: statusType })),
    }

    const session = {
      agentId: 'agent-1',
      taskId: 'task-1',
      status: 'working' as const,
      createdAt: new Date(),
      seenMessageIds: new Set<string>(),
      seenPartIds: new Set<string>(),
      partContentLengths: new Map<string, string>(),
      adapter,
      pollingStarted: true,
    }
    ;(mgr as any).sessions.set('session-1', session)

    ;(mgr as any).startAdapterPolling(
      'session-1',
      adapter,
      { agentId: 'agent-1', taskId: 'task-1', workspaceDir: '/tmp/ws' },
      undefined,
      session
    )

    const entry = (mgr as any).pollingEntries.get('session-1')
    entry.createdAt = Date.now() - 30_000
    entry.hasSeenWork = true

    // Agent polls back a todowrite tool call with 3 items
    adapter.pollMessages.mockResolvedValueOnce([
      {
        id: 'part-todo-1',
        role: 'assistant',
        type: 'todowrite',
        content: 'Todo List',
        tool: {
          name: 'TodoWrite',
          status: 'success',
          todos: [
            { id: '1', content: 'write unit tests', status: 'in_progress' },
            { id: '2', content: 'fix linting errors', status: 'pending' },
            { id: '3', content: 'update README', status: 'pending' }
          ]
        }
      }
    ] as any)

    // Poll while BUSY — should capture todos onto session
    await (mgr as any).pollSingleSession(entry)
    expect((session as any).todos).toEqual([
      { content: 'write unit tests', status: 'in_progress' },
      { content: 'fix linting errors', status: 'pending' },
      { content: 'update README', status: 'pending' }
    ])

    // Step 2: Agent goes idle WITHOUT finishing todos
    statusType = SessionStatusType.IDLE
    adapter.pollMessages.mockResolvedValueOnce([])
    // Clear the post-data grace timer so idle detection isn't skipped
    entry.lastPartReceivedAt = Date.now() - 10_000

    const transitionSpy = vi.spyOn(mgr as any, 'transitionToIdle').mockResolvedValue(undefined)
    const sendSpy = vi.spyOn(mgr as any, 'doSendAdapterMessage').mockResolvedValue(undefined)

    await (mgr as any).pollSingleSession(entry)

    // Should NOT transition — should nudge instead
    expect(transitionSpy).not.toHaveBeenCalled()
    expect(sendSpy).toHaveBeenCalledOnce()
    const nudgeText = sendSpy.mock.calls[0][2] as string
    expect(nudgeText).toContain('0/3 completed')
    expect(nudgeText).toContain('[in_progress] write unit tests')
    expect(nudgeText).toContain('[pending] fix linting errors')
    expect(nudgeText).toContain('[pending] update README')
    expect(entry.tillDoneNudgeCount).toBe(1)

    // Step 3: Agent resumes work (BUSY), completes all todos
    statusType = SessionStatusType.BUSY
    sendSpy.mockClear()
    transitionSpy.mockClear()

    adapter.pollMessages.mockResolvedValueOnce([
      {
        id: 'part-todo-2',
        role: 'assistant',
        type: 'todowrite',
        content: 'Todo List',
        tool: {
          name: 'TodoWrite',
          status: 'success',
          todos: [
            { id: '1', content: 'write unit tests', status: 'completed' },
            { id: '2', content: 'fix linting errors', status: 'completed' },
            { id: '3', content: 'update README', status: 'completed' }
          ]
        }
      }
    ] as any)

    await (mgr as any).pollSingleSession(entry)
    // Nudge counter should reset on BUSY
    expect(entry.tillDoneNudgeCount).toBe(0)
    // Todos should be updated to all completed
    expect((session as any).todos).toEqual([
      { content: 'write unit tests', status: 'completed' },
      { content: 'fix linting errors', status: 'completed' },
      { content: 'update README', status: 'completed' }
    ])

    // Step 4: Agent goes idle again — all todos done, should transition normally
    statusType = SessionStatusType.IDLE
    adapter.pollMessages.mockResolvedValueOnce([])
    entry.lastPartReceivedAt = Date.now() - 10_000
    vi.spyOn(mgr as any, 'stopAdapterPolling').mockImplementation(() => undefined)

    await (mgr as any).pollSingleSession(entry)

    // Should transition to idle (all done) — no nudge
    expect(transitionSpy).toHaveBeenCalledOnce()
    expect(sendSpy).not.toHaveBeenCalled()
  })
})

describe('AgentManager delegation-aware watchdogs', () => {
  function buildManager(dbOverrides: Record<string, unknown> = {}) {
    const mockDb = createMockDb({})
    Object.assign(mockDb as any, dbOverrides)
    const mgr = new AgentManager(mockDb)
    vi.spyOn(mgr as any, 'sendToRenderer').mockImplementation(() => undefined)
    vi.spyOn(mgr as any, 'ensurePollingCoordinator').mockImplementation(() => undefined)
    return { mgr, mockDb }
  }

  function buildBusySession(mgr: AgentManager, adapter: Record<string, unknown>) {
    const session = {
      agentId: 'agent-1',
      taskId: 'task-1',
      status: 'working' as const,
      createdAt: new Date(),
      seenMessageIds: new Set<string>(),
      seenPartIds: new Set<string>(),
      partContentLengths: new Map<string, string>(),
      adapter,
      pollingStarted: true,
    }
    ;(mgr as any).sessions.set('session-1', session)
    ;(mgr as any).startAdapterPolling(
      'session-1',
      adapter,
      { agentId: 'agent-1', taskId: 'task-1', workspaceDir: '/tmp/ws' },
      undefined,
      session
    )
    const entry = (mgr as any).pollingEntries.get('session-1')
    entry.hasSeenWork = true
    return { session, entry }
  }

  // Main's measured result is the minimum: each of these active cases stays alive.
  it.each([
    ['Claude thinking tokens', 'claude', 'thinking', 8],
    ['Claude silent Bash with tool_progress', 'claude', 'timer', 45],
    ['ACP short commands with no output', 'acp', 'commands', 8],
    ['ACP plan updates', 'acp', 'plan', 8],
    ['ACP whole agent messages', 'acp', 'whole', 8],
    ['Codex MCP progress', 'codex', 'progress', 35],
    ['Cursor shell output', 'cursor', 'output', 35],
    ['Pi empty tool updates', 'pi', 'empty', 8],
    ['OpenCode thinking output', 'opencode', 'thinking', 8],
  ])('keeps the main-compatible activity case alive: %s', async (_label, provider, kind, minutes) => {
    const old = Date.now() - 60 * 60_000
    const clock = vi.spyOn(Date, 'now').mockReturnValue(old)
    let adapter: any, state: any, emit: (n: number) => void
    const baseState = { sessionId: 'session-1', id: 'session-1', status: 'busy', config: {}, messageBuffer: [], messageCursor: 0, backgroundTasks: new Map(), foregroundTools: new Map(), permanentMessages: [], pendingRequests: new Map(), currentTurnId: 1, currentUserTurnId: 1, responseCounter: 0, lastChunkTime: null, lastSessionUpdateType: null, toolCallMetadata: new Map(), streamedTextByItemId: new Map(), assistantTextKeysByTurn: new Map(), runningTools: new Map(), toolParts: new Map(), parts: [], finalizedParts: new Map(), partOrder: [], toolAccum: new Map() }
    try {
      state = baseState
      if (provider === 'claude') {
        const { ClaudeCodeAdapter } = await vi.importActual<any>('./adapters/claude-code-adapter')
        adapter = new ClaudeCodeAdapter()
        if (kind === 'timer') state.foregroundTools.set('silent', { partId: 'silent', toolName: 'Bash', foreground: true, startTime: old, lastActivityTime: old })
        emit = n => state.messageBuffer.push(kind === 'timer'
          ? { type: 'tool_progress', uuid: `tick-${n}`, tool_use_id: 'silent', tool_name: 'Bash', elapsed_time_seconds: n * 30 }
          : { type: 'system', subtype: 'thinking_tokens', uuid: `think-${n}`, estimated_tokens: n })
      } else if (provider === 'acp') {
        const { AcpAgentAdapter } = await vi.importActual<any>('./adapters/acp-adapter')
        adapter = new AcpAgentAdapter({ command: 'synthetic', args: [] })
        emit = n => {
          const update = kind === 'plan' ? { sessionUpdate: 'plan', entries: [{ content: `step-${n}`, status: 'in_progress' }] }
            : kind === 'whole' ? { sessionUpdate: 'agent_message', content: { type: 'text', text: `whole-${n}` } }
            : { sessionUpdate: 'tool_call_update', toolCallId: `cmd-${n}`, title: 'Bash', kind: 'execute', status: 'completed', rawOutput: {} }
          adapter.handleRpcMessage(state, { method: 'session/update', params: { update } })
        }
      } else if (provider === 'codex') {
        const { CodexAppServerAdapter } = await vi.importActual<any>('./adapters/codex-app-server-adapter')
        adapter = new CodexAppServerAdapter()
        state.runningTools.set('tool-mcp', { partId: 'tool-mcp', toolName: 'mcp_tool', startTime: old, lastActivityTime: old })
        emit = n => state.messageBuffer.push({ method: 'item/mcpToolCall/progress', params: { itemId: 'mcp', message: `progress-${n}` } })
      } else if (provider === 'cursor') {
        const { CursorSdkAdapter } = await vi.importActual<any>('./adapters/cursor-sdk-adapter')
        adapter = new CursorSdkAdapter({ db: { getSetting: () => null, setSetting: () => undefined, deleteSetting: () => undefined } })
        state.toolAccum.set('c', { name: 'shell', output: '' })
        state.runningTools.set('c', { toolName: 'shell', startTime: old, lastActivityTime: old })
        emit = n => adapter.handleShellOutputDelta(state, { callId: 'c', stdout: `output-${n}` })
      } else if (provider === 'pi') {
        const { PiAdapter } = await vi.importActual<any>('./adapters/pi-adapter')
        adapter = new PiAdapter({ getSetting: () => null })
        emit = () => adapter.handleToolEvent(state, { toolCallId: 'c', toolName: 'bash', args: {} }, 'running')
      } else {
        const { OpencodeAdapter } = await vi.importActual<any>('./adapters/opencode-adapter')
        adapter = new OpencodeAdapter()
        let text = ''
        adapter.clients.set('session-1', { session: { messages: async () => ({ data: [{ info: { id: 'message', role: 'assistant' }, parts: [{ id: 'thinking', type: 'reasoning', text }] }] }) } })
        emit = n => { text += `thinking-${n}` }
      }
      if (provider !== 'opencode') adapter.sessions.set('session-1', state)
      const poll = adapter.pollMessages.bind(adapter)
      // Keep provider connection/status out of this local event-to-watchdog test.
      const tools = adapter.getRunningTools?.bind(adapter)
      const abort = vi.spyOn(adapter, 'abortPrompt').mockResolvedValue(undefined)
      const bridge = { pollMessages: poll, getRunningTools: tools, getStatus: async () => ({ type: SessionStatusType.BUSY }), abortPrompt: abort }
      const { mgr } = buildManager()
      const { entry, session } = buildBusySession(mgr, bridge)
      entry.lastPartReceivedAt = old
      entry.createdAt = old
      if (kind === 'timer') session.seenPartIds.add('tool-silent')
      for (let n = 1; n <= Number(minutes) * 2; n++) {
        clock.mockReturnValue(old + n * 30_000)
        emit!(n)
        await (mgr as any).pollSingleSession(entry)
        expect(abort, `${_label} at ${n / 2} minutes; main stays alive`).not.toHaveBeenCalled()
      }
    } finally { clock.mockRestore() }
  })

  it('leaves an in-flight remote call to the gateway deadline and keeps the turn usable', async () => {
    const { mgr } = buildManager()
    const parts: any[] = []
    const adapter = { pollMessages: async () => parts.splice(0), getStatus: async () => ({ type: SessionStatusType.BUSY }), getRunningTools: async () => [{ partId: 'remote', toolName: 'mcp_tool', startTime: Date.now() - 31 * 60_000 }], abortPrompt: vi.fn() }
    const { entry } = buildBusySession(mgr, adapter)
    const credential = (mgr as any).mcpCredential('agent-1', 'task-1')
    const done = pendingMcpCalls.begin(credential.authorization, credential.sessionId, JSON.stringify({ id: 1, method: 'tools/call', params: { name: 'slow' } }), true)
    entry.lastPartReceivedAt = Date.now() - 31 * 60_000
    try {
      await (mgr as any).pollSingleSession(entry)
      expect(adapter.abortPrompt).not.toHaveBeenCalled()
      done()
      // The SDK can publish the tool error on a later poll than the HTTP reply.
      await (mgr as any).pollSingleSession(entry)
      expect(adapter.abortPrompt).not.toHaveBeenCalled()
      adapter.getRunningTools = async () => []
      await (mgr as any).pollSingleSession(entry)
      expect(adapter.abortPrompt).not.toHaveBeenCalled()
      parts.push({ type: MessagePartType.TOOL, tool: { name: 'slow', status: 'error', error: 'Remote MCP server sent no response data or progress for 30 minutes.' } })
      await (mgr as any).pollSingleSession(entry)
      parts.push({ type: MessagePartType.TEXT, text: 'The next call succeeded.' })
      await (mgr as any).pollSingleSession(entry)
      expect(adapter.abortPrompt).not.toHaveBeenCalled()
    } finally { done(); mcpSessionRegistry.revoke(credential.sessionId) }
  })

  it('classifies delegation tools correctly', () => {
    const isDelegation = (AgentManager as any).isDelegationTool.bind(AgentManager)
    // Subagent spawn tools
    expect(isDelegation('task')).toBe(true)
    expect(isDelegation('Task')).toBe(true)
    expect(isDelegation('agent')).toBe(true)
    // Subtask orchestration tools (various MCP name manglings)
    expect(isDelegation('wait_for_subtasks')).toBe(true)
    expect(isDelegation('mcp__task-management__wait_for_subtasks')).toBe(true)
    expect(isDelegation('task-management_wait_for_subtasks')).toBe(true)
    expect(isDelegation('start_task')).toBe(true)
    // Ordinary tools are not delegation
    expect(isDelegation('read')).toBe(false)
    expect(isDelegation('bash')).toBe(false)
    expect(isDelegation('todowrite')).toBe(false)
    expect(isDelegation(undefined)).toBe(false)
  })

  it('stuck-tool detector does NOT abort a long-running delegation tool', async () => {
    const { mgr } = buildManager()
    const adapter = {
      pollMessages: vi.fn(async () => []),
      getStatus: vi.fn(async () => ({ type: SessionStatusType.BUSY })),
      getRunningTools: vi.fn(async () => [
        // Running for 10 minutes — way past STUCK_TOOL_TIMEOUT_MS (90s)
        { partId: 'p1', toolName: 'mcp__task-management__wait_for_subtasks', startTime: Date.now() - 10 * 60_000 },
      ]),
      abortPrompt: vi.fn(async () => undefined),
    }
    const { entry } = buildBusySession(mgr, adapter)
    entry.createdAt = Date.now() - 60_000
    entry.lastPartReceivedAt = Date.now() - 60_000 // recent enough for session watchdog

    await (mgr as any).pollSingleSession(entry)

    expect(adapter.abortPrompt).not.toHaveBeenCalled()
    expect(entry.watchdogFired).toBeFalsy()
  })

  it('stuck-tool detector still aborts a hung non-delegation tool', async () => {
    const { mgr } = buildManager()
    const adapter = {
      pollMessages: vi.fn(async () => []),
      getStatus: vi.fn(async () => ({ type: SessionStatusType.BUSY })),
      getRunningTools: vi.fn(async () => [
        { partId: 'p1', toolName: 'read', startTime: Date.now() - 5 * 60_000 },
      ]),
      abortPrompt: vi.fn(async () => undefined),
    }
    const { entry } = buildBusySession(mgr, adapter)
    entry.createdAt = Date.now() - 60_000
    entry.lastPartReceivedAt = Date.now() - 60_000
    vi.spyOn(mgr as any, 'sendAutoAbortMessageOnce').mockReturnValue(true)

    await (mgr as any).pollSingleSession(entry)

    expect(adapter.abortPrompt).toHaveBeenCalledOnce()
    expect(entry.watchdogFired).toBe(true)
  })

  it('stuck-tool detector allows a long-running tool with recent output', async () => {
    const { mgr } = buildManager()
    const adapter = {
      pollMessages: vi.fn(async () => []),
      getStatus: vi.fn(async () => ({ type: SessionStatusType.BUSY })),
      getRunningTools: vi.fn(async () => [
        {
          partId: 'p1',
          toolName: 'commandExecution',
          startTime: Date.now() - 10 * 60_000,
          lastActivityTime: Date.now() - 1_000,
        },
      ]),
      abortPrompt: vi.fn(async () => undefined),
    }
    const { entry } = buildBusySession(mgr, adapter)
    entry.createdAt = Date.now() - 60_000
    entry.lastPartReceivedAt = Date.now() - 1_000

    await (mgr as any).pollSingleSession(entry)

    expect(adapter.abortPrompt).not.toHaveBeenCalled()
    expect(entry.watchdogFired).toBeFalsy()
  })

  it('uses monotonic activity when the wall clock timestamp is stale', async () => {
    const { mgr } = buildManager()
    const monotonicNow = performance.now()
    const adapter = {
      pollMessages: vi.fn(async () => []),
      getStatus: vi.fn(async () => ({ type: SessionStatusType.BUSY })),
      getRunningTools: vi.fn(async () => [{
        partId: 'p1',
        toolName: 'commandExecution',
        startTime: Date.now() - 10 * 60_000,
        lastActivityTime: Date.now() - 10 * 60_000,
        lastActivityMonotonicTime: monotonicNow - 1_000,
      }]),
      abortPrompt: vi.fn(async () => undefined),
    }
    const { entry } = buildBusySession(mgr, adapter)
    entry.lastPartReceivedAt = Date.now() - 1_000

    await (mgr as any).pollSingleSession(entry)

    expect(adapter.abortPrompt).not.toHaveBeenCalled()
  })

  it('does not apply the session timeout while a command is actively running', async () => {
    const { mgr } = buildManager()
    const adapter = {
      pollMessages: vi.fn(async () => []),
      getStatus: vi.fn(async () => ({ type: SessionStatusType.BUSY })),
      getRunningTools: vi.fn(async () => [{
        partId: 'p1',
        toolName: 'commandExecution',
        startTime: Date.now() - 10 * 60_000,
        lastActivityTime: Date.now() - 10 * 60_000,
      }]),
      abortPrompt: vi.fn(async () => undefined),
    }
    const { entry } = buildBusySession(mgr, adapter)
    entry.createdAt = Date.now() - 10 * 60_000
    entry.lastPartReceivedAt = Date.now() - 6 * 60_000

    await (mgr as any).pollSingleSession(entry)

    expect(adapter.abortPrompt).not.toHaveBeenCalled()
    expect(entry.watchdogFired).toBeFalsy()
  })

  it('stuck-session watchdog stands down while a delegation tool is running', async () => {
    const { mgr } = buildManager()
    const adapter = {
      pollMessages: vi.fn(async () => []),
      getStatus: vi.fn(async () => ({ type: SessionStatusType.BUSY })),
      getRunningTools: vi.fn(async () => [
        { partId: 'p1', toolName: 'task', startTime: Date.now() - 30_000 },
      ]),
      abortPrompt: vi.fn(async () => undefined),
    }
    const { entry } = buildBusySession(mgr, adapter)
    // Silent for 6 minutes — past STUCK_SESSION_TIMEOUT_MS (5 min)
    entry.createdAt = Date.now() - 10 * 60_000
    entry.lastPartReceivedAt = Date.now() - 6 * 60_000

    await (mgr as any).pollSingleSession(entry)

    expect(adapter.abortPrompt).not.toHaveBeenCalled()
    expect(entry.watchdogFired).toBeFalsy()
  })

  it('stuck-session watchdog stands down while subtasks are still being worked on', async () => {
    const { mgr, mockDb } = buildManager()
    ;(mockDb as any).getSubtasks = vi.fn(() => [
      { id: 'sub-1', title: 'Child A', status: TaskStatus.AgentWorking },
      { id: 'sub-2', title: 'Child B', status: TaskStatus.ReadyForReview },
    ])
    const adapter = {
      pollMessages: vi.fn(async () => []),
      getStatus: vi.fn(async () => ({ type: SessionStatusType.BUSY })),
      abortPrompt: vi.fn(async () => undefined),
    }
    const { entry } = buildBusySession(mgr, adapter)
    entry.createdAt = Date.now() - 10 * 60_000
    entry.lastPartReceivedAt = Date.now() - 6 * 60_000

    await (mgr as any).pollSingleSession(entry)

    expect(adapter.abortPrompt).not.toHaveBeenCalled()
    expect(entry.watchdogFired).toBeFalsy()
  })

  it('keeps an authenticated pending MCP call alive, then restores watchdog recovery', async () => {
    const { mgr } = buildManager()
    const adapter = { pollMessages: vi.fn(async () => []), getStatus: vi.fn(async () => ({ type: SessionStatusType.BUSY })), abortPrompt: vi.fn(async () => undefined) }
    const { entry } = buildBusySession(mgr, adapter)
    const credential = (mgr as any).mcpCredential('agent-1', 'task-1')
    const done = pendingMcpCalls.begin(credential.authorization, credential.sessionId, JSON.stringify({ id: 1, method: 'tools/call' }))
    entry.lastPartReceivedAt = Date.now() - 360000
    await (mgr as any).pollSingleSession(entry)
    expect(adapter.abortPrompt).not.toHaveBeenCalled()
    done()
    entry.lastPartReceivedAt = Date.now() - 360000
    vi.spyOn(mgr as any, 'sendAutoAbortMessageOnce').mockReturnValue(true)
    await (mgr as any).pollSingleSession(entry)
    expect(adapter.abortPrompt).toHaveBeenCalledOnce()
    mcpSessionRegistry.revoke(credential.sessionId)
  })

  it.each(['ordinary MCP', 'wait_for_subtasks', 'wait_for_sibling_subtasks'])('bounds foreground %s calls to thirty minutes', async toolName => {
    const { mgr } = buildManager()
    const startTime = Date.now() - 31 * 60_000
    const adapter = { pollMessages: vi.fn(async () => []), getStatus: vi.fn(async () => ({ type: SessionStatusType.BUSY })),
      getRunningTools: vi.fn(async () => [{ partId: 'foreground', toolName, startTime, foreground: true }]), abortPrompt: vi.fn(async () => undefined) }
    const { entry } = buildBusySession(mgr, adapter)
    entry.lastPartReceivedAt = Date.now() - 31 * 60_000
    vi.spyOn(mgr as any, 'sendAutoAbortMessageOnce').mockReturnValue(true)
    await (mgr as any).pollSingleSession(entry)
    expect(adapter.abortPrompt).toHaveBeenCalledOnce()
  })

  it('bounds an authenticated gateway call even when there is no adapter tool event', async () => {
    const { mgr } = buildManager()
    const adapter = { pollMessages: vi.fn(async () => []), getStatus: vi.fn(async () => ({ type: SessionStatusType.BUSY })), abortPrompt: vi.fn(async () => undefined) }
    const { entry } = buildBusySession(mgr, adapter)
    const credential = (mgr as any).mcpCredential('agent-1', 'task-1')
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() - 31 * 60_000)
    const done = pendingMcpCalls.begin(credential.authorization, credential.sessionId, JSON.stringify({ id: 1, method: 'tools/call' }))
    clock.mockRestore()
    vi.spyOn(mgr as any, 'sendAutoAbortMessageOnce').mockReturnValue(true)
    await (mgr as any).pollSingleSession(entry)
    expect(adapter.abortPrompt).toHaveBeenCalledOnce()
    done(); mcpSessionRegistry.revoke(credential.sessionId)
  })

  it('keeps a foreground sub-agent alive on fresh output after 31 minutes', async () => {
    const { mgr } = buildManager()
    const adapter = { pollMessages: vi.fn(async () => []), getStatus: vi.fn(async () => ({ type: SessionStatusType.BUSY })), getRunningTools: vi.fn(async () => [{ partId: 'call', toolName: 'Task', foreground: true, startTime: Date.now() - 31 * 60_000 }]), abortPrompt: vi.fn() }
    const { entry } = buildBusySession(mgr, adapter)
    entry.lastPartReceivedAt = Date.now()
    await (mgr as any).pollSingleSession(entry)
    expect(adapter.abortPrompt).not.toHaveBeenCalled()
  })

  it.each(['agent_working', 'triaging'])('keeps a waited-for %s child alive, but not unrelated active children', async status => {
    const { mgr } = buildManager({ getSubtasks: vi.fn(() => [{ id: 'selected', status }, { id: 'other', status: 'agent_working' }]) })
    const tool = { partId: 'call', toolName: 'wait_for_subtasks', foreground: true, startTime: Date.now() - 31 * 60_000, input: { subtask_ids: ['selected'] } }
    const adapter = { pollMessages: vi.fn(async () => []), getStatus: vi.fn(async () => ({ type: SessionStatusType.BUSY })), getRunningTools: vi.fn(async () => [tool]), abortPrompt: vi.fn() }
    const { entry } = buildBusySession(mgr, adapter)
    entry.lastPartReceivedAt = Date.now() - 31 * 60_000
    await (mgr as any).pollSingleSession(entry)
    expect(adapter.abortPrompt).not.toHaveBeenCalled()
    tool.input.subtask_ids = ['not-working']
    vi.spyOn(mgr as any, 'sendAutoAbortMessageOnce').mockReturnValue(true)
    await (mgr as any).pollSingleSession(entry)
    expect(adapter.abortPrompt).toHaveBeenCalledOnce()
  })

  it('keeps a selected working sibling alive during a foreground wait', async () => {
    const getSubtasks = vi.fn(() => [{ id: 'sibling', status: 'agent_working' }])
    const { mgr } = buildManager({ getTask: vi.fn(() => ({ id: 'task-1', parent_task_id: 'parent' })), getSubtasks })
    const adapter = { pollMessages: vi.fn(async () => []), getStatus: vi.fn(async () => ({ type: SessionStatusType.BUSY })), getRunningTools: vi.fn(async () => [{ partId: 'wait', toolName: 'wait_for_sibling_subtasks', foreground: true, startTime: Date.now() - 31 * 60_000, input: { task_ids: ['sibling'] } }]), abortPrompt: vi.fn() }
    const { entry } = buildBusySession(mgr, adapter)
    entry.lastPartReceivedAt = Date.now() - 31 * 60_000
    await (mgr as any).pollSingleSession(entry)
    expect(getSubtasks).toHaveBeenCalledWith('parent')
    expect(adapter.abortPrompt).not.toHaveBeenCalled()
  })

  it('stuck-session watchdog still aborts a truly silent session with no delegation', async () => {
    const { mgr } = buildManager()
    const adapter = {
      pollMessages: vi.fn(async () => []),
      getStatus: vi.fn(async () => ({ type: SessionStatusType.BUSY })),
      abortPrompt: vi.fn(async () => undefined),
    }
    const { entry } = buildBusySession(mgr, adapter)
    entry.createdAt = Date.now() - 10 * 60_000
    entry.lastPartReceivedAt = Date.now() - 6 * 60_000
    vi.spyOn(mgr as any, 'sendAutoAbortMessageOnce').mockReturnValue(true)

    await (mgr as any).pollSingleSession(entry)

    expect(adapter.abortPrompt).toHaveBeenCalledOnce()
    expect(entry.watchdogFired).toBe(true)
  })
})

describe('AgentManager idle-session inactivity reaper', () => {
  const THIRTY_ONE_MINUTES = 31 * 60_000

  function buildManager(dbOverrides: Record<string, unknown> = {}) {
    const mockDb = createMockDb({})
    Object.assign(mockDb as any, {
      getTask: vi.fn(() => ({ id: 'task-1', title: 'Test Task', repos: [], skill_ids: [], session_id: 'session-1', status: TaskStatus.ReadyForReview })),
      ...dbOverrides,
    })
    const mgr = new AgentManager(mockDb)
    vi.spyOn(mgr as any, 'sendToRenderer').mockImplementation(() => undefined)
    const stopSpy = vi.spyOn(mgr, 'stopSession').mockResolvedValue(undefined)
    return { mgr, mockDb, stopSpy }
  }

  function addSession(mgr: AgentManager, overrides: Record<string, unknown> = {}) {
    const session = {
      id: 'session-1',
      agentId: 'agent-1',
      taskId: 'task-1',
      status: 'idle' as const,
      createdAt: new Date(Date.now() - THIRTY_ONE_MINUTES),
      lastActivityAt: Date.now() - THIRTY_ONE_MINUTES,
      seenMessageIds: new Set<string>(),
      seenPartIds: new Set<string>(),
      partContentLengths: new Map<string, string>(),
      ...overrides,
    }
    ;(mgr as any).sessions.set((overrides.id as string) || 'session-1', session)
    return session
  }

  it('releases the runtime of a long-idle session (resume-capable)', async () => {
    const { mgr, stopSpy } = buildManager()
    addSession(mgr)

    await (mgr as any).reapInactiveSessions()

    // resetTaskStatus=false: this is a resource release, not a user stop
    expect(stopSpy).toHaveBeenCalledWith('session-1', false)
  })

  it('never touches a session with an active turn', async () => {
    const { mgr, stopSpy } = buildManager()
    addSession(mgr, { status: 'working' })

    await (mgr as any).reapInactiveSessions()

    expect(stopSpy).not.toHaveBeenCalled()
  })

  it('does not release a recently idle session', async () => {
    const { mgr, stopSpy } = buildManager()
    addSession(mgr, { lastActivityAt: Date.now() - 60_000 })

    await (mgr as any).reapInactiveSessions()

    expect(stopSpy).not.toHaveBeenCalled()
  })

  it('does not release a coordinator whose subtasks are still being worked on', async () => {
    const { mgr, mockDb, stopSpy } = buildManager()
    ;(mockDb as any).getSubtasks = vi.fn(() => [
      { id: 'sub-1', title: 'Child A', status: TaskStatus.AgentWorking },
    ])
    addSession(mgr)

    await (mgr as any).reapInactiveSessions()

    expect(stopSpy).not.toHaveBeenCalled()
  })

  it('skips pseudo-task sessions (no DB row) and sessions without a resume anchor', async () => {
    const { mgr, mockDb, stopSpy } = buildManager()
    // No DB row (mastermind / heartbeat pseudo-tasks)
    ;(mockDb as any).getTask = vi.fn(() => undefined)
    addSession(mgr)
    await (mgr as any).reapInactiveSessions()
    expect(stopSpy).not.toHaveBeenCalled()

    // DB row exists but has no persisted session_id to resume from
    ;(mockDb as any).getTask = vi.fn(() => ({ id: 'task-1', title: 'Test Task', session_id: null }))
    await (mgr as any).reapInactiveSessions()
    expect(stopSpy).not.toHaveBeenCalled()
  })
})

describe('AgentManager event-driven parent wake-up', () => {
  function buildManager(tasks: Record<string, Record<string, unknown>>, subtasks: Record<string, unknown>[]) {
    const mockDb = createMockDb({})
    Object.assign(mockDb as any, {
      getTask: vi.fn((id: string) => tasks[id]),
      getSubtasks: vi.fn(() => subtasks),
    })
    const mgr = new AgentManager(mockDb)
    vi.spyOn(mgr as any, 'sendToRenderer').mockImplementation(() => undefined)
    const wakeSpy = vi.spyOn(mgr, 'sendByTaskId').mockResolvedValue({ sessionId: 'parent-session' })
    return { mgr, mockDb, wakeSpy }
  }

  const parentTask = { id: 'parent-1', title: 'Parent', status: TaskStatus.ReadyForReview }

  it('wakes an idle parent when all subtasks reach a terminal state', async () => {
    const { mgr, wakeSpy } = buildManager({ 'parent-1': parentTask }, [
      { id: 'sub-1', title: 'Child A', status: TaskStatus.ReadyForReview },
      { id: 'sub-2', title: 'Child B', status: TaskStatus.Completed },
    ])

    await mgr.notifyParentOfSubtaskCompletion('parent-1', 'sub-1')

    expect(wakeSpy).toHaveBeenCalledOnce()
    const [taskId, message] = wakeSpy.mock.calls[0]
    expect(taskId).toBe('parent-1')
    expect(message).toContain('Child A')
    expect(message).not.toContain('Child B')
    expect(message).toContain('terminal state')
  })

  it('wakes the parent without listing completed subtasks when every child is completed', async () => {
    const { mgr, wakeSpy } = buildManager({ 'parent-1': parentTask }, [
      { id: 'sub-1', title: 'Child A', status: TaskStatus.Completed },
      { id: 'sub-2', title: 'Child B', status: TaskStatus.Completed },
    ])

    await mgr.notifyParentOfSubtaskCompletion('parent-1', 'sub-2')

    expect(wakeSpy).toHaveBeenCalledOnce()
    const [, message] = wakeSpy.mock.calls[0]
    expect(message).toContain('No subtasks remain open.')
    expect(message).not.toContain('Child A')
    expect(message).not.toContain('Child B')
    expect(message).toContain('complete the task')
  })

  it('does not wake the parent while some subtasks are still active', async () => {
    const { mgr, wakeSpy } = buildManager({ 'parent-1': parentTask }, [
      { id: 'sub-1', title: 'Child A', status: TaskStatus.ReadyForReview },
      { id: 'sub-2', title: 'Child B', status: TaskStatus.AgentWorking },
    ])

    await mgr.notifyParentOfSubtaskCompletion('parent-1', 'sub-1')

    expect(wakeSpy).not.toHaveBeenCalled()
  })

  it('wakes an idle parent when the last working subtask reaches ready_for_review and a sibling is still not_started', async () => {
    const { mgr, wakeSpy } = buildManager({ 'parent-1': parentTask }, [
      { id: 'sub-1', title: 'Child A', status: TaskStatus.ReadyForReview },
      { id: 'sub-2', title: 'Child B', status: TaskStatus.NotStarted },
    ])

    await mgr.notifyParentOfSubtaskCompletion('parent-1', 'sub-1')

    expect(wakeSpy).toHaveBeenCalledOnce()
    const [taskId, message] = wakeSpy.mock.calls[0]
    expect(taskId).toBe('parent-1')
    expect(message).toContain('Child A')
    expect(message).toContain('Child B')
    expect(message).toContain('agent_working')
  })

  it('does not wake the parent while a sibling subtask is still triaging', async () => {
    const { mgr, wakeSpy } = buildManager({ 'parent-1': parentTask }, [
      { id: 'sub-1', title: 'Child A', status: TaskStatus.ReadyForReview },
      { id: 'sub-2', title: 'Child B', status: TaskStatus.Triaging },
    ])

    await mgr.notifyParentOfSubtaskCompletion('parent-1', 'sub-1')

    expect(wakeSpy).not.toHaveBeenCalled()
  })

  it('does not inject a message while the parent session is actively working', async () => {
    const { mgr, wakeSpy } = buildManager({ 'parent-1': parentTask }, [
      { id: 'sub-1', title: 'Child A', status: TaskStatus.ReadyForReview },
    ])
    ;(mgr as any).sessions.set('parent-session', {
      id: 'parent-session',
      agentId: 'agent-1',
      taskId: 'parent-1',
      status: 'working',
      createdAt: new Date(),
      seenMessageIds: new Set<string>(),
      seenPartIds: new Set<string>(),
      partContentLengths: new Map<string, string>(),
    })

    await mgr.notifyParentOfSubtaskCompletion('parent-1', 'sub-1')

    expect(wakeSpy).not.toHaveBeenCalled()
  })

  it('treats a model_error subtask as terminal — wakes the parent and reports "terminal state", not the mixed/agent_working wording', async () => {
    const { mgr, wakeSpy } = buildManager({ 'parent-1': parentTask }, [
      { id: 'sub-1', title: 'Child A', status: TaskStatus.ReadyForReview },
      { id: 'sub-2', title: 'Child B', status: TaskStatus.ModelError },
    ])

    await mgr.notifyParentOfSubtaskCompletion('parent-1', 'sub-2')

    expect(wakeSpy).toHaveBeenCalledOnce()
    const [taskId, message] = wakeSpy.mock.calls[0]
    expect(taskId).toBe('parent-1')
    expect(message).toContain('Child B')
    expect(message).toContain('model_error')
    expect(message).toContain('terminal state')
  })

  it('does not wake a completed parent task', async () => {
    const { mgr, wakeSpy } = buildManager(
      { 'parent-1': { ...parentTask, status: TaskStatus.Completed } },
      [{ id: 'sub-1', title: 'Child A', status: TaskStatus.Completed }]
    )

    await mgr.notifyParentOfSubtaskCompletion('parent-1', 'sub-1')

    expect(wakeSpy).not.toHaveBeenCalled()
  })
})

describe('AgentManager durable transcript write-through', () => {
  function buildManager() {
    const mockDb = createMockDb({})
    const upserted: Array<{ taskId: string; parts: Array<{ id: string; role?: string; content?: string; partType?: string }> }> = []
    Object.assign(mockDb as any, {
      upsertTranscriptParts: vi.fn((taskId: string, parts: never[]) => {
        upserted.push({ taskId, parts })
        return { maxRev: upserted.length, changedPartIds: [] }
      }),
      hasTranscriptParts: vi.fn(() => false),
      getTranscriptParts: vi.fn(() => [])
    })
    const mgr = new AgentManager(mockDb)
    // Avoid electron window access; keep persist path (sendToRenderer) intact
    ;(mgr as any).mainWindow = null
    return { mgr, mockDb, upserted }
  }

  it('persists agent:output parts before delivery', () => {
    const { mgr, upserted } = buildManager()
    ;(mgr as any).sendToRenderer('agent:output', {
      sessionId: 's1',
      taskId: 'task-1',
      type: 'message',
      data: { id: 'p1', role: 'assistant', content: 'ACK — woke up on completion', partType: 'text' }
    })

    expect(upserted).toHaveLength(1)
    expect(upserted[0].taskId).toBe('task-1')
    expect(upserted[0].parts[0]).toMatchObject({ id: 'p1', role: 'assistant', content: 'ACK — woke up on completion' })
  })

  it('persists agent:output-batch parts and skips ephemeral part types', () => {
    const { mgr, upserted } = buildManager()
    ;(mgr as any).sendToRenderer('agent:output-batch', {
      sessionId: 's1',
      taskId: 'task-1',
      messages: [
        { id: 'p1', role: 'assistant', content: 'real output', partType: 'text' },
        { id: 'p2', role: 'system', content: 'x', partType: 'step-start' },
        { id: 'p3', role: 'system', content: 'y', partType: 'step-finish' },
        { id: 'p4', role: 'system', content: '', partType: 'text' } // empty, no structure
      ]
    })

    expect(upserted).toHaveLength(1)
    expect(upserted[0].parts.map((p) => p.id)).toEqual(['p1'])
  })

  it('always forwards live parts to the projection regardless of store population (idempotency is at the DB layer)', () => {
    const { mgr, mockDb, upserted } = buildManager()

    // A populated projection must NOT short-circuit live output — re-emit is a
    // no-op at the DB layer (upsert keyed by stable part id), not here.
    ;(mockDb as any).hasTranscriptParts = vi.fn(() => true)
    ;(mgr as any).sendToRenderer('agent:output-batch', {
      sessionId: 's1',
      taskId: 'task-1',
      messages: [{ id: 'p1', role: 'assistant', content: 'live output', partType: 'text' }]
    })
    expect(upserted).toHaveLength(1)
    expect(upserted[0].parts[0].id).toBe('p1')
  })

  it('exposes snapshots via getTranscriptSnapshot', async () => {
    const { mgr, mockDb } = buildManager()
    const rows = [{ taskId: 'task-1', partId: 'p1', seq: 1, role: 'assistant', content: 'hi', createdAt: 1, updatedAt: 1 }]
    ;(mockDb as any).hasTranscriptParts = vi.fn(() => true) // already populated → no backfill
    ;(mockDb as any).getTranscriptParts = vi.fn(() => rows)

    await expect(mgr.getTranscriptSnapshot('task-1')).resolves.toEqual(rows)
    expect((mockDb as any).getTranscriptParts).toHaveBeenCalledWith('task-1', undefined)
  })

  it('coalesces transcript:changed emissions per task behind one trailing delta read', () => {
    vi.useFakeTimers()
    try {
      const mockDb = createMockDb({})
      const sent: Array<{ channel: string; data: unknown }> = []
      let rev = 0
      Object.assign(mockDb as any, {
        upsertTranscriptParts: vi.fn((_taskId: string, parts: Array<{ id: string }>) => {
          rev += parts.length
          return { maxRev: rev, changedPartIds: parts.map((p) => p.id) }
        }),
        getTranscriptDelta: vi.fn((taskId: string, sinceRev: number) => ({
          maxRev: rev,
          parts: [
            { taskId, partId: 'p1', seq: 1, role: 'assistant', content: 'one', createdAt: 1, updatedAt: 1, rev: 1 },
            { taskId, partId: 'p2', seq: 2, role: 'assistant', content: 'two', createdAt: 2, updatedAt: 2, rev: 2 },
            { taskId, partId: 'p3', seq: 3, role: 'assistant', content: 'three', createdAt: 3, updatedAt: 3, rev: 3 }
          ].filter((p) => p.rev > sinceRev)
        }))
      })
      const mgr = new AgentManager(mockDb)
      mgr.addExternalListener((channel, data) => sent.push({ channel, data }))

      ;(mgr as any).sendToRenderer('agent:output', { taskId: 'task-1', data: { id: 'p1', role: 'assistant', content: 'one', partType: 'text' } })
      ;(mgr as any).sendToRenderer('agent:output', { taskId: 'task-1', data: { id: 'p2', role: 'assistant', content: 'two', partType: 'text' } })
      ;(mgr as any).sendToRenderer('agent:output', { taskId: 'task-1', data: { id: 'p3', role: 'assistant', content: 'three', partType: 'text' } })

      expect((mockDb as any).getTranscriptDelta).not.toHaveBeenCalled()
      expect(sent.filter((e) => e.channel === 'transcript:changed')).toHaveLength(0)

      vi.advanceTimersByTime(125)

      expect((mockDb as any).getTranscriptDelta).toHaveBeenCalledOnce()
      expect((mockDb as any).getTranscriptDelta).toHaveBeenCalledWith('task-1', 0)
      const transcriptEvents = sent.filter((e) => e.channel === 'transcript:changed')
      expect(transcriptEvents).toHaveLength(1)
      expect(transcriptEvents[0].data).toMatchObject({ taskId: 'task-1', maxRev: 3, seq: 1 })
      const ops = (transcriptEvents[0].data as { ops: Array<{ op: string; part: { partId: string } }> }).ops
      expect(ops.map((o) => o.op)).toEqual(['put', 'put', 'put'])
      expect(ops.map((o) => o.part.partId)).toEqual(['p1', 'p2', 'p3'])
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('AgentManager transcript projection backfill (event-sourced, ingest-once)', () => {
  function buildManager() {
    const mockDb = createMockDb({})
    const upserts: Array<{ taskId: string; parts: Array<{ id: string; role?: string; content?: string; receivedAt?: number }> }> = []
    let stored = false
    Object.assign(mockDb as any, {
      getTask: vi.fn(() => ({ id: 'task-1', agent_id: 'agent-1', session_id: 'sess-abc', title: 'T', repos: [], skill_ids: [] })),
      getWorkspaceDir: vi.fn(() => '/tmp/ws'),
      hasTranscriptParts: vi.fn(() => stored),
      upsertTranscriptParts: vi.fn((taskId: string, parts: never[]) => { upserts.push({ taskId, parts }); stored = true }),
      getTranscriptParts: vi.fn(() => [])
    })
    const mgr = new AgentManager(mockDb)
    return { mgr, mockDb, upserts }
  }

  const persisted = [
    {
      role: MessageRole.USER,
      parts: [{ id: 'u1', type: MessagePartType.TEXT, text: 'hello', receivedAt: 1000 }]
    },
    {
      role: MessageRole.ASSISTANT,
      parts: [
        { id: 'a1', type: MessagePartType.TEXT, text: 'hi there', receivedAt: 2000 },
        { id: 's1', type: 'step-start', text: '', receivedAt: 2001 } // ephemeral, skipped
      ]
    }
  ]

  it('ingests persisted history once into the projection with real timestamps', async () => {
    const { mgr, upserts } = buildManager()
    vi.spyOn(mgr as any, 'getAdapter').mockReturnValue({
      getPersistedMessages: vi.fn(async () => persisted)
    })

    await mgr.getTranscriptSnapshot('task-1')

    expect(upserts).toHaveLength(1)
    const ids = upserts[0].parts.map((p) => p.id)
    expect(ids).toEqual(['u1', 'a1']) // step-start ephemeral excluded
    expect(upserts[0].parts.find((p) => p.id === 'u1')).toMatchObject({ role: 'user', content: 'hello', receivedAt: 1000 })
    expect(upserts[0].parts.find((p) => p.id === 'a1')).toMatchObject({ role: 'assistant', receivedAt: 2000 })
  })

  it('does NOT ingest when the projection already has parts (reader connect is side-effect-free)', async () => {
    const { mgr, mockDb, upserts } = buildManager()
    // Projection is already populated by live write-through. A snapshot read
    // (e.g. a mobile client connecting) must NOT re-ingest the persisted session
    // — re-ingesting under mismatched ids duplicates messages, and the upsert
    // would broadcast those dupes to every client (including desktop).
    ;(mockDb as any).hasTranscriptParts = vi.fn(() => true)
    const getPersistedMessages = vi.fn(async () => persisted)
    vi.spyOn(mgr as any, 'getAdapter').mockReturnValue({ getPersistedMessages })

    await mgr.getTranscriptSnapshot('task-1')

    expect(upserts).toHaveLength(0)                 // nothing written
    expect(getPersistedMessages).not.toHaveBeenCalled() // history not even read
  })

  it('seeds an empty projection with the full persisted history', async () => {
    const { mgr, upserts } = buildManager() // hasTranscriptParts starts false
    vi.spyOn(mgr as any, 'getAdapter').mockReturnValue({
      getPersistedMessages: vi.fn(async () => persisted)
    })

    await mgr.getTranscriptSnapshot('task-1')

    expect(upserts).toHaveLength(1)
    expect(upserts[0].parts.map((p) => p.id)).toEqual(['u1', 'a1']) // step-start excluded
  })

  it('is idempotent per app run — a second snapshot call does not re-ingest', async () => {
    const { mgr, upserts } = buildManager()
    const getPersistedMessages = vi.fn(async () => persisted)
    vi.spyOn(mgr as any, 'getAdapter').mockReturnValue({ getPersistedMessages })

    await mgr.getTranscriptSnapshot('task-1')
    await mgr.getTranscriptSnapshot('task-1')

    expect(upserts).toHaveLength(1) // ingested once this run
    expect(getPersistedMessages).toHaveBeenCalledTimes(1)
  })

  it('no-ops safely when the adapter cannot read persisted history', async () => {
    const { mgr, upserts } = buildManager()
    vi.spyOn(mgr as any, 'getAdapter').mockReturnValue({ /* no getPersistedMessages */ })

    const result = await mgr.getTranscriptSnapshot('task-1')

    expect(upserts).toHaveLength(0)
    expect(result).toEqual([])
  })
})

/**
 * Regression tests for: Claude Code backgrounds its Task-tool subagents, so the
 * coordinator's turn ends (session reports IDLE) while the children keep
 * working.  Two things must not happen:
 *   1. the inactivity reaper destroying the session (which aborts the query and
 *      kills the in-process subagents), and
 *   2. the children's later output being dropped because polling was stopped.
 */
describe('AgentManager background subagent protection', () => {
  const THIRTY_ONE_MINUTES = 31 * 60_000

  function buildManager(dbOverrides: Record<string, unknown> = {}) {
    const mockDb = createMockDb({})
    Object.assign(mockDb as any, {
      getTask: vi.fn(() => ({
        id: 'task-1', title: 'Test Task', repos: [], skill_ids: [],
        session_id: 'session-1', status: TaskStatus.ReadyForReview,
      })),
      getWorkspaceDir: vi.fn(() => '/tmp/ws'),
      updateTask: vi.fn(),
      ...dbOverrides,
    })
    const mgr = new AgentManager(mockDb)
    vi.spyOn(mgr as any, 'sendToRenderer').mockImplementation(() => undefined)
    return { mgr, mockDb }
  }

  function addSession(mgr: AgentManager, overrides: Record<string, unknown> = {}) {
    const session = {
      id: 'session-1',
      agentId: 'agent-1',
      taskId: 'task-1',
      status: 'idle' as const,
      createdAt: new Date(Date.now() - THIRTY_ONE_MINUTES),
      lastActivityAt: Date.now() - THIRTY_ONE_MINUTES,
      seenMessageIds: new Set<string>(),
      seenPartIds: new Set<string>(),
      partContentLengths: new Map<string, string>(),
      ...overrides,
    }
    ;(mgr as any).sessions.set((overrides.id as string) || 'session-1', session)
    return session
  }

  describe('inactivity reaper vs in-process background subagents', () => {
    it('does not reap an idle session whose adapter still reports a running delegation tool', async () => {
      const { mgr } = buildManager()
      const stopSpy = vi.spyOn(mgr, 'stopSession').mockResolvedValue(undefined)
      addSession(mgr, {
        adapter: {
          // Claude Code background subagent still in flight
          getRunningTools: vi.fn(async () => [
            { partId: 'task-t1', toolName: 'task', startTime: Date.now() - 60_000 },
          ]),
        },
      })

      await (mgr as any).reapInactiveSessions()

      expect(stopSpy).not.toHaveBeenCalled()
    })

    it('still reaps an idle session whose background tasks have all drained', async () => {
      const { mgr } = buildManager()
      const stopSpy = vi.spyOn(mgr, 'stopSession').mockResolvedValue(undefined)
      addSession(mgr, { adapter: { getRunningTools: vi.fn(async () => []) } })

      await (mgr as any).reapInactiveSessions()

      expect(stopSpy).toHaveBeenCalledWith('session-1', false)
    })

    it('reaps normally when the adapter does not implement getRunningTools', async () => {
      const { mgr } = buildManager()
      const stopSpy = vi.spyOn(mgr, 'stopSession').mockResolvedValue(undefined)
      addSession(mgr, { adapter: {} })

      await (mgr as any).reapInactiveSessions()

      expect(stopSpy).toHaveBeenCalledWith('session-1', false)
    })

    it('does not let a throwing getRunningTools block reaping', async () => {
      const { mgr } = buildManager()
      const stopSpy = vi.spyOn(mgr, 'stopSession').mockResolvedValue(undefined)
      addSession(mgr, {
        adapter: { getRunningTools: vi.fn(async () => { throw new Error('boom') }) },
      })

      await (mgr as any).reapInactiveSessions()

      expect(stopSpy).toHaveBeenCalledWith('session-1', false)
    })
  })

  describe('wake-up on late adapter data', () => {
    const flush = () => new Promise((r) => setTimeout(r, 0))

    it('re-registers polling when an already-idle session reports BUSY again', async () => {
      const { mgr, mockDb } = buildManager()
      const resumeSpy = vi
        .spyOn(mgr as any, 'resumeAdapterPollingAfterPrematureIdle')
        .mockImplementation(() => undefined)
      addSession(mgr, {
        adapter: { getStatus: vi.fn(async () => ({ type: SessionStatusType.BUSY })) },
      })

      ;(mgr as any).wakeSessionOnAdapterData('session-1')
      await flush()

      expect(resumeSpy).toHaveBeenCalled()
      // The task was flipped to ready_for_review by transitionToIdle — put it back
      expect((mockDb as any).updateTask).toHaveBeenCalledWith('task-1', {
        status: TaskStatus.AgentWorking,
      })
    })

    it('re-registers polling during the gap before transitionToIdle marks the session idle', async () => {
      const { mgr } = buildManager()
      const resumeSpy = vi
        .spyOn(mgr as any, 'resumeAdapterPollingAfterPrematureIdle')
        .mockImplementation(() => undefined)
      const getStatus = vi.fn(async () => ({ type: SessionStatusType.BUSY }))
      addSession(mgr, {
        status: 'working',
        adapter: { getStatus },
      })

      // pollAdapterSession removes the polling entry before its asynchronous
      // transitionToIdle call changes this status. A push event can land here.
      ;(mgr as any).wakeSessionOnAdapterData('session-1')
      await flush()

      expect(getStatus).toHaveBeenCalledTimes(1)
      expect(resumeSpy).toHaveBeenCalledWith('session-1', expect.anything())
    })

    it('delivers late final text without a follow-up or reopening the finished task', async () => {
      const { mgr, mockDb } = buildManager()
      const pollMessages = vi.fn(async () => [
        { id: 'echo', role: 'user', type: 'text', text: 'question' },
        { id: 'a1', role: 'assistant', type: 'text', text: 'final answer', update: true },
      ])
      const session = addSession(mgr, {
        adapter: { getStatus: async () => ({ type: SessionStatusType.IDLE }), pollMessages },
      })
      session.seenPartIds.add('a1')
      session.partContentLengths.set('a1', 'final')

      ;(mgr as any).wakeSessionOnAdapterData('session-1')
      await flush()

      expect(pollMessages).toHaveBeenCalledWith('session-1', session.seenMessageIds,
        session.seenPartIds, session.partContentLengths, expect.objectContaining({ taskId: 'task-1' }))
      expect((mgr as any).sendToRenderer).toHaveBeenCalledWith('agent:output-batch', {
        taskId: 'task-1', sessionId: 'session-1',
        messages: [expect.objectContaining({ id: 'a1', content: 'final answer', update: true })],
      })
      expect((mgr as any).pollingEntries.size).toBe(0)
      expect((mockDb as any).updateTask).not.toHaveBeenCalled()
    })

    it('drains another notification that arrives during the idle read', async () => {
      const { mgr } = buildManager()
      const pollMessages = vi.fn()
        .mockImplementationOnce(async () => {
          ;(mgr as any).wakeSessionOnAdapterData('session-1')
          return []
        })
        .mockResolvedValueOnce([{ id: 'a2', type: 'text', text: 'done' }])
      addSession(mgr, {
        adapter: { getStatus: async () => ({ type: SessionStatusType.IDLE }), pollMessages },
      })

      ;(mgr as any).wakeSessionOnAdapterData('session-1')
      await flush()

      expect(pollMessages).toHaveBeenCalledTimes(2)
      expect((mgr as any).sendToRenderer).toHaveBeenCalledTimes(1)
    })

    it('discards a late read if the session was replaced during the read', async () => {
      const { mgr } = buildManager()
      const pollMessages = vi.fn(async () => {
        addSession(mgr)
        return [{ id: 'old', type: 'text', text: 'old answer' }]
      })
      addSession(mgr, {
        adapter: { getStatus: async () => ({ type: SessionStatusType.IDLE }), pollMessages },
      })

      ;(mgr as any).wakeSessionOnAdapterData('session-1')
      await flush()

      expect(pollMessages).toHaveBeenCalledOnce()
      expect((mgr as any).sendToRenderer).not.toHaveBeenCalled()
    })

    it('does nothing when the session is still registered for polling', async () => {
      const { mgr } = buildManager()
      const resumeSpy = vi
        .spyOn(mgr as any, 'resumeAdapterPollingAfterPrematureIdle')
        .mockImplementation(() => undefined)
      const getStatus = vi.fn(async () => ({ type: SessionStatusType.BUSY }))
      addSession(mgr, { adapter: { getStatus } })
      ;(mgr as any).pollingEntries.set('session-1', { sessionId: 'session-1' })

      ;(mgr as any).wakeSessionOnAdapterData('session-1')
      await flush()

      expect(getStatus).not.toHaveBeenCalled()
      expect(resumeSpy).not.toHaveBeenCalled()
    })

    it('dedupes concurrent wake-ups for the same session', async () => {
      const { mgr } = buildManager()
      vi.spyOn(mgr as any, 'resumeAdapterPollingAfterPrematureIdle').mockImplementation(() => undefined)
      const getStatus = vi.fn(async () => ({ type: SessionStatusType.BUSY }))
      addSession(mgr, { adapter: { getStatus } })

      ;(mgr as any).wakeSessionOnAdapterData('session-1')
      ;(mgr as any).wakeSessionOnAdapterData('session-1')
      ;(mgr as any).wakeSessionOnAdapterData('session-1')
      await flush()

      expect(getStatus).toHaveBeenCalledTimes(1)
    })

    it('resolves a re-keyed session id through sessionIdRedirects', async () => {
      const { mgr } = buildManager()
      const resumeSpy = vi
        .spyOn(mgr as any, 'resumeAdapterPollingAfterPrematureIdle')
        .mockImplementation(() => undefined)
      addSession(mgr, {
        id: 'real-id',
        adapter: { getStatus: vi.fn(async () => ({ type: SessionStatusType.BUSY })) },
      })
      ;(mgr as any).sessionIdRedirects.set('temp-id', 'real-id')

      ;(mgr as any).wakeSessionOnAdapterData('temp-id')
      await flush()

      expect(resumeSpy).toHaveBeenCalledWith('real-id', expect.anything())
    })
  })
})

describe('Workflo task execution owner', () => {
  it('starts and resumes local help for a human-owned server task without claiming task status', async () => {
    const db = createMockDb()
    vi.mocked(db.getSetting).mockImplementation(key => key === 'workflo-task:task-1' ? JSON.stringify({ executionMode: 'human', status: 'not_started' }) : undefined)
    vi.mocked(db.getAgent).mockReturnValue({ id: 'agent-1', config: {} } as any)
    const manager = new AgentManager(db)
    vi.spyOn(manager as any, 'getAdapter').mockReturnValue({})
    const start = vi.spyOn(manager as any, 'startAdapterSession').mockResolvedValue('help-session')
    const resume = vi.spyOn(manager as any, 'resumeAdapterSession').mockResolvedValue('help-session')
    await expect(manager.startSession('agent-1', 'task-1', '/tmp/help')).resolves.toBe('help-session')
    await expect(manager.resumeSession('agent-1', 'task-1', 'help-session')).resolves.toBe('help-session')
    expect(start).toHaveBeenCalledTimes(1)
    expect(resume).toHaveBeenCalledTimes(1)
    ;(manager as any).updateTaskFromLocalAgent('task-1', { status: TaskStatus.AgentWorking, session_id: 'help-session' })
    ;(manager as any).updateTaskFromLocalAgent('task-1', { status: TaskStatus.ReadyForReview })
    expect(db.updateTask).toHaveBeenCalledExactlyOnceWith('task-1', { session_id: 'help-session' })
  })

  it('does not publish local helper status as canonical task status', () => {
    const db = createMockDb()
    vi.mocked(db.getSetting).mockImplementation(key => key === 'workflo-task:task-1' ? JSON.stringify({ executionMode: 'human' }) : undefined)
    const manager = new AgentManager(db)
    const send = vi.fn()
    ;(manager as any).mainWindow = { isDestroyed: () => false, webContents: { send } }
    ;(manager as any).sendToRenderer('task:updated', { taskId: 'task-1', updates: { status: TaskStatus.AgentWorking } })
    expect(send).not.toHaveBeenCalled()
    ;(manager as any).sendToRenderer('task:updated', { taskId: 'task-1', updates: { status: TaskStatus.ReadyForReview, session_id: 'help-session' } })
    expect(send).toHaveBeenCalledExactlyOnceWith('task:updated', { taskId: 'task-1', updates: { session_id: 'help-session' } })
  })

  it('refuses resuming local help after assignment changes to an agent', async () => {
    const db = createMockDb()
    vi.mocked(db.getSetting).mockImplementation(key => key === 'workflo-task:task-1' ? JSON.stringify({ executionMode: 'autonomous' }) : undefined)
    await expect(new AgentManager(db).resumeSession('agent-1', 'task-1', 'help-session')).rejects.toThrow('Agent-assigned tasks')
  })

  it('refuses a desktop session for autonomous server work', async () => {
    const db = createMockDb()
    vi.mocked(db.getSetting).mockImplementation(key => key === 'workflo-task:task-1' ? JSON.stringify({ executionMode: 'autonomous' }) : undefined)
    await expect(new AgentManager(db).startSession('agent-1', 'task-1', '/tmp/workflo-guard')).rejects.toThrow('Agent-assigned tasks run through Workflo')
  })

  it('refuses a desktop session while task upload is pending', async () => {
    const db = createMockDb()
    vi.mocked(db.getSetting).mockImplementation(key => key === 'workflo-upload:task-1' ? '{}' : undefined)
    await expect(new AgentManager(db).startSession('agent-1', 'task-1', '/tmp/workflo-guard')).rejects.toThrow('Wait for the Workflo task upload')
  })
})

describe('AgentManager sessionsShareHistory (ACP instance-pair awareness)', () => {
  function acpAgent(id: string, acpInstanceId?: string) {
    return { id, config: { coding_agent: 'acp', ...(acpInstanceId ? { acp_instance_id: acpInstanceId } : {}) } }
  }
  function codexAgent(id: string) {
    return { id, config: { coding_agent: 'codex' } }
  }

  function shareHistory(a: unknown, b: unknown): boolean {
    const db = createMockDb() as any
    const mgr = new AgentManager(db)
    return (mgr as any).sessionsShareHistory(a, b)
  }

  it('two ACP agents referencing the same instance share history', () => {
    expect(shareHistory(acpAgent('a1', 'acp_devin'), acpAgent('a2', 'acp_devin'))).toBe(true)
  })

  it('two ACP agents referencing different instances do NOT share history, even though both are "acp"', () => {
    expect(shareHistory(acpAgent('a1', 'acp_devin'), acpAgent('a2', 'acp_goose'))).toBe(false)
  })

  it('an ACP agent with no configured instance never shares history', () => {
    expect(shareHistory(acpAgent('a1'), acpAgent('a2', 'acp_devin'))).toBe(false)
    expect(shareHistory(acpAgent('a1'), acpAgent('a2'))).toBe(false)
  })

  it('an ACP agent paired with a non-ACP agent does not share history', () => {
    expect(shareHistory(acpAgent('a1', 'acp_devin'), codexAgent('a2'))).toBe(false)
  })

  it('non-ACP agents keep the existing per-side shareable-instance rule, unaffected by the ACP branch', () => {
    expect(shareHistory(codexAgent('a1'), codexAgent('a2'))).toBe(true)
    expect(shareHistory(undefined, codexAgent('a2'))).toBe(true) // no "from" agent: default to shareable
  })
})

describe('AgentManager context handoff on agent reassignment', () => {
  const PREVIOUS_AGENT = { id: 'agent-old', name: 'Claude Lead', config: { coding_agent: 'claude-code' } }
  const CURRENT_AGENT = { id: 'agent-1', name: 'Codex Lead', config: { coding_agent: 'codex', system_prompt: 'You are helpful.' } }
  const TRANSCRIPT = [
    { taskId: 'task-1', partId: 'p1', seq: 1, role: 'user', content: 'Fix the login bug', partType: 'text', createdAt: 1, updatedAt: 1, rev: 1 },
    { taskId: 'task-1', partId: 'p2', seq: 2, role: 'assistant', content: 'Checking auth.ts', partType: 'text', createdAt: 2, updatedAt: 2, rev: 2 },
  ]
  const KEY = 'context-handoff:task-1'

  function makeHandoffDb(opts: { taskAgentId?: string; marker?: { fromAgentId: string | null } | null; transcript?: unknown[]; sessionId?: string | null; currentHarness?: string }) {
    const settings = new Map<string, string>()
    if (opts.marker !== null) {
      settings.set(KEY, JSON.stringify({ fromAgentId: 'agent-old', recordedAt: 1, ...(opts.marker ?? {}) }))
    }
    const db = createMockDb({ system_prompt: 'You are helpful.' }) as any
    db.getTask = vi.fn(() => ({
      id: 'task-1',
      title: 'Ship the feature',
      description: '',
      repos: [],
      skill_ids: [],
      status: 'agent_working',
      agent_id: opts.taskAgentId ?? 'agent-1',
      session_id: opts.sessionId ?? null,
    }))
    const current = opts.currentHarness
      ? { ...CURRENT_AGENT, config: { ...CURRENT_AGENT.config, coding_agent: opts.currentHarness } }
      : CURRENT_AGENT
    db.getAgent = vi.fn((id: string) => (id === 'agent-old' ? PREVIOUS_AGENT : current))
    db.getSetting = vi.fn((key: string) => settings.get(key) ?? null)
    db.setSetting = vi.fn((key: string, value: string) => { settings.set(key, value) })
    db.deleteSetting = vi.fn((key: string) => { settings.delete(key) })
    db.getTranscriptParts = vi.fn(() => opts.transcript ?? TRANSCRIPT)
    db.getMcpServers = vi.fn(() => [])
    return { db, settings }
  }

  function makeSession(agentId: string) {
    return {
      agentId,
      taskId: 'task-1',
      status: 'idle',
      workspaceDir: undefined,
      adapter: {
        sendPrompt: vi.fn(async () => undefined),
        getStatus: vi.fn(async () => ({ type: 'working' })),
      },
      isTriageSession: false,
      seenMessageIds: new Set<string>(),
      seenPartIds: new Set<string>(),
      partContentLengths: new Map<string, string>(),
      assistantTextKeys: new Set<string>(),
    }
  }

  async function send(mgr: AgentManager, session: ReturnType<typeof makeSession>, message: string) {
    ;(mgr as any).sessions.set('session-1', session)
    await (mgr as any).doSendAdapterMessage(session, 'session-1', message)
    return (session.adapter.sendPrompt as any).mock.calls.at(-1)[1][0].text as string
  }

  beforeEach(() => {
    vi.mocked(getTaskApiPort).mockReturnValue(4321)
  })

  it('puts the earlier conversation in front of the first prompt of the new agent and announces it', async () => {
    const { db, settings } = makeHandoffDb({})
    manager = new AgentManager(db)
    const sent: Array<Record<string, unknown>> = []
    vi.spyOn(manager as any, 'sendToRenderer').mockImplementation((channel: unknown, data: unknown) => {
      if (channel === 'agent:output') sent.push(data as Record<string, unknown>)
    })

    const session = makeSession('agent-1')
    const text = await send(manager, session, 'Continue with the fix')

    expect(text.startsWith('## Conversation so far with Claude Lead (Claude Code)')).toBe(true)
    // The startup prompt (first user message) is replaced by the task's own request.
    expect(text).toContain('[#1 request] Ship the feature')
    expect(text).not.toContain('Fix the login bug')
    expect(text).toContain('[#2 assistant] Checking auth.ts')
    expect(text.indexOf('## Conversation')).toBeLessThan(text.indexOf('Continue with the fix'))
    expect(text).toContain('Task id: task-1') // the lean task reminder is still appended

    const note = sent.find((data) => (data.data as { partType?: string })?.partType === 'context-handoff')
    expect(note).toBeDefined()
    expect((note!.data as { role: string; content: string }).role).toBe('system')
    expect((note!.data as { content: string }).content).toBe('Context from Claude Lead carried over (2 messages, 0 omitted)')
    // The handoff is not shown as the user's message.
    const userEcho = sent.find((data) => (data.data as { role?: string })?.role === 'user')
    expect((userEcho!.data as { content: string }).content).not.toContain('## Conversation so far')

    // Delivered, so the marker is gone and the next message does not repeat it.
    expect(settings.has(KEY)).toBe(false)
  })

  it('hands the context over only once, on the first prompt', async () => {
    const { db } = makeHandoffDb({})
    manager = new AgentManager(db)
    vi.spyOn(manager as any, 'sendToRenderer').mockImplementation(() => undefined)

    const session = makeSession('agent-1')
    const first = await send(manager, session, 'first')
    const second = await send(manager, session, 'second')

    expect(first).toContain('## Conversation so far with')
    expect(second).not.toContain('## Conversation so far with')
  })

  it('does not hand the context to a session still running for the previous agent', async () => {
    const { db, settings } = makeHandoffDb({ taskAgentId: 'agent-1' })
    manager = new AgentManager(db)
    vi.spyOn(manager as any, 'sendToRenderer').mockImplementation(() => undefined)

    const oldSession = makeSession('agent-old')
    const text = await send(manager, oldSession, 'still here')

    expect(text).not.toContain('## Conversation so far with')
    expect(settings.has(KEY)).toBe(true)
  })

  it('sends nothing extra when the task was never reassigned', async () => {
    const { db } = makeHandoffDb({ marker: null })
    manager = new AgentManager(db)
    const sendSpy = vi.spyOn(manager as any, 'sendToRenderer').mockImplementation(() => undefined)

    const text = await send(manager, makeSession('agent-1'), 'hello')

    expect(text).not.toContain('## Conversation so far with')
    expect(sendSpy.mock.calls.some(([, data]) => (data as any)?.data?.partType === 'context-handoff')).toBe(false)
  })

  it('drops the marker without a handoff when the task is back on the agent it came from', async () => {
    const { db, settings } = makeHandoffDb({ marker: { fromAgentId: 'agent-1' } })
    manager = new AgentManager(db)
    vi.spyOn(manager as any, 'sendToRenderer').mockImplementation(() => undefined)

    const text = await send(manager, makeSession('agent-1'), 'hello')

    expect(text).not.toContain('## Conversation so far with')
    expect(settings.has(KEY)).toBe(false)
  })

  it('shows the carried-over note once, even when the first send is retried', async () => {
    const { db, settings } = makeHandoffDb({})
    manager = new AgentManager(db)
    const sent: Array<Record<string, unknown>> = []
    vi.spyOn(manager as any, 'sendToRenderer').mockImplementation((channel: unknown, data: unknown) => {
      if (channel === 'agent:output') sent.push(data as Record<string, unknown>)
    })

    const session = makeSession('agent-1')
    session.adapter.sendPrompt = vi.fn(async () => { throw new Error('transport down') }) as any
    ;(manager as any).sessions.set('session-1', session)
    await expect((manager as any).doSendAdapterMessage(session, 'session-1', 'hello')).rejects.toThrow('transport down')

    session.adapter.sendPrompt = vi.fn(async () => undefined) as any
    const retried = await (manager as any).doSendAdapterMessage(session, 'session-1', 'hello')
    expect(retried).toBeUndefined()

    const notes = sent.filter((data) => (data.data as { partType?: string })?.partType === 'context-handoff')
    expect(notes).toHaveLength(1)
    // The retry still carries the block, and the marker is cleared after the successful send.
    const retryText = (session.adapter.sendPrompt as any).mock.calls.at(-1)[1][0].text as string
    expect(retryText).toContain('## Conversation so far with')
    expect(settings.has(KEY)).toBe(false)
  })

  it('keeps the marker when the handoff cannot reach the adapter, so the next attempt delivers it', async () => {
    const { db, settings } = makeHandoffDb({})
    manager = new AgentManager(db)
    vi.spyOn(manager as any, 'sendToRenderer').mockImplementation(() => undefined)

    const session = makeSession('agent-1')
    session.adapter.sendPrompt = vi.fn(async () => { throw new Error('transport down') }) as any
    ;(manager as any).sessions.set('session-1', session)
    await expect((manager as any).doSendAdapterMessage(session, 'session-1', 'hello')).rejects.toThrow('transport down')

    expect(settings.has(KEY)).toBe(true)
  })
})

describe('AgentManager resume after a reassignment from the agent dropdown', () => {
  const KEY_ = 'context-handoff:task-1'
  const TRANSCRIPT_ = [
    { taskId: 'task-1', partId: 'p1', seq: 1, role: 'user', content: 'Fix the login bug', partType: 'text', createdAt: 1, updatedAt: 1, rev: 1 },
    { taskId: 'task-1', partId: 'p2', seq: 2, role: 'assistant', content: 'Checking auth.ts', partType: 'text', createdAt: 2, updatedAt: 2, rev: 2 },
  ]

  /** A task whose session id and marker are shared state, as in the database. */
  function setup(opts: { sameHarness: boolean; resumeError?: string }) {
    const settings = new Map<string, string>()
    settings.set(KEY_, JSON.stringify({ fromAgentId: 'agent-old', recordedAt: 1, announced: false }))
    const task: Record<string, unknown> = { id: 'task-1', title: 'Ship the feature', description: '', status: 'agent_working', agent_id: 'agent-1', session_id: 'backend-session-1' }
    const agents: Record<string, unknown> = {
      'agent-old': { id: 'agent-old', name: 'Claude Lead', config: { coding_agent: 'claude-code' } },
      'agent-1': { id: 'agent-1', name: 'Next Lead', config: { coding_agent: opts.sameHarness ? 'claude-code' : 'codex' } },
    }
    const mockDb = {
      getTask: vi.fn(() => ({ ...task })),
      getAgent: vi.fn((id: string) => agents[id]),
      getWorkspaceDir: vi.fn(() => '/tmp/test-workspace'),
      updateTask: vi.fn((_id: string, data: Record<string, unknown>) => { Object.assign(task, data) }),
      getMcpServer: vi.fn(() => null),
      getSecretsByIds: vi.fn(() => []),
      getSecretsWithValues: vi.fn(() => []),
      getSetting: vi.fn((key: string) => settings.get(key) ?? null),
      setSetting: vi.fn((key: string, value: string) => { settings.set(key, value) }),
      deleteSetting: vi.fn((key: string) => { settings.delete(key) }),
      getTranscriptParts: vi.fn(() => TRANSCRIPT_),
    } as unknown as ConstructorParameters<typeof AgentManager>[0]

    const manager = new AgentManager(mockDb)
    const adapter = {
      initialize: vi.fn(async () => undefined),
      resumeSession: vi.fn(async () => {
        if (opts.resumeError) throw new Error(opts.resumeError)
        return [{ id: 'msg-1', role: MessageRole.ASSISTANT, parts: [{ id: 'part-1', type: MessagePartType.TEXT, text: 'Earlier reply' }] }]
      })
    }
    vi.spyOn(manager as any, 'getAdapter').mockReturnValue(adapter)
    vi.spyOn(manager as any, 'buildMcpServersForAdapter').mockResolvedValue({})
    vi.spyOn(manager as any, 'setupSecretSession').mockReturnValue(null)
    vi.spyOn(manager as any, 'buildSecretsSystemPrompt').mockReturnValue('')
    const emitted: Array<[string, unknown]> = []
    vi.spyOn(manager as any, 'sendToRenderer').mockImplementation((channel: unknown, data: unknown) => { emitted.push([channel as string, data]) })
    return { manager, adapter, task, settings, emitted }
  }

  it('continues the same harness session on the new agent, with no handoff block', async () => {
    const { manager, adapter, task, settings } = setup({ sameHarness: true })

    const resumed = await (manager as any).resumeAdapterSession(adapter, 'agent-1', 'task-1', 'backend-session-1')

    expect(resumed).toBeTruthy()
    expect(adapter.resumeSession).toHaveBeenCalledWith('backend-session-1', expect.anything())
    expect(task.session_id).toBe('backend-session-1')
    // The marker stays until the first prompt is accepted; only then it is removed.
    expect(settings.has(KEY_)).toBe(true)
    const session = (manager as any).sessions.get(resumed)
    expect(session.nativeResumeAwaitingAck).toBe(true)
    ;(manager as any).completeNativeResume(session)
    expect(settings.has(KEY_)).toBe(false)
    expect(session.nativeResumeAwaitingAck).toBe(false)
  })

  it('falls back to the handoff when a same-harness resume fails, without losing the context', async () => {
    const { manager, adapter, task, settings, emitted } = setup({
      sameHarness: true,
      resumeError: 'INCOMPATIBLE_SESSION_ID: session not found on this account'
    })

    await expect((manager as any).resumeAdapterSession(adapter, 'agent-1', 'task-1', 'backend-session-1')).rejects.toThrow('INCOMPATIBLE_SESSION_ID')

    // No dialog is shown, the marker stays, and the session id stays until a new session replaces it.
    expect(task.session_id).toBe('backend-session-1')
    expect(emitted.some(([channel]) => channel === 'agent:incompatible-session')).toBe(false)
    expect(settings.has(KEY_)).toBe(true)

    // The next session of the agent receives the carried-over conversation.
    const handoff = (manager as any).prepareContextHandoff('task-1', 'agent-1')
    expect(handoff.block).toContain('[#1 request] Ship the feature')
    expect(handoff.block).toContain('Checking auth.ts')
  })

  it('gives the new session that follows a failed same-harness resume the handoff, through sendMessage', async () => {
    const settings = new Map<string, string>([[KEY_, JSON.stringify({ fromAgentId: 'agent-old', recordedAt: 1, announced: false })]])
    const task: Record<string, unknown> = {
      id: 'task-1', title: 'Ship the feature', description: '', repos: [], skill_ids: [],
      status: 'agent_working', agent_id: 'agent-1', session_id: 'backend-session-1'
    }
    const agents: Record<string, unknown> = {
      'agent-old': { id: 'agent-old', name: 'Claude Lead', config: { coding_agent: 'claude-code' } },
      'agent-1': { id: 'agent-1', name: 'Next Lead', config: { coding_agent: 'claude-code' } },
    }
    const db = createMockDb({ system_prompt: 'You are helpful.' }) as any
    Object.assign(db, {
      upsertTranscriptParts: vi.fn(() => null),
      getTask: vi.fn(() => ({ ...task })),
      updateTask: vi.fn((_id: string, data: Record<string, unknown>) => { Object.assign(task, data) }),
      getAgent: vi.fn((id: string) => agents[id]),
      getSetting: vi.fn((key: string) => settings.get(key) ?? null),
      setSetting: vi.fn((key: string, value: string) => { settings.set(key, value) }),
      deleteSetting: vi.fn((key: string) => { settings.delete(key) }),
      getTranscriptParts: vi.fn(() => TRANSCRIPT_),
      getWorkspaceDir: vi.fn(() => '/tmp/test-workspace'),
    })

    const manager = new AgentManager(db)
    const adapter = {
      initialize: vi.fn(async () => undefined),
      createSession: vi.fn(async () => 'new-session-1'),
      resumeSession: vi.fn(async () => { throw new Error('INCOMPATIBLE_SESSION_ID: session not found on this account') }),
      sendPrompt: vi.fn(async () => undefined),
      getStatus: vi.fn(async () => ({ type: 'working' })),
    }
    vi.spyOn(manager as any, 'getAdapter').mockReturnValue(adapter)
    vi.spyOn(manager as any, 'buildMcpServersForAdapter').mockResolvedValue({})
    vi.spyOn(manager as any, 'writeSkillFiles').mockResolvedValue(undefined)
    vi.spyOn(manager as any, 'setupSecretSession').mockReturnValue(null)
    vi.spyOn(manager as any, 'buildSecretsSystemPrompt').mockReturnValue('')
    const emitted: Array<[string, unknown]> = []
    vi.spyOn(manager as any, 'sendToRenderer').mockImplementation((channel: unknown, data: unknown) => { emitted.push([channel as string, data]) })

    await manager.sendMessage('missing-live-session', 'continue please', 'task-1', 'agent-1')
    // The send after the fresh start is fire-and-forget, so wait for it to reach the adapter.
    await vi.waitFor(() => expect(adapter.sendPrompt).toHaveBeenCalled())

    // The resume failed and the task now runs a fresh session, which is the one that holds the new id.
    expect(adapter.resumeSession).toHaveBeenCalledWith('backend-session-1', expect.anything())
    expect(task.session_id).toBe('new-session-1')
    // The new session's first prompt carries the earlier conversation, and the request is not lost.
    expect(adapter.sendPrompt).toHaveBeenCalled()
    const firstPrompt = (adapter.sendPrompt.mock.calls[0] as unknown as [string, Array<{ text: string }>])[1][0].text
    expect(firstPrompt).toContain('## Conversation so far with Claude Lead (Claude Code)')
    expect(firstPrompt).toContain('[#1 request] Ship the feature')
    expect(firstPrompt).toContain('[#2 assistant] Checking auth.ts')
    // The note is shown once, and the marker is cleared after the prompt was accepted.
    expect(emitted.filter(([channel, data]) => channel === 'agent:output' && (data as any)?.data?.partType === 'context-handoff')).toHaveLength(1)
    expect(settings.has(KEY_)).toBe(false)
    expect(emitted.some(([channel]) => channel === 'agent:incompatible-session')).toBe(false)
  })

  it('hands a different harness over, and never resumes its old session', async () => {
    const { manager, adapter, task } = setup({ sameHarness: false })

    const resumed = await (manager as any).resumeAdapterSession(adapter, 'agent-1', 'task-1', 'backend-session-1')

    expect(resumed).toBe('')
    expect(adapter.resumeSession).not.toHaveBeenCalled()
    // Not dropped before the handoff is carried: the new session replaces it.
    expect(task.session_id).toBe('backend-session-1')
    expect((manager as any).prepareContextHandoff('task-1', 'agent-1').block).toContain('## Conversation so far with Claude Lead')
  })
})

describe('AgentManager serverOverloaded automatic retry', () => {
  const OVERLOAD_MESSAGE = 'Selected model is at capacity. Please try a different model. (serverOverloaded)'

  function buildManager() {
    const mockDb = createMockDb({})
    const mgr = new AgentManager(mockDb)
    vi.spyOn(mgr as any, 'sendToRenderer').mockImplementation(() => undefined)
    vi.spyOn(mgr as any, 'ensurePollingCoordinator').mockImplementation(() => undefined)
    return mgr
  }

  function buildSession(overrides: Record<string, unknown> = {}) {
    return {
      agentId: 'agent-1',
      taskId: 'task-1',
      status: 'working' as const,
      createdAt: new Date(),
      seenMessageIds: new Set<string>(),
      seenPartIds: new Set<string>(),
      partContentLengths: new Map<string, string>(),
      pollingStarted: true,
      lastPromptText: 'Please fix the flaky checkout test',
      ...overrides
    }
  }

  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('schedules a retry at the base 5-minute cadence and nudges with the same prompt instead of stopping for good', async () => {
    const mgr = buildManager()
    const adapter = {
      pollMessages: vi.fn(async () => []),
      getStatus: vi.fn(async () => ({ type: SessionStatusType.ERROR, message: OVERLOAD_MESSAGE }))
    }
    const session = buildSession({ adapter })
    ;(mgr as any).sessions.set('session-1', session)
    ;(mgr as any).startAdapterPolling(
      'session-1', adapter, { agentId: 'agent-1', taskId: 'task-1', workspaceDir: '/tmp/ws' }, undefined, session
    )
    const entry = (mgr as any).pollingEntries.get('session-1')

    const sendSpy = vi.spyOn(mgr as any, 'doSendAdapterMessage').mockResolvedValue(undefined)

    await (mgr as any).pollSingleSession(entry)

    // Does not give up: the session is marked error but no retry has fired yet.
    expect(session.status).toBe('error')
    expect(sendSpy).not.toHaveBeenCalled()
    expect((mgr as any).overloadRetryTracker.getAttempts('session-1')).toBe(1)

    // Nothing happens before the backoff elapses.
    await vi.advanceTimersByTimeAsync(OVERLOAD_RETRY_BASE_DELAY_MS - 1)
    expect(sendSpy).not.toHaveBeenCalled()

    // At the 5-minute base cadence, the session is nudged with the exact same prompt.
    await vi.advanceTimersByTimeAsync(1)
    expect(sendSpy).toHaveBeenCalledOnce()
    const [sentSession, sentSessionId, sentMessage, , opts] = sendSpy.mock.calls[0] as unknown as [
      typeof session, string, string, unknown, { redisplay?: boolean }
    ]
    expect(sentSession).toBe(session)
    expect(sentSessionId).toBe('session-1')
    expect(sentMessage).toBe('Please fix the flaky checkout test')
    expect(opts).toEqual({ redisplay: false })
  })

  it('escalates the backoff exponentially across consecutive overload failures on the same session', async () => {
    const mgr = buildManager()
    const adapter = {
      pollMessages: vi.fn(async () => []),
      getStatus: vi.fn(async () => ({ type: SessionStatusType.ERROR, message: OVERLOAD_MESSAGE }))
    }
    const session = buildSession({ adapter })
    ;(mgr as any).sessions.set('session-1', session)
    ;(mgr as any).startAdapterPolling(
      'session-1', adapter, { agentId: 'agent-1', taskId: 'task-1', workspaceDir: '/tmp/ws' }, undefined, session
    )
    const entry = (mgr as any).pollingEntries.get('session-1')

    vi.spyOn(mgr as any, 'doSendAdapterMessage').mockResolvedValue(undefined)
    const scheduleSpy = vi.spyOn((mgr as any).overloadRetryTracker, 'scheduleRetry')

    // First overload: base cadence.
    await (mgr as any).pollSingleSession(entry)
    expect(scheduleSpy.mock.results[0].value).toEqual({ attempt: 0, delayMs: OVERLOAD_RETRY_BASE_DELAY_MS })

    // Let the first retry fire (session stays in error — the mocked resend doesn't change status).
    await vi.advanceTimersByTimeAsync(OVERLOAD_RETRY_BASE_DELAY_MS)

    // Second overload (the retried prompt failed the same way): backoff doubles.
    await (mgr as any).pollSingleSession(entry)
    expect(scheduleSpy.mock.results[1].value).toEqual({ attempt: 1, delayMs: OVERLOAD_RETRY_BASE_DELAY_MS * 2 })

    await vi.advanceTimersByTimeAsync(OVERLOAD_RETRY_BASE_DELAY_MS * 2)

    // Third overload: backoff doubles again.
    await (mgr as any).pollSingleSession(entry)
    expect(scheduleSpy.mock.results[2].value).toEqual({ attempt: 2, delayMs: OVERLOAD_RETRY_BASE_DELAY_MS * 4 })
  })

  it('caps retries at MAX_OVERLOAD_RETRY_ATTEMPTS and then surfaces the error as terminal', async () => {
    const mgr = buildManager()
    const adapter = {
      pollMessages: vi.fn(async () => []),
      getStatus: vi.fn(async () => ({ type: SessionStatusType.ERROR, message: OVERLOAD_MESSAGE }))
    }
    const session = buildSession({ adapter })
    ;(mgr as any).sessions.set('session-1', session)
    ;(mgr as any).startAdapterPolling(
      'session-1', adapter, { agentId: 'agent-1', taskId: 'task-1', workspaceDir: '/tmp/ws' }, undefined, session
    )
    const entry = (mgr as any).pollingEntries.get('session-1')

    vi.spyOn(mgr as any, 'doSendAdapterMessage').mockResolvedValue(undefined)
    const stopSpy = vi.spyOn(mgr as any, 'stopAdapterPolling')
    const sendToRenderer = mgr as unknown as { sendToRenderer: ReturnType<typeof vi.fn> }

    // Exhaust every retry attempt, letting each scheduled retry fire before the next failure.
    for (let i = 0; i < MAX_OVERLOAD_RETRY_ATTEMPTS; i++) {
      await (mgr as any).pollSingleSession(entry)
      const delay = OVERLOAD_RETRY_BASE_DELAY_MS * 2 ** i
      await vi.advanceTimersByTimeAsync(delay)
    }
    expect((mgr as any).overloadRetryTracker.getAttempts('session-1')).toBe(MAX_OVERLOAD_RETRY_ATTEMPTS)

    const rendersBefore = (sendToRenderer.sendToRenderer as ReturnType<typeof vi.fn>).mock.calls.length

    // One more overload: the cap is reached, so this is treated as a normal terminal error.
    await (mgr as any).pollSingleSession(entry)

    expect(stopSpy).toHaveBeenCalledWith('session-1')
    expect(session.status).toBe('error')
    // No new retry was scheduled beyond the cap.
    expect((mgr as any).overloadRetryTracker.getAttempts('session-1')).toBe(MAX_OVERLOAD_RETRY_ATTEMPTS)
    // The terminal error path still renders the raw provider message (not a "Retrying automatically" notice).
    const rendersAfter = (sendToRenderer.sendToRenderer as ReturnType<typeof vi.fn>).mock.calls
      .slice(rendersBefore)
      .filter((call: any[]) => call[0] === 'agent:output')
    expect(rendersAfter.some((call: any[]) => call[1]?.data?.content === OVERLOAD_MESSAGE)).toBe(true)
    expect(rendersAfter.some((call: any[]) => String(call[1]?.data?.content).includes('Retrying automatically'))).toBe(false)
  })

  it('resets the backoff once the session is confirmed busy again (recovered)', async () => {
    const mgr = buildManager()
    let statusType = SessionStatusType.ERROR
    const adapter = {
      pollMessages: vi.fn(async () => []),
      getStatus: vi.fn(async () => (
        statusType === SessionStatusType.ERROR
          ? { type: SessionStatusType.ERROR, message: OVERLOAD_MESSAGE }
          : { type: SessionStatusType.BUSY }
      ))
    }
    const session = buildSession({ adapter })
    ;(mgr as any).sessions.set('session-1', session)
    ;(mgr as any).startAdapterPolling(
      'session-1', adapter, { agentId: 'agent-1', taskId: 'task-1', workspaceDir: '/tmp/ws' }, undefined, session
    )
    const entry = (mgr as any).pollingEntries.get('session-1')

    vi.spyOn(mgr as any, 'doSendAdapterMessage').mockResolvedValue(undefined)

    // Two consecutive overload failures build up backoff.
    await (mgr as any).pollSingleSession(entry)
    await vi.advanceTimersByTimeAsync(OVERLOAD_RETRY_BASE_DELAY_MS)
    await (mgr as any).pollSingleSession(entry)
    expect((mgr as any).overloadRetryTracker.getAttempts('session-1')).toBe(2)

    // The provider accepts the retried turn — the session recovers.
    statusType = SessionStatusType.BUSY
    await (mgr as any).pollSingleSession(entry)

    expect((mgr as any).overloadRetryTracker.getAttempts('session-1')).toBe(0)
    expect((mgr as any).overloadRetryTracker.isScheduled('session-1')).toBe(false)
  })

  it('does not schedule a retry for a non-overload error, leaving existing terminal-error handling unchanged', async () => {
    const mgr = buildManager()
    const adapter = {
      pollMessages: vi.fn(async () => []),
      getStatus: vi.fn(async () => ({ type: SessionStatusType.ERROR, message: 'Authentication failed: invalid API key' }))
    }
    const session = buildSession({ adapter })
    ;(mgr as any).sessions.set('session-1', session)
    ;(mgr as any).startAdapterPolling(
      'session-1', adapter, { agentId: 'agent-1', taskId: 'task-1', workspaceDir: '/tmp/ws' }, undefined, session
    )
    const entry = (mgr as any).pollingEntries.get('session-1')

    const sendSpy = vi.spyOn(mgr as any, 'doSendAdapterMessage').mockResolvedValue(undefined)
    const stopSpy = vi.spyOn(mgr as any, 'stopAdapterPolling')

    await (mgr as any).pollSingleSession(entry)

    expect(session.status).toBe('error')
    expect(stopSpy).toHaveBeenCalledWith('session-1')
    expect((mgr as any).overloadRetryTracker.isScheduled('session-1')).toBe(false)
    expect((mgr as any).overloadRetryTracker.getAttempts('session-1')).toBe(0)

    // No retry is ever scheduled, so the mocked resend path is never invoked.
    await vi.advanceTimersByTimeAsync(OVERLOAD_RETRY_BASE_DELAY_MS * 10)
    expect(sendSpy).not.toHaveBeenCalled()
  })

  it('keeps escalating when the retry itself is rejected directly as serverOverloaded (not just reported later via polling), and still caps', async () => {
    const mgr = buildManager()
    const session = buildSession({})
    ;(mgr as any).sessions.set('session-1', session)

    // Every retry attempt's doSendAdapterMessage (and therefore the
    // underlying adapter.sendPrompt) rejects outright with the same
    // capacity error — simulating a provider that refuses the retried
    // prompt synchronously instead of accepting it and failing later.
    vi.spyOn(mgr as any, 'doSendAdapterMessage').mockRejectedValue(new Error(OVERLOAD_MESSAGE))
    const handleErrorSpy = vi.spyOn(mgr as any, 'handleSessionError').mockImplementation(() => undefined)

    for (let attempt = 1; attempt <= MAX_OVERLOAD_RETRY_ATTEMPTS; attempt++) {
      ;(session as any).status = 'error'
      await (mgr as any).retryOverloadedSession('session-1')
      // Each direct rejection schedules the next backoff instead of giving up.
      expect((mgr as any).overloadRetryTracker.getAttempts('session-1')).toBe(attempt)
      expect(handleErrorSpy).not.toHaveBeenCalled()
    }

    // The cap is reached: the next direct rejection falls through to the
    // normal terminal-error path instead of scheduling a 6th attempt.
    ;(session as any).status = 'error'
    await (mgr as any).retryOverloadedSession('session-1')
    expect(handleErrorSpy).toHaveBeenCalledOnce()
    expect((mgr as any).overloadRetryTracker.getAttempts('session-1')).toBe(MAX_OVERLOAD_RETRY_ATTEMPTS)
  })
})

describe('AgentManager model_error status on terminal session errors', () => {
  function buildManager(taskOverrides: Record<string, unknown> = {}) {
    const mockDb = createMockDb({})
    const task: Record<string, unknown> = { id: 'task-1', title: 'Test Task', status: TaskStatus.AgentWorking, parent_task_id: null, ...taskOverrides }
    Object.assign(mockDb as any, {
      getTask: vi.fn((id: string) => (id === 'task-1' ? task : undefined)),
    })
    const mgr = new AgentManager(mockDb)
    vi.spyOn(mgr as any, 'sendToRenderer').mockImplementation(() => undefined)
    vi.spyOn(mgr as any, 'ensurePollingCoordinator').mockImplementation(() => undefined)
    return { mgr, mockDb, task }
  }

  function buildSession(overrides: Record<string, unknown> = {}) {
    return {
      agentId: 'agent-1',
      taskId: 'task-1',
      status: 'working' as const,
      createdAt: new Date(),
      seenMessageIds: new Set<string>(),
      seenPartIds: new Set<string>(),
      partContentLengths: new Map<string, string>(),
      pollingStarted: true,
      lastPromptText: 'Please fix the flaky checkout test',
      ...overrides
    }
  }

  it('sets the task status to model_error when a terminal (non-retryable, non-usage-limit) provider error stops the session', async () => {
    const { mgr, mockDb } = buildManager()
    const adapter = {
      pollMessages: vi.fn(async () => []),
      getStatus: vi.fn(async () => ({ type: SessionStatusType.ERROR, message: 'Authentication failed: invalid API key' }))
    }
    const session = buildSession({ adapter })
    ;(mgr as any).sessions.set('session-1', session)
    ;(mgr as any).startAdapterPolling(
      'session-1', adapter, { agentId: 'agent-1', taskId: 'task-1', workspaceDir: '/tmp/ws' }, undefined, session
    )
    const entry = (mgr as any).pollingEntries.get('session-1')

    await (mgr as any).pollSingleSession(entry)

    expect(mockDb.updateTask).toHaveBeenCalledWith('task-1', { status: TaskStatus.ModelError })
  })

  it('does not set model_error for a usage-limit stop — that keeps its own dedicated recovery status/flow', async () => {
    const { mgr, mockDb } = buildManager()
    const adapter = {
      pollMessages: vi.fn(async () => []),
      getStatus: vi.fn(async () => ({
        type: SessionStatusType.ERROR,
        message: 'Weekly limit reached',
        usageLimit: { resetAt: new Date(Date.now() + 3600_000).toISOString() }
      }))
    }
    const session = buildSession({ adapter })
    ;(mgr as any).sessions.set('session-1', session)
    ;(mgr as any).startAdapterPolling(
      'session-1', adapter, { agentId: 'agent-1', taskId: 'task-1', workspaceDir: '/tmp/ws' }, undefined, session
    )
    const entry = (mgr as any).pollingEntries.get('session-1')
    vi.spyOn(mgr as any, 'getLimitRecovery').mockReturnValue({ recordStop: vi.fn(() => null) })

    await (mgr as any).pollSingleSession(entry)

    expect(mockDb.updateTask).not.toHaveBeenCalledWith('task-1', { status: TaskStatus.ModelError })
  })

  it('does not downgrade a task that is already closed (e.g. completed) back to model_error', async () => {
    const { mgr, mockDb } = buildManager({ status: TaskStatus.Completed })
    const adapter = {
      pollMessages: vi.fn(async () => []),
      getStatus: vi.fn(async () => ({ type: SessionStatusType.ERROR, message: 'Some late background error' }))
    }
    const session = buildSession({ adapter })
    ;(mgr as any).sessions.set('session-1', session)
    ;(mgr as any).startAdapterPolling(
      'session-1', adapter, { agentId: 'agent-1', taskId: 'task-1', workspaceDir: '/tmp/ws' }, undefined, session
    )
    const entry = (mgr as any).pollingEntries.get('session-1')

    await (mgr as any).pollSingleSession(entry)

    expect(mockDb.updateTask).not.toHaveBeenCalledWith('task-1', { status: TaskStatus.ModelError })
  })
})

describe('AgentManager serverOverloaded retry on the initial turn', () => {
  function buildInitialTurnManager(sendPrompt: ReturnType<typeof vi.fn>) {
    const task: Record<string, unknown> = {
      id: 'task-1',
      title: 'Fix the flaky checkout test',
      description: 'The checkout.spec.ts suite is flaky under load.',
      repos: ['org/repo'],
      skill_ids: [],
      agent_id: 'agent-1',
      status: 'not_started'
    }
    const mockDb = {
      getTask: vi.fn(() => ({ ...task })),
      getSubtasks: vi.fn(() => []),
      getAgent: vi.fn(() => ({ id: 'agent-1', name: 'Agent', config: { coding_agent: 'codex' } })),
      getWorkspaceDir: vi.fn(() => '/tmp/test-workspace'),
      updateTask: vi.fn(),
      getMcpServer: vi.fn(() => null),
      getSecretsByIds: vi.fn(() => []),
      getSecretsWithValues: vi.fn(() => []),
      getSetting: vi.fn(() => null),
      setSetting: vi.fn(),
      deleteSetting: vi.fn(),
    } as unknown as ConstructorParameters<typeof AgentManager>[0]

    const manager = new AgentManager(mockDb)
    const adapter = {
      initialize: vi.fn(async () => undefined),
      createSession: vi.fn(async () => 'session-1'),
      sendPrompt,
      getStatus: vi.fn(async () => ({ type: SessionStatusType.BUSY })),
    }
    vi.spyOn(manager as any, 'getAdapter').mockReturnValue(adapter)
    vi.spyOn(manager as any, 'buildMcpServersForAdapter').mockResolvedValue({})
    vi.spyOn(manager as any, 'writeSkillFiles').mockResolvedValue(undefined)
    vi.spyOn(manager as any, 'setupSecretSession').mockReturnValue(null)
    vi.spyOn(manager as any, 'ensurePollingCoordinator').mockImplementation(() => undefined)
    vi.spyOn(manager as any, 'sendToRenderer').mockImplementation(() => undefined)
    return { manager, adapter, task }
  }

  beforeEach(() => {
    // Fake only setTimeout/clearTimeout (what OverloadRetryTracker uses) —
    // startAdapterSession's own setImmediate-based event-loop yields
    // (yieldEL) must keep resolving normally, or awaiting startSession()
    // here would hang forever.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('captures the initial task prompt and resends exactly that prompt on retry, instead of falling back to "continue"', async () => {
    let calls = 0
    const sendPrompt = vi.fn(async () => {
      calls++
      if (calls === 1) {
        throw new Error('Selected model is at capacity. Please try a different model. (serverOverloaded)')
      }
    })
    const { manager, adapter } = buildInitialTurnManager(sendPrompt)

    // startSession must resolve with the session id — a capacity error on
    // the very first turn is not a session-creation failure.
    const sessionId = await manager.startSession('agent-1', 'task-1', '/tmp/test-workspace')
    expect(sessionId).toBe('session-1')
    expect(adapter.sendPrompt).toHaveBeenCalledTimes(1)

    const session = (manager as any).sessions.get('session-1')
    expect(session.status).toBe('error')
    expect(session.lastPromptText).toContain('Fix the flaky checkout test')
    expect((manager as any).overloadRetryTracker.getAttempts('session-1')).toBe(1)

    // Advance to the scheduled retry — it must resend the SAME prompt, not a
    // generic 'continue' fallback (which is what happened before lastPromptText
    // was captured for the initial turn).
    await vi.advanceTimersByTimeAsync(OVERLOAD_RETRY_BASE_DELAY_MS)

    expect(adapter.sendPrompt).toHaveBeenCalledTimes(2)
    const retryText = (adapter.sendPrompt.mock.calls[1] as unknown as [string, Array<{ text: string }>])[1][0].text
    expect(retryText).toContain('Fix the flaky checkout test')
    expect(retryText).toContain('The checkout.spec.ts suite is flaky under load.')
    expect(retryText).not.toBe('continue')
  })

  it('keeps retrying with exponential backoff when the provider rejects the initial turn repeatedly, up to the cap', async () => {
    const sendPrompt = vi.fn(async () => {
      throw new Error('Selected model is at capacity. Please try a different model. (serverOverloaded)')
    })
    const { manager, adapter } = buildInitialTurnManager(sendPrompt)

    const sessionId = await manager.startSession('agent-1', 'task-1', '/tmp/test-workspace')
    expect(sessionId).toBe('session-1')
    expect(adapter.sendPrompt).toHaveBeenCalledTimes(1)

    // Each scheduled retry is itself rejected the same way — fire every
    // pending timer and confirm the backoff keeps escalating instead of
    // stopping after the first retry.
    let expectedCalls = 1
    for (let attempt = 1; attempt < MAX_OVERLOAD_RETRY_ATTEMPTS; attempt++) {
      const delay = OVERLOAD_RETRY_BASE_DELAY_MS * 2 ** (attempt - 1)
      await vi.advanceTimersByTimeAsync(delay)
      expectedCalls++
      expect(adapter.sendPrompt).toHaveBeenCalledTimes(expectedCalls)
      expect((manager as any).overloadRetryTracker.getAttempts('session-1')).toBe(attempt + 1)
    }

    // getAttempts reaching the cap means no further retry will be SCHEDULED —
    // the cap-th retry that was already scheduled before the cap was hit
    // still legitimately fires once.
    await vi.advanceTimersByTimeAsync(OVERLOAD_RETRY_BASE_DELAY_MS * 2 ** (MAX_OVERLOAD_RETRY_ATTEMPTS - 1))
    expectedCalls++
    expect(adapter.sendPrompt).toHaveBeenCalledTimes(expectedCalls)
    expect((manager as any).overloadRetryTracker.getAttempts('session-1')).toBe(MAX_OVERLOAD_RETRY_ATTEMPTS)

    // The cap is reached — no further retry was scheduled, so advancing well
    // past any possible backoff produces no additional sendPrompt call.
    await vi.advanceTimersByTimeAsync(OVERLOAD_RETRY_BASE_DELAY_MS * 2 ** (MAX_OVERLOAD_RETRY_ATTEMPTS + 2))
    expect(adapter.sendPrompt).toHaveBeenCalledTimes(expectedCalls)
    expect((manager as any).overloadRetryTracker.getAttempts('session-1')).toBe(MAX_OVERLOAD_RETRY_ATTEMPTS)
  })
})

describe('AgentManager getUsageParallelismSummary — live-only (never backfilled) evidence', () => {
  const NOW = Date.UTC(2026, 5, 15, 12, 0, 0)
  const DAY = 24 * 60 * 60 * 1000

  function makeUsageDb(overrides: Record<string, unknown> = {}) {
    return {
      getAgentRunIntervalsOverlapping: vi.fn(() => []),
      getAppFocusIntervalsOverlapping: vi.fn(() => []),
      getEarliestLiveAgentRunIntervalStart: vi.fn(() => null),
      getEarliestAppFocusIntervalStart: vi.fn(() => null),
      getTasksShippedCount: vi.fn(() => 0),
      ...overrides,
    } as unknown as ConstructorParameters<typeof AgentManager>[0]
  }

  it('excludes backfilled agent-run intervals from totalRunMs and the multiplier', () => {
    const liveInterval = {
      sessionId: 's-live', taskId: 't1', agentId: 'a1', provider: 'claude-code', harnessInstanceId: null,
      startedAtMs: NOW - 2 * 60 * 60 * 1000, endedAtMs: NOW - 1 * 60 * 60 * 1000, endReason: 'idle'
    }
    const backfilledInterval = {
      sessionId: 's-backfilled', taskId: 't2', agentId: 'a1', provider: 'claude-code', harnessInstanceId: null,
      startedAtMs: NOW - 10 * 60 * 60 * 1000, endedAtMs: NOW - 5 * 60 * 60 * 1000, endReason: 'backfilled'
    }
    const db = makeUsageDb({
      getAgentRunIntervalsOverlapping: vi.fn(() => [liveInterval, backfilledInterval]),
      getAppFocusIntervalsOverlapping: vi.fn(() => [{ startedAtMs: NOW - 2 * 60 * 60 * 1000, endedAtMs: NOW - 1 * 60 * 60 * 1000 }]),
    })
    const mgr = new AgentManager(db)
    const result = mgr.getUsageParallelismSummary({ days: 30 }, NOW)
    // Only the 1-hour live interval counts — the 5-hour backfilled one must not inflate totalRunMs.
    expect(result.parallelism.totalRunMs).toBe(60 * 60 * 1000)
  })

  it('computes peak concurrency, hasData, and per-day hours from ALL data (live + backfilled) — not just live rows', () => {
    const backfilledA = {
      sessionId: 's-a', taskId: 't1', agentId: 'a1', provider: 'claude-code', harnessInstanceId: null,
      startedAtMs: NOW - 3 * 60 * 60 * 1000, endedAtMs: NOW - 1 * 60 * 60 * 1000, endReason: 'backfilled'
    }
    const backfilledB = {
      sessionId: 's-b', taskId: 't2', agentId: 'a2', provider: 'claude-code', harnessInstanceId: null,
      startedAtMs: NOW - 3 * 60 * 60 * 1000, endedAtMs: NOW - 1 * 60 * 60 * 1000, endReason: 'backfilled'
    }
    const db = makeUsageDb({
      getAgentRunIntervalsOverlapping: vi.fn(() => [backfilledA, backfilledB]),
    })
    const mgr = new AgentManager(db)
    const result = mgr.getUsageParallelismSummary({ days: 30 }, NOW)
    // Two backfilled sessions overlapping for 2 hours give a peak of 2 and a
    // real calendar entry, even though NEITHER counts toward totalRunMs —
    // the ratio numerator stays live-only, but there's still something to
    // draw: a user with only pre-release backfilled history (no live time
    // yet) must still get a real card, not the text-only empty state.
    expect(result.parallelism.hasData).toBe(true)
    expect(result.parallelism.peak?.count).toBe(2)
    expect(result.parallelism.totalRunMs).toBe(0)
    const totalPerDayHours = result.parallelism.perDay.reduce((sum, d) => sum + d.runHours, 0)
    expect(totalPerDayHours).toBeGreaterThan(0)
  })

  it('"counting from" is the later of the live-only agent-run start and the focus-interval start, ignoring backfilled history', () => {
    const earliestLiveAgentMs = NOW - 5 * DAY
    const earliestFocusMs = NOW - 3 * DAY
    const db = makeUsageDb({
      getEarliestLiveAgentRunIntervalStart: vi.fn(() => earliestLiveAgentMs),
      getEarliestAppFocusIntervalStart: vi.fn(() => earliestFocusMs),
    })
    const mgr = new AgentManager(db)
    const result = mgr.getUsageParallelismSummary({ days: 30 }, NOW)
    expect(result.countingFromMs).toBe(earliestFocusMs) // the later of the two
  })

  it('"counting from" is null when either series has no data yet', () => {
    const db = makeUsageDb({ getEarliestLiveAgentRunIntervalStart: vi.fn(() => NOW - DAY) })
    const mgr = new AgentManager(db)
    const result = mgr.getUsageParallelismSummary({ days: 30 }, NOW)
    expect(result.countingFromMs).toBeNull()
  })
})

describe('task session continuity invariant', () => {
  function setup(provider = 'codex', saved: string | null = 'saved-thread') {
    const task = { id: 'task-1', agent_id: 'agent-1', session_id: saved, title: 'Fix checkout', description: 'Keep the earlier work', status: TaskStatus.ReadyForReview, repos: [], skill_ids: [] }
    const settings = new Map<string, string>()
    const transcript = [{ id: 'prior-answer', seq: 1, role: 'assistant', content: 'The fault is in checkout.ts', partType: 'text', createdAt: 1 }]
    const db = createMockDb({ coding_agent: provider }) as any
    Object.assign(db, {
      getTask: vi.fn(() => ({ ...task })),
      updateTask: vi.fn((_id, updates) => {
        if (updates.status === TaskStatus.NotStarted && task.status !== TaskStatus.NotStarted) settings.delete('task-prompt-sent:task-1')
        return Object.assign(task, updates)
      }),
      getSetting: vi.fn(key => settings.get(key) ?? null),
      setSetting: vi.fn((key, value) => settings.set(key, value)),
      deleteSetting: vi.fn(key => settings.delete(key)),
      getTranscriptParts: vi.fn(() => transcript),
      upsertTranscriptParts: vi.fn((_id, parts) => { transcript.push(...parts); return null }),
    })
    const manager = new AgentManager(db) as any
    const adapter = {
      initialize: vi.fn(async () => undefined),
      createSession: vi.fn(async () => 'new-thread'),
      resumeSession: vi.fn<CodexAppServerAdapter['resumeSession']>(async () => []),
      sendPrompt: vi.fn<(...args: any[]) => Promise<void>>(async () => undefined),
      getStatus: vi.fn(async () => ({ type: SessionStatusType.IDLE })),
      destroySession: vi.fn(async () => undefined),
      abortPrompt: vi.fn(async () => undefined),
    }
    vi.spyOn(manager, 'getAdapter').mockReturnValue(adapter)
    vi.spyOn(manager, 'buildMcpServersForAdapter').mockResolvedValue({})
    vi.spyOn(manager, 'writeSkillFiles').mockResolvedValue(undefined)
    vi.spyOn(manager, 'setupSecretSession').mockReturnValue(null)
    vi.spyOn(manager, 'setupWorktreeIfNeeded').mockResolvedValue('/tmp/test-workspace')
    vi.spyOn(manager, 'syncAttachmentsToWorkspace').mockReturnValue([])
    vi.spyOn(manager, 'buildSessionConfig').mockResolvedValue({ workspaceDir: '/tmp/test-workspace' })
    vi.spyOn(manager, 'startAdapterPolling').mockImplementation(() => undefined)
    vi.spyOn(manager, 'sendToRenderer').mockImplementation((channel, data) => {
      if (channel === 'agent:output') manager.persistTranscriptEvent(channel, data)
    })
    return { manager, db, adapter, task, settings, transcript }
  }

  it.each(['codex', 'claude-code', 'opencode', 'acp'])('%s: Start, send and Continue must resume a saved ID before creation', async provider => {
    for (const operation of ['start', 'send', 'continue']) {
      const { manager, adapter, task } = setup(provider)
      if (operation === 'start') await manager.startSession('agent-1', 'task-1')
      if (operation === 'send') await manager.sendMessage('', 'follow up', 'task-1')
      if (operation === 'continue') await manager.continueTask('task-1', 'continue')
      expect(adapter.resumeSession).toHaveBeenCalledWith('saved-thread', expect.anything())
      expect(adapter.createSession).not.toHaveBeenCalled()
      expect(task.session_id).toBe('saved-thread')
    }
  })

  it('revokes the candidate credential if durable registration fails after create', async () => {
    const { manager, adapter, db } = setup('codex', null)
    const credential = (manager as any).mcpCredential('agent-1', 'task-1')
    const original = db.setSetting
    db.setSetting = vi.fn((key: string, value: string) => {
      if (key.startsWith('session-harness:')) throw new Error('synthetic registration failure')
      return original(key, value)
    })
    await expect(manager.startSession('agent-1', 'task-1')).rejects.toThrow('synthetic registration failure')
    expect(adapter.destroySession).toHaveBeenCalled()
    expect(mcpSessionRegistry.resolve(credential.authorization, credential.sessionId)).toBeNull()
  })

  it('Start reuses a live session and sends no initial prompt', async () => {
    const { manager, adapter } = setup()
    await manager.startSession('agent-1', 'task-1')
    await manager.startSession('agent-1', 'task-1')
    await manager.continueTask('task-1', 'continue')
    expect(adapter.resumeSession).toHaveBeenCalledOnce()
    expect(adapter.createSession).not.toHaveBeenCalled()
    await vi.waitFor(() => expect(adapter.sendPrompt).toHaveBeenCalledOnce())
    expect(adapter.sendPrompt.mock.calls[0][0]).toBe('saved-thread')
  })

  it.each([null, 'saved-thread'])('concurrent sends and Start resolve one thread (saved=%s)', async saved => {
    const { manager, adapter } = setup('codex', saved)
    await Promise.all([
      manager.continueTask('task-1', 'one'),
      manager.continueTask('task-1', 'two'),
      manager.startSession('agent-1', 'task-1'),
    ])
    expect(adapter.createSession).toHaveBeenCalledTimes(saved ? 0 : 1)
    expect(adapter.resumeSession).toHaveBeenCalledTimes(saved ? 1 : 0)
    await vi.waitFor(() => expect(adapter.sendPrompt).toHaveBeenCalledTimes(2))
    expect(new Set(adapter.sendPrompt.mock.calls.map(call => call[0])).size).toBe(1)
  })

  it.each(['network timeout', 'already has an active writer', 'Authentication failed', 'at capacity', 'unknown failure'])('keeps the saved ID after %s and permits a later retry', async error => {
    const { manager, adapter, task, settings } = setup()
    adapter.resumeSession.mockRejectedValueOnce(new Error(error))
    await expect(manager.continueTask('task-1', 'continue')).rejects.toThrow()
    expect(task.session_id).toBe('saved-thread')
    expect(adapter.createSession).not.toHaveBeenCalled()
    expect(JSON.parse(settings.get('session-lifecycle-log')!)).toContainEqual(expect.objectContaining({ decision: 'preserved_error', oldId: 'saved-thread', newId: 'saved-thread' }))
    await manager.continueTask('task-1', 'retry')
    expect(adapter.createSession).not.toHaveBeenCalled()
  })

  it.each(['THREAD_NOT_FOUND: missing', 'INCOMPATIBLE_SESSION_ID: wrong harness'])('records history, durable notice and context after %s', async error => {
    const { manager, adapter, settings, task, transcript } = setup()
    adapter.resumeSession.mockRejectedValueOnce(new Error(error))
    await manager.continueTask('task-1', 'continue from the result')
    await vi.waitFor(() => expect(adapter.sendPrompt).toHaveBeenCalled())
    expect(task.session_id).toBe('new-thread')
    expect(adapter.createSession).toHaveBeenCalledOnce()
    expect(adapter.sendPrompt.mock.calls[0][1][0].text).toContain('The fault is in checkout.ts')
    expect(adapter.sendPrompt.mock.calls[0][1][0].text).toContain('<prior_conversation>')
    expect(JSON.parse(settings.get('session-history:task-1')!)).toEqual([expect.objectContaining({ oldId: 'saved-thread', newId: 'new-thread', decision: error.startsWith('THREAD') ? 'thread_missing' : 'thread_incompatible' })])
    expect(transcript).toContainEqual(expect.objectContaining({ role: 'system', content: expect.stringContaining('Session replaced (thread_') }))
    expect(manager.sendToRenderer).toHaveBeenCalledWith('task:updated', { taskId: 'task-1', updates: { session_id: 'new-thread' } })
  })

  const harnesses = ['pi', 'codex', 'claude-code', 'opencode', 'cursor', 'acp']
  it.each(harnesses.flatMap(from => harnesses.filter(to => to !== from).map(to => [from, to])))
  ('hands off %s to %s using saved session ownership', async (from, to) => {
    const { manager, adapter, settings, task } = setup(to)
    settings.set('session-harness:saved-thread', from)
    await manager.continueTask('task-1', 'follow up')
    await vi.waitFor(() => expect(adapter.sendPrompt).toHaveBeenCalledOnce())
    expect(adapter.resumeSession).not.toHaveBeenCalled()
    expect(adapter.createSession).toHaveBeenCalledOnce()
    expect(task.session_id).toBe('new-thread')
    expect(settings.get('session-harness:new-thread')).toBe(to)
    expect(adapter.sendPrompt.mock.calls[0][1][0].text).toContain('The fault is in checkout.ts')
    expect(adapter.sendPrompt.mock.calls[0][1][0].text).toContain('follow up')
  })

  it.each(harnesses)('resumes %s natively when session ownership matches', async harness => {
    const { manager, adapter, settings } = setup(harness)
    settings.set('session-harness:saved-thread', harness)
    await manager.continueTask('task-1', 'follow up')
    expect(adapter.resumeSession).toHaveBeenCalledOnce()
    expect(adapter.createSession).not.toHaveBeenCalled()
  })

  it('requires replacement intent before stopping another agent live session with a different harness', async () => {
    const { manager, adapter, db, task } = setup('codex')
    await manager.startSession('agent-1', 'task-1')
    const original = db.getAgent('agent-1')
    db.getAgent.mockImplementation((id: string) => id === 'agent-1' ? original : {
      ...original, id, config: { coding_agent: 'pi' }
    })
    task.agent_id = 'agent-2'
    const stop = vi.spyOn(manager, 'stopSession')
    await expect(manager.continueTask('task-1', 'keep working'))
      .rejects.toThrow('A different live agent session requires an explicit replacement intent')
    expect(stop).not.toHaveBeenCalled()
    expect(adapter.createSession).not.toHaveBeenCalled()
    expect(adapter.destroySession).not.toHaveBeenCalled()
    expect(task.session_id).toBe('saved-thread')
    expect(manager.sessions.get('saved-thread').agentId).toBe('agent-1')
  })

  it('preserves the source and announcement state when planning a harness mismatch repeatedly', async () => {
    const { manager, adapter, db, settings } = setup('codex')
    const current = db.getAgent('agent-1')
    db.getAgent.mockImplementation((id: string) => id === 'agent-old' ? {
      ...current, id, name: 'Original Pi Agent', config: { coding_agent: 'pi' }
    } : current)
    const key = 'context-handoff:task-1'
    const marker = JSON.stringify({ fromAgentId: 'agent-old', recordedAt: 123, announced: true })
    settings.set(key, marker)
    settings.set('session-harness:saved-thread', 'pi')
    expect(manager.planResume('task-1', 'agent-1', 'saved-thread')).toBe('handoff')
    expect(manager.planResume('task-1', 'agent-1', 'saved-thread')).toBe('handoff')
    expect(settings.get(key)).toBe(marker)
    const prepared = manager.prepareContextHandoff('task-1', 'agent-1')
    expect(prepared.previousAgentName).toBe('Original Pi Agent')
    expect(prepared.announce).toBe(false)
    await manager.continueTask('task-1', 'keep working')
    await vi.waitFor(() => expect(adapter.sendPrompt).toHaveBeenCalledOnce())
    expect(adapter.sendPrompt.mock.calls[0][1][0].text).toContain('Original Pi Agent')
    expect(manager.sendToRenderer.mock.calls.filter(([channel, data]: any[]) =>
      channel === 'agent:output' && data.data?.partType === 'context-handoff'
    )).toHaveLength(0)
  })

  it('replaces a live session after its agent changes harness', async () => {
    const { manager, adapter, db, task } = setup('codex')
    await manager.startSession('agent-1', 'task-1')
    const agent = db.getAgent('agent-1')
    db.getAgent.mockReturnValue({ ...agent, config: { ...agent.config, coding_agent: 'pi' } })
    await manager.continueTask('task-1', 'keep working')
    await vi.waitFor(() => expect(adapter.sendPrompt).toHaveBeenCalledOnce())
    expect(adapter.createSession).toHaveBeenCalledOnce()
    expect(task.session_id).toBe('new-thread')
    expect(adapter.sendPrompt.mock.calls[0][1][0].text).toContain('The fault is in checkout.ts')
  })

  it('automatically carries a legacy Pi session into Codex without a handoff marker', async () => {
    const saved = '/Users/test/.pi/agent/sessions/workspace/old-session.jsonl'
    const { manager, adapter, task, settings } = setup('codex', saved)

    await manager.sendMessage(saved, 'continue from the result', 'task-1')
    await vi.waitFor(() => expect(adapter.sendPrompt).toHaveBeenCalledOnce())
    expect(adapter.createSession).toHaveBeenCalledOnce()
    expect(task.session_id).toBe('new-thread')
    const prompt = adapter.sendPrompt.mock.calls[0][1][0].text
    expect(prompt).toContain('<prior_conversation>')
    expect(prompt).toContain('The fault is in checkout.ts')
    expect(prompt).toContain('continue from the result')
    expect(JSON.parse(settings.get('session-history:task-1')!)).toEqual([
      expect.objectContaining({ oldId: saved, newId: 'new-thread', decision: 'agent_changed' })
    ])
  })

  it('refuses a low-level create without intent, before adapter.createSession', async () => {
    const { manager, adapter, task } = setup()
    await expect(manager.startAdapterSession(adapter, 'agent-1', 'task-1', '/tmp/test-workspace', true)).rejects.toThrow('explicit replacement reason')
    expect(adapter.createSession).not.toHaveBeenCalled()
    expect(task.session_id).toBe('saved-thread')
  })

  it.each(['user_restart', 'triage_handoff', 'agent_changed'])('permits an explicit %s with context, notice and history', async reason => {
    const { manager, adapter, settings, transcript } = setup()
    await manager.startSession('agent-1', 'task-1', undefined, true, { reason, caller: 'test' })
    await manager.continueTask('task-1', 'continue')
    await vi.waitFor(() => expect(adapter.sendPrompt).toHaveBeenCalled())
    expect(adapter.resumeSession).not.toHaveBeenCalled()
    expect(adapter.createSession).toHaveBeenCalledOnce()
    expect(JSON.parse(settings.get('session-history:task-1')!)[0].decision).toBe(reason)
    expect(transcript).toContainEqual(expect.objectContaining({ content: expect.stringContaining(`Session replaced (${reason})`) }))
    expect(adapter.sendPrompt.mock.calls[0][1][0].text).toContain('The fault is in checkout.ts')
  })

  it.each(['agent-1', 'agent-2'])('starts %s after completed triage with one prompt and the prior context', async assigned => {
    const { manager, task, settings, adapter } = setup('codex', null)
    Object.assign(task, { status: TaskStatus.NotStarted, agent_id: null })
    vi.spyOn(manager, 'resolveDefaultAgentId').mockReturnValue('agent-1')
    adapter.createSession.mockResolvedValueOnce('triage-thread')
    await manager.startTask(task.id, { preferSubtasks: false })
    await vi.waitFor(() => expect(adapter.sendPrompt).toHaveBeenCalledOnce())
    task.agent_id = assigned
    await manager.transitionToIdle('triage-thread', manager.sessions.get('triage-thread'))
    expect(task).toMatchObject({ status: TaskStatus.NotStarted, session_id: null })
    expect(manager.sendToRenderer).toHaveBeenCalledWith('agent:status', expect.objectContaining({
      sessionId: 'triage-thread', status: 'idle', completedTriageId: 'triage-thread'
    }))
    expect(manager.sessions.has('triage-thread')).toBe(false)
    expect(adapter.destroySession).toHaveBeenCalledOnce()
    await expect(manager.resumeSession(assigned, task.id, 'triage-thread')).resolves.toBe('')
    await manager.startSession(assigned, task.id)
    await vi.waitFor(() => expect(adapter.sendPrompt).toHaveBeenCalledTimes(2))
    expect(adapter.resumeSession).not.toHaveBeenCalled()
    expect(adapter.sendPrompt.mock.calls[1][1][0].text).toContain('Work on task: "Fix checkout"')
    expect(adapter.sendPrompt.mock.calls[1][1][0].text).toContain('The fault is in checkout.ts')
    expect(task.session_id).toBe('new-thread')
    expect(JSON.parse(settings.get('session-history:task-1')!)[0]).toMatchObject({
      oldId: 'triage-thread', newId: 'new-thread', decision: 'triage_handoff'
    })
  })

  it('keeps a newer work session when a delayed triage poll finishes', async () => {
    const { manager, task, adapter, settings } = setup('codex', null)
    Object.assign(task, { status: TaskStatus.NotStarted, agent_id: null })
    vi.spyOn(manager, 'resolveDefaultAgentId').mockReturnValue('agent-1')
    adapter.createSession.mockResolvedValueOnce('triage-thread')
    await manager.startTask(task.id, { preferSubtasks: false })
    await vi.waitFor(() => expect(adapter.sendPrompt).toHaveBeenCalledOnce())
    Object.assign(task, { status: TaskStatus.AgentWorking, agent_id: 'agent-2', session_id: 'work-thread' })
    await manager.transitionToIdle('triage-thread', manager.sessions.get('triage-thread'))
    expect(task).toMatchObject({ status: TaskStatus.AgentWorking, session_id: 'work-thread' })
    expect(settings.has('triage-session:task-1')).toBe(false)
    expect(manager.sessions.has('triage-thread')).toBe(false)
    expect(adapter.destroySession).toHaveBeenCalledWith('triage-thread', expect.anything())
  })

  it('continues a completed triage session by a recorded handoff', async () => {
    const { manager, settings, adapter } = setup()
    settings.set('triage-session:task-1', 'saved-thread')
    await manager.continueTask('task-1', 'start work')
    expect(adapter.resumeSession).not.toHaveBeenCalled()
    expect(JSON.parse(settings.get('session-history:task-1')!)[0].decision).toBe('triage_handoff')
  })

  it('watchdog auto-continue and user Continue after abort keep the same session and cap retries at three', async () => {
    const { manager, adapter } = setup()
    await manager.startSession('agent-1', 'task-1')
    const session = manager.sessions.get('saved-thread')
    session.status = 'working'
    await manager.abortSession('saved-thread')
    expect(adapter.abortPrompt).toHaveBeenCalledWith('saved-thread', expect.anything())
    expect(session.status).toBe('idle')
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const send = vi.spyOn(manager, 'doSendAdapterMessage').mockImplementation(async () => { session.status = 'idle' })
      for (let count = 0; count < 4; count++) {
        manager.scheduleAutoContinue('saved-thread', session)
        await vi.advanceTimersByTimeAsync(3_000)
      }
      expect(send).toHaveBeenCalledTimes(3)
      expect(send.mock.calls.every(call => call[1] === 'saved-thread')).toBe(true)
      await manager.continueTask('task-1', 'continue')
      expect(send).toHaveBeenLastCalledWith(session, 'saved-thread', 'continue', undefined, expect.anything())
      expect(adapter.createSession).not.toHaveBeenCalled()
      expect(adapter.resumeSession).toHaveBeenCalledOnce()
      send.mockRestore()
      session.autoContinueSending = false
      session.autoContinueCount = 2
      await manager.doSendAdapterMessage(session, 'saved-thread', 'another automatic message', undefined, { automatic: true })
      expect(session.autoContinueCount).toBe(0)
    } finally { vi.useRealTimers() }
  })

  it('keeps the old anchor and releases the candidate if the replacement notice cannot be saved', async () => {
    const { manager, adapter, db, task } = setup()
    db.upsertTranscriptParts.mockImplementation(() => { throw new Error('disk full') })
    await expect(manager.startSession('agent-1', 'task-1', undefined, true, { reason: 'user_restart', caller: 'start' })).rejects.toThrow('disk full')
    expect(task.session_id).toBe('saved-thread')
    expect(manager.sessions.has('new-thread')).toBe(false)
    expect(adapter.destroySession).toHaveBeenCalledWith('new-thread', expect.anything())
  })

  it('refuses a saved anchor that changes while the adapter creates a thread', async () => {
    const { manager, adapter, task } = setup()
    adapter.createSession.mockImplementation(async () => { task.session_id = 'another-thread'; return 'new-thread' })
    await expect(manager.startSession('agent-1', 'task-1', undefined, true, { reason: 'user_restart', caller: 'start' })).rejects.toThrow('changed during creation')
    expect(task.session_id).toBe('another-thread')
    expect(manager.sessions.has('new-thread')).toBe(false)
  })

  it('carries context when a same-agent handoff marker was already present', async () => {
    const { manager, adapter, settings } = setup()
    settings.set('context-handoff:task-1', JSON.stringify({ fromAgentId: 'agent-1', recordedAt: 1 }))
    adapter.resumeSession.mockRejectedValueOnce(new Error('THREAD_NOT_FOUND: missing'))
    await manager.continueTask('task-1', 'continue')
    await vi.waitFor(() => expect(adapter.sendPrompt).toHaveBeenCalled())
    expect(adapter.sendPrompt.mock.calls[0][1][0].text).toContain('The fault is in checkout.ts')
  })

  it('ignores a late poll after another session has replaced its runtime', async () => {
    const { manager, adapter, task, db } = setup()
    await manager.startSession('agent-1', 'task-1')
    const old = manager.sessions.get('saved-thread')
    const poll = vi.fn(async () => {
      manager.sessions.delete('saved-thread')
      manager.sessions.set('replacement-thread', { ...old, id: 'replacement-thread' })
      task.session_id = 'replacement-thread'
      return [{ realSessionId: 'late-old-thread-id', type: 'text', text: 'late result' }]
    })
    const entry = { sessionId: 'saved-thread', sessionIdentity: old, adapter: { ...adapter, pollMessages: poll },
      config: { taskId: 'task-1', agentId: 'agent-1' }, seenMessageIds: new Set(), seenPartIds: new Set(), partContentLengths: new Map() }
    await manager.pollSingleSession(entry)
    expect(task.session_id).toBe('replacement-thread')
    expect(db.updateTask).not.toHaveBeenCalledWith('task-1', { session_id: 'late-old-thread-id' })
  })

  it('recognizes wrapped missing and incompatible markers with numeric or word ID fragments', () => {
    for (const id of ['01a27502-503', '0192a403-429', '7f3a401b', 'author-session']) {
      expect(isSessionGoneMessage(`RPC error: THREAD_NOT_FOUND: no rollout found for thread id ${id}`)).toBe(true)
      expect(isSessionGoneMessage(`Wrapper: No conversation found with session ID: ${id}`)).toBe(true)
      expect(isSessionGoneMessage(`Wrapper: INCOMPATIBLE_SESSION_ID: ${id}`)).toBe(true)
    }
  })

  it.each(['{broken json', '{}'])('recovers corrupt lifecycle and history values (%s)', async corrupt => {
    const { manager, adapter, settings } = setup()
    settings.set('session-lifecycle-log', corrupt)
    settings.set('session-history:task-1', corrupt)
    adapter.resumeSession.mockRejectedValueOnce(new Error('THREAD_NOT_FOUND: missing'))
    await manager.continueTask('task-1', 'continue')
    expect(JSON.parse(settings.get('session-history:task-1')!)).toHaveLength(1)
    expect(JSON.parse(settings.get('session-lifecycle-log')!)).toHaveLength(1)
    await manager.continueTask('task-1', 'another message')
  })

  it('does not mask an adapter error if writing the diagnostic log fails', async () => {
    const { manager, adapter, db, task } = setup()
    db.setSetting.mockImplementation((key: string) => { if (key === 'session-lifecycle-log') throw new Error('log unavailable') })
    adapter.resumeSession.mockRejectedValueOnce(new Error('network timeout'))
    await expect(manager.continueTask('task-1', 'continue')).rejects.toThrow('network timeout')
    expect(task.session_id).toBe('saved-thread')
    await manager.continueTask('task-1', 'retry')
  })

  it('keeps global evidence when ordinary Start and sends run on another task', async () => {
    const { manager, settings } = setup()
    manager.recordSessionDecision('other-task', 'restart', 'old', 'new', 'user_restart')
    const evidence = settings.get('session-lifecycle-log')
    await manager.startSession('agent-1', 'task-1')
    for (let i = 0; i < 10; i++) await manager.continueTask('task-1', 'message')
    expect(settings.get('session-lifecycle-log')).toBe(evidence)
  })

  it('limits each task history to the latest 50 replacements', () => {
    const { manager, settings } = setup()
    for (let i = 0; i < 60; i++) manager.recordSessionDecision('task-1', 'restart', `old-${i}`, `new-${i}`, 'user_restart')
    const history = JSON.parse(settings.get('session-history:task-1')!)
    expect(history).toHaveLength(50)
    expect(history[0].oldId).toBe('old-10')
    expect(history[49].newId).toBe('new-59')
  })

  it('releases the task lock before a hung initial provider prompt', async () => {
    const { manager, adapter } = setup('codex', null)
    adapter.sendPrompt.mockReturnValueOnce(new Promise(() => {}))
    await expect(manager.startSession('agent-1', 'task-1')).resolves.toBe('new-thread')
    expect(adapter.sendPrompt).toHaveBeenCalledOnce()
    expect(manager.taskSessionOperations.has('task-1')).toBe(false)
    await manager.continueTask('task-1', 'follow up')
    await vi.waitFor(() => expect(adapter.sendPrompt).toHaveBeenCalledTimes(2))
    expect(adapter.createSession).toHaveBeenCalledOnce()
  })

  it('times out a lock waiter, logs it and never dispatches that cancelled operation later', async () => {
    const { manager, settings, task } = setup()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    let release!: () => void
    const blocking = new Promise<void>(resolve => { release = resolve })
    try {
      const first = manager.withTaskSessionLock('task-1', () => blocking)
      await Promise.resolve()
      const operation = vi.fn(async () => undefined)
      const waiting = manager.withTaskSessionLock('task-1', operation)
      const rejection = expect(waiting).rejects.toThrow('wait timed out')
      await vi.advanceTimersByTimeAsync(30_000)
      await rejection
      expect(task.session_id).toBe('saved-thread')
      expect(JSON.parse(settings.get('session-lifecycle-log')!)).toContainEqual(expect.objectContaining({ decision: 'lock_wait_timeout', errorClass: 'lock' }))
      release()
      await first
      await Promise.resolve()
      await manager.withTaskSessionLock('task-1', async () => undefined)
      expect(operation).not.toHaveBeenCalled()
    } finally { release(); vi.useRealTimers() }
  })

  it('startTask sends the normal task prompt after it resumes an idle saved session', async () => {
    const { manager, adapter, task } = setup()
    task.status = TaskStatus.NotStarted
    await expect(manager.startTask('task-1', { preferSubtasks: false })).resolves.toMatchObject({ action: 'task_started', sessionId: 'saved-thread' })
    await vi.waitFor(() => expect(adapter.sendPrompt).toHaveBeenCalled())
    expect(adapter.resumeSession).toHaveBeenCalledWith('saved-thread', expect.anything())
    expect(adapter.createSession).not.toHaveBeenCalled()
    expect(adapter.sendPrompt.mock.calls[0][0]).toBe('saved-thread')
    expect(adapter.sendPrompt.mock.calls[0][1][0].text).toContain('Work on task: "Fix checkout"')
    expect(adapter.sendPrompt.mock.calls[0][1][0].text).toContain('Keep the earlier work')
    expect(task.status).toBe(TaskStatus.AgentWorking)
  })

  it('keeps native missing-thread recovery when the resumed Start task prompt fails', async () => {
    const { manager, adapter, task } = setup()
    task.status = TaskStatus.NotStarted
    adapter.sendPrompt.mockRejectedValueOnce(new Error('Wrapped: THREAD_NOT_FOUND: 7f3a401b'))
    await manager.startTask('task-1', { preferSubtasks: false })
    await vi.waitFor(() => expect(adapter.sendPrompt).toHaveBeenCalledTimes(2))
    expect(task.session_id).toBe('new-thread')
    expect(adapter.createSession).toHaveBeenCalledOnce()
    expect(adapter.sendPrompt.mock.calls[1][1][0].text).toContain('The fault is in checkout.ts')
    expect(adapter.sendPrompt.mock.calls[1][1][0].text).toContain('Work on task: "Fix checkout"')
  })

  it('starts fresh triage with a recorded handoff instead of resuming the work session', async () => {
    const { manager, adapter, task, settings } = setup()
    Object.assign(task, { status: TaskStatus.NotStarted, agent_id: null })
    vi.spyOn(manager, 'resolveDefaultAgentId').mockReturnValue('agent-1')
    await expect(manager.startTask('task-1', { preferSubtasks: false })).resolves.toMatchObject({ action: 'triage_started', sessionId: 'new-thread' })
    expect(adapter.resumeSession).not.toHaveBeenCalled()
    expect(adapter.createSession).toHaveBeenCalledOnce()
    expect(JSON.parse(settings.get('session-history:task-1')!)[0].decision).toBe('triage_handoff')
    await vi.waitFor(() => expect(adapter.sendPrompt).toHaveBeenCalled())
    expect(adapter.sendPrompt.mock.calls[0][1][0].text).toContain('The fault is in checkout.ts')
  })

  it('does not interpret an ordinary send to an unassigned task as fresh triage', async () => {
    const { manager, adapter, task } = setup()
    await manager.startSession('agent-1', 'task-1')
    Object.assign(task, { agent_id: null })
    await manager.continueTask('task-1', 'continue work')
    await vi.waitFor(() => expect(adapter.sendPrompt).toHaveBeenCalledOnce())
    expect(adapter.sendPrompt.mock.calls[0][0]).toBe('saved-thread')
    expect(adapter.createSession).not.toHaveBeenCalled()
  })

  it('gives a Restart recovery hint for an unknown resume failure', async () => {
    const { manager, adapter, task } = setup()
    adapter.resumeSession.mockRejectedValueOnce(new Error('unrecognized provider failure'))
    await expect(manager.continueTask('task-1', 'continue')).rejects.toThrow('use Restart')
    expect(task.session_id).toBe('saved-thread')
    expect(adapter.createSession).not.toHaveBeenCalled()
  })

  it('reports why an ended session cannot resume and retains its anchor', async () => {
    const { manager, adapter, task, transcript } = setup()
    adapter.resumeSession.mockRejectedValueOnce(new Error('Wrapper: THREAD_NOT_FOUND: id 7f3a401b'))
    await expect(manager.resumeSession('agent-1', 'task-1', 'saved-thread')).resolves.toBe('')
    expect(manager.getSessionResumeFailure('task-1')).toMatch(/missing.*Restart/)
    expect(transcript).toContainEqual(expect.objectContaining({ id: 'resume-unavailable-saved-thread', content: expect.stringContaining('Use Restart') }))
    expect(task.session_id).toBe('saved-thread')
  })

  it.each([TaskStatus.ReadyForReview, TaskStatus.AgentWorking, TaskStatus.Completed, TaskStatus.ModelError, TaskStatus.AgentLearning, TaskStatus.Triaging])('does not start work or change status from %s, live or saved', async status => {
    for (const live of [false, true]) {
      const { manager, adapter, task } = setup()
      task.status = status
      if (live) await manager.startSession('agent-1', 'task-1')
      await expect(manager.startTask('task-1', { preferSubtasks: false })).resolves.toMatchObject({ action: 'no_action', sessionId: 'saved-thread' })
      // Direct runTaskPrompt callers must obey the same guard.
      await manager.startSession('agent-1', 'task-1', undefined, false, undefined, true)
      expect(adapter.sendPrompt).not.toHaveBeenCalled()
      expect(adapter.createSession).not.toHaveBeenCalled()
      expect(task.status).toBe(status)
    }
  })

  it('does not start children of a reviewed task or create a session for it', async () => {
    const { manager, adapter, task, db } = setup('codex', null)
    task.status = TaskStatus.ReadyForReview
    db.getSubtasks.mockReturnValue([{ id: 'child', status: TaskStatus.NotStarted, agent_id: 'agent-1' }])
    await expect(manager.startTask('task-1')).resolves.toMatchObject({ action: 'no_action' })
    expect(adapter.createSession).not.toHaveBeenCalled()
    expect(adapter.sendPrompt).not.toHaveBeenCalled()
    expect(task.status).toBe(TaskStatus.ReadyForReview)
  })

  it('sends a new task prompt after a status reset, but not twice within the same not_started cycle', async () => {
    const { manager, adapter, task, settings, db } = setup()
    task.status = TaskStatus.NotStarted
    await manager.startTask('task-1', { preferSubtasks: false })
    expect(adapter.sendPrompt).toHaveBeenCalledOnce()
    manager.sessions.get('saved-thread').status = 'idle'
    db.updateTask('task-1', { status: TaskStatus.NotStarted })
    expect(settings.get('task-prompt-sent:task-1')).toBeUndefined()
    await manager.startTask('task-1', { preferSubtasks: false })
    expect(adapter.sendPrompt).toHaveBeenCalledTimes(2)
    manager.sessions.get('saved-thread').status = 'idle'
    // A repeated status write is not a new reset.
    task.status = TaskStatus.NotStarted
    await expect(manager.startTask('task-1', { preferSubtasks: false })).resolves.toMatchObject({ action: 'already_running' })
    manager.sessions.clear()
    await manager.startTask('task-1', { preferSubtasks: false })
    expect(adapter.sendPrompt).toHaveBeenCalledTimes(2)
  })

  it.each(['create', 'resume', 'resume_error'])('times out a running %s, releases the lock, and destroys a late result without registering it', async kind => {
    const { manager, adapter, task, settings, db } = setup()
    let complete!: (value: any) => void
    const hung = new Promise<any>(resolve => { complete = resolve })
    if (kind === 'create') adapter.createSession.mockReturnValueOnce(hung).mockResolvedValue('replacement-thread')
    else {
      adapter.resumeSession.mockReturnValueOnce(hung)
      adapter.createSession.mockResolvedValue('replacement-thread')
    }
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const first = kind === 'create'
        ? manager.startSession('agent-1', 'task-1', undefined, true, { reason: 'user_restart', caller: 'test' })
        : manager.startSession('agent-1', 'task-1')
      const rejected = expect(first).rejects.toThrow(`Adapter ${kind === 'create' ? 'create' : 'resume'} operation timed out`)
      await vi.waitFor(() => expect(kind === 'create' ? adapter.createSession : adapter.resumeSession).toHaveBeenCalled())
      await vi.advanceTimersByTimeAsync(180_000)
      await rejected
      expect(task.session_id).toBe('saved-thread')
      expect(manager.taskSessionOperations.size).toBe(0)
      expect(JSON.parse(settings.get('session-lifecycle-log')!)).toContainEqual(expect.objectContaining({ caller: kind === 'create' ? 'create' : 'resume', decision: 'adapter_operation_timeout', errorClass: 'transient' }))
      await manager.startSession('agent-1', 'task-1', undefined, true, { reason: 'user_restart', caller: 'test' })
      expect(task.session_id).toBe('replacement-thread')
      complete(kind === 'create' ? 'late-thread' : kind === 'resume_error' ? Promise.reject(new Error('late network error')) : [])
      const lateId = kind === 'create' ? 'late-thread' : 'saved-thread'
      await vi.waitFor(() => expect(adapter.destroySession).toHaveBeenCalledWith(lateId, expect.anything()))
      expect([...manager.sessions.keys()]).toEqual(['replacement-thread'])
      expect(task.session_id).toBe('replacement-thread')
      expect(db.updateTask).not.toHaveBeenCalledWith('task-1', { session_id: lateId })
    } finally { complete(kind === 'create' ? 'late-thread' : []); vi.useRealTimers() }
  })

  it('adopts the original late resume after a blocked retry without repeating recovery text', async () => {
    const { manager, adapter, task, settings } = setup()
    let complete!: (value: any) => void
    adapter.resumeSession.mockReturnValueOnce(new Promise(resolve => { complete = resolve }))
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const first = manager.startSession('agent-1', 'task-1')
      const rejected = expect(first).rejects.toThrow('Adapter resume operation timed out')
      await vi.waitFor(() => expect(adapter.resumeSession).toHaveBeenCalledOnce())
      await vi.advanceTimersByTimeAsync(180_000)
      await rejected
      const message = await manager.startSession('agent-1', 'task-1').then(() => '', (error: Error) => error.message)
      expect(message.match(/use Restart/g)).toHaveLength(1)
      expect(message.match(/saved session is preserved/g)).toHaveLength(1)
      complete([])
      await vi.waitFor(() => expect(JSON.parse(settings.get('session-lifecycle-log')!)).toContainEqual(expect.objectContaining({ decision: 'late_adapter_result_adopted' })))
      expect(adapter.destroySession).not.toHaveBeenCalled()
      await manager.startSession('agent-1', 'task-1')
      expect(task.session_id).toBe('saved-thread')
      expect([...manager.sessions.keys()]).toEqual(['saved-thread'])
      expect(adapter.createSession).not.toHaveBeenCalled()
    } finally { complete([]); vi.useRealTimers() }
  })

  it('routes a renderer triage start through startTask instead of resuming the old work session', async () => {
    const { manager, adapter, task, settings } = setup()
    Object.assign(task, { status: TaskStatus.NotStarted, agent_id: null })
    vi.spyOn(manager, 'resolveDefaultAgentId').mockReturnValue('agent-1')
    await expect(manager.startSession('agent-1', 'task-1')).resolves.toBe('new-thread')
    expect(adapter.resumeSession).not.toHaveBeenCalled()
    expect(JSON.parse(settings.get('session-history:task-1')!)[0]).toMatchObject({ decision: 'triage_handoff', caller: 'start_task_triage' })
  })

  it('continues a Triaging task in its saved session and never starts fresh on a missing result', async () => {
    const { manager, adapter, task } = setup()
    task.status = TaskStatus.Triaging
    await manager.continueTask('task-1', 'continue triage')
    await vi.waitFor(() => expect(adapter.sendPrompt).toHaveBeenCalledOnce())
    expect(adapter.resumeSession).toHaveBeenCalledWith('saved-thread', expect.anything())
    expect(adapter.createSession).not.toHaveBeenCalled()
    expect(task.status).toBe(TaskStatus.Triaging)
    manager.sessions.clear()
    adapter.resumeSession.mockRejectedValueOnce(new Error('THREAD_NOT_FOUND: old triage'))
    await expect(manager.continueTask('task-1', 'retry')).rejects.toThrow('Use Restart')
    expect(adapter.createSession).not.toHaveBeenCalled()
    expect(task.session_id).toBe('saved-thread')
  })

  it.each(['Unauthorized: No conversation found', 'thread-store conflict: No conversation found'])('preserves the session for an unprefixed adapter error: %s', async message => {
    const { manager, adapter, task } = setup()
    adapter.resumeSession.mockRejectedValueOnce(new Error(message))
    await expect(manager.continueTask('task-1', 'continue')).rejects.toThrow()
    expect(adapter.createSession).not.toHaveBeenCalled()
    expect(task.session_id).toBe('saved-thread')
  })

  it.each(['start', 'resume', 'send'])('clears stale resume failures after successful %s', async action => {
    const { manager, adapter } = setup()
    adapter.resumeSession.mockRejectedValueOnce(new Error('THREAD_NOT_FOUND: missing'))
    await manager.resumeSession('agent-1', 'task-1', 'saved-thread')
    expect(manager.getSessionResumeFailure('task-1')).toContain('Restart')
    if (action === 'start') await manager.startSession('agent-1', 'task-1')
    else {
      await manager.startSession('agent-1', 'task-1')
      manager.sessionResumeFailures.set('task-1', 'stale failure')
      if (action === 'resume') await manager.resumeSession('agent-1', 'task-1', 'saved-thread')
      else {
        await manager.continueTask('task-1', 'retry')
        await vi.waitFor(() => expect(adapter.sendPrompt).toHaveBeenCalledOnce())
      }
    }
    await vi.waitFor(() => expect(manager.getSessionResumeFailure('task-1')).toBeUndefined())
  })

  it.each(['create', 'resume'])('keeps a healthy %s pending beyond 30 seconds without an error', async kind => {
    const { manager, adapter, task } = setup(kind === 'resume' ? 'claude-code' : 'codex', kind === 'create' ? null : 'saved-thread')
    let complete!: (value: any) => void
    const work = new Promise<any>(resolve => { complete = resolve })
    if (kind === 'create') adapter.createSession.mockReturnValueOnce(work)
    else adapter.resumeSession.mockReturnValueOnce(work)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      let settled = false
      const first = manager.startSession('agent-1', 'task-1', undefined, true).finally(() => { settled = true })
      await vi.waitFor(() => expect(kind === 'create' ? adapter.createSession : adapter.resumeSession).toHaveBeenCalled())
      await vi.advanceTimersByTimeAsync(31_000)
      expect(settled).toBe(false)
      expect(manager.sendToRenderer).toHaveBeenCalledWith('agent:status', expect.objectContaining({ systemStatus: expect.stringContaining(kind === 'resume' ? 'Still resuming' : 'Still creating'), pendingSend: true }))
      expect(manager.sendToRenderer).not.toHaveBeenCalledWith('agent:status', expect.objectContaining({ status: 'error' }))
      complete(kind === 'create' ? 'healthy-thread' : [])
      await expect(first).resolves.toBe(kind === 'create' ? 'healthy-thread' : 'saved-thread')
      expect(adapter.destroySession).not.toHaveBeenCalled()
      expect(task.session_id).toBe(kind === 'create' ? 'healthy-thread' : 'saved-thread')
    } finally { complete(kind === 'create' ? 'healthy-thread' : []); vi.useRealTimers() }
  })

  it('keeps initialization on its separate 30-second limit', async () => {
    const { manager, adapter } = setup()
    let complete!: () => void
    adapter.initialize.mockReturnValueOnce(new Promise<undefined>(resolve => { complete = () => resolve(undefined) }))
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const first = manager.startSession('agent-1', 'task-1')
      const rejected = expect(first).rejects.toThrow('Adapter initialize operation timed out')
      await vi.waitFor(() => expect(adapter.initialize).toHaveBeenCalledOnce())
      await vi.advanceTimersByTimeAsync(30_000)
      await rejected
      complete()
      await Promise.resolve()
      expect(adapter.resumeSession).not.toHaveBeenCalled()
    } finally { complete(); vi.useRealTimers() }
  })

  it.each(['first_create', 'replacement_create', 'resume'])('adopts a late %s without a new owner or ID change', async kind => {
    const saved = kind === 'first_create' ? null : 'saved-thread'
    const { manager, adapter, task, settings } = setup('codex', saved)
    let complete!: (value: any) => void
    const work = new Promise<any>(resolve => { complete = resolve })
    if (kind === 'resume') adapter.resumeSession.mockReturnValueOnce(work)
    else adapter.createSession.mockReturnValueOnce(work)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const initialStatus = task.status
      const first = manager.startSession('agent-1', 'task-1', undefined, true,
        kind === 'replacement_create' ? { reason: 'user_restart', caller: 'test' } : undefined)
      const rejected = expect(first).rejects.toThrow('operation timed out')
      await vi.waitFor(() => expect(kind === 'resume' ? adapter.resumeSession : adapter.createSession).toHaveBeenCalled())
      await vi.advanceTimersByTimeAsync(180_000)
      await rejected
      complete(kind === 'resume' ? [] : 'late-thread')
      const adoptedId = kind === 'resume' ? 'saved-thread' : 'late-thread'
      await vi.waitFor(() => expect(JSON.parse(settings.get('session-lifecycle-log')!)).toContainEqual(expect.objectContaining({ decision: 'late_adapter_result_adopted' })))
      expect(task.session_id).toBe(adoptedId)
      expect([...manager.sessions.keys()]).toEqual([adoptedId])
      expect(manager.sessions.get(adoptedId).status).toBe('idle')
      expect(task.status).toBe(initialStatus)
      expect(adapter.sendPrompt).not.toHaveBeenCalled()
      expect(adapter.destroySession).not.toHaveBeenCalled()
    } finally { complete(kind === 'resume' ? [] : 'late-thread'); vi.useRealTimers() }
  })

  it.each(['anchor', 'live'])('discards a late result if another owner changes the %s without an adapter generation change', async owner => {
    const { manager, adapter, task } = setup()
    let complete!: (value: any) => void
    adapter.resumeSession.mockReturnValueOnce(new Promise(resolve => { complete = resolve }))
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const first = manager.startSession('agent-1', 'task-1')
      const rejected = expect(first).rejects.toThrow('operation timed out')
      await vi.waitFor(() => expect(adapter.resumeSession).toHaveBeenCalled())
      await vi.advanceTimersByTimeAsync(180_000)
      await rejected
      if (owner === 'anchor') task.session_id = 'new-owner-thread'
      else manager.sessions.set('new-owner-thread', { agentId: 'agent-1', taskId: 'task-1', status: 'idle' })
      complete([])
      await vi.waitFor(() => expect(adapter.destroySession).toHaveBeenCalledWith('saved-thread', expect.anything()))
      expect(task.session_id).toBe(owner === 'anchor' ? 'new-owner-thread' : 'saved-thread')
      expect([...manager.sessions.keys()]).toEqual(owner === 'anchor' ? [] : ['new-owner-thread'])
    } finally { complete([]); vi.useRealTimers() }
  })

  it('returns a clear error instead of an empty session for an unassigned subtask', async () => {
    const { manager, adapter, task } = setup('codex', null)
    Object.assign(task, { status: TaskStatus.NotStarted, agent_id: null, parent_task_id: 'parent-task' })
    await expect(manager.startSession('agent-1', 'task-1')).rejects.toThrow('Assign an agent to this subtask')
    expect(adapter.createSession).not.toHaveBeenCalled()
  })

  it.each([null, 'agent-1'])('distinguishes a missing triage anchor from a failed saved resume (agent=%s)', async agent => {
    const { manager, adapter, task } = setup('codex', null)
    Object.assign(task, { status: TaskStatus.Triaging, agent_id: agent })
    await expect(manager.continueTask('task-1', 'continue')).rejects.toThrow('No session was saved for this triage task. Use Start or Restart.')
    expect(adapter.resumeSession).not.toHaveBeenCalled()
    expect(adapter.createSession).not.toHaveBeenCalled()
  })

  it('returns a truthful no_action reason after a passive resume and keeps already_running for active work', async () => {
    const { manager, task } = setup()
    task.status = TaskStatus.ReadyForReview
    await expect(manager.startTask('task-1', { preferSubtasks: false })).resolves.toMatchObject({ action: 'no_action', reason: 'Session resumed, no prompt sent for status ready_for_review' })
    manager.sessions.get('saved-thread').status = 'working'
    await expect(manager.startTask('task-1', { preferSubtasks: false })).resolves.toMatchObject({ action: 'already_running' })
  })

  it('bounds the persistent lifecycle log without storing prompts or raw errors', () => {
    const { manager, settings } = setup()
    for (let i = 0; i < 510; i++) manager.recordSessionDecision('task-1', 'resume', 'old', 'old', 'preserved_error', 'transient')
    const log = JSON.parse(settings.get('session-lifecycle-log')!)
    expect(log).toHaveLength(500)
    expect(Object.keys(log[0]).sort()).toEqual(['caller', 'decision', 'errorClass', 'newId', 'oldId', 'taskId', 'timestamp'])
  })
})
