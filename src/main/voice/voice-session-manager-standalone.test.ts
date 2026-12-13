import { describe, it, expect, vi } from 'vitest'
import { EventEmitter } from 'events'
import { MASTERMIND_SEND_TIMEOUT_MS, VoiceSessionManager } from './voice-session-manager'
import { formatVoiceLogLine } from './voice-log'
import type { VoiceWorkerClient } from './voice-worker-client'
import type { VoiceSpeechService } from './voice-speech-service'
import type { VoiceActionOutcome, VoiceMastermindRequest } from '../../shared/voice'
import type { ToolCallResult } from '../mcp-servers/task-management-core'
import { STANDALONE_AGENT_REFUSAL } from './voice-standalone-tools'
import type { StandaloneGenerateRequest } from './voice-standalone-loop'

/**
 * Standalone LFM3 tool calling through the real session manager: the model and
 * the MCP dispatcher are mocked, everything else is the production path.
 */

class FakeWorker extends EventEmitter {
  load = vi.fn(async () => {
    this.emit('status', { state: 'ready', modelId: 'test-model', engine: 'fake' })
  })
  startTurn = vi.fn()
  pushAudio = vi.fn()
  endTurn = vi.fn()
  cancelTurn = vi.fn()
  unload = vi.fn()
  stop = vi.fn()
  setRuntimeModulePath = vi.fn()
  isRunning = true
  isLoaded = true
}

/** A speech service stand-in. Nothing here produces audio. */
class FakeSpeech {
  spoken: Array<{ text: string; source: string; taskId?: string; voiceTurnId?: string }> = []
  expectations: Array<{ taskId: string; voiceTurnId: string }> = []
  forgotten: string[] = []
  stops = 0
  /** What `speak` returns. Set to false to model "nothing was spoken". */
  willSpeak = true
  private listener: ((speaking: boolean) => void) | null = null

  setSpeakingListener(listener: ((speaking: boolean) => void) | null): void {
    this.listener = listener
  }
  setRuntimeModulePath = vi.fn()
  shutdown = vi.fn()
  prepare = vi.fn(async () => undefined)
  expectAnswer(taskId: string, voiceTurnId: string): void {
    this.expectations.push({ taskId, voiceTurnId })
  }
  forgetAnswer(taskId: string): void {
    this.forgotten.push(taskId)
  }
  async speak(request: { text: string; source: string; taskId?: string; voiceTurnId?: string }): Promise<boolean> {
    this.spoken.push(request)
    if (this.willSpeak) this.listener?.(true)
    return this.willSpeak
  }
  async speakAgentAnswer(taskId: string, text: string): Promise<boolean> {
    return this.speak({ text, source: 'agent_answer', taskId })
  }
  stop(): void {
    this.stops += 1
    this.listener?.(false)
  }
  interrupts = 0
  /** Barge-in. Silences the message being read, then stops. */
  interrupt(): void {
    this.interrupts += 1
    this.stop()
  }
  audibleParts<T>(_taskId: string, parts: T[]): T[] {
    return parts
  }
  /** Ends the passage, as the worker would when the last sentence is produced. */
  finish(): void {
    this.listener?.(false)
  }
}

