import { SyncManager } from './sync-manager'
import { finishSessionFeedback, updateTaskFromUser } from './session-feedback'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { createHash } from 'crypto'
import { createTestDb } from '../../test/helpers/db-test-helper'
import { makeTask } from '../../test/helpers/task-fixtures'
import type { DatabaseManager } from './database'
import { startMobileApiServer, stopMobileApiServer, setMobileRemoteStateProvider, broadcastRemoteState } from './mobile-api-server'
import webpush from 'web-push'
import { TaskStatus } from '../shared/constants'

describe('mobile task history endpoints', () => {
  it('serves the open set, a count, and completed pages with their subtasks', async () => {
    const { db } = createTestDb()
    const token = 'task-history-token'
    db.createMobileSession('task-history-phone', createHash('sha256').update(token).digest('hex'), 'Phone')
    const open = db.createTask(makeTask({ title: 'Open task' }))!
    const closed = db.createTask(makeTask({ title: 'Closed task' }))!
    db.updateTask(closed.id, { status: TaskStatus.Completed })
    const child = db.createTask(makeTask({ title: 'Closed child', parent_task_id: closed.id }))!
    db.updateTask(child.id, { status: TaskStatus.Completed })
    const port = await startMobileApiServer(db, {} as never, {} as never, 0)
    const headers = { Authorization: `Bearer ${token}` }
    try {
      const base = `http://127.0.0.1:${port}`
      const openResponse = await fetch(`${base}/api/tasks/open`, { headers })
      expect(openResponse.status).toBe(200)
      expect((await openResponse.json()).map((task: { id: string }) => task.id)).toEqual([open.id])

      const countResponse = await fetch(`${base}/api/tasks/completed?offset=0&limit=0`, { headers })
      expect(await countResponse.json()).toEqual({ tasks: [], total: 1 })

      const pageResponse = await fetch(`${base}/api/tasks/completed?offset=0&limit=1`, { headers })
      const page = await pageResponse.json()
      expect(page.total).toBe(1)
      expect(page.tasks.map((task: { id: string }) => task.id)).toEqual([closed.id, child.id])
    } finally { stopMobileApiServer(); db.close() }
  })
})

describe('mobile transcript sync endpoint', () => {
  it('returns the stream resync answer without backfilling (whole, or since a rev)', async () => {
    const { db } = createTestDb()
    const token = 'transcript-sync-token'
    db.createMobileSession('transcript-phone', createHash('sha256').update(token).digest('hex'), 'Phone')
    const getTranscriptSync = vi.fn(async (taskId: string, sinceRev?: number) => ({
      taskId, epoch: 'e1', seq: 7, maxRev: 9, full: typeof sinceRev !== 'number', parts: []
    }))
    const port = await startMobileApiServer(db, { getTranscriptSync } as never, {} as never, 0)
    const headers = { Authorization: `Bearer ${token}` }
    try {
      const base = `http://127.0.0.1:${port}/api/tasks/task%2F1/transcript/sync`
      const whole = await fetch(base, { headers })
      expect(whole.status).toBe(200)
      expect(await whole.json()).toEqual({ taskId: 'task/1', epoch: 'e1', seq: 7, maxRev: 9, full: true, parts: [] })
      const since = await fetch(`${base}?sinceRev=4`, { headers })
      expect((await since.json()).full).toBe(false)
      expect(getTranscriptSync.mock.calls).toEqual([
        ['task/1', undefined, { backfill: false }],
        ['task/1', 4, { backfill: false }]
      ])
      expect((await fetch(base)).status).toBe(401)
    } finally { stopMobileApiServer(); db.close() }
  })
})

