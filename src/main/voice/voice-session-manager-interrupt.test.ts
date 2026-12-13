import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest'
import { EventEmitter } from 'events'
import type { VoiceChatMemory } from './voice-lfm3-conversation'
import { VoiceSessionManager } from './voice-session-manager'
import { formatVoiceLogLine } from './voice-log'
import { VoiceSpeechService } from './voice-speech-service'
import type { VoiceWorkerClient } from './voice-worker-client'
import type { VoiceTtsWorkerClient } from './voice-tts-worker-client'
import type { Lfm3ChatRequest, Lfm3StreamHandlers } from './voice-lfm3-worker-client'
import type { VoiceActionOutcome, VoiceConversationEvent } from '../../shared/voice'
import type { ToolCallResult } from '../mcp-servers/task-management-core'

/**
 * Talking over an LFM3 reply, through the real session manager and the real
 * speech service. Only the model and the MCP dispatcher are stand-ins.
 */

class FakeWorker extends EventEmitter {
  load = vi.fn()
  startTurn = vi.fn()
  pushAudio = vi.fn()
  endTurn = vi.fn()
  cancelTurn = vi.fn()
  unload = vi.fn()
  stop = vi.fn()
  speak = vi.fn()
  append = vi.fn()
  finish = vi.fn()
  cancel = vi.fn()
  setRuntimeModulePath = vi.fn()
  isRunning = true
  isLoaded = true
}

/** One request to the model that the test answers when it wants to. */
interface ChatCall {
  request: Lfm3ChatRequest
  handlers: Lfm3StreamHandlers
  answer: (result: Record<string, unknown>) => void
}

const SECOND = Buffer.alloc(24000 * 2)
const MCP_TASKS: ToolCallResult = { content: [{ type: 'text', text: '[{"id":"1","title":"Login"}]' }] }
const LIST = '<tool_call>\n<function=list_tasks>\n</function>\n</tool_call>'
const UPDATE = '{"type":"tool_call","tool":"update_task","arguments":{"task_id":"t1","status":"completed"}}'
const CREATE = '{"type":"tool_call","tool":"create_task","arguments":{"title":"Buy milk"}}'

function setup(settings: Record<string, string> = {}) {
  const store: Record<string, string> = {
    voice_enabled: 'true',
    voice_model_id: 'lfm3-audio-2b-mlx-4bit',
    voice_tts_engine: 'lfm3',
    ...settings,
  }
  const events: Array<{ channel: string; data: Record<string, unknown> }> = []
  const notify = (channel: string, data: unknown): void => {
    events.push({ channel, data: structuredClone(data) as Record<string, unknown> })
  }
  const db = {
    getSetting: (key: string) => store[key],
    setSetting: (key: string, value: string) => void (store[key] = value),
  }
  const chats: ChatCall[] = []
  const heard: string[] = []
  const client = {
    start: vi.fn(async () => undefined),
    stop: vi.fn(),
    state: 'ready' as string,
    asr: vi.fn(async (_pcm: Buffer) => ({ text: heard.shift() ?? '', ms: 1 })),
    chat: vi.fn(
      (request: Lfm3ChatRequest, handlers: Lfm3StreamHandlers) =>
        new Promise((resolve, reject) => {
          handlers.signal?.addEventListener('abort', () => reject(new Error('Cancelled.')))
          chats.push({ request, handlers, answer: (result) => resolve({ ms: 1, ...result }) })
        })
    ),
    tts: vi.fn(() => new Promise(() => undefined)),
  }
  const worker = new FakeWorker()
  const speech = new VoiceSpeechService({
    db: db as never,
    modelRootDir: '/tmp/voice-tts-test',
    notifyRenderer: notify,
    worker: new FakeWorker() as unknown as VoiceTtsWorkerClient,
    listVoices: async () => [],
  })
  const taskMcpCall = vi.fn(async (_name: string): Promise<ToolCallResult> => MCP_TASKS)
  const logs: string[] = []
  const manager = new VoiceSessionManager({
    log: (event, fields) => void logs.push(formatVoiceLogLine(event, fields)),
    db: db as never,
    agents: {} as never,
    notify,
    modelRootDir: '/tmp/voice-models-test',
    runtimeRootDir: '/tmp/voice-runtime-test-absent',
    worker: worker as unknown as VoiceWorkerClient,
    speech,
    taskMcpCall,
  })
  Object.assign(manager as unknown as Record<string, unknown>, { lfm3: client, lfm3ModelDir: '/tmp/model' })
  speech.setLfm3Client(client as never)
  worker.emit('status', { state: 'ready', modelId: 'lfm3', engine: 'lfm3-audio-mlx' })

  const start = async (interruption?: { playedMs?: number }): Promise<string> => {
    const started = await manager.startTurn('command', {}, interruption)
    if ('error' in started) throw new Error(started.error)
    return started.turnId
  }
  /** Says something and waits until the model is asked for the reply. */
  const say = async (words: string, interruption?: { playedMs?: number }): Promise<string> => {
    const turnId = await start(interruption)
    const before = chats.length
    heard.push(words)
    manager.pushAudio(turnId, Buffer.alloc(3200, 1))
    manager.endTurn(turnId)
    await vi.waitFor(() => expect(chats.length).toBe(before + 1))
    return turnId
  }
  const entries = (): VoiceConversationEvent['entries'] => manager.getConversation().entries
  const outcomes = (): VoiceActionOutcome[] =>
    events.filter((e) => e.channel === 'voice:outcome').map((e) => e.data as unknown as VoiceActionOutcome)
  const count = (channel: string): number => events.filter((e) => e.channel === channel).length
  return { logs, manager, speech, client, chats, heard, events, taskMcpCall, start, say, entries, outcomes, count }
}