function makeManager(settings: Record<string, string>, replies: string[], results: Record<string, ToolCallResult> = {}, withMcp = true) {
  const store: Record<string, string> = { voice_enabled: 'true', ...settings }
  const notify = vi.fn()
  const notifyRenderer = vi.fn()
  const worker = new FakeWorker()
  const speech = new FakeSpeech()
  const db = {
    getTasks: vi.fn(() => []),
    getTask: vi.fn(() => undefined),
    createTask: vi.fn(() => undefined),
    updateTask: vi.fn(() => undefined),
    getAgents: vi.fn((): unknown[] => []),
    getTranscriptPartsSinceLastUserMessage: vi.fn((): Array<{ partType: string }> => []),
    getTranscriptParts: vi.fn(() => []),
    getSetting: vi.fn((key: string) => store[key]),
    setSetting: vi.fn((key: string, value: string) => {
      store[key] = value
    }),
  }
  // Every agent-session API is a spy, so a test can prove none was touched.
  const agents = {
    startTask: vi.fn(),
    sendByTaskId: vi.fn(),
    respondToPermission: vi.fn(),
    findSessionByTaskId: vi.fn(),
    getSessionStatus: vi.fn(),
    getLastAssistantMessage: vi.fn(),
    noteUserTaskActivity: vi.fn(),
  }
  const generate = vi.fn(async (_request: StandaloneGenerateRequest) => {
    const next = replies.shift()
    if (next === undefined) throw new Error('no reply')
    return next
  })
  const taskMcpCall = vi.fn(
    async (name: string): Promise<ToolCallResult> =>
      results[name] ?? { content: [{ type: 'text', text: '[]' }] }
  )
  const logs: string[] = []
  const manager = new VoiceSessionManager({
    log: (event, fields) => void logs.push(formatVoiceLogLine(event, fields)),
    db: db as never,
    agents: agents as never,
    notify,
    notifyRenderer,
    modelRootDir: '/tmp/voice-models-test',
    runtimeRootDir: '/tmp/voice-runtime-test-absent',
    worker: worker as unknown as VoiceWorkerClient,
    speech: speech as unknown as VoiceSpeechService,
    standaloneGenerate: generate,
    ...(withMcp ? { taskMcpCall } : {}),
  })
  ;(manager as unknown as { runtime: unknown }).runtime = { installed: true, version: '1', modulePath: '/tmp/v', sizeBytes: 0 }
  ;(manager as unknown as { models: { resolve: () => Promise<unknown> } }).models.resolve = async () => ({
    id: 'test-model',
    dir: '/tmp/model',
    encoder: 'e',
    decoder: 'd',
    joiner: 'j',
    tokens: 't',
  })
  worker.emit('status', { state: 'ready', modelId: 'test-model', engine: 'fake' })
  return { manager, worker, speech, notify, notifyRenderer, db, agents, generate, taskMcpCall, logs }
}

type Ctx = ReturnType<typeof makeManager>

async function speak(ctx: Ctx, transcript: string, mode: 'command' | 'dictation' = 'command'): Promise<string> {
  const started = await ctx.manager.startTurn(mode, { selectedTaskId: 'task-on-screen' })
  if ('error' in started) throw new Error(started.error)
  ctx.manager.endTurn(started.turnId)
  ctx.worker.emit('final', started.turnId, transcript)
  // onFinal is async; let the loop settle.
  await vi.waitFor(() => {
    expect(outcomes(ctx.notify).length).toBeGreaterThan(0)
  })
  return started.turnId
}

function outcomes(notify: ReturnType<typeof vi.fn>): Array<VoiceActionOutcome & { steps?: unknown[] }> {
  return notify.mock.calls.filter(([channel]) => channel === 'voice:outcome').map(([, data]) => data)
}

function expectNoAgentCalls(ctx: Ctx): void {
  for (const fn of Object.values(ctx.agents)) expect(fn).not.toHaveBeenCalled()
}

const LFM3 = 'lfm3-audio-2b-mlx-4bit'
const ON = { voice_lfm3_standalone_tools: 'true', voice_model_id: LFM3 }
const list = (tasks: unknown[]): ToolCallResult => ({ content: [{ type: 'text', text: JSON.stringify(tasks) }] })

