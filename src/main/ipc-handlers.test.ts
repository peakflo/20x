import { setSpacesArtifactReader } from './enterprise-runners/spaces-artifacts'
import { beforeEach, describe, it, expect, vi } from 'vitest'

vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn(), on: vi.fn() },
  dialog: { showOpenDialog: vi.fn() },
  shell: { openPath: vi.fn(), showItemInFolder: vi.fn() },
  clipboard: { write: vi.fn(async () => undefined), writeText: vi.fn(async () => undefined) },
  ClipboardItem: class {
    constructor(public readonly items: Record<string, unknown>) {}
  },
  nativeImage: { createFromPath: vi.fn(() => ({ isEmpty: () => true, toPNG: () => Buffer.alloc(0) })) },
  Notification: vi.fn().mockImplementation(() => ({ show: vi.fn() })),
  app: { isPackaged: false }
}))

const { mockChildKill, mockSpawn } = vi.hoisted(() => {
  const kill = vi.fn()
  const spawn = vi.fn(() => ({
    stdout: { on: vi.fn() },
    stderr: { on: vi.fn() },
    stdin: { writable: true, write: vi.fn() },
    on: vi.fn(),
    kill,
    pid: 4242
  }))
  return { mockChildKill: kill, mockSpawn: spawn }
})

vi.mock('child_process', () => ({
  spawn: mockSpawn,
  // Only referenced via `promisify(execFile)` at module load time (ACP
  // registry runner-presence checks) — never actually invoked by these tests.
  execFile: vi.fn()
}))

import { ipcMain } from 'electron'
import { registerIpcHandlers } from './ipc-handlers'
import { isWindows } from '../../test/helpers/can-symlink'

