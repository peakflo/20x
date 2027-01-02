/* eslint-disable @typescript-eslint/no-explicit-any */
import { mkdtempSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('child_process', () => ({ spawn: vi.fn(), execFile: vi.fn() }))
vi.mock('./adapters/opencode-adapter', () => ({ OpencodeAdapter: vi.fn() }))
vi.mock('./adapters/acp-adapter', () => ({ AcpAdapter: vi.fn() }))
vi.mock('./adapters/pi-adapter', () => ({ PiAdapter: vi.fn() }))
vi.mock('./adapters/claude-code-adapter', () => ({ ClaudeCodeAdapter: vi.fn(function () { /* no-op */ }) }))
vi.mock('./adapters/codex-app-server-adapter', () => ({ CodexAppServerAdapter: vi.fn(function () { /* no-op */ }) }))
vi.mock('./task-api-server', () => ({ getTaskApiPort: vi.fn(), waitForTaskApiServer: vi.fn() }))
vi.mock('./secret-broker', () => ({
  registerSecretSession: vi.fn(), unregisterSecretSession: vi.fn(), getSecretBrokerPort: vi.fn(), writeSecretShellWrapper: vi.fn()
}))

import { AgentManager } from './agent-manager'
import { createTestDb } from '../../test/helpers/db-test-helper'
import { makeAgent, makeTask } from '../../test/helpers/task-fixtures'
import { MessagePartType } from './adapters/coding-agent-adapter'
import { createEnterpriseRunnerRuntime } from './enterprise-runners/runner-runtime'
import { EnterpriseRunnersApi } from './enterprise-runners/api-client'
import { UnsafeRunnerRequestError } from './enterprise-runners/scrub'
import type { DatabaseManager } from './database'

const R1 = '11111111-1111-4111-8111-111111111111'
const R2 = '22222222-2222-4222-8222-222222222222'

/** A small in-memory Spaces: only the routes the runner client calls. */
class FakeSpaces {
  calls: Array<{ method: string; path: string; body?: any }> = []
  sessions = new Map<string, { parts: any[]; maxRev: number; status: string }>()
  deleted = new Set<string>()
  next = 0
  called(method: string, re: RegExp) { return this.calls.filter((c) => c.method === method && re.test(c.path)) }
  addPart(id: string, rev: number, content: string, session = 'sess-1') {
    const s = this.sessions.get(session) ?? { parts: [], maxRev: 0, status: 'idle' }
    s.parts.push({ partId: id, seq: rev, rev, role: 'assistant', content, partType: 'text', tool: null, payload: null, createdAt: new Date(1_000_000 + rev).toISOString(), userId: null })
    s.maxRev = Math.max(s.maxRev, rev)
    this.sessions.set(session, s)
  }
  handle = async (method: string, path: string, body?: any): Promise<unknown> => {
    this.calls.push({ method, path, body })
    const fail = (status: number, message: string) => Object.assign(new Error(message), { status })
    let m: RegExpMatchArray | null
    if (method === 'GET' && path === '/api/coding-agents/runners') {
      return { runners: [
        { id: R1, name: 'studio-mac', personal: true, canSelect: true, selectable: true, status: 'online' },
        { id: R2, name: 'build-box', personal: true, canSelect: true, selectable: true, status: 'online' }
      ] }
    }
    if (method === 'POST' && /^\/api\/tasks\/[^/]+\/session$/.test(path)) {
      const id = `sess-new-${++this.next}`
      this.sessions.set(id, { parts: [], maxRev: 0, status: 'running' })
      return { sessionId: id }
    }
    if ((m = path.match(/^\/api\/coding-agents\/sessions\/([^/?]+)$/)) && method === 'GET') {
      if (this.deleted.has(m[1])) throw fail(404, 'Session not found')
      return { session: { id: m[1], status: 'running', runnerId: R1 } }
    }
    if ((m = path.match(/^\/api\/coding-agents\/sessions\/([^/]+)\/transcript$/))) {
      if (this.deleted.has(m[1]) || !this.sessions.has(m[1])) throw fail(404, 'Session not found')
      const s = this.sessions.get(m[1])!
      return { parts: s.parts, maxRev: s.maxRev, session: { id: m[1], status: s.status, runnerId: R1 } }
    }
    if ((m = path.match(/^\/api\/coding-agents\/sessions\/([^/]+)\/transcript\/delta/))) {
      const s = this.sessions.get(m[1])
      return { parts: s?.parts ?? [], maxRev: s?.maxRev ?? 0 }
    }
    if (/\/(messages|answer|abort|task)$/.test(path)) return {}
    if ((m = path.match(/^\/api\/coding-agents\/sessions\/([^/]+)\/end$/))) { this.deleted.add(m[1]); return {} }
    return {}
  }
}

let db: DatabaseManager
let manager: AgentManager
let spaces: FakeSpaces
let streams: AbortController[]
const m = () => manager as any

function build() {
  db.setSetting('enterprise_tenant_id', 'tenant-1')
  db.setSetting('enterprise_user_id', 'user-1')
  const requester = {
    apiRequest: spaces.handle, getApiUrl: () => 'https://api.peakflo.ai', isSignedIn: async () => true,
    getJwt: async () => 'jwt', refreshToken: async () => ({ token: 'jwt' })
  }
  // The stream stays open (a heartbeat) until the adapter detaches.
  const fetchImpl = vi.fn(async (_url: string, init: any) => {
    streams.push(init?.signal)
    return new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('event: heartbeat\ndata: {}\n\n'))
        init?.signal?.addEventListener('abort', () => { try { controller.close() } catch { /* closed */ } })
      }
    }))
  }) as unknown as typeof fetch
  const api = new EnterpriseRunnersApi(requester, fetchImpl)
  const runtime = createEnterpriseRunnerRuntime({
    db, auth: { getApiUrl: () => 'https://api.peakflo.ai' } as any, api,
    getSyncManager: () => undefined, emitState: () => undefined,
    isSessionBusy: (t) => manager.isTaskSessionBusy(t),
    runExclusive: (t, f) => manager.runExclusive(t, f),
    endTaskSession: async (t) => { await manager.stopByTaskId(t) },
    localServicePorts: () => [54321],
    userDataDir: mkdtempSync(join(tmpdir(), 'runner-it-'))
  })
  m().enterpriseRunnerRuntime = runtime
  return runtime
}