describe('mobile push subscription endpoint', () => {
  it('requires a paired session and stores the subscription against it', async () => {
    const { db } = createTestDb()
    const token = 'push-device-token'
    db.createMobileSession('push-device', createHash('sha256').update(token).digest('hex'), 'Phone')
    const port = await startMobileApiServer(db, {} as never, {} as never, 0)
    try {
      const subscription = { endpoint: 'https://fcm.googleapis.com/fcm/send/endpoint', keys: { p256dh: 'abc', auth: 'def' } }
      const unauthorized = await fetch(`http://127.0.0.1:${port}/api/push/subscription`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ subscription })
      })
      expect(unauthorized.status).toBe(401)
      const authorized = await fetch(`http://127.0.0.1:${port}/api/push/subscription`, {
        method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ subscription })
      })
      expect(authorized.status).toBe(200)
      expect(db.getMobilePushSubscriptions()[0].session_id).toBe('push-device')
      const state = await fetch(`http://127.0.0.1:${port}/api/push/subscription`, { headers: { Authorization: `Bearer ${token}` } })
      expect((await state.json()).subscription.endpoint).toBe(subscription.endpoint)
      db.revokeMobileSession('push-device')
      expect(db.getMobilePushSubscriptions()).toEqual([])
    } finally { stopMobileApiServer(); db.close() }
  })

  it('returns an error and removes an expired endpoint after a test send', async () => {
    const { db } = createTestDb()
    const token = 'expired-push-token'
    db.createMobileSession('expired-phone', createHash('sha256').update(token).digest('hex'), 'Phone')
    db.setMobilePushSubscription('expired-phone', JSON.stringify({ endpoint: 'https://fcm.googleapis.com/fcm/send/expired', keys: { p256dh: 'abc', auth: 'def' } }))
    const send = vi.spyOn(webpush, 'sendNotification').mockRejectedValue({ statusCode: 410 })
    const port = await startMobileApiServer(db, {} as never, {} as never, 0)
    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/push/test`, {
        method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: '{}'
      })
      expect(response.status).toBe(410)
      expect(db.getMobilePushSubscriptions()).toEqual([])
    } finally { send.mockRestore(); stopMobileApiServer(); db.close() }
  })
})

// We test the database-level route logic for the create task feature,
// which is the new functionality we're testing.

let db: DatabaseManager

describe('mobile-api-server: POST /api/tasks (create)', () => {
  beforeEach(() => {
    ;({ db } = createTestDb())
  })

  it('creates a task via DatabaseManager', () => {
    const task = db.createTask(makeTask({ title: 'Mobile Task', priority: 'high' }))

    expect(task).toBeDefined()
    expect(task!.title).toBe('Mobile Task')
    expect(task!.priority).toBe('high')
    expect(task!.status).toBe('not_started')
    expect(task!.id).toBeTruthy()
  })

  it('creates a task with all mobile form fields', () => {
    const task = db.createTask(makeTask({
      title: 'Full Mobile Task',
      description: 'Created from phone',
      type: 'coding',
      priority: 'critical',
      due_date: '2026-04-01T00:00:00.000Z',
      labels: ['mobile', 'urgent'],
      output_fields: [{ id: 'f1', name: 'Result', type: 'text' }],
      is_recurring: true,
      recurrence_pattern: '0 9 * * 1-5'
    }))

    expect(task).toBeDefined()
    expect(task!.title).toBe('Full Mobile Task')
    expect(task!.description).toBe('Created from phone')
    expect(task!.type).toBe('coding')
    expect(task!.priority).toBe('critical')
    expect(task!.due_date).toBe('2026-04-01T00:00:00.000Z')
    expect(task!.labels).toEqual(['mobile', 'urgent'])
    expect(task!.output_fields).toEqual([{ id: 'f1', name: 'Result', type: 'text' }])
    expect(task!.is_recurring).toBe(true)
    expect(task!.recurrence_pattern).toBe('0 9 * * 1-5')
  })

  it('creates task with defaults for omitted fields', () => {
    const task = db.createTask({ title: 'Minimal Task' } as Parameters<typeof db.createTask>[0])

    expect(task).toBeDefined()
    expect(task!.title).toBe('Minimal Task')
    expect(task!.description).toBe('')
    expect(task!.type).toBe('general')
    expect(task!.priority).toBe('medium')
    expect(task!.status).toBe('not_started')
    expect(task!.labels).toEqual([])
    expect(task!.is_recurring).toBe(false)
  })

  it('created task is retrievable via getTask', () => {
    const task = db.createTask(makeTask({ title: 'Persisted' }))!
    const fetched = db.getTask(task.id)

    expect(fetched).toBeDefined()
    expect(fetched!.id).toBe(task.id)
    expect(fetched!.title).toBe('Persisted')
  })

  it('created task appears in getTasks list', () => {
    db.createTask(makeTask({ title: 'Task A' }))
    db.createTask(makeTask({ title: 'Task B' }))

    const tasks = db.getTasks()
    expect(tasks).toHaveLength(2)
    expect(tasks.map(t => t.title)).toContain('Task A')
    expect(tasks.map(t => t.title)).toContain('Task B')
  })

  it('created task can be updated', () => {
    const task = db.createTask(makeTask({ title: 'Original' }))!
    const updated = db.updateTask(task.id, { title: 'Modified', priority: 'high' })

    expect(updated!.title).toBe('Modified')
    expect(updated!.priority).toBe('high')
  })
})

describe('mobile-api-server: route matching', () => {
  it('POST /api/tasks path does not match the update regex', () => {
    // The update route regex requires at least one character after /api/tasks/
    // Ensure the exact path /api/tasks is NOT matched by the :id route
    const updateRegex = /^\/api\/tasks\/([^/]+)$/
    expect(updateRegex.test('/api/tasks')).toBe(false)
    expect(updateRegex.test('/api/tasks/')).toBe(false)
    expect(updateRegex.test('/api/tasks/some-id')).toBe(true)
  })

  it('POST /api/tasks/:id/complete is distinct from the update route', () => {
    const completeRegex = /^\/api\/tasks\/([^/]+)\/complete$/
    const updateRegex = /^\/api\/tasks\/([^/]+)$/
    expect(completeRegex.test('/api/tasks/some-id/complete')).toBe(true)
    // The update route must NOT swallow the /complete path
    expect(updateRegex.test('/api/tasks/some-id/complete')).toBe(false)
    // And the base path must not match the complete route
    expect(completeRegex.test('/api/tasks/some-id')).toBe(false)
  })
})

describe('mobile-api-server: auth', () => {
  afterEach(() => {
    stopMobileApiServer()
    vi.restoreAllMocks()
  })

  it('starts without storing any plaintext credentials', async () => {
    const { db } = createTestDb()
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})

    const start = () => startMobileApiServer(db, {} as never, {} as never, 0)
    const [port, samePort] = await Promise.all([start(), start()])
    expect(port).toBeGreaterThan(0)
    expect(samePort).toBe(port)

    // Old single-token auth is gone — no mobile_auth_token should be stored
    const legacyToken = db.getSetting('mobile_auth_token')
    expect(legacyToken).toBeFalsy()

    // No session tokens should appear in logs (sessions are created on pairing, not startup)
    const sessions = db.getMobileSessions()
    expect(sessions).toHaveLength(0)

    const logs = logSpy.mock.calls.map((call) => call.map(String).join(' ')).join('\n')
    expect(logs).toContain('[MobileAPI] Started on port')
  })
})

describe('mobile-api-server: POST /api/tasks/:id coordinator wake-up', () => {
  afterEach(() => {
    stopMobileApiServer()
    vi.restoreAllMocks()
  })

  function startServer(agentManager: unknown) {
    const { db } = createTestDb()
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    return { db, logSpy, portPromise: startMobileApiServer(db, agentManager as never, {} as never, 0) }
  }

  function pairToken(db: DatabaseManager): string {
    const token = 'test-pairing-token'
    const hash = createHash('sha256').update(token).digest('hex')
    db.createMobileSession('sess-1', hash, 'test-device')
    return token
  }

  it('wakes the parent coordinator when a phone moves a subtask to ready_for_review', async () => {
    const notifyParent = vi.fn().mockResolvedValue(undefined)
    const agentManager = { notifyParentOfSubtaskCompletion: notifyParent }
    const { db, portPromise } = startServer(agentManager)
    const port = await portPromise

    const parent = db.createTask(makeTask({ title: 'Parent' }))!
    const subtask = db.createTask(makeTask({ title: 'Child', parent_task_id: parent.id }))!
    db.updateTask(subtask.id, { status: 'agent_working' })

    const token = pairToken(db)
    const res = await fetch(`http://127.0.0.1:${port}/api/tasks/${subtask.id}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'ready_for_review' })
    })
    expect(res.status).toBe(200)

    expect(notifyParent).toHaveBeenCalledWith(parent.id, subtask.id)
  })

  it('does not wake the parent for a non-terminal or unchanged status from a phone', async () => {
    const notifyParent = vi.fn().mockResolvedValue(undefined)
    const agentManager = { notifyParentOfSubtaskCompletion: notifyParent }
    const { db, portPromise } = startServer(agentManager)
    const port = await portPromise

    const parent = db.createTask(makeTask({ title: 'Parent' }))!
    const subtask = db.createTask(makeTask({ title: 'Child', parent_task_id: parent.id }))!

    const token = pairToken(db)

    // Non-terminal transition
    await fetch(`http://127.0.0.1:${port}/api/tasks/${subtask.id}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'agent_working' })
    })
    expect(notifyParent).not.toHaveBeenCalled()

    // Title-only update
    await fetch(`http://127.0.0.1:${port}/api/tasks/${subtask.id}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'renamed' })
    })
    expect(notifyParent).not.toHaveBeenCalled()
  })
})