describe('standalone LFM3 tool calling', () => {
  it('lists tasks through MCP and speaks the answer, with no agent session', async () => {
    const ctx = makeManager(
      ON,
      ['<tool_call>\n<function=list_tasks>\n<parameter=status>\nready_for_review\n</parameter>\n</function>\n</tool_call>'],
      { list_tasks: { content: [{ type: 'text', text: '{"total":2,"by_status":{"ready_for_review":2},"tasks":[{"id":"1","title":"A"},{"id":"2","title":"B"}]}' }] } }
    )
    await speak(ctx, 'What is ready for review?')

    expect(ctx.taskMcpCall).toHaveBeenCalledWith('list_tasks', { status: 'ready_for_review', limit: 10, summary: true })
    expect(outcomes(ctx.notify)[0]).toMatchObject({ status: 'executed', intent: 'lfm3_tool', message: 'You have 2 tasks ready for review: “A” and “B”.' })
    expect(ctx.speech.spoken[0]).toMatchObject({ text: 'You have 2 tasks ready for review: “A” and “B”.', source: 'voice_chat' })
    expect(ctx.generate.mock.calls[0][0].messages[1]).toEqual({ role: 'user', content: 'What is ready for review?' })
    expectNoAgentCalls(ctx)
  })

  it('refuses a model request to start an agent, speaks the refusal, and calls nothing', async () => {
    const ctx = makeManager(ON, ['<tool_call>\n<function=start_task>\n<parameter=task_id>\nx\n</parameter>\n</function>\n</tool_call>'])
    await speak(ctx, 'Start the agent on the login task')

    expect(ctx.taskMcpCall).not.toHaveBeenCalled()
    expect(outcomes(ctx.notify)[0]).toMatchObject({ status: 'rejected' })
    expect(ctx.speech.spoken[0].text).toBe(STANDALONE_AGENT_REFUSAL)
    expectNoAgentCalls(ctx)
  })

  it('does not fall back to the agent-backed command parser', async () => {
    // "reply to the agent" is a deterministic command in the normal mode, and
    // it goes to the task on screen. Here the target has to be named.
    const ctx = makeManager(ON, [])
    await speak(ctx, 'tell the agent to hurry up')
    expect(outcomes(ctx.notify)[0]).toMatchObject({ status: 'executed', message: 'Which task do you mean?' })
    expect(ctx.generate).not.toHaveBeenCalled()
    expectNoAgentCalls(ctx)
  })

  it('keeps the confirmation card for a mutating call, then runs it once confirmed', async () => {
    const ctx = makeManager(
      ON,
      [
        '{"type":"tool_call","tool":"find_similar_tasks","arguments":{"title_keywords":"docs"}}',
        '{"type":"tool_call","tool":"update_task","arguments":{"task_id":"t1","status":"completed"}}',
      ],
      { find_similar_tasks: list([{ id: 't1', title: 'Docs' }]), update_task: { content: [{ type: 'text', text: '{"title":"Docs"}' }] } }
    )
    const turnId = await speak(ctx, 'Mark the docs task as done')
    expect(ctx.manager.getState()).toBe('awaiting_confirmation')
    expect(outcomes(ctx.notify)[0]).toMatchObject({
      status: 'needs_confirmation',
      reason: 'policy',
      proposal: { summary: 'Update “Docs”: completed' },
    })
    expect(ctx.taskMcpCall.mock.calls.map(([name]) => name)).toEqual(['find_similar_tasks'])

    await ctx.manager.confirm(turnId)
    expect(ctx.taskMcpCall).toHaveBeenCalledWith('update_task', { task_id: 't1', status: 'completed' })
    expect(outcomes(ctx.notify)[1]).toMatchObject({ status: 'executed', message: 'Updated “Docs”. It is now completed.' })
    expect(ctx.logs.filter((line) => line.startsWith('tool result')).map((line) => line.replace(/turn=\S+ /, ''))).toEqual([
      'tool result tool=find_similar_tasks result=ok',
      'tool result tool=update_task result=ok',
    ])
    expectNoAgentCalls(ctx)
  })

  describe('a message to the agent on a task', () => {
    const found = { find_similar_tasks: list([{ id: 't1', title: 'Docs' }]), send_message: { content: [{ type: 'text' as const, text: '{"success":true}' }] } }
    const SAY = 'Tell the agent on the docs task to use Postgres'
    const withAgent = (task: Record<string, unknown> | undefined, live?: { status: string; isTriageSession?: boolean }) => {
      const ctx = makeManager({ ...ON, voice_quick_create: 'true' }, [], found)
      ctx.db.getTask.mockReturnValue(task as never)
      ctx.agents.findSessionByTaskId.mockImplementation(() => live && { sessionId: 's1', session: live })
      ctx.agents.getSessionStatus.mockImplementation(() => live)
      return ctx
    }
    const sent = (ctx: Ctx): unknown[] => ctx.taskMcpCall.mock.calls.filter(([name]) => name === 'send_message')

    it('waits for the click, then is sent once', async () => {
      const ctx = withAgent({ id: 't1', agent_id: 'a1', session_id: 's1' }, { status: 'idle' })
      const turnId = await speak(ctx, SAY)
      expect(outcomes(ctx.notify)[0]).toMatchObject({
        status: 'needs_confirmation',
        proposal: { target: 'Docs', intent: { tool: 'send_message', arguments: { task_id: 't1', text: 'use Postgres' } } },
      })
      expect(sent(ctx)).toEqual([])
      await Promise.all([ctx.manager.confirm(turnId), ctx.manager.confirm(turnId)])
      await ctx.manager.confirm(turnId)
      expect(sent(ctx)).toEqual([['send_message', { task_id: 't1', text: 'use Postgres' }]])
      expect(ctx.speech.spoken.map((s) => s.text)).toContain('Sent.')
      expect(ctx.agents.startTask).not.toHaveBeenCalled()
      expect(ctx.agents.respondToPermission).not.toHaveBeenCalled()
      expect(ctx.logs.join('\n')).not.toMatch(/Postgres|Docs/)
    })

    it('is not sent when the card is cancelled', async () => {
      const ctx = withAgent({ id: 't1', agent_id: 'a1', session_id: 's1' }, { status: 'working' })
      const turnId = await speak(ctx, SAY)
      ctx.manager.dismiss(turnId)
      await ctx.manager.confirm(turnId)
      expect(sent(ctx)).toEqual([])
    })

    it.each([
      ['a live session', { agent_id: 'a1', session_id: null }, { status: 'working' }, 'needs_confirmation'],
      ['a session that can be resumed', { agent_id: 'a1', session_id: 's1' }, undefined, 'needs_confirmation'],
      ['an agent that never ran', { agent_id: 'a1', session_id: null }, undefined, 'rejected'],
      ['no agent', { agent_id: null, session_id: null }, undefined, 'rejected'],
      ['only a triage session', { agent_id: 'a1', session_id: null }, { status: 'idle', isTriageSession: true }, 'rejected'],
      ['an approval that waits', { agent_id: 'a1', session_id: 's1' }, { status: 'waiting_approval' }, 'rejected'],
    ])('%s', async (_name, task, live, status) => {
      const ctx = withAgent({ id: 't1', ...task }, live)
      await speak(ctx, SAY)
      expect(outcomes(ctx.notify)[0].status).toBe(status)
      expect(sent(ctx)).toEqual([])
    })

    it('is refused when the agent began to wait while the card was open', async () => {
      const live = { status: 'working' }
      const ctx = withAgent({ id: 't1', agent_id: 'a1', session_id: 's1' }, live)
      const turnId = await speak(ctx, SAY)
      live.status = 'waiting_approval'
      await ctx.manager.confirm(turnId)
      expect(sent(ctx)).toEqual([])
      expect(outcomes(ctx.notify)[1]).toMatchObject({ status: 'rejected' })
    })
  })

  describe('a request for Mastermind', () => {
    const SAY = 'Ask Mastermind to check the GCP logs'
    const withMastermind = (live?: { status: string }, asked = false): Ctx => {
      const ctx = makeManager({ ...ON, voice_quick_create: 'true' }, [])
      ctx.db.getAgents.mockReturnValue([{ id: 'a1' }])
      ctx.db.getTranscriptPartsSinceLastUserMessage.mockReturnValue(asked ? [{ partType: 'question' }] : [{ partType: 'text' }])
      ctx.agents.findSessionByTaskId.mockImplementation(() => live && { sessionId: 'm1', session: live })
      ctx.agents.getSessionStatus.mockImplementation(() => live)
      return ctx
    }
    const requests = (ctx: Ctx): VoiceMastermindRequest[] =>
      ctx.notifyRenderer.mock.calls.filter(([channel]) => channel === 'voice:mastermind').map(([, data]) => data)
    const confirmed = async (ctx: Ctx): Promise<{ done: Promise<unknown> }> => {
      const turnId = await speak(ctx, SAY)
      const done = Promise.all([ctx.manager.confirm(turnId), ctx.manager.confirm(turnId)])
      await vi.waitFor(() => expect(requests(ctx)).toHaveLength(1))
      return { done }
    }
    const last = (ctx: Ctx): unknown => outcomes(ctx.notify).filter((o) => !('reason' in o && o.reason === 'stale_turn')).pop()

    it.each([
      ['no session', undefined],
      ['an idle session', { status: 'idle' }],
      ['a busy session', { status: 'working' }],
    ])('%s: waits for the click, then goes once, to the desktop window only', async (_name, live) => {
      const ctx = withMastermind(live)
      const turnId = await speak(ctx, SAY)
      expect(outcomes(ctx.notify)[0]).toMatchObject({ status: 'needs_confirmation', proposal: { intent: { tool: 'ask_mastermind', arguments: { text: 'check the GCP logs' } } } })
      expect(requests(ctx)).toEqual([])
      const done = Promise.all([ctx.manager.confirm(turnId), ctx.manager.confirm(turnId)])
      await vi.waitFor(() => expect(requests(ctx)).toHaveLength(1))
      expect(requests(ctx)[0]).toMatchObject({ text: 'check the GCP logs', expiresAt: expect.any(Number) })
      expect(ctx.notify.mock.calls.some(([channel]) => channel === 'voice:mastermind')).toBe(false)
      // Nothing is claimed before the window answers.
      expect(ctx.speech.spoken.map((s) => s.text)).not.toContain('Sent to Mastermind.')
      const { requestId } = requests(ctx)[0]
      ctx.manager.mastermindResult('someone-else', 'sent')
      ctx.manager.mastermindResult(requestId, 'sent')
      ctx.manager.mastermindResult(requestId, 'failed')
      await done
      expect(last(ctx)).toMatchObject({ status: 'executed', message: 'Sent to Mastermind.' })
      expect(ctx.speech.spoken.filter((s) => s.text === 'Sent to Mastermind.')).toHaveLength(1)
      expect(ctx.speech.expectations.map((e) => e.taskId)).toEqual(['mastermind-session'])
      expect(requests(ctx)).toHaveLength(1)
      expect(ctx.taskMcpCall).not.toHaveBeenCalled()
      for (const start of [ctx.agents.startTask, ctx.agents.sendByTaskId, ctx.agents.respondToPermission]) expect(start).not.toHaveBeenCalled()
      expect(ctx.logs.join('\n')).not.toMatch(/GCP/)
    })

    it.each([
      ['an approval', { status: 'waiting_approval' }, false],
      ['a question, although the session is idle', { status: 'idle' }, true],
    ])('opens Mastermind and sends nothing while it waits for %s', async (_name, live, asked) => {
      const ctx = withMastermind(live, asked)
      await speak(ctx, SAY)
      expect(outcomes(ctx.notify)[0]).toMatchObject({ status: 'rejected', message: 'Mastermind is waiting for your answer. Nothing was sent.' })
      expect(requests(ctx)).toEqual([{ requestId: expect.any(String) }])
      expect(ctx.agents.respondToPermission).not.toHaveBeenCalled()
    })

    it('says so when there is no agent', async () => {
      const ctx = withMastermind()
      ctx.db.getAgents.mockReturnValue([])
      await speak(ctx, SAY)
      expect(outcomes(ctx.notify)[0]).toMatchObject({ status: 'rejected', message: 'Mastermind has no agent yet. Add one in Settings.' })
      expect(requests(ctx)).toEqual([])
    })

    it('is not sent when the card is cancelled', async () => {
      const ctx = withMastermind()
      const turnId = await speak(ctx, SAY)
      ctx.manager.dismiss(turnId)
      await ctx.manager.confirm(turnId)
      expect(requests(ctx)).toEqual([])
    })

    it('does not claim anything when the window goes away or never answers', async () => {
      const gone = withMastermind()
      const first = await confirmed(gone)
      gone.manager.rendererGone()
      await first.done
      expect(gone.speech.expectations).toEqual([])
      expect(JSON.stringify(outcomes(gone.notify))).not.toContain('Sent to Mastermind')

      const silent = withMastermind()
      const turnId = await speak(silent, SAY)
      vi.useFakeTimers()
      try {
        const done = silent.manager.confirm(turnId)
        await vi.advanceTimersByTimeAsync(MASTERMIND_SEND_TIMEOUT_MS + 10_000)
        await done
      } finally {
        vi.useRealTimers()
      }
      expect(last(silent)).toMatchObject({ status: 'rejected', message: 'I am not sure that was sent. Check Mastermind.' })
    })
  })

  it('speaks a malformed-JSON error', async () => {
    const ctx = makeManager(ON, ['{"tool": "list_tasks", '])
    await speak(ctx, 'list')
    expect(ctx.taskMcpCall).not.toHaveBeenCalled()
    expect(ctx.speech.spoken[0].text).toBe('I did not understand that. Nothing was changed.')
  })

  it('says why when the task tools are not wired', async () => {
    const ctx = makeManager(ON, [], {}, false)
    await speak(ctx, 'list my tasks')
    expect(outcomes(ctx.notify)[0]).toMatchObject({ status: 'rejected', reason: 'failed', message: 'Task tools are not available.' })
    expect(ctx.generate).not.toHaveBeenCalled()
  })

  it('logs what happened to the tools, without words or arguments', async () => {
    const ctx = makeManager(
      ON,
      ['<tool_call>\n<function=find_similar_tasks>\n<parameter=title_keywords>\nsecret plan\n</parameter>\n</function>\n</tool_call>'],
      { find_similar_tasks: list([{ id: '1', title: 'The secret plan', status: 'not_started' }]) }
    )
    await speak(ctx, 'Find the secret plan task')
    const lines = ctx.logs.filter((line) => line.startsWith('tool'))
    expect(lines.map((line) => line.replace(/turn=\S+ /, ''))).toEqual([
      'tools offered count=5 request=read',
      'tool called tool=find_similar_tasks',
      'tool result tool=find_similar_tasks result=ok',
    ])
    expect(ctx.logs.join('\n')).not.toMatch(/secret|plan/)
  })

  it('leaves dictation and the normal mode untouched', async () => {
    const off = makeManager({}, ['unused'])
    await speak(off, 'create task buy milk')
    expect(off.generate).not.toHaveBeenCalled()

    const dictation = makeManager(ON, ['unused'])
    await speak(dictation, 'hello world', 'dictation')
    expect(dictation.generate).not.toHaveBeenCalled()
    expect(outcomes(dictation.notify)[0]).toMatchObject({ status: 'dictation' })
  })

  it('is on whenever LFM3 is the active model, with no separate opt-in', async () => {
    const ctx = makeManager({ voice_model_id: LFM3 }, ['Nothing to report.'])
    expect(ctx.manager.isStandaloneMode()).toBe(true)
    expect((await ctx.manager.snapshot()).standalone).toBe(true)
    await speak(ctx, 'anything new?')
    expect(ctx.generate).toHaveBeenCalled()
    expect(outcomes(ctx.notify)[0]).toMatchObject({ status: 'executed', message: 'Nothing to report.' })
    expectNoAgentCalls(ctx)
  })

  it('honours an explicit opt-out with LFM3 selected', async () => {
    const ctx = makeManager({ voice_model_id: LFM3, voice_lfm3_standalone_tools: 'false' }, ['unused'])
    expect(ctx.manager.isStandaloneMode()).toBe(false)
    expect((await ctx.manager.snapshot()).standalone).toBe(false)
  })

  it('stays off with any other model, even when the setting is on', async () => {
    const ctx = makeManager({ voice_model_id: 'sherpa-onnx-streaming-zipformer-en-2023-06-26', voice_lfm3_standalone_tools: 'true' }, ['unused'])
    expect(ctx.manager.isStandaloneMode()).toBe(false)
    expect((await ctx.manager.snapshot()).standalone).toBe(false)
    await speak(ctx, 'create task buy milk')
    expect(ctx.generate).not.toHaveBeenCalled()
  })

  it('stays off when a hand-installed model directory overrides the choice', () => {
    const ctx = makeManager({ voice_model_id: LFM3, voice_custom_model_dir: '/tmp/custom' }, ['unused'])
    expect(ctx.manager.isStandaloneMode()).toBe(false)
  })
})