/** The conversation has already shown the task, so "it" needs no look-up. */
const showTask = (ctx: ReturnType<typeof setup>): void =>
  (ctx.manager as unknown as { chat: VoiceChatMemory }).chat.addTurn([
    { role: 'user', content: 'Find the docs task' },
    { role: 'tool', content: '[{"id":"t1","title":"Docs"}]' },
    { role: 'assistant', content: 'Docs is not started.' },
  ])

/** 100 ms batches of sound at `level` (RMS, 0..1), over a faint room. */
const batch = (level: number): Buffer => {
  const pcm = Buffer.alloc(3200)
  for (let i = 0; i < pcm.length; i += 2) pcm.writeInt16LE(Math.round((i % 4 ? 1 : -1) * 32767 * level), i)
  return pcm
}
const ROOM = 0.0008
const talk = (manager: VoiceSessionManager, turnId: string, level = 0.2, pauseBatches = 18): void => {
  const say = [...Array(5).fill(ROOM), ...Array(5).fill(level), ...Array(pauseBatches).fill(ROOM)] as number[]
  for (const l of say) manager.pushAudio(turnId, batch(l))
}

const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))
const lastMessages = (chats: ChatCall[]): Array<[string, string]> =>
  chats[chats.length - 1].request.messages.slice(1).map((m) => [m.role, m.content])

const STORY = 'Once upon a time there was a red fox who lived in a deep forest with his friends.'