describe('mobile-api-server: source completion action', () => {
  afterEach(() => {
    stopMobileApiServer()
    vi.restoreAllMocks()
  })

  it('completes manually without calling the source and preserves the choice after a refresh', async () => {
    const { db } = createTestDb()
    const source = db.createTaskSource({ name: 'Session Feedback', plugin_id: 'peakflo', mcp_server_id: null })!
    const task = db.createTask(makeTask({ source_id: source.id, external_id: 'remote-feedback', source: 'Session Feedback' }))!
    const executeAction = vi.fn()
    const token = 'test-manual-token'
    db.createMobileSession('manual-session', createHash('sha256').update(token).digest('hex'), 'test-device')
    vi.spyOn(console, 'log').mockImplementation(() => {})
    const port = await startMobileApiServer(db, {} as never, {} as never, 0, { executeAction } as never)
    const response = await fetch(`http://127.0.0.1:${port}/api/tasks/${task.id}/complete`, {
      method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ completeAtSource: false })
    })
    expect(response.status).toBe(200)
    expect(db.getTask(task.id)).toMatchObject({status: 'completed', complete_at_source: false})
    expect(executeAction).not.toHaveBeenCalled()
    db.updateTask(task.id, {status: 'not_started', title: 'Refreshed title'}, 'workflo-server')
    expect(db.getTask(task.id)).toMatchObject({status: 'completed', title: 'Refreshed title', complete_at_source: false})
    db.close()
  })

  it.each(['approve', undefined])('sends the selected action %s to the source', async (action) => {
    const { db } = createTestDb()
    const source = db.createTaskSource({ name: 'Session Feedback', plugin_id: 'peakflo', mcp_server_id: null })!
    const task = db.createTask(makeTask({ source_id: source.id, source: 'Session Feedback',
      output_fields: action ? [{ id: 'action', name: 'Action', type: 'text', value: action }] : [] }))!
    const executeAction = vi.fn().mockResolvedValue({ success: true })
    const token = 'test-completion-token'
    db.createMobileSession('completion-session', createHash('sha256').update(token).digest('hex'), 'test-device')
    vi.spyOn(console, 'log').mockImplementation(() => {})
    const port = await startMobileApiServer(db, {} as never, {} as never, 0, { executeAction } as never)
    const response = await fetch(`http://127.0.0.1:${port}/api/tasks/${task.id}/complete`, {
      method: 'POST', headers: { Authorization: `Bearer ${token}` }
    })
    expect(response.status).toBe(200)
    expect(executeAction).toHaveBeenCalledWith(action || 'complete', expect.objectContaining({ id: task.id }), undefined, source.id)
    expect(await response.json()).toMatchObject({ completed: true, status: 'completed', task: { id: task.id, status: 'completed' } })
    expect(db.getTask(task.id)?.status).toBe('completed')
    db.close()
  })

  it.each([true, false])('cancels pending learning before completing with source choice %s', async (completeAtSource) => {
    const { db } = createTestDb()
    const source = db.createTaskSource({ name: 'Session Feedback', plugin_id: 'notion', mcp_server_id: null })!
    const agent = db.createAgent({name: 'Learning agent', server_url: '', config: {}, is_default: false})!
    const task = db.createTask(makeTask({source_id: source.id, external_id: 'remote-feedback', source: 'Session Feedback'}))!
    db.updateTask(task.id, {agent_id: agent.id})
    updateTaskFromUser(db, task.id, {status: 'agent_learning', feedback_rating: 5, complete_at_source: completeAtSource})
    const executeAction = vi.fn().mockResolvedValue({success: true, taskUpdate: {status: 'completed'}})
    const sync = new SyncManager(db, {} as never, {get: () => ({executeAction})} as never)
    const token = `learning-skip-${completeAtSource}`
    db.createMobileSession(`learning-skip-session-${completeAtSource}`, createHash('sha256').update(token).digest('hex'), 'test-device')
    vi.spyOn(console, 'log').mockImplementation(() => {})
    const port = await startMobileApiServer(db, {} as never, {} as never, 0, sync)
    const response = await fetch(`http://127.0.0.1:${port}/api/tasks/${task.id}/complete`, {
      method: 'POST', headers: {Authorization: `Bearer ${token}`, 'Content-Type': 'application/json'},
      body: JSON.stringify({completeAtSource})
    })
    expect(response.status).toBe(200)
    expect(db.getTask(task.id)?.status).toBe('completed')
    await finishSessionFeedback(db, sync, task.id)
    expect(executeAction).toHaveBeenCalledTimes(completeAtSource ? 1 : 0)
    db.close()
  })
})