describe('registerIpcHandlers', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('returns an ended resume reason so the renderer can offer Restart', async () => {
    const manager = {
      noteUserTaskActivity: vi.fn(),
      resumeSession: vi.fn(async () => ''),
      getSessionResumeFailure: vi.fn(() => 'The saved conversation is missing. Use Restart.')
    }
    registerIpcHandlers({} as never, manager as never, {} as never, {} as never, {} as never, {} as never)
    const entry = vi.mocked(ipcMain.handle).mock.calls.find(call => call[0] === 'agentSession:resume')!
    const result = await entry[1]({} as never, 'agent-1', 'task-1', 'saved-thread')
    expect(result).toEqual({ sessionId: '', ended: true, reason: 'The saved conversation is missing. Use Restart.' })
    expect(manager.resumeSession).toHaveBeenCalledWith('agent-1', 'task-1', 'saved-thread')
  })

  it('registers the expected number of IPC handlers', () => {
    const db = {} as unknown as Parameters<typeof registerIpcHandlers>[0]
    const agentManager = {} as unknown as Parameters<typeof registerIpcHandlers>[1]
    const githubManager = {} as unknown as Parameters<typeof registerIpcHandlers>[2]
    const worktreeManager = {} as unknown as Parameters<typeof registerIpcHandlers>[3]
    const syncManager = {} as unknown as Parameters<typeof registerIpcHandlers>[4]
    const pluginRegistry = {} as unknown as Parameters<typeof registerIpcHandlers>[5]

    registerIpcHandlers(db, agentManager, githubManager, worktreeManager, syncManager, pluginRegistry)

    const handleCalls = (ipcMain.handle as ReturnType<typeof vi.fn>).mock.calls
    expect(handleCalls.length).toBeGreaterThanOrEqual(30)

    const channels = handleCalls.map((call: unknown[]) => call[0])
    expect(channels).toContain('db:getTasks')
    expect(channels).toContain('db:createTask')
    expect(channels).toContain('db:updateTask')
    expect(channels).toContain('db:deleteTask')
    expect(channels).toContain('agent:getAll')
    expect(channels).toContain('agentSession:start')
    expect(channels).toContain('mcp:getAll')
    expect(channels).toContain('settings:get')
    expect(channels).toContain('skills:getAll')
    expect(channels).toContain('taskSource:sync')
    expect(channels).toContain('plugin:list')
    expect(channels).toContain('artifacts:scan')
    expect(channels).toContain('artifacts:read')
    expect(channels).toContain('voice:startTurn')
    expect(channels).toContain('voice:pushAudio')
    expect(channels).toContain('voice:confirm')
    expect(channels).toContain('voice:selectModel')
    const brandHandler = (ipcMain.on as ReturnType<typeof vi.fn>).mock.calls.find(
      (call: unknown[]) => call[0] === 'app:brandSpacesEnabled'
    )?.[1]
    expect(brandHandler).toBeTypeOf('function')
    const event = { returnValue: undefined as boolean | undefined }
    brandHandler(event)
    expect(event.returnValue).toBeTypeOf('boolean')
  })

  it('does not expose the private push key through settings reads', () => {
    const db = {
      getSetting: vi.fn(() => 'private-key'),
      getAllSettings: vi.fn(() => ({ mobile_push_vapid_private: 'private-key', mobile_push_preferences: '{}' }))
    } as unknown as Parameters<typeof registerIpcHandlers>[0]
    registerIpcHandlers(db, {} as never, {} as never, {} as never, {} as never, {} as never)
    const handlers = (ipcMain.handle as ReturnType<typeof vi.fn>).mock.calls as [string, (...args: unknown[]) => unknown][]
    const get = handlers.find(([channel]) => channel === 'settings:get')![1]
    const getAll = handlers.find(([channel]) => channel === 'settings:getAll')![1]
    expect(get({}, 'mobile_push_vapid_private')).toBeNull()
    expect(getAll({})).toEqual({ mobile_push_preferences: '{}' })
  })

  it('serves Spaces artifacts through artifacts:read and refuses every write-like artifact call for them', async () => {
    const db = { getWorkspaceDir: vi.fn(() => '/tmp/ws') } as unknown as Parameters<typeof registerIpcHandlers>[0]
    registerIpcHandlers(db, {} as never, {} as never, {} as never, {} as never, {} as never)
    const handlers = (ipcMain.handle as ReturnType<typeof vi.fn>).mock.calls as [string, (...args: unknown[]) => unknown][]
    const h = (channel: string) => handlers.filter(([c]) => c === channel).pop()![1]
    const id = 'spaces:s1:a1'
    setSpacesArtifactReader(async () => ({ availability: 'live', encoding: 'utf8', mimeType: 'text/markdown', content: '# Root cause', sizeBytes: 12, webUrl: null }))
    await expect(h('artifacts:read')({}, 'task-1', id)).resolves.toMatchObject({ content: '# Root cause' })
    await expect(h('artifacts:saveScad')({}, 'task-1', id, 'x', 'y')).rejects.toThrow(/read-only/)
    await expect(h('artifacts:renderScad')({}, 'task-1', id)).rejects.toThrow(/read-only/)
    await expect(h('artifacts:saveAs')({}, 'task-1', id, 'x.html')).rejects.toThrow(/read-only/)
    await expect(h('artifact:mcp-call')({}, { taskId: 'task-1', path: id, name: 'x', arguments: {}, contentHash: '', consented: true, approved: true })).rejects.toThrow(/read-only/)
    await expect(h('artifacts:copyFile')({}, 'task-1', id)).resolves.toMatchObject({ mode: 'unavailable' })
    setSpacesArtifactReader(null)
  })

  it('keeps a newly created source-less task local', async () => {
    const task = { id: 'task-1', title: 'Instant task', status: 'not_started', source_id: null }
    const db = {
      createTask: vi.fn(() => task),
      getTask: vi.fn(() => task)
    } as unknown as Parameters<typeof registerIpcHandlers>[0]
    const uploadTask = vi.fn()
    const syncManager = {
      canUploadTasks: vi.fn(() => true),
      uploadTask
    } as unknown as Parameters<typeof registerIpcHandlers>[4]

    registerIpcHandlers(
      db,
      {} as Parameters<typeof registerIpcHandlers>[1],
      {} as Parameters<typeof registerIpcHandlers>[2],
      {} as Parameters<typeof registerIpcHandlers>[3],
      syncManager,
      {} as Parameters<typeof registerIpcHandlers>[5]
    )

    const handlers = (ipcMain.handle as ReturnType<typeof vi.fn>).mock.calls as [string, (...args: unknown[]) => unknown][]
    const createTask = handlers.filter(([channel]) => channel === 'db:createTask').pop()?.[1]
    const sender = { send: vi.fn() }

    await expect(createTask!({ sender }, task)).resolves.toBe(task)
    expect(uploadTask).not.toHaveBeenCalled()
    expect(sender.send).toHaveBeenCalledWith('task:created', { task })
  })

  it('voice handlers stay safe when the voice manager is absent', async () => {
    const db = {} as unknown as Parameters<typeof registerIpcHandlers>[0]
    const agentManager = {} as unknown as Parameters<typeof registerIpcHandlers>[1]
    const githubManager = {} as unknown as Parameters<typeof registerIpcHandlers>[2]
    const worktreeManager = {} as unknown as Parameters<typeof registerIpcHandlers>[3]
    const syncManager = {} as unknown as Parameters<typeof registerIpcHandlers>[4]
    const pluginRegistry = {} as unknown as Parameters<typeof registerIpcHandlers>[5]

    registerIpcHandlers(db, agentManager, githubManager, worktreeManager, syncManager, pluginRegistry)

    const handleCalls = (ipcMain.handle as ReturnType<typeof vi.fn>).mock.calls as [string, (...args: unknown[]) => unknown][]
    const snapshot = handleCalls.find((call) => call[0] === 'voice:getSnapshot')?.[1]
    const pushAudio = handleCalls.find((call) => call[0] === 'voice:pushAudio')?.[1]
    const startTurn = handleCalls.find((call) => call[0] === 'voice:startTurn')?.[1]

    await expect(snapshot!({}, {})).resolves.toMatchObject({ enabled: false, state: 'disabled' })
    expect(() => pushAudio!({}, { turnId: 't', chunk: new Uint8Array(2) })).not.toThrow()
    // The handler is async now, so it rejects rather than throwing.
    await expect(startTurn!({}, { mode: 'command' })).rejects.toThrow(/not available/i)
  })

  it('passes every turn mode through, including conversation', async () => {
    const db = {} as unknown as Parameters<typeof registerIpcHandlers>[0]
    const agentManager = {} as unknown as Parameters<typeof registerIpcHandlers>[1]
    const githubManager = {} as unknown as Parameters<typeof registerIpcHandlers>[2]
    const worktreeManager = {} as unknown as Parameters<typeof registerIpcHandlers>[3]
    const syncManager = {} as unknown as Parameters<typeof registerIpcHandlers>[4]
    const pluginRegistry = {} as unknown as Parameters<typeof registerIpcHandlers>[5]
    const startTurnSpy = vi.fn(async (_mode: string, _context: unknown) => ({ turnId: 't1' }))
    const voice = { startTurn: startTurnSpy } as unknown as Parameters<typeof registerIpcHandlers>[16]

    registerIpcHandlers(
      db, agentManager, githubManager, worktreeManager, syncManager, pluginRegistry,
      undefined, undefined, undefined, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, voice
    )

    const handleCalls = (ipcMain.handle as ReturnType<typeof vi.fn>).mock.calls as [string, (...args: unknown[]) => unknown][]
    const startTurn = handleCalls.filter((call) => call[0] === 'voice:startTurn').pop()?.[1]

    // Coercing an unknown mode to 'dictation' once threw 'conversation' away,
    // which ended the loop after the first sentence.
    await startTurn!({}, { mode: 'conversation', context: {} })
    await startTurn!({}, { mode: 'command', context: {} })
    await startTurn!({}, { mode: 'dictation', context: {} })
    await startTurn!({}, { mode: 'nonsense', context: {} })

    expect(startTurnSpy.mock.calls.map((call) => call[0])).toEqual([
      'conversation',
      'command',
      'dictation',
      'dictation',
    ])
  })

  it.skipIf(isWindows)('terminal:kill ignores stale expectedPid and only kills matching process', async () => {
    const db = {} as unknown as Parameters<typeof registerIpcHandlers>[0]
    const agentManager = {} as unknown as Parameters<typeof registerIpcHandlers>[1]
    const githubManager = {} as unknown as Parameters<typeof registerIpcHandlers>[2]
    const worktreeManager = {} as unknown as Parameters<typeof registerIpcHandlers>[3]
    const syncManager = {} as unknown as Parameters<typeof registerIpcHandlers>[4]
    const pluginRegistry = {} as unknown as Parameters<typeof registerIpcHandlers>[5]

    registerIpcHandlers(db, agentManager, githubManager, worktreeManager, syncManager, pluginRegistry)

    const handleCalls = (ipcMain.handle as ReturnType<typeof vi.fn>).mock.calls as [string, (...args: unknown[]) => unknown][]
    const createHandler = handleCalls.find((call) => call[0] === 'terminal:create')?.[1]
    const killHandler = handleCalls.find((call) => call[0] === 'terminal:kill')?.[1]

    expect(createHandler).toBeDefined()
    expect(killHandler).toBeDefined()

    const sender = { isDestroyed: () => false, send: vi.fn() }
    await createHandler?.({ sender }, { id: 'panel-1', cols: 80, rows: 24 })

    await killHandler?.({}, { id: 'panel-1', expectedPid: 9999 })
    expect(mockChildKill).not.toHaveBeenCalled()

    await killHandler?.({}, { id: 'panel-1', expectedPid: 4242 })
    expect(mockChildKill).toHaveBeenCalledTimes(1)
    expect(mockChildKill).toHaveBeenCalledWith('SIGTERM')
  })
})

