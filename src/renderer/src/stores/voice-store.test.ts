import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

vi.mock('@/lib/voice-capture', () => ({
  voiceCapture: {
    isCapturing: false,
    start: vi.fn(async () => true),
    stop: vi.fn(),
    flush: vi.fn(),
  },
}))

const { useVoiceStore, selectVoiceReady, selectVoiceSetupComplete, selectVoiceMicAvailability, selectLfm3Problem } =
  await import('./voice-store')
const { voiceCapture } = await import('@/lib/voice-capture')

// The store subscribes once when the module loads. Capture those callbacks now,
// before any test clears the mock call history.
const voiceBridge = window.electronAPI.voice
const onPartial = vi.mocked(voiceBridge.onPartial).mock.calls[0][0]
const onOutcome = vi.mocked(voiceBridge.onOutcome).mock.calls[0][0]
const onFinal = vi.mocked(voiceBridge.onFinal).mock.calls[0][0]
const onState = vi.mocked(voiceBridge.onState).mock.calls[0][0]
const onStatus = vi.mocked(voiceBridge.onStatus).mock.calls[0][0]

function reset(): void {
  useVoiceStore.setState({
    available: true,
    enabled: true,
    state: 'idle',
    turnId: null,
    partial: '',
    final: '',
    level: 0,
    confirmation: null,
    result: null,
  })
}

/**
 * The reported failure: the words were recognised and sent, and 20x carried on
 * reading. If words reach the recogniser then the gate was not holding, and a
 * gate that is not holding never fires barge-in — so nothing stopped the
 * playback. This is the net under that.
 */
describe('voice store — words heard while reading', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    reset()
  })
  afterEach(() => {
    vi.restoreAllMocks()
  })

  async function readingWithTurnOpen() {
    await useVoiceStore.getState().startTurn('conversation')
    const { voicePlayback } = await import('@/lib/voice-playback')
    vi.spyOn(voicePlayback, 'isPlaying', 'get').mockReturnValue(true)
    // Opening the turn stops any playback of its own, which is not what is
    // being measured here.
    return vi.spyOn(voicePlayback, 'stop')
  }

  it('stops reading as soon as any word is recognised', async () => {
    const stop = await readingWithTurnOpen()

    onPartial({ turnId: 'turn-1', text: 'stop' })

    expect(stop).toHaveBeenCalled()
  })

  it('leaves the reading alone when nothing was heard', async () => {
    const stop = await readingWithTurnOpen()

    onPartial({ turnId: 'turn-1', text: '   ' })

    expect(stop).not.toHaveBeenCalled()
  })
})

describe('voice store — turns', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    reset()
  })

  it('does not open the microphone while voice is switched off', async () => {
    useVoiceStore.setState({ enabled: false })
    await useVoiceStore.getState().startTurn('command')
    expect(window.electronAPI.voice.startTurn).not.toHaveBeenCalled()
    expect(voiceCapture.start).not.toHaveBeenCalled()
  })

  it('opens the microphone only after main accepts the turn', async () => {
    await useVoiceStore.getState().startTurn('dictation')
    expect(window.electronAPI.voice.startTurn).toHaveBeenCalledWith('dictation', {})
    expect(voiceCapture.start).toHaveBeenCalledTimes(1)
    expect(useVoiceStore.getState().turnId).toBe('turn-1')
  })

  it('reports the reason when main refuses the turn', async () => {
    vi.mocked(window.electronAPI.voice.startTurn).mockResolvedValueOnce({ error: 'Voice is switched off.' })
    await useVoiceStore.getState().startTurn('command')
    expect(voiceCapture.start).not.toHaveBeenCalled()
    expect(useVoiceStore.getState().result).toMatchObject({ kind: 'error', message: 'Voice is switched off.' })
  })

  it('releases the microphone when the turn ends', async () => {
    await useVoiceStore.getState().startTurn('command')
    await useVoiceStore.getState().endTurn()
    expect(voiceCapture.stop).toHaveBeenCalled()
    expect(window.electronAPI.voice.endTurn).toHaveBeenCalledWith('turn-1')
  })

  it('releases the microphone when the turn is cancelled', async () => {
    await useVoiceStore.getState().startTurn('command')
    await useVoiceStore.getState().cancel()
    expect(voiceCapture.stop).toHaveBeenCalled()
    expect(useVoiceStore.getState().turnId).toBeNull()
  })
})