describe('mobile API: all four feedback/source combinations', () => {
  afterEach(() => { stopMobileApiServer(); vi.restoreAllMocks() })
  it.each([
    ['submit', true], ['submit', false], ['skip', true], ['skip', false]
  ] as const)('%s with source action %s', async (feedback, completeAtSource) => {
    const {db} = createTestDb()
    const source = db.createTaskSource({name: 'dmitry ai tasks', plugin_id: 'notion', mcp_server_id: null})!
    const agent = db.createAgent({name: 'Learning agent', server_url: '', config: {}, is_default: false})!
    const task = db.createTask(makeTask({source_id: source.id, external_id: 'notion-page', source: 'Notion', status: 'ready_for_review'}))!
    db.updateTask(task.id, {agent_id: agent.id})
    const notionRecord = {status: 'open'}
    const sourceAction = vi.fn(async () => {
      notionRecord.status = 'closed'
      return {success: true, taskUpdate: {status: 'completed'}}
    })
    const sync = new SyncManager(db, {} as never, {get: () => ({executeAction: sourceAction})} as never)
    const token = 'four-cases-token'
    db.createMobileSession('four-cases-session', createHash('sha256').update(token).digest('hex'), 'test-device')
    vi.spyOn(console, 'log').mockImplementation(() => {})
    const port = await startMobileApiServer(db, {} as never, {} as never, 0, sync)
    const response = await fetch(`http://127.0.0.1:${port}/api/tasks/${task.id}${feedback === 'skip' ? '/complete' : ''}`, {
      method: 'POST', headers: {Authorization: `Bearer ${token}`, 'Content-Type': 'application/json'},
      body: JSON.stringify(feedback === 'skip' ? {completeAtSource} : {
        status: 'agent_learning', feedback_rating: 4, feedback_comment: 'Useful', complete_at_source: completeAtSource
      })
    })
    expect(response.status).toBe(200)
    if (feedback === 'submit') {
      expect(db.getTask(task.id)?.status).toBe('agent_learning')
      expect(sourceAction).not.toHaveBeenCalled()
      await finishSessionFeedback(db, sync, task.id)
    }
    expect(db.getTask(task.id)?.status).toBe('completed')
    expect(sourceAction).toHaveBeenCalledTimes(completeAtSource ? 1 : 0)
    expect(notionRecord.status).toBe(completeAtSource ? 'closed' : 'open')
    db.close()
  })
})