function synced(config: Record<string, unknown> = {}) {
  const source = db.createTaskSource({ mcp_server_id: null, name: 'Workflo', plugin_id: 'peakflo' } as any)!
  const agent = db.createAgent(makeAgent({ config: { coding_agent: 'claude-code', enterprise_agent_id: 'srv-1', ...config } } as any))!
  const created = db.createTask(makeTask({ source_id: source.id, external_id: 'srv-task' } as any))!
  const task = db.updateTask(created.id, { agent_id: agent.id } as any, 'workflo-server')!
  db.deleteSetting(`context-handoff:${task.id}`)
  db.setSetting(`workflo-task:${task.id}`, JSON.stringify({ id: 'srv-task', status: 'in_progress', executionMode: 'human' }))
  return { agent, task }
}

beforeEach(() => {
  ;({ db } = createTestDb())
  manager = new AgentManager(db)
  spaces = new FakeSpaces()
  streams = []
})
afterEach(() => { for (const s of streams) (s as any)?.dispatchEvent?.(new Event('abort')) })

const cfg = (agentId: string, taskId: string) => ({ agentId, taskId, workspaceDir: '/tmp/ws' })

describe('H1: a Reassign marker never replaces a local session', () => {
  it('Reassign, then This Mac: the marker is dropped and the local session resumes', async () => {
    const rt = build()
    const { agent, task } = synced()
    rt.service.setTaskRunOn(task.id, { kind: 'runner', runnerId: R1, runnerName: 'studio-mac' })
    db.updateTask(task.id, { session_id: 'sess-1' })
    db.setSetting(`enterprise-runner:session:${task.id}`, JSON.stringify({ remoteSessionId: 'sess-1', clientRequestId: 'c', runnerId: R1, attached: true }))
    const res = await rt.service.reassign(task.id, R2)
    expect(res).toEqual({ ok: true })
    expect(db.getSetting(`enterprise-runner:fresh:${task.id}`)).toBeTruthy()

    rt.service.setTaskRunOn(task.id, { kind: 'local' }) // back to This Mac
    expect(db.getSetting(`enterprise-runner:fresh:${task.id}`)).toBeUndefined()

    m().startAdapterSession = vi.fn(async () => 'local-new')
    m().resumeAdapterSession = vi.fn(async (_a: unknown, _g: string, _t: string, id: string) => id)
    m().getAdapter = vi.fn(() => ({}))
    expect(await m().resolveTaskSession(agent.id, task.id)).toBe('sess-1')
    expect(m().startAdapterSession).not.toHaveBeenCalled()
  })

  it('even a stale marker is ignored and removed when the task does not run on a runner', async () => {
    build()
    const { agent, task } = synced()
    db.updateTask(task.id, { session_id: 'local-1' })
    db.setSetting(`enterprise-runner:fresh:${task.id}`, '{}')
    m().startAdapterSession = vi.fn(async () => 'local-new')
    m().resumeAdapterSession = vi.fn(async (_a: unknown, _g: string, _t: string, id: string) => id)
    m().getAdapter = vi.fn(() => ({}))
    expect(await m().resolveTaskSession(agent.id, task.id)).toBe('local-1')
    expect(m().startAdapterSession).not.toHaveBeenCalled()
    expect(db.getSetting(`enterprise-runner:fresh:${task.id}`)).toBeUndefined()
  })

  it('changing the agent drops a pending Reassign', async () => {
    build()
    const { task } = synced()
    db.setSetting(`enterprise-runner:fresh:${task.id}`, '{}')
    m().stopByTaskId = vi.fn()
    await manager.handleTaskAgentChanged(task.id)
    expect(db.getSetting(`enterprise-runner:fresh:${task.id}`)).toBeUndefined()
  })
})

