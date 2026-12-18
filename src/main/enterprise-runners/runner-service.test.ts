import { describe, expect, it, vi } from 'vitest'
import { createTestDb } from '../../../test/helpers/db-test-helper'
import { serverTaskFields, serverTaskSnapshot, saveServerTaskSnapshot } from '../workflo-task-sync'
import { TaskStatus } from '../../shared/constants'
import { EnterpriseRunnerService, isSafeBranchName, sessionRecordKey, spacesWebUrl, type EnterpriseRunnerServiceDeps } from './runner-service'
import { RunnerHttpError, type RunnerApi, type WireArtifact } from './api-client'
import type { RemoteTaskStateEvent } from '../../shared/enterprise-runners'

const R1 = '11111111-1111-4111-8111-111111111111'
const R2 = '22222222-2222-4222-8222-222222222222'
const R3 = '33333333-3333-4333-8333-333333333333'

function deps(over: Partial<EnterpriseRunnerServiceDeps> = {}) {
  const data = new Map<string, string>()
  const events: RemoteTaskStateEvent[] = []
  const tasks = new Map([['t1', { id: 't1', title: 'T', session_id: null as string | null, external_id: 'srv-1', agent_id: 'a1', repos: [] as string[] }]])
  const api = {
    listRunnersRaw: vi.fn(async () => []), listAgents: vi.fn(async () => []), listArtifacts: vi.fn(async (): Promise<WireArtifact[]> => [])
  } as unknown as RunnerApi
  const d: EnterpriseRunnerServiceDeps = {
    api,
    store: { get: (k) => data.get(k), set: (k, v) => void data.set(k, v), delete: (k) => void data.delete(k) },
    getTask: (id) => tasks.get(id),
    getAgent: () => ({ id: 'a1', config: { enterprise_agent_id: 'srv-agent', runner_id: 'r-pin' } }),
    getServerTaskStatus: () => null,
    isSignedIn: () => true,
    getApiUrl: () => 'https://api.peakflo.ai',
    currentUserId: () => 'me',
    getRepoDir: () => null,
    git: undefined,
    restartOnRunner: vi.fn(async () => undefined),
    emitState: (e) => void events.push(e),
    ...over
  }
  return { d, data, events, tasks, api }
}

const snap = (over: Record<string, unknown> = {}) => ({
  taskId: 't1', remoteSessionId: 's1', serverTaskId: 'srv-1', runnerId: 'r1', connected: true,
  session: { id: 's1', status: 'running', runnerId: 'r1' }, rev: 3, lastEventAt: 5000, lastForeignMessageAt: null,
  usage: { tokens: 48000, costUsd: 0.61, credits: 0 }, ...over
}) as never