describe('mobile remote task state', () => {
  it('serves GET /api/tasks/:id/remote-state and null when the provider has nothing', async () => {
    const { db } = createTestDb()
    const token = 'remote-state-token'
    db.createMobileSession('remote-phone', createHash('sha256').update(token).digest('hex'), 'Phone')
    const state = { taskId: 't1', runnerName: 'studio-mac', sync: 'live' }
    setMobileRemoteStateProvider((id) => (id === 't1' ? (state as never) : null))
    const port = await startMobileApiServer(db, {} as never, {} as never, 21000 + Math.floor(Math.random() * 40000))
    const headers = { Authorization: `Bearer ${token}` }
    try {
      const base = `http://127.0.0.1:${port}/api/tasks`
      expect(await (await fetch(`${base}/t1/remote-state`, { headers })).json()).toEqual(state)
      expect(await (await fetch(`${base}/other/remote-state`, { headers })).json()).toBeNull()
      expect((await fetch(`${base}/t1/remote-state`)).status).toBe(401)
    } finally { setMobileRemoteStateProvider(null); stopMobileApiServer(); db.close() }
  })

  it('serves both the prompt-suggestion and the remote-state routes, each behind the session check', async () => {
    const { db } = createTestDb()
    const token = 'both-routes-token'
    db.createMobileSession('both-phone', createHash('sha256').update(token).digest('hex'), 'Phone')
    const suggestion = { taskId: 't1', sessionId: 's1', runId: 's1:1', text: 'run the tests' }
    const state = { taskId: 't1', sync: 'live' }
    const getPromptSuggestion = vi.fn(() => suggestion)
    const provider = vi.fn(() => state as never)
    setMobileRemoteStateProvider(provider)
    const port = await startMobileApiServer(db, { getPromptSuggestion } as never, {} as never, 21000 + Math.floor(Math.random() * 40000))
    try {
      const base = `http://127.0.0.1:${port}/api/tasks/t1`
      for (const route of ['prompt-suggestion', 'remote-state']) {
        expect((await fetch(`${base}/${route}`)).status).toBe(401)
        expect((await fetch(`${base}/${route}`, { headers: { Authorization: 'Bearer wrong' } })).status).toBe(401)
      }
      expect(getPromptSuggestion).not.toHaveBeenCalled()
      expect(provider).not.toHaveBeenCalled()
      const headers = { Authorization: `Bearer ${token}` }
      expect(await (await fetch(`${base}/prompt-suggestion`, { headers })).json()).toEqual(suggestion)
      expect(await (await fetch(`${base}/remote-state`, { headers })).json()).toEqual(state)
    } finally { setMobileRemoteStateProvider(null); stopMobileApiServer(); db.close() }
  })

  it('broadcasts enterprise-runners:task-state to connected WebSocket clients', async () => {
    const { db } = createTestDb()
    const token = 'remote-ws-token'
    db.createMobileSession('remote-ws-phone', createHash('sha256').update(token).digest('hex'), 'Phone')
    const port = await startMobileApiServer(db, {} as never, {} as never, 21000 + Math.floor(Math.random() * 40000))
    const { WebSocket: WS } = await import('ws')
    const ws = new WS(`ws://127.0.0.1:${port}/ws?token=${token}`)
    try {
      const received = new Promise<{ type: string; payload: unknown }>((resolve) => ws.on('message', (d) => resolve(JSON.parse(String(d)))))
      await new Promise((r) => ws.on('open', r))
      await new Promise((r) => setTimeout(r, 50))
      const event = { taskId: 't1', state: { taskId: 't1', sync: 'runner-offline' } }
      broadcastRemoteState(event as never)
      expect(await received).toEqual({ type: 'enterprise-runners:task-state', payload: event })
    } finally { ws.close(); stopMobileApiServer(); db.close() }
  })
})