describe('db:updateTask coordinator wake-up', () => {
  function setup(existing: Record<string, unknown>, updated: Record<string, unknown>) {
    const notifyParent = vi.fn().mockResolvedValue(undefined)
    const agentManager = { notifyParentOfSubtaskCompletion: notifyParent } as unknown as Parameters<typeof registerIpcHandlers>[1]
    const db = {
      getTask: vi.fn(() => existing),
      getSetting: vi.fn(() => undefined),
      updateTask: vi.fn(() => updated)
    } as unknown as Parameters<typeof registerIpcHandlers>[0]

    registerIpcHandlers(db, agentManager, {} as never, {} as never, {} as never, {} as never)

    const handleCalls = (ipcMain.handle as ReturnType<typeof vi.fn>).mock.calls as [string, (...args: unknown[]) => unknown][]
    const updateHandler = handleCalls.filter((call) => call[0] === 'db:updateTask').pop()?.[1]
    expect(updateHandler).toBeDefined()
    return { notifyParent, updateHandler: updateHandler! }
  }

  it('wakes the parent coordinator when a subtask is moved to a terminal state from the UI', () => {
    const existing = { id: 'sub-1', parent_task_id: 'parent-1', status: 'agent_working' }
    const updated = { ...existing, status: 'ready_for_review' }
    const { notifyParent, updateHandler } = setup(existing, updated)

    updateHandler({}, 'sub-1', { status: 'ready_for_review' })

    expect(notifyParent).toHaveBeenCalledWith('parent-1', 'sub-1')
  })

  it('wakes the parent when a UI completion closes a subtask', () => {
    const existing = { id: 'sub-2', parent_task_id: 'parent-1', status: 'ready_for_review' }
    const updated = { ...existing, status: 'completed' }
    const { notifyParent, updateHandler } = setup(existing, updated)

    updateHandler({}, 'sub-2', { status: 'completed' })

    expect(notifyParent).toHaveBeenCalledWith('parent-1', 'sub-2')
  })

  it('does not wake the parent for a non-terminal status change', () => {
    const existing = { id: 'sub-3', parent_task_id: 'parent-1', status: 'not_started' }
    const updated = { ...existing, status: 'agent_working' }
    const { notifyParent, updateHandler } = setup(existing, updated)

    updateHandler({}, 'sub-3', { status: 'agent_working' })

    expect(notifyParent).not.toHaveBeenCalled()
  })

  it('does not wake the parent when the status did not change', () => {
    const existing = { id: 'sub-4', parent_task_id: 'parent-1', status: 'ready_for_review' }
    const updated = { ...existing, title: 'rename only path' }
    const { notifyParent, updateHandler } = setup(existing, updated)

    updateHandler({}, 'sub-4', { title: 'rename only path' })

    expect(notifyParent).not.toHaveBeenCalled()
  })

  it('does not wake anything for a top-level task', () => {
    const existing = { id: 'top-1', parent_task_id: null, status: 'agent_working' }
    const updated = { ...existing, status: 'ready_for_review' }
    const { notifyParent, updateHandler } = setup(existing, updated)

    updateHandler({}, 'top-1', { status: 'ready_for_review' })

    expect(notifyParent).not.toHaveBeenCalled()
  })
})

