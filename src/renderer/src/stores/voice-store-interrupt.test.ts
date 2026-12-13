import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest'
import type { VoiceCaptureHandlers } from '@/lib/voice-capture'

/**
 * Listening while LFM3 speaks: who owns the microphone, what an interruption
 * does, and when the microphone closes.
 */

const mic = vi.hoisted(() => ({
  handlers: null as VoiceCaptureHandlers | null,
  open: false,
}))
vi.mock('@/lib/voice-capture', () => ({
  voiceCapture: {
    get isCapturing() {
      return mic.open
    },
    start: vi.fn(async (handlers: VoiceCaptureHandlers) => {
      mic.handlers = handlers
      mic.open = true
      return true
    }),
    stop: vi.fn(() => {
      mic.open = false
    }),
    flush: vi.fn(),
    release: vi.fn(async () => undefined),
  },
}))

const speaker = vi.hoisted(() => ({
  id: null as string | null,
  playedMs: 0,
  output: null as ((ms: number, rate: number) => Float32Array) | null,
  onDrained: undefined as (() => void) | undefined,
}))
vi.mock('@/lib/voice-playback', () => ({
  voicePlayback: {
    get isPlaying() {
      return speaker.id !== null
    },
    get currentSpeechId() {
      return speaker.id
    },
    get playedMs() {
      return speaker.playedMs
    },
    hasQueuedAudio: true,
    recentOutput: (ms: number, rate: number) =>
      speaker.output?.(ms, rate) ?? new Float32Array((ms * rate) / 1000),
    start: vi.fn((id: string, handlers: { onDrained?: () => void }) => {
      speaker.id = id
      speaker.onDrained = handlers.onDrained
    }),
    play: vi.fn(),
    stop: vi.fn(() => {
      speaker.id = null
    }),
  },
}))

const on: Record<string, (event: never) => void> = {}
const listen =
  (name: string) =>
  (cb: (event: never) => void): (() => void) => {
    on[name] = cb
    return () => undefined
  }
const tts = {
  getSnapshot: vi.fn(),
  stop: vi.fn(async () => undefined),
  onSpeechStart: listen('speechStart'),
  onSpeechChunk: listen('speechChunk'),
  onSpeechEnd: listen('speechEnd'),
  onStatus: listen('ttsStatus'),
  onModelProgress: listen('ttsProgress'),
}
const noteCapture = vi.fn(async (_report: { event: string }) => undefined)
Object.assign(window.electronAPI.voice, { tts, noteCapture })

const { useVoiceStore } = await import('./voice-store')
const { voiceCapture } = await import('@/lib/voice-capture')
const { voicePlayback } = await import('@/lib/voice-playback')
const bridge = vi.mocked(window.electronAPI.voice)
const onState = bridge.onState.mock.calls[0][0]
const onFinal = bridge.onFinal.mock.calls[0][0]
const onOutcome = bridge.onOutcome.mock.calls[0][0]

const RATE = 16000
/** 100 ms of a voiced sound, different in every batch. */
function speech(index: number, level = 0.2): Uint8Array {
  const samples = new Int16Array(RATE / 10)
  for (let i = 0; i < samples.length; i++) {
    const t = (index * samples.length + i) / RATE
    const phase = 2 * Math.PI * 130 * t + 3 * Math.sin(2 * Math.PI * 1.3 * t)
    samples[i] = 32767 * level * (Math.sin(phase) + 0.5 * Math.sin(2 * phase + 1))
  }
  return new Uint8Array(samples.buffer)
}
const silence = new Uint8Array(3200)
const flush = async (): Promise<void> => {
  for (let i = 0; i < 10; i++) await Promise.resolve()
}

const store = useVoiceStore
let turns = 0
/** Every passage has its own ID, as in the app. */
let passages = 0

async function reply(id = `s${++passages}`): Promise<void> {
  on.speechStart({ speechId: id, source: 'voice_chat', text: '', sampleRate: 24000, truncated: false } as never)
  onState({ state: 'speaking', seq: 100 + turns * 10 + 5 })
  await flush()
}

/** One spoken question, up to the moment LFM3 starts to answer it. */
async function askAndReply(): Promise<string> {
  await store.getState().startTurn('command')
  const turnId = store.getState().turnId!
  onState({ state: 'listening', seq: 100 + turns * 10 })
  onState({ state: 'transcribing', seq: 100 + turns * 10 + 1 })
  onFinal({ turnId, text: 'tell me a story' })
  await reply()
  return turnId
}

