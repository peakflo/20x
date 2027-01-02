/* eslint-disable @typescript-eslint/no-explicit-any */
import { beforeEach, describe, expect, it, vi } from 'vitest'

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
import { contextHandoffSettingKey } from './context-handoff'
import { sessionErrorClass } from '../shared/session-lifecycle'
import type { DatabaseManager } from './database'

let db: DatabaseManager
let manager: AgentManager
const m = () => manager as any

const REMOTE = 'sess-remote-1'

/** A synced agent on a task that runs on a runner, with a saved runner session. */
function runnerTask(over: { live?: boolean; marker?: boolean; sessionId?: string | null } = {}) {
  const agent = db.createAgent(makeAgent({ config: { coding_agent: 'claude-code', enterprise_agent_id: 'srv-1' } } as any))!
  const task = db.createTask(makeTask({ agent_id: agent.id } as any))!
  const saved = over.sessionId === undefined ? REMOTE : over.sessionId
  if (saved) db.updateTask(task.id, { session_id: saved })
  db.setSetting(`enterprise-runner:session:${task.id}`, JSON.stringify({ remoteSessionId: saved, clientRequestId: 'crid', runnerId: 'r1', attached: true }))
  if (over.marker) db.setSetting(contextHandoffSettingKey(task.id), JSON.stringify({ fromAgentId: 'some-old-agent', recordedAt: 1, announced: false }))
  const adapter = {
    initialize: vi.fn(), createSession: vi.fn(async () => 'er-pending:new'), resumeSession: vi.fn(async () => []),
    destroySession: vi.fn(), endSession: vi.fn(), getStatus: vi.fn(), pollMessages: vi.fn(async () => []),
    sendPrompt: vi.fn(), abortPrompt: vi.fn(), registerMcpServer: vi.fn(), checkHealth: vi.fn()
  }
  m().enterpriseRunnerRuntime = {
    createAdapter: () => adapter,
    ensureServerTask: vi.fn(async () => 'srv-task'),
    service: {
      getTaskRunOn: () => ({ choice: { kind: 'runner', runnerId: 'r1', runnerName: 'studio' }, locked: true }),
      isRunnerSession: (_t: string, id: string) => id === saved || id.startsWith('er-pending:'),
      discardSession: vi.fn(async () => undefined)
    }
  }
  if (over.live) {
    m().sessions.set(REMOTE, {
      id: REMOTE, agentId: agent.id, taskId: task.id, status: 'idle', createdAt: new Date(),
      seenMessageIds: new Set(), seenPartIds: new Set(), partContentLengths: new Map(), adapter
    })
  }
  return { agent, task, adapter }
}

beforeEach(() => {
  ;({ db } = createTestDb())
  manager = new AgentManager(db)
  m().startAdapterSession = vi.fn(async () => 'er-created')
  m().resumeAdapterSession = vi.fn(async (_a: unknown, _ag: string, _t: string, id: string) => id)
})