describe('Run on: choice and lock', () => {
  it('stores the choice and locks it once a session has started', () => {
    const { d, data } = deps()
    const svc = new EnterpriseRunnerService(d)
    expect(svc.getTaskRunOn('t1')).toMatchObject({ choice: { kind: 'local' }, locked: false })
    svc.setTaskRunOn('t1', { kind: 'runner', runnerId: R1, runnerName: 'studio-mac' })
    expect(svc.getTaskRunOn('t1').choice).toMatchObject({ runnerId: R1 })
    data.set(sessionRecordKey('t1'), JSON.stringify({ remoteSessionId: 's1' }))
    expect(svc.getTaskRunOn('t1').locked).toBe(true)
    expect(() => svc.setTaskRunOn('t1', { kind: 'local' })).toThrow(/locked/i)
  })

  it('locks when the task already has a local session id', () => {
    const { d, tasks } = deps()
    tasks.get('t1')!.session_id = 'x'
    expect(new EnterpriseRunnerService(d).getTaskRunOn('t1').locked).toBe(true)
  })

  it('uses the picker choice for a session, falling back to the agent pin', () => {
    const { d } = deps()
    const svc = new EnterpriseRunnerService(d)
    expect(svc.runnerForSession('t1', 'a1')).toBe('r-pin')
    svc.setTaskRunOn('t1', { kind: 'runner', runnerId: R2, runnerName: 'x' })
    expect(svc.runnerForSession('t1', 'a1')).toBe(R2)
  })

  it('reassign restarts on the new runner and unlocks; an unavailable runner is refused', async () => {
    const { d, data, api } = deps()
    ;(api.listRunnersRaw as ReturnType<typeof vi.fn>).mockResolvedValue([
      { id: R2, name: 'build-box', selectable: true, personal: true, canSelect: true, capabilities: { backends: [{ name: 'claude-code' }] } },
      { id: R3, name: 'old-laptop', selectable: false, unselectableReason: 'offline', unselectableLabel: 'not beating — last heartbeat 3h ago' }
    ])
    const svc = new EnterpriseRunnerService(d)
    data.set(sessionRecordKey('t1'), JSON.stringify({ remoteSessionId: 's1' }))
    expect(await svc.reassign('t1', R3)).toMatchObject({ ok: false })
    expect(d.restartOnRunner).not.toHaveBeenCalled()
    expect(await svc.reassign('t1', R2)).toEqual({ ok: true })
    expect(d.restartOnRunner).toHaveBeenCalledWith('t1')
    expect(JSON.parse(data.get('enterprise-runner:runon:t1')!)).toMatchObject({ runnerId: R2, runnerName: 'build-box' })
  })
})

describe('remote task state', () => {
  it('is null for a local task and live for a connected session', () => {
    const { d, events } = deps()
    const svc = new EnterpriseRunnerService(d)
    expect(svc.getTaskState('t1')).toBeNull()
    svc.onSnapshot(snap())
    expect(events[0].state).toMatchObject({ sync: 'live', remoteSessionId: 's1', usageLine: '48k tokens · $0.61' })
    expect(events[0].state.webUrl).toBe('https://app.peakflo.ai/coding-agents/s1')
  })

  it('shows runner offline when the stream is down during an active turn', () => {
    const { d } = deps()
    const svc = new EnterpriseRunnerService(d)
    svc.onSnapshot(snap({ connected: false }))
    expect(svc.getTaskState('t1')!.sync).toBe('runner-offline')
  })

  it('shows edited-on-web after a message from another participant', () => {
    const { d } = deps({ now: () => 10_000 })
    const svc = new EnterpriseRunnerService(d)
    svc.onSnapshot(snap({ lastForeignMessageAt: 9_000 }))
    expect(svc.getTaskState('t1')!.sync).toBe('edited-on-web')
  })

  it('pauses sync when signed out', () => {
    let signedIn = true
    const { d } = deps({ isSignedIn: () => signedIn })
    const svc = new EnterpriseRunnerService(d)
    svc.onSnapshot(snap())
    signedIn = false
    expect(svc.getTaskState('t1')!.sync).toBe('sync-paused')
  })

  it('shows "Completed on Spaces" when the server task is completed', () => {
    const { d } = deps({ getServerTaskStatus: () => 'completed' })
    const svc = new EnterpriseRunnerService(d)
    svc.onSnapshot(snap({ session: { id: 's1', status: 'idle', runnerId: 'r1' } }))
    expect(svc.getTaskState('t1')!.sync).toBe('completed-on-spaces')
  })
})

