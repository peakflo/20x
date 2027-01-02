/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, it, expect, beforeEach, vi } from 'vitest'

vi.mock('child_process', () => ({ spawn: vi.fn(), execFile: vi.fn() }))
vi.mock('./adapters/opencode-adapter', () => ({ OpencodeAdapter: vi.fn() }))
vi.mock('./adapters/acp-adapter', () => ({ AcpAdapter: vi.fn() }))
vi.mock('./adapters/pi-adapter', () => ({ PiAdapter: vi.fn() }))
vi.mock('./adapters/claude-code-adapter', () => ({ ClaudeCodeAdapter: vi.fn(function () { /* no-op */ }) }))
vi.mock('./adapters/codex-app-server-adapter', () => ({ CodexAppServerAdapter: vi.fn(function () { /* no-op */ }) }))
vi.mock('./task-api-server', () => ({ getTaskApiPort: vi.fn(), waitForTaskApiServer: vi.fn() }))
vi.mock('./secret-broker', () => ({
  registerSecretSession: vi.fn(),
  unregisterSecretSession: vi.fn(),
  getSecretBrokerPort: vi.fn(),
  writeSecretShellWrapper: vi.fn()
}))

import { AgentManager } from './agent-manager'
import { createTestDb } from '../../test/helpers/db-test-helper'
import { makeAgent, makeTask } from '../../test/helpers/task-fixtures'
import type { DatabaseManager } from './database'
import type { CodingAgentAdapter } from './adapters/coding-agent-adapter'
import { PROMPT_SUGGESTION_CHANNEL, SUGGEST_NEXT_PROMPT_SETTING } from '../shared/prompt-suggestion'

let db: DatabaseManager
let manager: AgentManager
let sent: Array<{ channel: string; data: any }>

const m = () => manager as any

function suggestionsSent() {
  return sent.filter((e) => e.channel === PROMPT_SUGGESTION_CHANNEL).map((e) => e.data)
}

/** Registers a live session for a task and runs one completed turn through the status hook. */
function liveSession(taskOverrides: Record<string, unknown> = {}, sessionOverrides: Record<string, unknown> = {}) {
  const agent = db.createAgent(makeAgent({ config: { coding_agent: 'claude-code' } }))!
  const task = db.createTask(makeTask({ agent_id: agent.id, ...taskOverrides } as any))!
  const sessionId = `sess-${task.id}`
  m().sessions.set(sessionId, {
    id: sessionId, agentId: agent.id, taskId: task.id, status: 'idle', createdAt: new Date(),
    seenMessageIds: new Set(), seenPartIds: new Set(), partContentLengths: new Map(), ...sessionOverrides
  })
  const status = (s: string) => m().sendToRenderer('agent:status', { sessionId, agentId: agent.id, taskId: task.id, status: s })
  status('working')
  status('idle')
  const adapter = m().getAdapter(agent.id) as CodingAgentAdapter
  return { agent, task, sessionId, status, adapter }
}

beforeEach(() => {
  ;({ db } = createTestDb())
  manager = new AgentManager(db)
  sent = []
  manager.addExternalListener((channel, data) => sent.push({ channel, data }))
  db.setSetting(SUGGEST_NEXT_PROMPT_SETTING, 'true')
})