describe('routing stays on the runner while its session is being created', () => {
  it('a task with a saved session id and no record yet (or an in-flight start) still resolves to the runner', async () => {
    const rt = build()
    const { agent, task } = synced()
    rt.service.setTaskRunOn(task.id, { kind: 'runner', runnerId: R1, runnerName: 'studio-mac' })
    db.updateTask(task.id, { session_id: 'er-pending:abc' })
    await m().withTaskSessionLock(task.id, async () => {
      expect(rt.service.getTaskRunOn(task.id).locked).toBe(true) // its own lock must not flip routing
      expect(m().runsOnRunner(agent.id, task.id)).toBe(true)
    })
  })
})

describe('M1: resume cannot undo a Reassign, and a live session does not outrank it', () => {
  it('the public resume does not re-attach to the old session', async () => {
    const rt = build()
    const { agent, task } = synced()
    rt.service.setTaskRunOn(task.id, { kind: 'runner', runnerId: R1, runnerName: 'studio-mac' })
    db.updateTask(task.id, { session_id: 'sess-1' })
    db.setSetting(`enterprise-runner:fresh:${task.id}`, '{}')
    m().resumeAdapterSession = vi.fn()
    expect(await manager.resumeSession(agent.id, task.id, 'sess-1')).toBe('')
    expect(m().resumeAdapterSession).not.toHaveBeenCalled()
  })

  it('a live runner session is replaced (not reused) once the user reassigned the task', async () => {
    const rt = build()
    const { agent, task } = synced()
    rt.service.setTaskRunOn(task.id, { kind: 'runner', runnerId: R1, runnerName: 'studio-mac' })
    db.updateTask(task.id, { session_id: 'sess-1' })
    m().sessions.set('sess-1', { id: 'sess-1', agentId: agent.id, taskId: task.id, status: 'idle', createdAt: new Date(), seenMessageIds: new Set(), seenPartIds: new Set(), partContentLengths: new Map(), adapter: { destroySession: vi.fn() } })
    db.setSetting(`enterprise-runner:fresh:${task.id}`, '{}')
    m().stopSession = vi.fn(async () => { m().sessions.delete('sess-1') })
    m().startAdapterSession = vi.fn(async () => 'er-new')
    await m().resolveTaskSession(agent.id, task.id)
    expect(m().startAdapterSession).toHaveBeenCalledWith(expect.anything(), agent.id, task.id, undefined, undefined, { reason: 'user_restart', caller: 'reassign_runner' })
  })
})