describe('voice store — a slow start', () => {
  it('opens one turn however often the button is pressed, and can be cancelled', async () => {
    vi.clearAllMocks()
    reset()
    useVoiceStore.setState({ enabled: true })
    let accept: (started: { turnId: string }) => void = () => undefined
    vi.mocked(window.electronAPI.voice.startTurn).mockImplementationOnce(() => new Promise((resolve) => (accept = resolve)))
    const first = useVoiceStore.getState().startTurn('command')
    expect(useVoiceStore.getState().micOpening).toBe(true)
    await useVoiceStore.getState().startTurn('command')
    await useVoiceStore.getState().startTurn('command')
    expect(window.electronAPI.voice.startTurn).toHaveBeenCalledTimes(1)
    accept({ turnId: 'turn-1' })
    await first
    expect(useVoiceStore.getState().micOpening).toBe(false)

    useVoiceStore.setState({ turnId: null, micOpening: true })
    await useVoiceStore.getState().cancel()
    expect(useVoiceStore.getState().micOpening).toBe(false)
  })
})

describe('voice store — events from main', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    reset()
  })

  it('ignores partial text from an old turn', () => {
    useVoiceStore.setState({ turnId: 'turn-9' })
    onPartial({ turnId: 'an-old-turn', text: 'stale words' })
    expect(useVoiceStore.getState().partial).toBe('')

    onPartial({ turnId: 'turn-9', text: 'live words' })
    expect(useVoiceStore.getState().partial).toBe('live words')
  })

  it('shows a confirmation card instead of running the action', () => {
    onOutcome({
      status: 'needs_confirmation',
      turnId: 'turn-1',
      reason: 'destructive',
      proposal: {
        intent: { type: 'approve_checkpoint', taskRef: { kind: 'current' } },
        confidence: 1,
        transcript: 'approve',
        source: 'deterministic',
        summary: 'Approve the pending checkpoint',
      },
    })
    expect(useVoiceStore.getState().confirmation).toMatchObject({ turnId: 'turn-1', reason: 'destructive' })
  })

  it('shows the result of a finished action', () => {
    onOutcome({
      status: 'executed',
      turnId: 'turn-1',
      intent: 'create_task',
      message: 'Created “Fix login”.',
    })
    expect(useVoiceStore.getState().result).toMatchObject({ kind: 'ok', message: 'Created “Fix login”.' })
  })

  it('shows a refusal as an error', () => {
    onOutcome({
      status: 'rejected',
      turnId: 'turn-1',
      reason: 'no_pending_approval',
      message: 'There is no checkpoint waiting for an answer.',
    })
    expect(useVoiceStore.getState().result).toMatchObject({ kind: 'error' })
    expect(useVoiceStore.getState().turnId).toBeNull()
  })

  it('sends the picked record with the confirmation', async () => {
    useVoiceStore.setState({
      confirmation: {
        turnId: 'turn-4',
        reason: 'ambiguous_task',
        proposal: {
          intent: { type: 'start_task', taskRef: { kind: 'title', text: 'login' } },
          confidence: 1,
          transcript: 'start the task login',
          source: 'deterministic',
          summary: 'Start “login”',
        },
      },
    })
    await useVoiceStore.getState().confirm({ taskId: 't2' })
    expect(window.electronAPI.voice.confirm).toHaveBeenCalledWith('turn-4', { taskId: 't2' })
    expect(useVoiceStore.getState().confirmation).toBeNull()
  })
})