describe('sync: the server owns completion', () => {
  it('moves the 20x task to completed from the server snapshot, and a local completion is refused', () => {
    const { db } = createTestDb()
    const source = db.createTaskSource({ mcp_server_id: null, name: 'Workflo', plugin_id: 'peakflo' })!
    const task = db.createTask({ title: 'On a runner', source_id: source.id, external_id: 'srv-1' })!
    saveServerTaskSnapshot(db, task.id, { id: 'srv-1', status: 'in_progress' } as never)

    // A local completion call (what a runner session finishing must never do) is refused.
    expect(() => db.updateTask(task.id, { status: TaskStatus.Completed })).toThrow()
    expect(db.getTask(task.id)!.status).not.toBe(TaskStatus.Completed)

    // The server completes the task on Spaces; sync applies it with the server origin.
    const remote = { id: 'srv-1', status: 'completed' } as never
    saveServerTaskSnapshot(db, task.id, remote)
    db.updateTask(task.id, serverTaskFields(db, remote), 'workflo-server')
    expect(db.getTask(task.id)!.status).toBe(TaskStatus.Completed)
    expect(serverTaskSnapshot(db, task.id)!.status).toBe('completed')

    // The runner state then reads "Completed on Spaces" and never offers a local completion.
    const { d } = deps({ getServerTaskStatus: () => serverTaskSnapshot(db, task.id)?.status ?? null })
    const svc = new EnterpriseRunnerService(d)
    svc.onSnapshot(snap())
    expect(svc.getTaskState('t1')!.sync).toBe('completed-on-spaces')
  })
})

describe('Spaces artifacts: cache, offline and read-only', () => {
  const artifact = (id: string, content: string): WireArtifact => ({
    artifactId: id, title: `${id}.md`, type: 'markdown', previewFilename: `${id}.md`, fileCount: 1, totalBytes: content.length,
    createdAt: null, updatedAt: '2026-11-23T10:00:00Z', files: [{ filename: `${id}.md`, encoding: 'utf8', sizeBytes: content.length, updatedAt: null, content }]
  })

  it('lists live, then serves the cache when offline, and marks everything read-only', async () => {
    const { d, api } = deps()
    const svc = new EnterpriseRunnerService(d)
    svc.onSnapshot(snap())
    ;(api.listArtifacts as ReturnType<typeof vi.fn>).mockResolvedValueOnce([artifact('root-cause', '## Root cause')])
    const live = await svc.listSpacesArtifacts('t1')
    expect(live.status).toBe('ok')
    expect(live.artifacts[0]).toMatchObject({ readOnly: true, kind: 'markdown', availability: 'live', title: 'root-cause.md' })

    ;(api.listArtifacts as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new RunnerHttpError('fetch failed', null, 'network'))
    const offline = await svc.listSpacesArtifacts('t1')
    expect(offline.status).toBe('offline')
    expect(offline.artifacts[0]).toMatchObject({ readOnly: true, availability: 'cached' })
    expect(await svc.readSpacesArtifact('t1', offline.artifacts[0].id)).toMatchObject({ availability: 'cached', content: '## Root cause' })
  })

  it('reports empty and signed-out states', async () => {
    const { d } = deps()
    const svc = new EnterpriseRunnerService(d)
    svc.onSnapshot(snap())
    expect((await svc.listSpacesArtifacts('t1')).status).toBe('empty')
    const signedOut = new EnterpriseRunnerService(deps({ isSignedIn: () => false }).d)
    expect((await signedOut.listSpacesArtifacts('t1')).status).toBe('signed-out')
  })

  it('does not cache an artifact that contains a credential', async () => {
    const { d, api } = deps()
    const svc = new EnterpriseRunnerService(d)
    svc.onSnapshot(snap())
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijk'
    ;(api.listArtifacts as ReturnType<typeof vi.fn>).mockResolvedValueOnce([artifact('leak', `token ${jwt}`)])
    const listed = await svc.listSpacesArtifacts('t1')
    expect((await svc.readSpacesArtifact('t1', listed.artifacts[0].id)).content).toBeNull()
  })
})