describe('H2: a runner session deleted in Spaces can be recovered', () => {
  async function savedDeadSession() {
    const rt = build()
    const { agent, task } = synced()
    rt.service.setTaskRunOn(task.id, { kind: 'runner', runnerId: R1, runnerName: 'studio-mac' })
    db.updateTask(task.id, { session_id: 'dead-1' })
    db.setSetting(`enterprise-runner:session:${task.id}`, JSON.stringify({ remoteSessionId: 'dead-1', clientRequestId: 'crid-dead', runnerId: R1, attached: true }))
    spaces.deleted.add('dead-1')
    return { rt, agent, task }
  }

  it('(a) a failed resume leaves no dead state behind, so a later create makes a new session', async () => {
    const { rt, agent, task } = await savedDeadSession()
    const adapter = rt.createAdapter()
    await expect(adapter.resumeSession('dead-1', cfg(agent.id, task.id))).rejects.toMatchObject({ name: 'RunnerSessionGoneError' })
    db.deleteSetting(`enterprise-runner:session:${task.id}`) // what a restart does before creating
    const created = await adapter.createSession(cfg(agent.id, task.id))
    expect(created).not.toBe('dead-1')
    expect(created.startsWith('er-pending:')).toBe(true)
  })

  it('(b) an explicit restart ends and forgets the saved record, then creates a new session (not the dead id)', async () => {
    const { agent, task } = await savedDeadSession()
    m().resumeAdapterSession = vi.fn()
    const id = await manager.startSession(agent.id, task.id, undefined, true, { reason: 'user_restart', caller: 'task_workspace_restart' })
    expect(m().resumeAdapterSession).not.toHaveBeenCalled()
    expect(spaces.called('POST', /dead-1\/end$/)).toHaveLength(1)
    expect(id).not.toBe('dead-1')
    const record = JSON.parse(db.getSetting(`enterprise-runner:session:${task.id}`)!)
    expect(record.clientRequestId).not.toBe('crid-dead')
    expect(db.getSetting(`enterprise-runner:session:${task.id}`)).not.toContain('dead-1')
  })

  it('(c)(d) the message is runner-specific, and the task shows a deleted-session state with a way out', async () => {
    const { rt, agent, task } = await savedDeadSession()
    await expect(m().resolveTaskSession(agent.id, task.id)).rejects.toThrow('This session was deleted in Spaces. Start a new session, or reassign the task to another runner.')
    expect(rt.service.getTaskState(task.id)?.sync).toBe('session-deleted')
    // "Start a new session" is a Reassign to the runner the task is already on.
    expect(await rt.service.reassign(task.id, R1)).toEqual({ ok: true })
    expect(rt.service.getTaskState(task.id)).toBeNull()
    expect(db.getSetting(`enterprise-runner:fresh:${task.id}`)).toBeTruthy()
    expect(spaces.called('POST', /dead-1\/end$/)).toHaveLength(1) // ended once
  })
})