describe('talking over an LFM3 reply', () => {
  beforeEach(() => void vi.spyOn(console, 'info').mockImplementation(() => undefined))
  afterEach(() => void vi.restoreAllMocks())

  it('stops the generation and the speech, and opens the new turn', async () => {
    const ctx = setup()
    await ctx.say('Tell me a story')
    ctx.chats[0].handlers.onText?.(STORY)
    ctx.chats[0].handlers.onAudio?.({ pcm: SECOND, sampleRate: 24000, index: 0 })

    const turnId = await ctx.start({ playedMs: 900 })

    expect(ctx.chats[0].handlers.signal?.aborted).toBe(true)
    expect(ctx.client.stop).not.toHaveBeenCalled() // the warm process stays
    expect(ctx.events.find((e) => e.channel === 'voice:speech:end')?.data).toMatchObject({ reason: 'cancelled' })
    expect(ctx.manager.getState()).toBe('listening')
    expect((await ctx.manager.snapshot()).turnId).toBe(turnId)
  })

  it('speaks every turn in the chosen voice, also after an interruption', async () => {
    const ctx = setup({ voice_tts_lfm3_voice: 'male' })
    await ctx.say('Tell me a story')
    ctx.chats[0].handlers.onAudio?.({ pcm: SECOND, sampleRate: 24000, index: 0 })
    await ctx.say('Make it about a cat', { playedMs: 900 })
    expect(ctx.chats.map((chat) => chat.request.voice)).toEqual(['male', 'male'])

    // No restart: the next reply already has the new voice.
    await ctx.manager.cancelTurn()
    await ctx.speech.setVoice('lfm3:female')
    await ctx.say('And another one')
    expect(ctx.chats[2].request.voice).toBe('female')
  })

  it('reads a tool result in the voice of the chat', async () => {
    const ctx = setup({ voice_tts_lfm3_voice: 'male' })
    await ctx.say('List my tasks')
    ctx.chats[0].answer({ kind: 'tool_call', text: LIST })
    await vi.waitFor(() => expect(ctx.client.tts).toHaveBeenCalled())
    expect((ctx.client.tts.mock.calls as unknown[][])[0][1]).toBe('male')
  })

  it('remembers only what was heard, and shows the reply as interrupted', async () => {
    const ctx = setup()
    await ctx.say('Tell me a story')
    ctx.chats[0].handlers.onText?.(STORY)
    ctx.chats[0].handlers.onAudio?.({ pcm: SECOND, sampleRate: 24000, index: 0 })
    await ctx.say('Make it about a cat', { playedMs: 900 })

    expect(lastMessages(ctx.chats)).toEqual([
      ['user', 'Tell me a story'],
      ['assistant', 'Once upon a...'],
      ['user', 'Make it about a cat'],
    ])
    expect(ctx.entries()).toMatchObject([
      { role: 'user', text: 'Tell me a story' },
      { role: 'assistant', text: 'Once upon a…', cut: 'interrupted' },
      { role: 'user', text: 'Make it about a cat' },
    ])
  })

  it('corrects a reply that was generated in full but still playing', async () => {
    const ctx = setup()
    await ctx.say('Tell me a story')
    ctx.chats[0].handlers.onText?.(STORY)
    for (let i = 0; i < 5; i++) ctx.chats[0].handlers.onAudio?.({ pcm: SECOND, sampleRate: 24000, index: i })
    ctx.chats[0].answer({ kind: 'answer', text: STORY, spoken: true })
    await vi.waitFor(() => expect(ctx.outcomes()).toHaveLength(1))
    expect(ctx.entries()[1]).toMatchObject({ text: STORY })

    await ctx.say('Who is the fox?', { playedMs: 2500 })
    expect(lastMessages(ctx.chats)[1]).toEqual(['assistant', 'Once upon a time there was a red fox who...'])
    expect(ctx.entries()[1]).toMatchObject({ cut: 'interrupted', text: 'Once upon a time there was a red fox who…' })
  })

  it('leaves a reply alone that was heard to the end', async () => {
    const ctx = setup()
    await ctx.say('Tell me a story')
    ctx.chats[0].handlers.onText?.(STORY)
    ctx.chats[0].handlers.onAudio?.({ pcm: SECOND, sampleRate: 24000, index: 0 })
    ctx.chats[0].answer({ kind: 'answer', text: STORY, spoken: true })
    await vi.waitFor(() => expect(ctx.outcomes()).toHaveLength(1))

    await ctx.say('Thanks', { playedMs: 1000 })
    expect(lastMessages(ctx.chats)[1]).toEqual(['assistant', STORY])
    expect(ctx.entries()[1].cut).toBeUndefined()
  })

  it('gives the new turn every frame from the first, and nothing late can touch it', async () => {
    const ctx = setup()
    const first = await ctx.say('Tell me a story')
    ctx.chats[0].handlers.onAudio?.({ pcm: SECOND, sampleRate: 24000, index: 0 })
    const turnId = await ctx.start({ playedMs: 500 })
    const chunks = ctx.count('voice:speech:chunk')

    ctx.manager.pushAudio(turnId, Buffer.alloc(3200, 1))
    // Everything the old turn can still send.
    ctx.chats[0].handlers.onAudio?.({ pcm: SECOND, sampleRate: 24000, index: 1 })
    ctx.chats[0].answer({ kind: 'answer', text: STORY, spoken: true })
    ctx.manager.cancelTurn(first)
    ctx.manager.endTurn(first)
    ctx.manager.pushAudio(first, Buffer.alloc(3200, 9))
    await settle()
    ctx.manager.pushAudio(turnId, Buffer.alloc(3200, 2))

    expect(ctx.count('voice:speech:chunk')).toBe(chunks)
    expect(ctx.manager.getState()).toBe('listening')
    ctx.manager.endTurn(turnId)
    await vi.waitFor(() => expect(ctx.client.asr).toHaveBeenCalledTimes(2))
    const pcm = ctx.client.asr.mock.calls[1][0]
    expect(pcm.equals(Buffer.concat([Buffer.alloc(3200, 1), Buffer.alloc(3200, 2)]))).toBe(true)
  })

  it('numbers its states, so the renderer can tell an old one from the new turn', async () => {
    const ctx = setup()
    await ctx.say('Tell me a story')
    ctx.chats[0].handlers.onAudio?.({ pcm: SECOND, sampleRate: 24000, index: 0 })
    const started = await ctx.manager.startTurn('command', {}, { playedMs: 500 })
    const states = ctx.events.filter((e) => e.channel === 'voice:state').map((e) => e.data)
    const listening = states[states.length - 1]
    expect(listening).toMatchObject({ state: 'listening', seq: (started as { seq: number }).seq })
    expect(states[states.length - 2]).toMatchObject({ state: 'idle', seq: (listening.seq as number) - 1 })
  })

  it('ignores an interruption that is only its own voice', async () => {
    const ctx = setup()
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    await ctx.say('Tell me a story')
    ctx.chats[0].handlers.onText?.(STORY)
    ctx.chats[0].handlers.onAudio?.({ pcm: SECOND, sampleRate: 24000, index: 0 })

    const turnId = await ctx.start({ playedMs: 900 })
    ctx.heard.push('there was a red fox')
    ctx.manager.pushAudio(turnId, Buffer.alloc(3200, 1))
    ctx.manager.endTurn(turnId)
    await vi.waitFor(() => expect(ctx.outcomes()).toHaveLength(1))
    expect(ctx.outcomes()[0]).toMatchObject({ status: 'rejected', message: 'Nothing was heard.' })
    expect(ctx.client.chat).toHaveBeenCalledTimes(1)
    expect(ctx.entries().filter((e) => e.role === 'user')).toHaveLength(1)
  })
})