describe('AgentManager next-prompt suggestions', () => {
  it('emits a suggestion for an attended task through the adapter callback', () => {
    const { adapter, sessionId, task } = liveSession()
    adapter.onPromptSuggestion?.({ sessionId, text: 'run the tests' })
    expect(suggestionsSent()).toEqual([{ taskId: task.id, sessionId, runId: expect.stringMatching(new RegExp(`^${sessionId}:\\d+$`)), text: 'run the tests' }])
    expect(manager.getPromptSuggestion(task.id)?.text).toBe('run the tests')
  })

  it('does nothing when the Labs setting is off', () => {
    db.setSetting(SUGGEST_NEXT_PROMPT_SETTING, 'false')
    const { adapter, sessionId } = liveSession()
    adapter.onPromptSuggestion?.({ sessionId, text: 'x' })
    expect(suggestionsSent()).toEqual([])
  })

  it('never suggests for delegated children, auto-start tasks or heartbeat sessions', () => {
    const parent = db.createTask(makeTask())!
    for (const overrides of [{ parent_task_id: parent.id }, { auto_start_agent: true }]) {
      const { adapter, sessionId } = liveSession(overrides)
      adapter.onPromptSuggestion?.({ sessionId, text: 'x' })
    }
    expect(suggestionsSent()).toEqual([])
    expect(m().shouldSuggestNextPrompt('heartbeat-abc', db.getTask(parent.id))).toBe(false)
  })

  it('only enables the SDK/adapter option for attended tasks', () => {
    const parent = db.createTask(makeTask())!
    expect(m().shouldSuggestNextPrompt(parent.id, db.getTask(parent.id))).toBe(true)
    const child = db.createTask(makeTask({ parent_task_id: parent.id } as any))!
    expect(m().shouldSuggestNextPrompt(child.id, db.getTask(child.id))).toBe(false)
    db.setSetting(SUGGEST_NEXT_PROMPT_SETTING, 'false')
    expect(m().shouldSuggestNextPrompt(parent.id, db.getTask(parent.id))).toBe(false)
  })

  it('drops a repeat of the previous prompt when that prompt had attachments', () => {
    const { adapter, sessionId } = liveSession({}, { lastPromptText: 'Review this', lastPromptAttachments: [{ id: 'a1' }] })
    adapter.onPromptSuggestion?.({ sessionId, text: ' review THIS ' })
    expect(suggestionsSent()).toEqual([])
  })

  it('drops a suggestion after an automatic continuation', () => {
    const { adapter, sessionId } = liveSession({}, { lastTurnAutomatic: true })
    adapter.onPromptSuggestion?.({ sessionId, text: 'x' })
    expect(suggestionsSent()).toEqual([])
  })

  it('clears on a new turn, on send and on an agent switch', async () => {
    const { adapter, sessionId, status, task } = liveSession()
    adapter.onPromptSuggestion?.({ sessionId, text: 'one' })
    status('working')
    expect(suggestionsSent().at(-1)).toMatchObject({ text: null })

    status('idle')
    adapter.onPromptSuggestion?.({ sessionId, text: 'two' })
    expect(manager.getPromptSuggestion(task.id)?.text).toBe('two')
    m().promptSuggestions.clearTask(task.id)
    expect(manager.getPromptSuggestion(task.id)).toBeNull()

    adapter.onPromptSuggestion?.({ sessionId, text: 'three' })
    await manager.handleTaskAgentChanged(task.id)
    expect(manager.getPromptSuggestion(task.id)).toBeNull()
  })

  it('holds a suggestion that arrives before the run is idle and publishes it at idle', () => {
    const { adapter, sessionId, status, task } = liveSession()
    status('working')
    adapter.onPromptSuggestion?.({ sessionId, text: 'early' })
    expect(suggestionsSent().filter((e) => e.text)).toEqual([])
    status('idle')
    expect(manager.getPromptSuggestion(task.id)?.text).toBe('early')
  })

  it('drops a held suggestion when a newer run starts first', () => {
    const { adapter, sessionId, status, task } = liveSession()
    status('working')
    adapter.onPromptSuggestion?.({ sessionId, text: 'old' })
    status('idle')
    status('working')
    status('idle')
    adapter.onPromptSuggestion?.({ sessionId, text: 'new' })
    expect(manager.getPromptSuggestion(task.id)?.text).toBe('new')
  })

  it('suggests in the Mastermind chat but never for triage or learning sessions', () => {
    expect(m().shouldSuggestNextPrompt('mastermind-session', undefined)).toBe(true)
    const triage = db.createTask(makeTask({ status: 'triaging' } as any))!
    expect(m().shouldSuggestNextPrompt(triage.id, db.getTask(triage.id))).toBe(false)
    const learning = db.createTask(makeTask({ status: 'agent_learning', agent_id: db.createAgent(makeAgent())!.id } as any))!
    expect(m().shouldSuggestNextPrompt(learning.id, db.getTask(learning.id))).toBe(false)
  })

  it('marks heartbeat prompts forwarded into the task session as automatic', async () => {
    const { sessionId, task, agent } = liveSession()
    db.updateTask(task.id, { session_id: sessionId } as any)
    vi.spyOn(m(), 'canRunHeartbeatForTask').mockReturnValue(true)
    const send = vi.spyOn(m(), 'doSendAdapterMessage').mockResolvedValue(undefined)
    await manager.startHeartbeatSession(agent.id, task.id, 'check the PR')
    expect(send).toHaveBeenCalledWith(expect.anything(), sessionId, 'check the PR', undefined, { automatic: true })
  })
})