describe('db:updateTask heartbeat cascade on parent completion', () => {
  function setup(options: {
    existing: Record<string, unknown>
    updated: Record<string, unknown>
    subtasks: Array<{ id: string; heartbeat_enabled: boolean }>
  }) {
    const { existing, updated, subtasks } = options
    const disableHeartbeat = vi.fn()
    const heartbeatScheduler = { disableHeartbeat } as unknown as Parameters<typeof registerIpcHandlers>[11]
    const db = {
      getTask: vi.fn(() => existing),
      getSetting: vi.fn(() => undefined),
      updateTask: vi.fn(() => updated),
      getSubtasks: vi.fn(() => subtasks)
    } as unknown as Parameters<typeof registerIpcHandlers>[0]

    registerIpcHandlers(
      db,
      {} as Parameters<typeof registerIpcHandlers>[1],
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      undefined, // mcpToolCaller
      undefined, // oauthManager
      undefined, // recurrenceScheduler
      undefined, // enterpriseAuth
      undefined, // claudePluginManager
      heartbeatScheduler
    )

    const handleCalls = (ipcMain.handle as ReturnType<typeof vi.fn>).mock.calls as [string, (...args: unknown[]) => unknown][]
    const updateHandler = handleCalls.filter((call) => call[0] === 'db:updateTask').pop()?.[1]
    expect(updateHandler).toBeDefined()
    return { disableHeartbeat, updateHandler: updateHandler! }
  }

  it('disables heartbeat on subtasks still in review when the parent is completed', () => {
    const existing = { id: 'parent-1', status: 'ready_for_review' }
    const updated = { ...existing, status: 'completed' }
    const { disableHeartbeat, updateHandler } = setup({
      existing,
      updated,
      subtasks: [
        { id: 'sub-1', heartbeat_enabled: true },
        { id: 'sub-2', heartbeat_enabled: false }
      ]
    })

    updateHandler({}, 'parent-1', { status: 'completed' })

    expect(disableHeartbeat).toHaveBeenCalledWith('sub-1', 'automatic')
    expect(disableHeartbeat).not.toHaveBeenCalledWith('sub-2', 'automatic')
  })

  it('does not touch subtask heartbeats for a non-completion status change', () => {
    const existing = { id: 'parent-1', status: 'not_started' }
    const updated = { ...existing, status: 'agent_working' }
    const { disableHeartbeat, updateHandler } = setup({
      existing,
      updated,
      subtasks: [{ id: 'sub-1', heartbeat_enabled: true }]
    })

    updateHandler({}, 'parent-1', { status: 'agent_working' })

    expect(disableHeartbeat).not.toHaveBeenCalled()
  })
})