describe('interrupting and task tools', () => {
  beforeEach(() => void vi.spyOn(console, 'info').mockImplementation(() => undefined))
  afterEach(() => void vi.restoreAllMocks())

  /** A tool call that the test finishes when it wants to. */
  function slowTool(ctx: ReturnType<typeof setup>): (result: ToolCallResult) => void {
    let finish: (result: ToolCallResult) => void = () => undefined
    ctx.taskMcpCall.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)))
    return (result) => finish(result)
  }

  it('keeps the result of a read that was running, in its own place', async () => {
    const ctx = setup()
    const finish = slowTool(ctx)
    await ctx.say('What are my tasks?')
    ctx.chats[0].answer({ kind: 'tool_call', text: LIST })
    await vi.waitFor(() => expect(ctx.taskMcpCall).toHaveBeenCalledTimes(1))

    await ctx.say('Never mind, hello', {})
    // Not finished yet: the question is known, with no answer.
    expect(lastMessages(ctx.chats)).toEqual([
      ['user', 'What are my tasks?'],
      ['assistant', '...'],
      ['user', 'Never mind, hello'],
    ])
    finish(MCP_TASKS)
    await settle()
    expect(ctx.client.chat).toHaveBeenCalledTimes(2) // the old turn asks nothing more
    expect(ctx.manager.getState()).toBe('transcribing') // and leaves the new one alone

    await ctx.say('So what were they?')
    expect(ctx.taskMcpCall).toHaveBeenCalledTimes(1)
    const roles = ctx.chats[2].request.messages.slice(1).map((m) => m.role)
    expect(roles.slice(0, 4)).toEqual(['user', 'assistant', 'tool', 'assistant'])
    expect(ctx.chats[2].request.messages[3].content).toContain('Login')
  })

  it('runs a change once and reports it, though the user talked on', async () => {
    const ctx = setup({ voice_quick_create: 'true' })
    const finish = slowTool(ctx)
    await ctx.say('Create a task buy milk')
    ctx.chats[0].answer({ kind: 'tool_call', text: CREATE })
    await vi.waitFor(() => expect(ctx.taskMcpCall).toHaveBeenCalledTimes(1))

    await ctx.start({})
    finish({ content: [{ type: 'text', text: '{"id":"9","title":"Buy milk"}' }] })
    await settle()

    expect(ctx.taskMcpCall).toHaveBeenCalledTimes(1)
    expect(ctx.client.tts).not.toHaveBeenCalled() // not spoken over the user
    expect(ctx.manager.getState()).toBe('listening')
    expect(ctx.entries()[1]).toMatchObject({ role: 'assistant', cut: 'interrupted', tools: ['create_task'] })
    expect(ctx.entries()[1].text).toContain('Buy milk')
  })

  it('never confirms a waiting card, whatever is said', async () => {
    const ctx = setup()
    showTask(ctx)
    const asked = await ctx.say('Mark it as done')
    ctx.chats[0].answer({ kind: 'tool_call', text: UPDATE })
    await vi.waitFor(() => expect(ctx.manager.getState()).toBe('awaiting_confirmation'))

    await ctx.say('Yes, confirm, do it', { playedMs: 100 })
    ctx.chats[1].answer({ kind: 'answer', text: 'Please use the card.' })
    await vi.waitFor(() => expect(ctx.outcomes().some((o) => o.status === 'executed')).toBe(true))
    expect(ctx.taskMcpCall).not.toHaveBeenCalled()

    // The card itself still works, once.
    await ctx.manager.confirm(asked)
    await ctx.manager.confirm(asked)
    expect(ctx.taskMcpCall).toHaveBeenCalledTimes(1)
  })

  it('keeps what a confirmed change did when its spoken result is interrupted', async () => {
    const ctx = setup()
    ctx.taskMcpCall.mockResolvedValue({ content: [{ type: 'text', text: '{"title":"Docs"}' }] })
    showTask(ctx)
    const asked = await ctx.say('Mark it as done')
    ctx.chats[0].answer({ kind: 'tool_call', text: UPDATE })
    await vi.waitFor(() => expect(ctx.manager.getState()).toBe('awaiting_confirmation'))
    await ctx.manager.confirm(asked)
    expect(ctx.manager.getState()).toBe('speaking')

    await ctx.say('And now?', { playedMs: 0 })
    expect(ctx.taskMcpCall).toHaveBeenCalledTimes(1)
    expect(lastMessages(ctx.chats).at(-2)).toEqual(['assistant', 'Updated “Docs”. It is now completed.'])
  })

  it('finishes a confirmed change quietly when another turn is open', async () => {
    const ctx = setup()
    showTask(ctx)
    const asked = await ctx.say('Mark it as done')
    ctx.chats[0].answer({ kind: 'tool_call', text: UPDATE })
    await vi.waitFor(() => expect(ctx.manager.getState()).toBe('awaiting_confirmation'))
    const turnId = await ctx.start()
    await ctx.manager.confirm(asked)

    expect(ctx.taskMcpCall).toHaveBeenCalledTimes(1)
    expect(ctx.client.tts).not.toHaveBeenCalled()
    expect(ctx.manager.getState()).toBe('listening')
    expect((await ctx.manager.snapshot()).turnId).toBe(turnId)
  })

  it('runs no tool the model picks after the user stopped it', async () => {
    const ctx = setup()
    await ctx.say('What are my tasks?')
    ctx.manager.cancelTurn()
    ctx.chats[0].answer({ kind: 'tool_call', text: LIST })
    await settle()
    expect(ctx.taskMcpCall).not.toHaveBeenCalled()
  })
})