describe('LFM3 turns in the warm worker', () => {
  function withLfm3Client() {
    const ctx = makeManager(ON, ['Hello there.'])
    const client = {
      start: vi.fn(async () => undefined),
      asr: vi.fn(async () => ({ text: 'hello', ms: 5 })),
      chat: vi.fn(async () => ({ kind: 'answer', text: 'Hello there.', spoken: false, ms: 1, firstAudioMs: null })),
      stop: vi.fn(),
    }
    const internals = ctx.manager as unknown as { lfm3: unknown; lfm3ModelDir: string }
    internals.lfm3 = client
    internals.lfm3ModelDir = '/tmp/model'
    return { ...ctx, client }
  }

  it('a late cancel for the previous turn does not drop the new turn audio', async () => {
    const ctx = withLfm3Client()
    const first = await ctx.manager.startTurn('command', {})
    if ('error' in first) throw new Error(first.error)
    const second = await ctx.manager.startTurn('command', {})
    if ('error' in second) throw new Error(second.error)
    // The renderer's cancel for the first turn arrives after the second began.
    ctx.manager.cancelTurn(first.turnId)
    const frame = Buffer.alloc(3200, 1)
    ctx.manager.pushAudio(second.turnId, frame)
    ctx.manager.endTurn(second.turnId)
    await vi.waitFor(() => expect(ctx.client.asr).toHaveBeenCalledTimes(1))
    expect((ctx.client.asr.mock.calls[0] as unknown as [Buffer])[0].length).toBe(frame.length)
    expect(ctx.worker.startTurn).not.toHaveBeenCalled()
  })
})