describe('a runner session is never silently replaced', () => {
  it('reuses the live runner session instead of starting another', async () => {
    const { agent, task } = runnerTask({ live: true })
    expect(await m().resolveTaskSession(agent.id, task.id)).toBe(REMOTE)
    expect(m().startAdapterSession).not.toHaveBeenCalled()
  })

  it('resumes the saved runner session after a restart, even with a stale handoff marker', async () => {
    const { agent, task } = runnerTask({ marker: true })
    expect(await m().resolveTaskSession(agent.id, task.id)).toBe(REMOTE)
    expect(m().resumeAdapterSession).toHaveBeenCalledWith(expect.anything(), agent.id, task.id, REMOTE)
    expect(m().startAdapterSession).not.toHaveBeenCalled()
    expect(db.getTask(task.id)!.session_id).toBe(REMOTE)
  })

  it.each([
    ['offline', 'fetch failed'],
    ['signed out', 'Session expired — please sign in again'],
    ['gone from Spaces', 'This runner session is no longer available in Spaces.'],
    ['writer busy', 'thread-store conflict']
  ])('keeps the saved session and surfaces the error when resume fails (%s)', async (_n, message) => {
    const { agent, task } = runnerTask()
    m().resumeAdapterSession = vi.fn(async () => { throw new Error(message) })
    await expect(m().resolveTaskSession(agent.id, task.id)).rejects.toThrow()
    expect(m().startAdapterSession).not.toHaveBeenCalled()
    expect(db.getTask(task.id)!.session_id).toBe(REMOTE)
  })

  it('"gone from Spaces" is not a missing thread, so nothing replaces it automatically', () => {
    expect(sessionErrorClass(new Error('This runner session is no longer available in Spaces.'))).not.toMatch(/thread_missing|thread_incompatible/)
  })

  it('refuses to start a second session for a task that has one unless the user asked', async () => {
    const { task } = runnerTask({ live: true })
    expect(() => m().assertSessionReplacement(task.id, undefined)).toThrow(/explicit replacement/)
    expect(() => m().assertSessionReplacement(task.id, { reason: 'user_restart', caller: 'restart' })).not.toThrow()
  })

  it('does not fall back to a handoff when the first prompt of a resumed runner session fails', async () => {
    const { agent, task } = runnerTask()
    const session: any = { agentId: agent.id, taskId: task.id, nativeResumeAwaitingAck: true }
    await expect(m().fallBackToHandoff(REMOTE, session, 'hi', undefined, new Error('THREAD_NOT_FOUND'))).rejects.toThrow('THREAD_NOT_FOUND')
    expect(m().startAdapterSession).not.toHaveBeenCalled()
  })

  it('only an explicit Reassign replaces it, recorded as a user_restart, and the old id stays until then', async () => {
    const { agent, task } = runnerTask()
    db.setSetting(`enterprise-runner:fresh:${task.id}`, JSON.stringify({ reason: 'user_restart' }))
    await m().resolveTaskSession(agent.id, task.id)
    expect(m().startAdapterSession).toHaveBeenCalledWith(expect.anything(), agent.id, task.id, undefined, undefined, { reason: 'user_restart', caller: 'reassign_runner' })
    expect(m().resumeAdapterSession).not.toHaveBeenCalled()
    expect(db.getTask(task.id)!.session_id).toBe(REMOTE) // not cleared before the replacement exists
  })

  it('does not re-attach to the old session when a reassigned task is only being opened', async () => {
    const { agent, task } = runnerTask()
    db.setSetting(`enterprise-runner:fresh:${task.id}`, '1')
    expect(await m().resolveTaskSession(agent.id, task.id, undefined, true, undefined, true)).toBe('')
    expect(m().resumeAdapterSession).not.toHaveBeenCalled()
  })

  it('a local session of the same agent is unaffected: it still resumes natively', async () => {
    const agent = db.createAgent(makeAgent({ config: { coding_agent: 'claude-code', enterprise_agent_id: 'srv-1' } } as any))!
    const task = db.createTask(makeTask({ agent_id: agent.id } as any))!
    db.updateTask(task.id, { session_id: 'local-1' })
    m().enterpriseRunnerRuntime = { createAdapter: vi.fn(), service: { getTaskRunOn: () => ({ choice: { kind: 'local' }, locked: true }), isRunnerSession: () => false } }
    m().getAdapter = vi.fn(() => ({}))
    await m().resolveTaskSession(agent.id, task.id)
    expect(m().resumeAdapterSession).toHaveBeenCalled()
  })
})

describe('choosing, switching and reassigning runners', () => {
  it('starts a new runner session when the task has none, through the runner adapter', async () => {
    const { agent, task, adapter } = runnerTask({ sessionId: null })
    db.deleteSetting(`enterprise-runner:session:${task.id}`)
    await m().resolveTaskSession(agent.id, task.id)
    expect(m().startAdapterSession).toHaveBeenCalledWith(adapter, agent.id, task.id, undefined, undefined, undefined)
  })

  it('routes by the task choice: This Mac uses the local adapter, a runner uses the runner adapter', () => {
    const { agent, task, adapter } = runnerTask()
    expect(m().getAdapter(agent.id, task.id)).toBe(adapter)
    m().enterpriseRunnerRuntime.service.getTaskRunOn = () => ({ choice: { kind: 'local' }, locked: false })
    expect(m().getAdapter(agent.id, task.id)).not.toBe(adapter)
  })
})

