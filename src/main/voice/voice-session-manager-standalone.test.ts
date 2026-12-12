import { describe, it, expect, vi } from 'vitest'
import { EventEmitter } from 'events'
import { VoiceSessionManager, lfm3FrameIsSpeech } from './voice-session-manager'
import type { VoiceWorkerClient } from './voice-worker-client'
import type { VoiceSpeechService } from './voice-speech-service'
import type { VoiceActionOutcome } from '../../shared/voice'
import type { ToolCallResult } from '../mcp-servers/task-management-core'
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
  const worker = new FakeWorker()
  const speech = new FakeSpeech()
  const db = {
    getTasks: vi.fn(() => []),
    getTask: vi.fn(() => undefined),
    createTask: vi.fn(() => undefined),
    updateTask: vi.fn(() => undefined),
    getAgents: vi.fn(() => []),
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
  const manager = new VoiceSessionManager({
    db: db as never,
    agents: agents as never,
    notify,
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
  return { manager, worker, speech, notify, db, agents, generate, taskMcpCall }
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
      ['<tool_call>\n<function=list_tasks>\n<parameter=status>\nready_for_review\n</parameter>\n</function>\n</tool_call>', 'Two tasks are ready for review.'],
      { list_tasks: list([{ id: '1', title: 'A' }, { id: '2', title: 'B' }]) }
    )
    await speak(ctx, 'What is ready for review?')

    expect(ctx.taskMcpCall).toHaveBeenCalledWith('list_tasks', { status: 'ready_for_review', limit: 10 })
    expect(outcomes(ctx.notify)[0]).toMatchObject({ status: 'executed', intent: 'lfm3_tool', message: 'Two tasks are ready for review.' })
    expect(ctx.speech.spoken[0]).toMatchObject({ text: 'Two tasks are ready for review.', source: 'voice_chat' })
    expect(ctx.generate.mock.calls[0][0].messages[1]).toEqual({ role: 'user', content: 'What is ready for review?' })
    expectNoAgentCalls(ctx)
  })

  it('refuses a model request to start an agent, speaks the refusal, and calls nothing', async () => {
    const ctx = makeManager(ON, ['<tool_call>\n<function=start_task>\n<parameter=task_id>\nx\n</parameter>\n</function>\n</tool_call>'])
    await speak(ctx, 'Start the agent on the login task')

    expect(ctx.taskMcpCall).not.toHaveBeenCalled()
    expect(outcomes(ctx.notify)[0]).toMatchObject({ status: 'rejected' })
    expect(ctx.speech.spoken[0].text).toBe('I cannot start or message a coding agent.')
    expectNoAgentCalls(ctx)
  })

  it('does not fall back to the agent-backed command parser', async () => {
    // "reply to the agent" is a deterministic command in the normal mode; in
    // standalone mode it must go to the model only.
    const ctx = makeManager(ON, ['I cannot message agents in this mode.'])
    await speak(ctx, 'tell the agent to hurry up')
    expect(outcomes(ctx.notify)[0]).toMatchObject({ status: 'executed', message: 'I cannot message agents in this mode.' })
    expectNoAgentCalls(ctx)
  })

  it('keeps the confirmation card for a mutating call, then runs it once confirmed', async () => {
    const ctx = makeManager(
      ON,
      ['{"type":"tool_call","tool":"update_task","arguments":{"task_id":"t1","status":"completed"}}'],
      { update_task: { content: [{ type: 'text', text: '{"title":"Docs"}' }] } }
    )
    const turnId = await speak(ctx, 'Mark t1 as done')
    expect(ctx.manager.getState()).toBe('awaiting_confirmation')
    expect(outcomes(ctx.notify)[0]).toMatchObject({ status: 'needs_confirmation', reason: 'policy' })
    expect(ctx.taskMcpCall).not.toHaveBeenCalled()

    await ctx.manager.confirm(turnId)
    expect(ctx.taskMcpCall).toHaveBeenCalledWith('update_task', { task_id: 't1', status: 'completed' })
    expect(outcomes(ctx.notify)[1]).toMatchObject({ status: 'executed', message: 'Updated “Docs”. It is now completed.' })
    expectNoAgentCalls(ctx)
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
    expect(outcomes(ctx.notify)[0]).toMatchObject({ status: 'rejected', reason: 'failed' })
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

describe('LFM3 turn VAD', () => {
  it('hears speech that follows exact digital silence', () => {
    const turn = { noiseFloor: 0 }
    for (let i = 0; i < 20; i++) expect(lfm3FrameIsSpeech(turn, 0)).toBe(false)
    expect(lfm3FrameIsSpeech(turn, 0.17)).toBe(true)
    expect(lfm3FrameIsSpeech(turn, 0.15)).toBe(true)
  })

  it('does not take steady background noise for speech', () => {
    const turn = { noiseFloor: 0 }
    let heard = 0
    for (let i = 0; i < 200; i++) if (lfm3FrameIsSpeech(turn, 0.02)) heard++
    // The floor rises to the noise within a short while.
    expect(heard).toBeLessThan(60)
    expect(lfm3FrameIsSpeech(turn, 0.02)).toBe(false)
    expect(lfm3FrameIsSpeech(turn, 0.2)).toBe(true)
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