describe('stopping and reloading', () => {
  beforeEach(() => void vi.spyOn(console, 'info').mockImplementation(() => undefined))
  afterEach(() => void vi.restoreAllMocks())

  it('stops the reply when it is cancelled without a turn', async () => {
    const ctx = setup()
    await ctx.say('Tell me a story')
    ctx.chats[0].handlers.onText?.(STORY)
    ctx.chats[0].handlers.onAudio?.({ pcm: SECOND, sampleRate: 24000, index: 0 })
    ctx.manager.cancelTurn()
    await settle()
    expect(ctx.chats[0].handlers.signal?.aborted).toBe(true)
    expect(ctx.manager.getState()).toBe('idle')
    expect(ctx.entries()[1]).toMatchObject({ role: 'assistant', cut: 'stopped' })
  })

  it('stops listening when the window is reloaded, and the next turn starts', async () => {
    const ctx = setup()
    const before = await ctx.start()
    ctx.manager.rendererGone()
    expect(ctx.manager.getState()).toBe('idle')
    expect((await ctx.manager.snapshot()).turnId).toBeNull()

    const after = await ctx.say('Hello')
    expect(after).not.toBe(before)
    expect(ctx.client.asr).toHaveBeenCalledTimes(1)
  })

  it('stops a reply and drops a card when the window is reloaded', async () => {
    const ctx = setup()
    await ctx.say('Tell me a story')
    ctx.chats[0].handlers.onAudio?.({ pcm: SECOND, sampleRate: 24000, index: 0 })
    ctx.manager.rendererGone()
    expect(ctx.chats[0].handlers.signal?.aborted).toBe(true)
    expect(ctx.manager.getState()).toBe('idle')

    showTask(ctx)
    const asked = await ctx.say('Mark it as done')
    ctx.chats[1].answer({ kind: 'tool_call', text: UPDATE })
    await vi.waitFor(() => expect(ctx.manager.getState()).toBe('awaiting_confirmation'))
    ctx.manager.rendererGone()
    await ctx.manager.confirm(asked)
    expect(ctx.taskMcpCall).not.toHaveBeenCalled()
    expect(ctx.manager.getState()).toBe('idle')
  })
})