describe('a turn always closes', () => {
  // A turn that is never cleared leaves the microphone open, keeps the Stop
  // control on screen with nothing behind it, and disables every microphone
  // button in the app, because each one sees another turn in progress.
  beforeEach(() => {
    vi.clearAllMocks()
    reset()
  })

  it('closes at once when the user stops, without waiting for main', async () => {
    await useVoiceStore.getState().startTurn('dictation')
    expect(useVoiceStore.getState().turnId).toBe('turn-1')

    await useVoiceStore.getState().endTurn()

    expect(useVoiceStore.getState().turnId).toBeNull()
    expect(voiceCapture.stop).toHaveBeenCalled()
  })

  it('closes when the worker ended the turn itself at a pause', async () => {
    await useVoiceStore.getState().startTurn('dictation')
    onFinal({ turnId: 'turn-1', text: 'what broke the build' })

    expect(useVoiceStore.getState().turnId).toBeNull()
    expect(voiceCapture.stop).toHaveBeenCalled()
  })

  it('closes on a dictation outcome', async () => {
    await useVoiceStore.getState().startTurn('dictation')
    onOutcome({ status: 'dictation', turnId: 'turn-1', text: 'hello' })
    expect(useVoiceStore.getState().turnId).toBeNull()
  })

  it('closes when main reports it is idle, whatever the renderer thinks', () => {
    useVoiceStore.setState({ turnId: 'a-turn-that-main-forgot', state: 'listening' })

    onState({ state: 'idle' })

    expect(useVoiceStore.getState().turnId).toBeNull()
    expect(voiceCapture.stop).toHaveBeenCalled()
  })

  it('keeps the turn while main is still listening', () => {
    useVoiceStore.setState({ turnId: 'turn-1', state: 'listening' })
    onState({ state: 'listening' })
    expect(useVoiceStore.getState().turnId).toBe('turn-1')
  })

  it('leaves a final from an older turn alone', async () => {
    await useVoiceStore.getState().startTurn('dictation')
    onFinal({ turnId: 'an-older-turn', text: 'stale' })
    expect(useVoiceStore.getState().turnId).toBe('turn-1')
  })
})

describe('voice store — standalone LFM3 mode', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    reset()
    useVoiceStore.setState({ standalone: false })
  })

  it('follows main: a status broadcast after picking LFM3 switches the top mic to LFM3', () => {
    onStatus({ standalone: true })
    expect(useVoiceStore.getState().standalone).toBe(true)
    // A partial event (one model's download progress) leaves it alone.
    onStatus({ model: { id: 'x' } as never })
    expect(useVoiceStore.getState().standalone).toBe(true)
    onStatus({ standalone: false })
    expect(useVoiceStore.getState().standalone).toBe(false)
  })

  it('stores the opt-out and re-reads the effective mode from main', async () => {
    vi.mocked(window.electronAPI.voice.getSnapshot).mockResolvedValueOnce({
      enabled: true,
      engine: { state: 'ready', modelId: 'lfm3-audio-2b-mlx-4bit', engine: 'lfm3' },
      models: [],
      shortcut: '',
      runtime: { installed: true, version: '1', modulePath: '/tmp', sizeBytes: 0 },
      state: 'idle',
      turnId: null,
      partial: '',
      final: '',
      standalone: false,
    } as never)
    useVoiceStore.setState({ standalone: true })
    await useVoiceStore.getState().setStandaloneTools(false)
    expect(window.electronAPI.settings.set).toHaveBeenCalledWith('voice_lfm3_standalone_tools', 'false')
    expect(useVoiceStore.getState().standalone).toBe(false)
  })
})

describe('voice store — LFM3 without the optional Node runtime', () => {
  const noRuntime = { installed: false, version: null, modulePath: null, sizeBytes: 0 }
  const lfm3Ready = { state: 'ready' as const, modelId: 'lfm3-audio-2b-mlx-4bit', engine: 'lfm3-audio-mlx' }

  it('shows the microphone when LFM3 is loaded, even without the Node speech runtime', () => {
    expect(selectVoiceReady({ available: true, enabled: true, runtime: noRuntime, engine: lfm3Ready })).toBe(true)
    expect(selectVoiceSetupComplete({ runtime: noRuntime, models: [], engine: lfm3Ready })).toBe(true)
  })

  it('still needs the runtime for the other speech models', () => {
    const sherpa = { state: 'ready' as const, modelId: 'whisper', engine: 'sherpa-onnx' }
    expect(selectVoiceReady({ available: true, enabled: true, runtime: noRuntime, engine: sherpa })).toBe(false)
    expect(selectVoiceSetupComplete({ runtime: noRuntime, models: [], engine: sherpa })).toBe(false)
    expect(selectVoiceReady({ available: true, enabled: false, runtime: noRuntime, engine: lfm3Ready })).toBe(false)
  })
})