describe('AgentManager next-prompt suggestions and enterprise runners', () => {
  let choice: 'local' | 'runner'

  beforeEach(() => {
    choice = 'local'
    m().enterpriseRunnerRuntime = {
      createAdapter: () => ({}),
      service: { getTaskRunOn: () => ({ choice: choice === 'runner' ? { kind: 'runner', runnerId: 'r', runnerName: 'studio' } : { kind: 'local' }, locked: false }) }
    }
  })

  /** A synced agent: it runs wherever the task's "Run on" choice says. */
  function syncedSession(config: Record<string, unknown> = { coding_agent: 'claude-code', enterprise_agent_id: 'srv-1' }) {
    const agent = db.createAgent(makeAgent({ config } as any))!
    const task = db.createTask(makeTask({ agent_id: agent.id } as any))!
    const sessionId = `sess-${task.id}`
    m().sessions.set(sessionId, {
      id: sessionId, agentId: agent.id, taskId: task.id, status: 'idle', createdAt: new Date(),
      seenMessageIds: new Set(), seenPartIds: new Set(), partContentLengths: new Map()
    })
    const status = (s: string) => m().sendToRenderer('agent:status', { sessionId, agentId: agent.id, taskId: task.id, status: s })
    const offer = (text = 'run the tests') => m().handlePromptSuggestion(sessionId, text)
    const enabled = () => m().shouldSuggestNextPrompt(task.id, db.getTask(task.id), agent.id)
    const turn = () => { status('working'); status('idle') }
    return { agent, task, sessionId, status, offer, enabled, turn }
  }

  it('gives a session that runs on a runner none', () => {
    choice = 'runner'
    const s = syncedSession()
    s.turn()
    expect(s.enabled()).toBe(false)
    s.offer()
    expect(suggestionsSent()).toEqual([])
    expect(manager.getPromptSuggestion(s.task.id)).toBeNull()
  })

  it('gives the same agent run locally ("This Mac") a suggestion', () => {
    const s = syncedSession()
    s.turn()
    expect(s.enabled()).toBe(true)
    s.offer()
    expect(manager.getPromptSuggestion(s.task.id)?.text).toBe('run the tests')
  })

  it('gives a runner-only agent none, whatever the stored choice', () => {
    const s = syncedSession({ coding_agent: 'enterprise-runner', enterprise_agent_id: 'srv-2' })
    s.turn()
    expect(s.enabled()).toBe(false)
    s.offer()
    expect(suggestionsSent()).toEqual([])
  })

  it('drops a visible suggestion when the task moves from local to a runner', () => {
    const s = syncedSession()
    s.turn()
    s.offer()
    choice = 'runner'
    manager.clearPromptSuggestion(s.task.id)
    expect(suggestionsSent().at(-1)).toMatchObject({ taskId: s.task.id, text: null })
    expect(manager.getPromptSuggestion(s.task.id)).toBeNull()
  })

  it('drops a held suggestion when the task moves to a runner before the run goes idle', () => {
    const s = syncedSession()
    s.status('working')
    s.offer() // held until idle
    choice = 'runner'
    s.status('idle')
    expect(suggestionsSent().filter((e) => e.text)).toEqual([])
    expect(manager.getPromptSuggestion(s.task.id)).toBeNull()
  })

  it('drops the suggestion when the task is reassigned to a runner-only agent', async () => {
    const s = syncedSession()
    s.turn()
    s.offer()
    const runnerAgent = db.createAgent(makeAgent({ config: { coding_agent: 'enterprise-runner', enterprise_agent_id: 'srv-3' } } as any))!
    db.updateTask(s.task.id, { agent_id: runnerAgent.id })
    m().stopByTaskId = vi.fn()
    await manager.handleTaskAgentChanged(s.task.id)
    expect(suggestionsSent().at(-1)).toMatchObject({ text: null })
    expect(manager.getPromptSuggestion(s.task.id)).toBeNull()
  })
})