describe('Run on: routing inputs and validation', () => {
  it('Reassign restarts the session, records the explicit restart and opens the choice, without clearing the task session', async () => {
    const { d, data, api, tasks } = deps()
    ;(api.listRunnersRaw as ReturnType<typeof vi.fn>).mockResolvedValue([{ id: R2, name: 'build-box', selectable: true, personal: true, canSelect: true }])
    tasks.get('t1')!.session_id = 's-old'
    data.set(sessionRecordKey('t1'), JSON.stringify({ remoteSessionId: 's-old', runnerId: R1 }))
    const svc = new EnterpriseRunnerService(d)
    expect(svc.getTaskRunOn('t1').locked).toBe(true)
    expect(await svc.reassign('t1', R2)).toEqual({ ok: true })
    expect(d.restartOnRunner).toHaveBeenCalledWith('t1') // ends the session once (the runtime does it)
    expect(JSON.parse(data.get('enterprise-runner:fresh:t1')!)).toMatchObject({ reason: 'user_restart', caller: 'reassign_runner' })
    expect(tasks.get('t1')!.session_id).toBe('s-old') // the replacement is recorded when the new session starts
    expect(svc.getTaskRunOn('t1')).toMatchObject({ locked: false, choice: { kind: 'runner', runnerId: R2 } })
  })

  it('knows which saved session id is the runner session, including its placeholder', () => {
    const { d, data } = deps()
    const svc = new EnterpriseRunnerService(d)
    expect(svc.isRunnerSession('t1', 's1')).toBe(false)
    data.set(sessionRecordKey('t1'), JSON.stringify({ remoteSessionId: 's1' }))
    expect(svc.isRunnerSession('t1', 's1')).toBe(true)
    expect(svc.isRunnerSession('t1', 'other')).toBe(false)
    data.set(sessionRecordKey('t1'), JSON.stringify({ remoteSessionId: null }))
    expect(svc.isRunnerSession('t1', 'er-pending:abc')).toBe(true)
  })

  it('locks the choice while a session is live or being created', () => {
    let busy = false
    const { d } = deps({ isSessionBusy: () => busy })
    const svc = new EnterpriseRunnerService(d)
    expect(svc.getTaskRunOn('t1').locked).toBe(false)
    busy = true
    expect(svc.getTaskRunOn('t1').locked).toBe(true)
    expect(() => svc.setTaskRunOn('t1', { kind: 'local' })).toThrow(/locked/)
  })

  it('a live or in-flight session locks the choice even while a Reassign is pending', () => {
    let busy = false
    const { d, data } = deps({ isSessionBusy: () => busy })
    data.set('enterprise-runner:fresh:t1', '{}')
    const svc = new EnterpriseRunnerService(d)
    expect(svc.getTaskRunOn('t1').locked).toBe(false) // pending Reassign, nothing running: open
    busy = true
    expect(svc.getTaskRunOn('t1').locked).toBe(true) // busy wins over the marker
    expect(() => svc.setTaskRunOn('t1', { kind: 'local' })).toThrow(/locked/)
  })

  it('choosing again settles a pending Reassign', () => {
    const { d, data } = deps()
    data.set('enterprise-runner:fresh:t1', '{}')
    new EnterpriseRunnerService(d).setTaskRunOn('t1', { kind: 'local' })
    expect(data.get('enterprise-runner:fresh:t1')).toBeUndefined()
  })

  it('Reassign runs under the task session lock, so it cannot overlap a resume', async () => {
    const order: string[] = []
    const runExclusive = async <T,>(_t: string, fn: () => Promise<T>): Promise<T> => { order.push('lock'); const r = await fn(); order.push('unlock'); return r }
    const { d, api } = deps({ runExclusive, restartOnRunner: vi.fn(async () => { order.push('restart') }) })
    ;(api.listRunnersRaw as ReturnType<typeof vi.fn>).mockResolvedValue([{ id: R2, name: 'build-box', selectable: true, personal: true, canSelect: true }])
    expect(await new EnterpriseRunnerService(d).reassign('t1', R2)).toEqual({ ok: true })
    expect(order).toEqual(['lock', 'restart', 'unlock'])
  })

  it('announces a "Run on" change, so a local prompt suggestion can be dropped', () => {
    const onRunOnChanged = vi.fn()
    const { d } = deps({ onRunOnChanged })
    new EnterpriseRunnerService(d).setTaskRunOn('t1', { kind: 'runner', runnerId: R1, runnerName: 'x' })
    expect(onRunOnChanged).toHaveBeenCalledWith('t1')
  })

  it('rejects malformed IPC choices and bounds the runner name', () => {
    const { d } = deps()
    const svc = new EnterpriseRunnerService(d)
    expect(() => svc.setTaskRunOn('t1', { kind: 'runner', runnerId: 'not-a-uuid', runnerName: 'x' })).toThrow(/Invalid/)
    expect(() => svc.setTaskRunOn('t1', { kind: 'other' })).toThrow(/Invalid/)
    expect(() => svc.setTaskRunOn('t1', null)).toThrow(/Invalid/)
    const ok = svc.setTaskRunOn('t1', { kind: 'runner', runnerId: R1, runnerName: 'x'.repeat(500) + '\u0000' })
    expect((ok.choice as { runnerName: string }).runnerName).toHaveLength(80)
  })

  it('a runner-only agent cannot be set to This Mac; a local-only agent cannot be set to a runner', () => {
    const runnerOnly = deps({ getAgent: () => ({ id: 'a1', config: { coding_agent: 'enterprise-runner', enterprise_agent_id: 'srv' } }) })
    expect(() => new EnterpriseRunnerService(runnerOnly.d).setTaskRunOn('t1', { kind: 'local' })).toThrow(/runner only/)
    expect(new EnterpriseRunnerService(runnerOnly.d).getTaskRunOn('t1').runnerOnly).toBe(true)
    const localOnly = deps({ getAgent: () => ({ id: 'a1', config: { coding_agent: 'claude-code' } }) })
    expect(() => new EnterpriseRunnerService(localOnly.d).setTaskRunOn('t1', { kind: 'runner', runnerId: R1, runnerName: 'x' })).toThrow(/not synced/)
  })

  it('the locked chip reports where the session really runs', () => {
    const { d, data, tasks } = deps()
    const svc = new EnterpriseRunnerService(d)
    svc.setTaskRunOn('t1', { kind: 'runner', runnerId: R1, runnerName: 'studio-mac' })
    data.set(sessionRecordKey('t1'), JSON.stringify({ remoteSessionId: 's1', runnerId: R2 }))
    expect(svc.getTaskRunOn('t1')).toMatchObject({ locked: true, choice: { kind: 'runner', runnerId: R2 } })
    // Routing follows the stored choice, even while a session is being created (no record yet).
    data.delete(sessionRecordKey('t1'))
    tasks.get('t1')!.session_id = 'pending-session'
    expect(svc.getTaskRunOn('t1')).toMatchObject({ locked: true, choice: { kind: 'runner', runnerId: R1 } })

  })

  it('does not end the live session unless the target runner was verified selectable', async () => {
    const { d, api } = deps()
    ;(api.listRunnersRaw as ReturnType<typeof vi.fn>).mockRejectedValue(new RunnerHttpError('offline', null, 'network'))
    expect(await new EnterpriseRunnerService(d).reassign('t1', R2)).toMatchObject({ ok: false })
    expect(d.restartOnRunner).not.toHaveBeenCalled()
    expect(await new EnterpriseRunnerService(d).reassign('t1', 'not-a-uuid')).toMatchObject({ ok: false })
    expect(d.restartOnRunner).not.toHaveBeenCalled()
  })

  it('reads an artifact live when nothing usable is cached', async () => {
    const { d, api } = deps()
    const svc = new EnterpriseRunnerService(d)
    ;(api.listArtifacts as ReturnType<typeof vi.fn>).mockResolvedValueOnce([{
      artifactId: 'img', title: 'chart.png', type: 'image', previewFilename: 'chart.png', fileCount: 1, totalBytes: 4, createdAt: null, updatedAt: null,
      files: [{ filename: 'chart.png', encoding: 'base64', sizeBytes: 4, updatedAt: null, content: 'AAAA' }]
    }])
    expect(await svc.readSpacesArtifact('t1', 'spaces:s1:img')).toMatchObject({ availability: 'live', encoding: 'base64', content: 'AAAA' })
  })
})