/**
 * The reported bug: Settings showed LFM3 Audio "In use" and voice on, and the
 * top bar had no microphone at all. LFM3's Python runtime was not found, so the
 * engine was `engine_missing` and `selectVoiceReady` hid every voice control.
 */
describe('top-bar microphone availability', () => {
  const runtime = { installed: true, version: '1.13.4', modulePath: '/x', sizeBytes: 0 }
  const lfm3Model = {
    id: 'lfm3-audio-2b-mlx-4bit',
    active: true,
    installed: true,
  } as unknown as import('@shared/voice').VoiceModelState
  const sherpaModel = { ...lfm3Model, id: 'sherpa-streaming-zipformer-en' }
  const runtimeMissing = {
    state: 'engine_missing' as const,
    message: 'LFM3 needs its Python runtime.',
  }
  const lfm3Ready = { state: 'ready' as const, modelId: 'lfm3-audio-2b-mlx-4bit', engine: 'lfm3-audio-mlx' }

  it('is ready when LFM3 is loaded', () => {
    expect(
      selectVoiceMicAvailability({ available: true, enabled: true, runtime, engine: lfm3Ready, models: [lfm3Model] })
    ).toBe('ready')
  })

  it('stays visible as "needs setup" when LFM3 is selected but its runtime is missing', () => {
    const state = { available: true, enabled: true, runtime, engine: runtimeMissing, models: [lfm3Model] }
    expect(selectVoiceReady(state)).toBe(false)
    expect(selectVoiceMicAvailability(state)).toBe('setup')
  })

  it('is hidden while voice is off, whatever the model', () => {
    expect(
      selectVoiceMicAvailability({ available: true, enabled: false, runtime, engine: runtimeMissing, models: [lfm3Model] })
    ).toBe('hidden')
    expect(
      selectVoiceMicAvailability({ available: false, enabled: true, runtime, engine: runtimeMissing, models: [lfm3Model] })
    ).toBe('hidden')
  })

  it('keeps the old rule for the other models: hidden until the engine is ready', () => {
    const missing = { state: 'model_missing' as const, message: 'No speech model is installed yet.' }
    expect(
      selectVoiceMicAvailability({ available: true, enabled: true, runtime, engine: missing, models: [sherpaModel] })
    ).toBe('hidden')
  })

  it('explains why the LFM3 microphone cannot start', () => {
    const notReady = { ready: false, installing: false } as unknown as import('@shared/voice').VoiceLfm3RuntimeStatus
    expect(selectLfm3Problem({ engine: runtimeMissing, lfm3Runtime: notReady })).toMatch(/Python runtime/)
    expect(selectLfm3Problem({ engine: runtimeMissing, lfm3Runtime: { ...notReady, installing: true } })).toMatch(
      /being set up/
    )
    // At startup, before main has looked: not "needs its Python runtime".
    expect(selectLfm3Problem({ engine: runtimeMissing, lfm3Runtime: { ...notReady, error: null } })).toBe('LFM3 is loading.')
  })

  it('mirrors the runtime main sends with a status event, so no restart is needed', () => {
    const ready = { ready: true, pythonPath: '/venv/bin/python' } as unknown as import('@shared/voice').VoiceLfm3RuntimeStatus
    onStatus({ engine: lfm3Ready, lfm3Runtime: ready, models: [lfm3Model], enabled: true })
    expect(useVoiceStore.getState().lfm3Runtime).toEqual(ready)
    expect(selectVoiceMicAvailability({ ...useVoiceStore.getState(), runtime })).toBe('ready')
  })
})