describe('M3: a runner that worked while the app was closed shows up after a restart', () => {
  it('returns what 20x already had as history and shows the rest once', async () => {
    const rt = build()
    const { agent, task } = synced()
    rt.service.setTaskRunOn(task.id, { kind: 'runner', runnerId: R1, runnerName: 'studio-mac' })
    db.updateTask(task.id, { session_id: 'sess-1' })
    for (let i = 1; i <= 3; i++) spaces.addPart(`p${i}`, i, `before ${i}`)
    db.setSetting(`enterprise-runner:session:${task.id}`, JSON.stringify({ remoteSessionId: 'sess-1', clientRequestId: 'c', runnerId: R1, attached: true }))
    db.setSetting('enterprise-runner:rev:sess-1', '3') // the desktop had seen up to rev 3
    spaces.addPart('p4', 4, 'done while closed')
    spaces.addPart('p5', 5, 'also while closed')

    const adapter = rt.createAdapter()
    const history = await adapter.resumeSession('sess-1', cfg(agent.id, task.id))
    expect(history.map((x) => x.id)).toEqual(['p1', 'p2', 'p3'])
    expect(adapter.drainBackfill('sess-1').map((p) => p.id)).toEqual(['p4', 'p5'])
    expect(adapter.drainBackfill('sess-1')).toEqual([]) // shown once
    expect(db.getSetting('enterprise-runner:rev:sess-1')).toBe('5')
  })

  it('the manager emits the missed parts into the transcript on resume', async () => {
    const rt = build()
    const { agent, task } = synced()
    rt.service.setTaskRunOn(task.id, { kind: 'runner', runnerId: R1, runnerName: 'studio-mac' })
    db.updateTask(task.id, { session_id: 'sess-1' })
    spaces.addPart('p1', 1, 'before')
    spaces.addPart('p2', 2, 'while closed')
    db.setSetting(`enterprise-runner:session:${task.id}`, JSON.stringify({ remoteSessionId: 'sess-1', clientRequestId: 'c', runnerId: R1, attached: true }))
    db.setSetting('enterprise-runner:rev:sess-1', '1')
    const batches: any[] = []
    manager.addExternalListener((channel, data) => { if (channel === 'agent:output-batch') batches.push(data) })
    const id = await m().resumeAdapterSession(rt.createAdapter(), agent.id, task.id, 'sess-1')
    expect(id).toBe('sess-1')
    expect(batches.flatMap((b) => b.messages).map((x: any) => x.content)).toEqual(['while closed'])
  })
})

describe('M4: the secret guard is on after a restart', () => {
  it('a follow-up after resume with a local secret or a local service URL is refused or redacted', async () => {
    const rt = build()
    const { agent, task } = synced({ api_keys: { anthropic: 'sk-ant-LOCAL-KEY-1234567890' } })
    rt.service.setTaskRunOn(task.id, { kind: 'runner', runnerId: R1, runnerName: 'studio-mac' })
    db.updateTask(task.id, { session_id: 'sess-1' })
    spaces.addPart('p1', 1, 'hello')
    db.setSetting(`enterprise-runner:session:${task.id}`, JSON.stringify({ remoteSessionId: 'sess-1', clientRequestId: 'c', runnerId: R1, attached: true }))
    const adapter = rt.createAdapter()
    // The session config of a runner session is stripped: no api keys, no broker, no env.
    const stripped = cfg(agent.id, task.id)
    await adapter.resumeSession('sess-1', stripped)

    const text = (t: string) => [{ type: MessagePartType.TEXT, text: t }]
    await expect(adapter.sendPrompt('sess-1', text('use sk-ant-LOCAL-KEY-1234567890 please'), stripped)).rejects.toBeInstanceOf(UnsafeRunnerRequestError)
    await adapter.sendPrompt('sess-1', text('call http://127.0.0.1:54321/secrets and test http://localhost:3000'), stripped)
    const sent = spaces.called('POST', /sess-1\/messages$/).map((c) => c.body.content)
    expect(sent).toHaveLength(1)
    expect(sent[0]).not.toContain('54321')
    expect(sent[0]).toContain('http://localhost:3000')
  })
})