/** The reply has been generated and then heard to its end. */
function replyEnds(turnId: string): void {
  onState({ state: 'idle', seq: 100 + turns * 10 + 6 })
  on.speechEnd({ speechId: speaker.id, reason: 'complete' } as never)
  onOutcome({ status: 'executed', turnId, intent: 'lfm3_tool', message: 'A story.' })
  speaker.onDrained?.()
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.clearAllMocks()
  vi.spyOn(console, 'info').mockImplementation(() => undefined)
  turns = 0
  mic.open = false
  mic.handlers = null
  Object.assign(speaker, { id: null, playedMs: 1234, output: null })
  bridge.startTurn.mockImplementation(async () => {
    turns += 1
    return { turnId: `turn-${turns}`, seq: 100 + turns * 10 }
  })
  store.setState({
    available: true,
    enabled: true,
    standalone: true,
    conversation: true,
    state: 'idle',
    turnId: null,
    replyMic: false,
    speaking: false,
    chatSession: false,
    confirmation: null,
    result: null,
  })
})
afterEach(async () => {
  await store.getState().cancel()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('interrupting an LFM3 reply', () => {
  it('keeps the microphone open through the reply, and says so', async () => {
    await askAndReply()
    expect(voiceCapture.stop).not.toHaveBeenCalled()
    expect(store.getState()).toMatchObject({ replyMic: true, speaking: true, turnId: null })
  })

  it('stops the playback at once and sends the first words to the new turn, in order', async () => {
    await askAndReply()
    let accept: (value: { turnId: string; seq: number }) => void = () => undefined
    bridge.startTurn.mockImplementationOnce(() => new Promise((resolve) => (accept = resolve)))

    const batches = Array.from({ length: 8 }, (_, i) => speech(i))
    let said = 0
    mic.handlers!.onAudio(silence)
    while (speaker.id && said < batches.length) mic.handlers!.onAudio(batches[said++])
    expect(said).toBeLessThanOrEqual(3)
    // Silent in the same tick, before main has answered.
    expect(voicePlayback.stop).toHaveBeenCalled()
    expect(store.getState().speaking).toBe(false)
    expect(bridge.startTurn).toHaveBeenLastCalledWith('command', {}, { playedMs: 1234 })
    expect(bridge.pushAudio).not.toHaveBeenCalled()

    // The user talks on while main opens the turn.
    while (said < 6) mic.handlers!.onAudio(batches[said++])
    accept({ turnId: 'turn-2', seq: 200 })
    await flush()
    mic.handlers!.onAudio(batches[6])

    const sent = bridge.pushAudio.mock.calls.filter(([id]) => id === 'turn-2').map(([, chunk]) => Buffer.from(chunk))
    expect(Buffer.concat(sent)).toEqual(Buffer.concat([silence, ...batches.slice(0, 7)]))
    expect(voiceCapture.stop).not.toHaveBeenCalled()
    expect(store.getState()).toMatchObject({ turnId: 'turn-2', replyMic: false })
  })

  it('is not disturbed by anything that arrives late from the old turn', async () => {
    const old = await askAndReply()
    const passage = speaker.id
    for (let i = 0; i < 4; i++) mic.handlers!.onAudio(speech(i))
    await flush()
    expect(store.getState().turnId).toBe('turn-2')
    vi.mocked(voicePlayback.start).mockClear()

    onState({ state: 'idle', seq: 119 })
    onFinal({ turnId: old, text: 'tell me a story' })
    onOutcome({ status: 'executed', turnId: old, intent: 'lfm3_tool', message: 'A story.' })
    onOutcome({ status: 'cancelled', turnId: old })
    on.speechStart({ speechId: passage, source: 'voice_chat', text: '', sampleRate: 24000 } as never)
    on.speechChunk({ speechId: passage, index: 9, pcm: new Uint8Array(100), sampleRate: 24000 } as never)
    on.speechEnd({ speechId: passage, reason: 'cancelled' } as never)
    vi.advanceTimersByTime(2000)

    expect(store.getState()).toMatchObject({ turnId: 'turn-2', speaking: false, chatSession: true })
    expect(mic.open).toBe(true)
    expect(voicePlayback.start).not.toHaveBeenCalled()
    expect(voicePlayback.play).not.toHaveBeenCalled()
    // A current idle still closes it.
    onState({ state: 'idle', seq: 121 })
    expect(store.getState().turnId).toBeNull()
  })

  it('does not take its own voice, a click or silence for the user', async () => {
    await askAndReply()
    let now = 0
    // The loudspeaker plays the same sound the microphone then picks up.
    const played = new Int16Array(22 * 1600)
    for (let i = 0; i < 22; i++) played.set(new Int16Array(speech(i).buffer), i * 1600)
    speaker.output = (ms, rate) =>
      new Float32Array((ms * rate) / 1000).map(
        (_, i) => (played[Math.round((now - ms / 1000 + i / rate + 0.12) * RATE)] ?? 0) / 32768
      )
    for (let i = 0; i < 20; i++) {
      now = (i + 1) / 10
      mic.handlers!.onAudio(speech(i, 0.15))
    }
    speaker.output = null
    const click = new Uint8Array(3200)
    new DataView(click.buffer).setInt16(1600, 30000, true)
    for (let i = 0; i < 10; i++) mic.handlers!.onAudio(i % 3 ? silence : click)

    expect(bridge.startTurn).toHaveBeenCalledTimes(1)
    expect(store.getState().speaking).toBe(true)
  })

  it('ignores speech while LFM3 is still thinking', async () => {
    await store.getState().startTurn('command')
    onState({ state: 'transcribing', seq: 111 })
    onFinal({ turnId: 'turn-1', text: 'create a task' })
    for (let i = 0; i < 8; i++) mic.handlers!.onAudio(speech(i))
    expect(bridge.startTurn).toHaveBeenCalledTimes(1)
    expect(bridge.cancelTurn).not.toHaveBeenCalled()
  })

  it('never touches a waiting card', async () => {
    const confirmation = { turnId: 'turn-0', proposal: {} as never, reason: 'policy' as const }
    await askAndReply()
    store.setState({ confirmation })
    for (let i = 0; i < 4; i++) mic.handlers!.onAudio(speech(i))
    await flush()
    expect(store.getState().confirmation).toBe(confirmation)
    expect(bridge.confirm).not.toHaveBeenCalled()
  })
})

describe('when the microphone closes', () => {
  it('"Keep talking" off: closes when the reply has been heard', async () => {
    store.setState({ conversation: false })
    const turnId = await askAndReply()
    onState({ state: 'idle', seq: 116 }) // generated, still playing
    vi.advanceTimersByTime(5000)
    expect(mic.open).toBe(true)
    replyEnds(turnId)
    vi.advanceTimersByTime(400)
    await flush()
    expect(mic.open).toBe(false)
    expect(store.getState().replyMic).toBe(false)
    expect(bridge.startTurn).toHaveBeenCalledTimes(1)
  })

  it('"Keep talking" on: the same open microphone serves the next turn', async () => {
    const turnId = await askAndReply()
    replyEnds(turnId)
    vi.advanceTimersByTime(400)
    await flush()
    expect(bridge.startTurn).toHaveBeenCalledTimes(2)
    expect(bridge.startTurn.mock.calls[1]).toEqual(['command', {}])
    expect(store.getState().turnId).toBe('turn-2')
    expect(voiceCapture.stop).not.toHaveBeenCalled()
  })

  it('opens for the spoken result of a confirmed card, and closes after it', async () => {
    store.setState({ conversation: false, state: 'executing' })
    await reply()
    expect(mic.open).toBe(true)
    replyEnds('turn-0')
    vi.advanceTimersByTime(400)
    expect(mic.open).toBe(false)
  })

  it('stays closed for speech that is not an LFM3 reply, and for other models', async () => {
    on.speechStart({ speechId: 'm', source: 'manual', text: '', sampleRate: 24000 } as never)
    await flush()
    expect(voiceCapture.start).not.toHaveBeenCalled()

    store.setState({ standalone: false })
    await store.getState().startTurn('command')
    onFinal({ turnId: 'turn-1', text: 'create task' })
    expect(mic.open).toBe(false)
    await store.getState().startTurn('dictation')
    await store.getState().endTurn()
    expect(mic.open).toBe(false)
  })

  it('stops everything on Escape, the microphone button or Close', async () => {
    await askAndReply()
    await store.getState().cancel()
    expect(mic.open).toBe(false)
    expect(voicePlayback.stop).toHaveBeenCalled()
    expect(bridge.cancelTurn).toHaveBeenCalledWith(undefined)
    expect(store.getState()).toMatchObject({ replyMic: false, speaking: false, chatSession: false })
    vi.advanceTimersByTime(2000)
    await flush()
    expect(bridge.startTurn).toHaveBeenCalledTimes(1)
  })

  it('the shortcut stops a reply instead of starting another turn', async () => {
    await askAndReply()
    await store.getState().toggleTurn('command')
    expect(mic.open).toBe(false)
    expect(bridge.startTurn).toHaveBeenCalledTimes(1)
  })

  it('drops a turn that was stopped while main was opening it', async () => {
    await askAndReply()
    let accept: (value: { turnId: string; seq: number }) => void = () => undefined
    bridge.startTurn.mockImplementationOnce(() => new Promise((resolve) => (accept = resolve)))
    for (let i = 0; i < 3; i++) mic.handlers!.onAudio(speech(i))
    await store.getState().cancel()
    accept({ turnId: 'turn-2', seq: 200 })
    await flush()
    expect(bridge.cancelTurn).toHaveBeenLastCalledWith('turn-2')
    expect(store.getState().turnId).toBeNull()
    expect(mic.open).toBe(false)
  })
})

describe('a turn that ends without words', () => {
  const result = (): string | undefined => store.getState().result?.message
  beforeEach(() => store.setState({ result: null }))

  it('says that there is no sound, and that nothing was heard', async () => {
    await store.getState().startTurn('command')
    onOutcome({ status: 'cancelled', turnId: store.getState().turnId!, reason: 'no_sound' })
    expect(result()).toBe('No sound from the microphone.')
    expect(store.getState()).toMatchObject({ turnId: null, chatSession: false })

    await store.getState().startTurn('command')
    expect(result()).toBeUndefined()
    onOutcome({ status: 'cancelled', turnId: store.getState().turnId!, reason: 'no_speech' })
    expect(result()).toBe('Nothing was heard.')

    await store.getState().startTurn('command')
    onOutcome({ status: 'cancelled', turnId: store.getState().turnId! })
    expect(result()).toBeUndefined()
  })

  it('follows the microphone and the model while it waits', async () => {
    await store.getState().startTurn('command')
    mic.handlers?.onSilent?.(true)
    expect(store.getState().micSilent).toBe(true)
    mic.handlers?.onSilent?.(false)
    expect(store.getState().micSilent).toBe(false)
    onState({ state: 'transcribing', detail: 'loading' })
    expect(store.getState().modelLoading).toBe(true)
    onState({ state: 'transcribing' })
    expect(store.getState().modelLoading).toBe(false)
  })

  it('"Keep talking" stops after two turns without words, so noise cannot hold the microphone', async () => {
    vi.useFakeTimers()
    store.setState({ conversation: true })
    bridge.startTurn.mockClear()
    const empty = async (): Promise<void> => {
      const turnId = store.getState().turnId!
      onState({ state: 'transcribing' })
      onFinal({ turnId, text: '' })
      onState({ state: 'idle' })
      onOutcome({ status: 'rejected', turnId, reason: 'unrecognized', message: 'Nothing was heard.' })
      await vi.advanceTimersByTimeAsync(1000)
    }
    await store.getState().startTurn('command')
    onState({ state: 'listening' })
    await empty()
    expect(bridge.startTurn).toHaveBeenCalledTimes(2)
    onState({ state: 'listening' })
    await empty()
    expect(bridge.startTurn).toHaveBeenCalledTimes(2)
    expect(store.getState()).toMatchObject({ turnId: null, chatSession: false })
    vi.useRealTimers()
  })
})

describe("an agent's answer while LFM3 listens", () => {
  const answerStarts = async (): Promise<void> => {
    await store.getState().startTurn('command')
    onState({ state: 'listening', seq: 100 + turns * 10 })
    bridge.pushAudio.mockClear()
    on.speechStart({ speechId: `s${++passages}`, source: 'agent_answer', taskId: 'mastermind-session', text: '', sampleRate: 24000, truncated: false } as never)
    await flush()
    vi.mocked(voicePlayback.stop).mockClear()
  }

  it('is not taken for the user: its echo never reaches the recogniser', async () => {
    await answerStarts()
    // The loudspeaker plays exactly what the microphone hears.
    let index = 0
    speaker.output = (ms, rate) => {
      const out = new Float32Array((ms * rate) / 1000)
      for (let i = 0; i < out.length; i++) {
        const t = ((index + 1) * 1600 - out.length + i) / RATE
        const phase = 2 * Math.PI * 130 * t + 3 * Math.sin(2 * Math.PI * 1.3 * t)
        out[i] = 0.4 * (Math.sin(phase) + 0.5 * Math.sin(2 * phase + 1))
      }
      return out
    }
    for (; index < 30; index++) {
      mic.handlers!.onAudio(speech(index, 0.1))
      vi.advanceTimersByTime(100)
    }
    expect(bridge.pushAudio).not.toHaveBeenCalled()
    expect(voicePlayback.stop).not.toHaveBeenCalled()
    expect(store.getState().speaking).toBe(true)
    // Main is told that the silence is on purpose.
    expect(noteCapture.mock.calls.filter(([report]) => report.event === 'held').length).toBeGreaterThan(0)
  })

  it('stops when the user talks over it, and the words go to the open turn', async () => {
    await answerStarts()
    for (let i = 0; i < 8; i++) mic.handlers!.onAudio(speech(i))
    expect(voicePlayback.stop).toHaveBeenCalled()
    expect(bridge.startTurn).toHaveBeenCalledTimes(1)
    expect(bridge.pushAudio.mock.calls.length).toBeGreaterThan(5)
  })
})