describe('ending a turn by talking', () => {
  beforeEach(() => void vi.spyOn(console, 'info').mockImplementation(() => undefined))
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it.each(['true', 'false'])('sends after a pause with "Keep talking" = %s', async (keepTalking) => {
    const ctx = setup({ voice_conversation: keepTalking })
    const turnId = await ctx.start()
    talk(ctx.manager, turnId, 0.2, 14)
    expect(ctx.client.asr).not.toHaveBeenCalled()
    for (let i = 0; i < 4; i++) ctx.manager.pushAudio(turnId, batch(ROOM))
    await vi.waitFor(() => expect(ctx.client.asr).toHaveBeenCalledTimes(1))
    expect(ctx.logs.find((l) => l.startsWith('turn end'))).toContain('reason=pause')
  })

  it('sends a quiet voice, and at once when the user clicks', async () => {
    const ctx = setup({ voice_conversation: 'false' })
    talk(ctx.manager, await ctx.start(), 0.008)
    await vi.waitFor(() => expect(ctx.client.asr).toHaveBeenCalledTimes(1))

    const clicked = setup({ voice_conversation: 'false' })
    const turnId = await clicked.start()
    talk(clicked.manager, turnId, 0.2, 2)
    clicked.manager.endTurn(turnId)
    await vi.waitFor(() => expect(clicked.client.asr).toHaveBeenCalledTimes(1))
  })

  it('ends a dictation into a message box only when asked', async () => {
    const ctx = setup({ voice_conversation: 'false' })
    const started = await ctx.manager.startTurn('dictation', {})
    if ('error' in started) throw new Error(started.error)
    talk(ctx.manager, started.turnId, 0.2, 40)
    expect(ctx.client.asr).not.toHaveBeenCalled()
  })

  it('works on the second turn: after a reply, after an interruption, after a reload', async () => {
    const ctx = setup({ voice_conversation: 'false' })
    talk(ctx.manager, await ctx.start())
    await vi.waitFor(() => expect(ctx.client.asr).toHaveBeenCalledTimes(1))
    const asked = async (n: number): Promise<void> => {
      await vi.waitFor(() => expect(ctx.client.asr).toHaveBeenCalledTimes(n))
      await settle()
    }
    ctx.heard.push('And of Spain?')
    const second = await ctx.start()
    // Late audio of the first turn counts for nothing.
    for (let i = 0; i < 30; i++) ctx.manager.pushAudio('old-turn', batch(0.3))
    talk(ctx.manager, second)
    await asked(2)
    await vi.waitFor(() => expect(ctx.chats).toHaveLength(1))
    ctx.chats[0].handlers.onAudio?.({ pcm: SECOND, sampleRate: 24000, index: 0 })

    const third = await ctx.start({ playedMs: 400 })
    talk(ctx.manager, third)
    await asked(3)

    const lost = await ctx.start()
    talk(ctx.manager, lost, 0.2, 2)
    ctx.manager.rendererGone()
    for (let i = 0; i < 30; i++) ctx.manager.pushAudio(lost, batch(ROOM))
    expect(ctx.client.asr).toHaveBeenCalledTimes(3)
    talk(ctx.manager, await ctx.start())
    await asked(4)
  })

  it('waits for late audio instead of giving up on the clock', async () => {
    vi.useFakeTimers()
    const ctx = setup()
    const turnId = await ctx.start()
    // A busy window: a second of audio every four seconds.
    for (let i = 0; i < 5; i++) {
      for (let j = 0; j < 5; j++) ctx.manager.pushAudio(turnId, batch(ROOM))
      await vi.advanceTimersByTimeAsync(4000)
    }
    expect(ctx.outcomes()).toHaveLength(0)
    talk(ctx.manager, turnId)
    await vi.waitFor(() => expect(ctx.client.asr).toHaveBeenCalledTimes(1))
  })

  it.each([
    ['only zeros', 0, 'no_sound'],
    ['a room where nobody speaks', ROOM, 'no_speech'],
  ])('ends on %s, and says why', async (_name, level, reason) => {
    const ctx = setup({ voice_conversation: 'false' })
    const turnId = await ctx.start()
    for (let i = 0; i < 101; i++) ctx.manager.pushAudio(turnId, batch(level))
    expect(ctx.outcomes()).toEqual([{ status: 'cancelled', turnId, reason }])
    expect(ctx.manager.getState()).toBe('idle')
  })

  it('lets the model decide about clear sound that was not recognised as speech', async () => {
    const ctx = setup()
    const turnId = await ctx.start()
    for (let i = 0; i < 101; i++) ctx.manager.pushAudio(turnId, batch(i === 50 ? 0.1 : ROOM))
    await vi.waitFor(() => expect(ctx.client.asr).toHaveBeenCalledTimes(1))
    expect(ctx.logs.join('\n')).toContain('reason=unsure')
  })

  it('ends when no frame ever arrives, and submits when they stop after speech', async () => {
    vi.useFakeTimers()
    const ctx = setup({ voice_conversation: 'false' })
    const turnId = await ctx.start()
    // The first microphone of a run can take long to open. That is not silence.
    await vi.advanceTimersByTimeAsync(15_000)
    expect(ctx.outcomes()).toEqual([])
    ctx.manager.noteCapture({ event: 'open' })
    await vi.advanceTimersByTimeAsync(11_000)
    expect(ctx.outcomes()).toEqual([{ status: 'cancelled', turnId, reason: 'no_sound' }])

    talk(ctx.manager, await ctx.start(), 0.2, 2)
    await vi.advanceTimersByTimeAsync(11_000)
    expect(ctx.client.asr).toHaveBeenCalledTimes(1)
  })

  it('refuses a turn when the system blocks the microphone', async () => {
    const ctx = setup()
    vi.spyOn(ctx.manager, 'getMicrophonePermission').mockReturnValue('denied')
    expect(await ctx.manager.startTurn('command', {})).toEqual({ error: expect.stringContaining('Microphone blocked') })
  })

  it('says that the model is loading, and stops saying so', async () => {
    const ctx = setup()
    ctx.client.state = 'starting'
    let loaded: () => void = () => undefined
    ctx.client.start.mockImplementation(() => new Promise<undefined>((resolve) => (loaded = () => resolve(undefined))))
    const states = (): unknown[] =>
      ctx.events.filter((e) => e.channel === 'voice:state' && e.data.state === 'transcribing').map((e) => e.data.detail)
    talk(ctx.manager, await ctx.start())
    expect(states()).toEqual(['loading'])
    expect(ctx.client.asr).not.toHaveBeenCalled()
    loaded()
    await vi.waitFor(() => expect(ctx.client.asr).toHaveBeenCalledTimes(1))
    expect(states()[1]).toBeUndefined()
  })

  it('logs levels, timings and the device, and never the words', async () => {
    const ctx = setup()
    ctx.heard.push('my secret words')
    const turnId = await ctx.start()
    ctx.manager.noteCapture({ event: 'open', device: 'USB Mic', detail: 'context running' })
    talk(ctx.manager, turnId)
    await vi.waitFor(() => expect(ctx.chats).toHaveLength(1))
    const text = ctx.logs.join('\n')
    for (const part of ['turn start', `turn=${turnId}`, 'mode=command', 'device="USB Mic"', 'speech start', 'peakDb=-14', 'submit', 'recognised', 'chars=15']) {
      expect(text).toContain(part)
    }
    expect(text).not.toContain('secret')
  })
})