describe('Open locally (fetch branch)', () => {
  it('rejects unsafe branch names so they can never be read as git options', () => {
    expect(isSafeBranchName('fix/invoice-sync-race')).toBe(true)
    for (const bad of ['--upload-pack=evil', '-x', 'a..b', 'a b', 'x;rm', '', 'a.lock']) expect(isSafeBranchName(bad)).toBe(false)
  })

  it('only fetches: never checks out or resets, creates a namespaced ref without -f, and never touches main', async () => {
    const calls: string[][] = []
    const { d } = deps({
      getRepoDir: () => ({ dir: '/work/api', exists: true, repository: 'acme/api' }),
      git: async (args) => { calls.push(args) }
    })
    const svc = new EnterpriseRunnerService(d)
    svc.onSnapshot(snap({ session: { id: 's1', status: 'idle', runnerId: 'r1', metadata: { branch: 'fix/race' }, repositories: [{ fullName: 'acme/api', status: 'checkedOut' }] } }))
    const res = await svc.openLocally('t1')
    expect(res).toMatchObject({ ok: true, branchRef: 'spaces/fix/race' })
    expect(calls.map((a) => a[0])).toEqual(['fetch', 'branch'])
    const flat = calls.flat().join(' ')
    expect(flat).not.toMatch(/checkout|reset|-B|-f\b|--force|main/)
    expect(calls[1]).toEqual(['branch', '--no-track', '--', 'spaces/fix/race', 'refs/remotes/origin/fix/race'])
  })

  it('leaves an existing spaces/ ref alone', async () => {
    const { d } = deps({
      getRepoDir: () => ({ dir: '/work/api', exists: true, repository: 'acme/api' }),
      git: async (args) => { if (args[0] === 'branch') throw new Error('already exists') }
    })
    const svc = new EnterpriseRunnerService(d)
    svc.onSnapshot(snap({ session: { id: 's1', status: 'idle', runnerId: 'r1', metadata: { branch: 'fix/race' } } }))
    expect(await svc.openLocally('t1')).toMatchObject({ ok: true, branchRef: 'origin/fix/race' })
  })

  it('asks before cloning when there is no local clone, then clones and fetches', async () => {
    const calls: string[][] = []
    const { d } = deps({
      getRepoDir: () => ({ dir: '/work/api', exists: false, repository: 'acme/api' }),
      git: async (args) => { calls.push(args) }
    })
    const svc = new EnterpriseRunnerService(d)
    svc.onSnapshot(snap({ session: { id: 's1', status: 'idle', runnerId: 'r1', metadata: { branch: 'fix/race' } } }))
    expect(await svc.openLocally('t1')).toMatchObject({ ok: false, needsClone: true, repository: 'acme/api' })
    expect(calls).toHaveLength(0)
    expect(await svc.openLocally('t1', { clone: true })).toMatchObject({ ok: true })
    expect(calls.map((a) => a[0])).toEqual(['clone', 'fetch', 'branch'])
  })

  it('fails clearly when the runner has published no branch', async () => {
    const { d } = deps()
    const svc = new EnterpriseRunnerService(d)
    svc.onSnapshot(snap())
    expect(await svc.openLocally('t1')).toMatchObject({ ok: false, error: expect.stringMatching(/branch/i) })
  })
})

describe('spacesWebUrl', () => {
  it('maps the api host to the app host', () => {
    expect(spacesWebUrl('https://api.peakflo.ai', '/tasks/1')).toBe('https://app.peakflo.ai/tasks/1')
  })
})