describe('#734 automatic handoff never touches a runner session', () => {
  async function runnerSession(recordedHarness?: string) {
    const rt = build()
    const { agent, task } = synced()
    rt.service.setTaskRunOn(task.id, { kind: 'runner', runnerId: R1, runnerName: 'studio-mac' })
    db.updateTask(task.id, { session_id: 'sess-1' })
    spaces.addPart('p1', 1, 'hello')
    db.setSetting(`enterprise-runner:session:${task.id}`, JSON.stringify({ remoteSessionId: 'sess-1', clientRequestId: 'c', runnerId: R1, attached: true }))
    if (recordedHarness) db.setSetting('session-harness:sess-1', recordedHarness)
    return { rt, agent, task }
  }

  it.each([undefined, 'enterprise-runner', 'codex', 'claude-code'])('resume plans a native resume whatever harness is on record (%s), and creates no handoff marker', async (recorded) => {
    const { agent, task } = await runnerSession(recorded)
    expect(m().planResume(task.id, agent.id, 'sess-1')).toBe('native-resume')
    expect(db.getSetting(`context-handoff:${task.id}`)).toBeUndefined()
  })

  it('a live runner session is reused, not replaced for "agent_changed", even if its recorded harness differs from the agent setting', async () => {
    const { agent, task } = await runnerSession('enterprise-runner') // the agent itself says claude-code
    m().sessions.set('sess-1', { id: 'sess-1', agentId: agent.id, taskId: task.id, status: 'idle', createdAt: new Date(), seenMessageIds: new Set(), seenPartIds: new Set(), partContentLengths: new Map(), adapter: {} })
    m().startAdapterSession = vi.fn(async () => 'er-new')
    expect(await m().resolveTaskSession(agent.id, task.id)).toBe('sess-1')
    expect(m().startAdapterSession).not.toHaveBeenCalled()
    db.setSetting('session-harness:sess-1', 'codex') // even a stale, different record
    expect(await m().resolveTaskSession(agent.id, task.id)).toBe('sess-1')
    expect(m().startAdapterSession).not.toHaveBeenCalled()
  })

  it('a resumed runner session is recorded as a runner session, a local one by its harness', async () => {
    const { rt, agent, task } = await runnerSession()
    await m().resumeAdapterSession(rt.createAdapter(), agent.id, task.id, 'sess-1')
    expect(db.getSetting('session-harness:sess-1')).toBe('enterprise-runner')
    expect(db.getSetting(`context-handoff:${task.id}`)).toBeUndefined()
    expect(() => rt.service.setTaskRunOn(task.id, { kind: 'local' })).toThrow(/locked/) // can't flip under a live session
    expect(m().sessionHarnessFor(agent.id, task.id)).toBe('enterprise-runner') // still where it runs
  })

  it('no handoff is prepared for a runner on the first prompt, on resume or on a follow-up, even with a marker', async () => {
    const { rt, agent, task } = await runnerSession()
    db.setSetting(`context-handoff:${task.id}`, JSON.stringify({ fromAgentId: null, recordedAt: 1, announced: false }))
    const prepare = vi.spyOn(m(), 'prepareContextHandoff')
    const adapter = rt.createAdapter()
    await m().resumeAdapterSession(adapter, agent.id, task.id, 'sess-1')
    const session = m().sessions.get('sess-1')
    // first prompt of the resumed session, then a follow-up
    await m().doSendAdapterMessage(session, 'sess-1', 'first after resume')
    await m().doSendAdapterMessage(session, 'sess-1', 'a follow-up')
    expect(prepare).not.toHaveBeenCalled()
    const sent = spaces.called('POST', /sess-1\/messages$/).map((c) => c.body.content)
    expect(sent).toEqual(['first after resume', 'a follow-up'])
    for (const content of sent) expect(content).not.toMatch(/\[Task Context\]|prior conversation|handoff/i)
  })

  it('a local session still hands off when its harness changed (#734 unchanged for local)', async () => {
    build()
    const { agent, task } = synced()
    db.updateTask(task.id, { session_id: 'local-1' })
    db.setSetting('session-harness:local-1', 'codex') // started on Codex; the agent is Claude Code now
    expect(m().planResume(task.id, agent.id, 'local-1')).toBe('handoff')
  })
})