describe('detach on quit and explicit end', () => {
  it('quitting or releasing only detaches; an explicit Stop ends the Spaces session', async () => {
    const { adapter, task } = runnerTask({ live: true })
    m().buildSessionConfig = vi.fn(async () => ({}))
    await manager.stopSession(REMOTE, false) // stopAllSessions and the idle release
    expect(adapter.destroySession).toHaveBeenCalled()
    expect(adapter.endSession).not.toHaveBeenCalled()
    expect(db.getTask(task.id)!.session_id).toBe(REMOTE)

    runnerTask({ live: true })
    m().sessions.set(REMOTE, { ...m().sessions.get(REMOTE) })
    await manager.stopSession(REMOTE, true) // user Stop
    expect(adapter.endSession).toHaveBeenCalled()
  })
})

describe('runner sessions carry no local secrets, handoff or local context', () => {
  it('builds the session config without secrets or API keys, even for an agent that has them', async () => {
    vi.spyOn(db, 'getSecretsByIds').mockReturnValue([{ id: 's1', name: 'stripe', env_var_name: 'STRIPE_KEY' }] as any)
    vi.spyOn(db, 'getSecretsWithValues').mockReturnValue([{ id: 's1', name: 'stripe', env_var_name: 'STRIPE_KEY', value: 'sk-live-ABCDEFGH123456' }] as any)
    const agent = db.createAgent(makeAgent({ config: { coding_agent: 'claude-code', enterprise_agent_id: 'srv-1', secret_ids: ['s1'], api_keys: { anthropic: 'sk-ant-LOCALKEY-1234567' } } } as any))!
    const task = db.createTask(makeTask({ agent_id: agent.id } as any))!
    m().enterpriseRunnerRuntime = { createAdapter: vi.fn(), service: { getTaskRunOn: () => ({ choice: { kind: 'runner', runnerId: 'r', runnerName: 'x' } }) } }
    const config = await m().buildSessionConfig(agent.id, task.id, '/tmp/ws')
    expect(config.secretEnvVars).toBeUndefined()
    expect(config.apiKeys).toBeUndefined()
    expect(config.secretSessionToken).toBeUndefined()
    expect(JSON.stringify(config)).not.toContain('sk-live-ABCDEFGH123456')
    m().enterpriseRunnerRuntime.service.getTaskRunOn = () => ({ choice: { kind: 'local' } })
    expect((await m().buildSessionConfig(agent.id, task.id, '/tmp/ws')).secretEnvVars).toBeDefined() // local keeps them
  })

  it('never prepares a context handoff for a runner prompt', async () => {
    const { agent, task, adapter } = runnerTask({ marker: true })
    const prepare = vi.spyOn(m(), 'prepareContextHandoff')
    const session: any = { id: REMOTE, agentId: agent.id, taskId: task.id, adapter, status: 'working', seenMessageIds: new Set(), seenPartIds: new Set(), partContentLengths: new Map() }
    m().sessions.set(REMOTE, session)
    await m().sendInitialTaskPrompt(REMOTE, session, { agentId: agent.id, taskId: task.id, workspaceDir: '/tmp' })
    expect(prepare).not.toHaveBeenCalled()
    const sent = adapter.sendPrompt.mock.calls[0][1][0].text as string
    expect(sent.startsWith('Work on task:')).toBe(true)
    expect(sent).not.toContain('task-management')
    expect(sent).not.toContain('Heartbeat')
  })
})

describe('main-side guard: free text never answers a runner approval', () => {
  it('refuses typed text, accepts the boolean alone and an offered option label', async () => {
    const { agent, task, adapter } = runnerTask({ live: true })
    const respondToApproval = vi.fn(async () => true)
    Object.assign(adapter, {
      getPendingApproval: () => ({ requestId: 'perm-1', options: [{ optionId: 'approved', name: 'Allow', kind: 'allow_once' }, { optionId: 'abort', name: 'Reject', kind: 'reject_once' }] }),
      respondToApproval
    })
    void agent; void task
    // A client that turns composer text into an approval is refused in main, whatever the client does.
    await expect(manager.respondToPermission(REMOTE, true, 'no, do not run that', undefined, 'permission', 'perm-1')).rejects.toThrow(/Allow or Reject only/)
    expect(respondToApproval).not.toHaveBeenCalled()
    await manager.respondToPermission(REMOTE, false, undefined, undefined, 'permission', 'perm-1') // the approval banner
    await manager.respondToPermission(REMOTE, false, 'Reject', undefined, 'permission', 'perm-1') // the approval card
    expect(respondToApproval).toHaveBeenCalledTimes(2)
    expect(respondToApproval.mock.calls.every((c: any[]) => c[1] === false)).toBe(true)
  })
})
