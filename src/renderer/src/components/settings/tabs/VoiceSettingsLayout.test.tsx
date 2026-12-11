import { describe, it, expect, beforeEach, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { VoiceSettings } from './VoiceSettings'
import { useVoiceStore } from '@/stores/voice-store'
import type { VoiceTtsSnapshot } from '@shared/voice-tts'

/**
 * One voice page, in two parts, each with a disclosure of its own.
 *
 * A page of twelve controls hides the ones that matter, so the main view keeps
 * what a user acts on — switch each half on, pick a voice, hear it, download a
 * model — and each half hides its own tuning behind its own named disclosure.
 */

const setSetting = vi.fn(async () => undefined)

// The store subscribes to every main-process event as it loads, so the whole
// surface is stubbed rather than the few calls this page makes.
vi.mock('@/lib/ipc-client', () => {
  const noop = (): (() => void) => () => undefined
  const listeners = Object.fromEntries(
    [
      'onState', 'onPartial', 'onFinal', 'onSegment', 'onOutcome', 'onStatus', 'onError',
      'onNavigate', 'onDictate', 'onRuntimeProgress', 'onHotkey',
      'onSpeechStart', 'onSpeechChunk', 'onSpeechEnd', 'onModelProgress', 'onConversation',
    ].map((name) => [name, noop])
  )
  return {
    settingsApi: {
      get: vi.fn(async () => null),
      set: (...args: unknown[]) => setSetting(...(args as [])),
    },
    voiceApi: {
      ...listeners,
      pickModelDir: vi.fn(async () => ({ dir: null })),
      getLfm3Runtime: vi.fn(async () => null),
      setEndpointSilence: vi.fn(async () => ({ success: true })),
    },
    voiceTtsApi: { ...listeners, getSnapshot: vi.fn(async () => null) },
  }
})

vi.mock('@/components/voice/VoiceRuntimeRow', () => ({
  VoiceRuntimeRow: () => <div data-testid="voice-runtime-row" />,
}))

const TTS: VoiceTtsSnapshot = {
  enabled: false,
  engine: 'system',
  status: { state: 'ready', engine: 'system', modelId: '', voiceId: 'system:Samantha', sampleRate: 24000 },
  voices: [
    { id: 'system:Samantha', label: 'Samantha', engine: 'system', speakerId: 0, modelId: '', language: 'en-US', description: '' },
  ],
  voiceId: 'system:Samantha',
  speed: 1,
  maxChars: 1200,
  speakActionResults: true,
  onlyVoiceTurns: true,
  models: [
    {
      id: 'kitten-nano-en-v0_2',
      label: 'English — fast',
      description: 'Small and quick.',
      license: 'Apache-2.0',
      licenseUrl: 'https://example.invalid',
      languages: ['en'],
      installed: false,
      active: false,
      installing: false,
      progress: 0,
      sizeBytes: 26_586_708,
      unpackedBytes: 41_817_958,
      downloadable: true,
      speakerCount: 8,
    },
  ],
  speaking: false,
}

beforeEach(() => {
  cleanup()
  vi.clearAllMocks()
  useVoiceStore.setState({
    available: true,
    enabled: true,
    runtime: { installed: true, version: '1.0.0', modulePath: '/tmp/voice', sizeBytes: 0 },
    engine: { state: 'ready', modelId: 'test', engine: 'sherpa-onnx' },
    models: [
      {
        id: 'sherpa-streaming-zipformer-en',
        label: 'English — small',
        description: 'Fast and light.',
        license: 'Apache-2.0',
        licenseUrl: 'https://example.invalid',
        languages: ['en'],
        installed: false,
        active: true,
        installing: false,
        progress: 0,
        sizeBytes: 73_000_000,
        downloadable: true,
      },
    ],
    permission: 'granted',
    shortcut: 'CommandOrControl+Shift+Space',
    state: 'idle',
    turnId: null,
    partial: '',
    testTranscript: '',
    level: 0,
    conversation: true,
    tts: TTS,
    speaking: false,
    standalone: false,
    initialize: vi.fn(async () => undefined),
    initializeTts: vi.fn(async () => undefined),
  })
})

describe('Settings → Voice', () => {
  it('is one page with a listening part and a speaking part', () => {
    render(<VoiceSettings />)

    expect(screen.getByText('Speech to text — what 20x hears')).toBeInTheDocument()
    expect(screen.getByText('Text to speech — what 20x says')).toBeInTheDocument()
  })

  it('gives each half its own disclosure, named for that half', async () => {
    render(<VoiceSettings />)

    expect(await screen.findByTestId('voice-advanced-stt')).toHaveTextContent(
      'Advanced options (speech to text)'
    )
    expect(await screen.findByTestId('tts-advanced')).toHaveTextContent(
      'Advanced options (text to speech)'
    )
  })

  it('keeps both model catalogues in view, not behind a disclosure', () => {
    render(<VoiceSettings />)

    expect(screen.getByText('Speech models')).toBeInTheDocument()
    expect(screen.getByText('Downloaded voices')).toBeInTheDocument()
    expect(screen.getByTestId('voice-model-sherpa-streaming-zipformer-en')).toBeInTheDocument()
    expect(screen.getByTestId('tts-model-kitten-nano-en-v0_2')).toBeInTheDocument()
    // And so is the button that plays a voice.
    expect(screen.getByTestId('tts-preview')).toBeInTheDocument()
  })

  it('hides only the tuning of each half', () => {
    render(<VoiceSettings />)

    // Listening.
    expect(screen.queryByTestId('voice-test')).not.toBeInTheDocument()
    expect(screen.queryByTestId('voice-conversation-switch')).not.toBeInTheDocument()
    expect(screen.queryByText('Global shortcut')).not.toBeInTheDocument()
    // Speaking.
    expect(screen.queryByText('Voice engine')).not.toBeInTheDocument()
    expect(screen.queryByText('Reading speed')).not.toBeInTheDocument()
  })

  it('opens each half on its own, not both at once', async () => {
    render(<VoiceSettings />)

    fireEvent.click(await screen.findByTestId('voice-advanced-stt'))

    expect(screen.getByTestId('voice-test')).toBeInTheDocument()
    expect(screen.getByText('Global shortcut')).toBeInTheDocument()
    // The speaking half stayed shut.
    expect(screen.queryByText('Voice engine')).not.toBeInTheDocument()

    fireEvent.click(await screen.findByTestId('tts-advanced'))
    expect(screen.getByText('Voice engine')).toBeInTheDocument()
  })

  it('remembers each half separately', async () => {
    render(<VoiceSettings />)

    fireEvent.click(await screen.findByTestId('voice-advanced-stt'))
    expect(setSetting).toHaveBeenCalledWith('voice_advanced_stt', 'true')

    fireEvent.click(await screen.findByTestId('tts-advanced'))
    expect(setSetting).toHaveBeenCalledWith('voice_advanced_tts', 'true')
  })

  it('says what is wrong without opening anything', () => {
    useVoiceStore.setState({ permission: 'denied' })
    render(<VoiceSettings />)

    expect(screen.getByTestId('voice-problem')).toHaveTextContent('Microphone access is blocked')
  })

  it('keeps quiet when nothing is wrong', () => {
    render(<VoiceSettings />)
    expect(screen.queryByTestId('voice-problem')).not.toBeInTheDocument()
  })

  it('shows the speaking status only while a voice is missing', () => {
    useVoiceStore.setState({
      tts: { ...TTS, status: { state: 'model_missing', message: 'Download “English — fast”.' } },
    })
    render(<VoiceSettings />)

    expect(screen.getByTestId('tts-status')).toHaveTextContent('Download “English — fast”.')
  })

  it('says the top-right microphone talks to LFM3 once LFM3 Audio is selected', async () => {
    useVoiceStore.setState({
      standalone: true,
      models: [
        {
          id: 'lfm3-audio-2b-mlx-4bit',
          label: 'LFM3 Audio 2B — Apple Silicon',
          description: 'Unified speech input and speech output.',
          license: 'LFM Open License v1.0',
          licenseUrl: 'https://example.invalid',
          languages: ['en'],
          installed: true,
          active: true,
          installing: false,
          progress: 0,
          sizeBytes: 1_000_000_000,
          downloadable: true,
        },
      ],
    })
    render(<VoiceSettings />)

    expect(screen.getByTestId('voice-standalone-tools')).toHaveTextContent('microphone in the top-right corner')
    expect(screen.getByTestId('voice-standalone-active')).toHaveTextContent('top-right microphone talks to LFM3')
    // On by default with LFM3: nothing to switch on separately.
    expect(await screen.findByTestId('voice-standalone-tools-switch')).toHaveAttribute('aria-checked', 'true')
    expect(screen.queryByTestId('voice-standalone-needs-lfm3')).not.toBeInTheDocument()
  })

  it('keeps the LFM3 switch disabled with another model', () => {
    render(<VoiceSettings />)
    expect(screen.getByTestId('voice-standalone-needs-lfm3')).toBeInTheDocument()
    expect(screen.getByTestId('voice-standalone-tools-switch')).toBeDisabled()
  })

  /**
   * The reported bug: LFM3 "In use", "On: the top-right microphone talks to
   * LFM3", and no microphone. The page must say what is missing, next to the
   * model, with a way to fix it.
   */
  describe('LFM3 selected without its Python runtime', () => {
    const lfm3Model = {
      id: 'lfm3-audio-2b-mlx-4bit',
      label: 'LFM3 Audio 2B — Apple Silicon',
      description: 'Unified speech input and speech output.',
      license: 'LFM Open License v1.0',
      licenseUrl: 'https://example.invalid',
      languages: ['en'],
      installed: true,
      active: true,
      installing: false,
      progress: 0,
      sizeBytes: 1_800_000_000,
      downloadable: true,
    }
    const missing = {
      ready: false,
      pythonPath: null,
      source: null,
      pythonVersion: null,
      mlxVlmVersion: null,
      customPath: '',
      error: 'LFM3 needs its Python runtime (Python 3.12 with mlx-vlm).',
      checked: [],
      managedDir: '/data/lfm3-runtime/venv',
      packages: ['mlx-vlm==0.8.4'],
      platformSupported: true,
      installing: false,
      percent: 0,
      log: '',
    }

    it('explains the missing runtime beside the model and offers setup', () => {
      useVoiceStore.setState({
        models: [lfm3Model],
        standalone: true,
        engine: { state: 'engine_missing', message: missing.error },
        lfm3Runtime: missing,
      })
      render(<VoiceSettings />)

      const card = screen.getByTestId('voice-model-lfm3-audio-2b-mlx-4bit')
      expect(within(card).getByTestId('voice-lfm3-runtime-missing')).toHaveTextContent('LFM3 needs its Python runtime')
      expect(within(card).getByTestId('voice-lfm3-runtime-install')).toHaveTextContent('Set up LFM3 runtime')
      expect(within(card).getByTestId('voice-lfm3-python-input')).toBeInTheDocument()
      // No more "On: the top-right microphone talks to LFM3" while it cannot.
      expect(screen.queryByTestId('voice-standalone-active')).not.toBeInTheDocument()
      expect(screen.getByTestId('voice-standalone-needs-runtime')).toBeInTheDocument()
    })

    it('shows where the runtime is once it is found', () => {
      useVoiceStore.setState({
        models: [lfm3Model],
        standalone: true,
        engine: { state: 'ready', modelId: lfm3Model.id, engine: 'lfm3-audio-mlx' },
        lfm3Runtime: {
          ...missing,
          ready: true,
          error: null,
          pythonPath: '/data/lfm3-runtime/venv/bin/python',
          source: 'app-data',
          pythonVersion: '3.12.8',
          mlxVlmVersion: '0.8.4',
        },
      })
      render(<VoiceSettings />)

      expect(screen.getByTestId('voice-lfm3-runtime-ready')).toHaveTextContent('/data/lfm3-runtime/venv/bin/python')
      expect(screen.getByTestId('voice-standalone-active')).toBeInTheDocument()
    })
  })
})
