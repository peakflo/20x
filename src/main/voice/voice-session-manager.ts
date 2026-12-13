/**
 * Owner of the voice session in the main process (design §5.1 and §5.3).
 *
 * It holds the state machine, the turn identity, the worker lifecycle, the
 * model status, the global shortcut and the confirmation queue. The renderer
 * only captures audio and draws the result; every decision is made here.
 */

import { app, globalShortcut, systemPreferences } from 'electron'
import { join } from 'path'
import { tmpdir } from 'os'
import { createId } from '@paralleldrive/cuid2'
import {
  MASTERMIND_SESSION_ID,
  VOICE_DEFAULT_ENDPOINT_SILENCE,
  VOICE_DEFAULT_SHORTCUT,
  VOICE_EVENTS,
  VOICE_LFM3_DEFAULT_ENDPOINT_SILENCE,
  VOICE_MIN_SEGMENT_CHARS,
  VOICE_SETTING_KEYS,
  canTransition,
  isLfm3VoiceModelId,
  isVoiceStandaloneActive,
  type VoiceConversationEvent,
  type VoiceTurnLatency,
  type VoiceActionOutcome,
  type VoiceCancelReason,
  type VoiceCaptureReport,
  type VoiceEngineStatus,
  type VoiceIntent,
  type VoiceIntentProposal,
  type VoiceInterruption,
  type VoiceModelState,
  type VoiceReplyCut,
  type VoiceSnapshot,
  type VoiceState,
  type VoiceTurnMode,
  type VoiceUiContext,
  type MicrophonePermission,
  type VoiceRuntimeStatus,
  type VoiceLfm3RuntimeStatus,
  type VoiceMastermindRequest,
  type VoiceMastermindResult,
} from '../../shared/voice'
import { interpretTranscript } from '../../shared/voice-intent-parser'
import { VoiceModelManager } from './voice-model-manager'
import { DEFAULT_VOICE_MODEL_ID } from './voice-model-manifest'
import { VoiceWorkerClient } from './voice-worker-client'
import { VoiceActionService, type VoiceActionAgents, type VoiceActionDb } from './voice-action-service'
import {
  VOICE_RUNTIME_APPROX_BYTES,
  detectVoiceRuntime,
  installVoiceRuntime,
  removeVoiceRuntime,
} from './voice-runtime-installer'
import { VoiceSpeechService, type VoiceAnswerPart } from './voice-speech-service'
import { VOICE_TTS_SETTING_KEYS, type VoiceTtsEngineId, type VoiceTtsSnapshot } from '../../shared/voice-tts'
import type { ToolCallResult } from '../mcp-servers/task-management-core'
import {
  VoiceStandaloneToolLoop,
  type StandaloneAgentState,
  type StandaloneChatMessage,
  type StandaloneGenerate,
  type StandaloneMastermindState,
  type StandaloneOutcome,
  type StandaloneSpokenReply,
} from './voice-standalone-loop'
import {
  STANDALONE_SPEAK_PROMPT,
  STANDALONE_SYSTEM_PROMPT,
  STANDALONE_HANDOFF_TOOL,
  STANDALONE_MESSAGE_TOOL,
  findStandaloneTool,
  standaloneToolsForModel,
} from './voice-standalone-tools'
import { Lfm3WorkerClient, Lfm3WorkerError } from './voice-lfm3-worker-client'
import {
  LFM3_RUNTIME_PACKAGES,
  detectLfm3Runtime,
  installLfm3Runtime,
  isLfm3PlatformSupported,
  lfm3ManagedVenvDir,
  type Lfm3InstallProgress,
} from './voice-lfm3-runtime'
import { VoiceChatMemory } from './voice-lfm3-conversation'
import { heardPart, isReplyEcho } from './voice-lfm3-interruption'
import { VoiceTurnDetector } from './voice-turn-detector'
import { formatVoiceLogLine, type VoiceLog } from './voice-log'

export interface VoiceSessionManagerOptions {
  db: VoiceActionDb & { setSetting: (key: string, value: string) => void }
  agents: VoiceActionAgents
  /** Broadcasts one event to the desktop renderer and to mobile clients. */
  notify: (channel: string, data: unknown) => void
  /**
   * Sends one event to the desktop renderer only. Speech audio uses this:
   * samples must never go through the mobile text channel (design §5.11).
   */
  notifyRenderer?: (channel: string, data: unknown) => void
  modelRootDir?: string
  /** Where the downloaded speech-synthesis models live. */
  ttsModelRootDir?: string
  /** Where the optional speech runtime is installed. */
  runtimeRootDir?: string
  worker?: VoiceWorkerClient
  /** Injected in tests so no real download runs. */
  models?: VoiceModelManager
  /** Injected in tests so no synthesis worker starts. */
  speech?: VoiceSpeechService
  taskMcpCall?: (name: string, args: Record<string, unknown>) => Promise<ToolCallResult>
  /**
   * Text generation for standalone LFM3 tool calling. Injected in tests; the
   * app uses the persistent LFM3 worker.
   */
  standaloneGenerate?: StandaloneGenerate
  /** Injected in tests: builds the persistent LFM3 worker client. */
  createLfm3Client?: (pythonPath: string, modelDir: string) => Lfm3WorkerClient
  /** The app data directory. Defaults to Electron's `userData`. */
  userDataDir?: string
  /** Injected in tests: finds the LFM3 Python runtime (see voice-lfm3-runtime.ts). */
  detectLfm3Runtime?: (settingPath: string) => Promise<VoiceLfm3RuntimeStatus>
  /** Injected in tests: one-click setup of the LFM3 Python runtime. Returns the new Python. */
  installLfm3Runtime?: (onProgress: (progress: Lfm3InstallProgress) => void) => Promise<string>
  /** Where the steps of a turn are written. The console by default. */
  log?: VoiceLog
}

/** Audio kept for one LFM3 turn: 60 s of 16 kHz 16-bit mono. */
const LFM3_MAX_TURN_BYTES = 60 * 16000 * 2
/** The warm LFM3 worker is stopped after this long without a turn (it holds ~2 GB). */
export const LFM3_IDLE_STOP_MS = 15 * 60 * 1000
/** A turn in which nobody speaks ends after this much audio. */
export const LFM3_NO_SPEECH_TIMEOUT_MS = 10_000
/** A turn whose audio never starts, or stops arriving, ends after this long. */
export const LFM3_NO_AUDIO_TIMEOUT_MS = 10_000
/** A recognition that takes longer than this is hung. The worker is restarted. */
const LFM3_ASR_TIMEOUT_MS = 60_000

/**
 * The same while the microphone is still opening. macOS and Chromium start
 * their audio service for the first turn, which took 14 s in a busy window.
 */
export const LFM3_MIC_OPEN_TIMEOUT_MS = 30_000

/** Starting Mastermind's agent takes seconds. After this the window sends nothing any more. */
export const MASTERMIND_SEND_TIMEOUT_MS = 60_000
/** A send that began just in time may still answer. */
const MASTERMIND_ANSWER_GRACE_MS = 10_000

/** The audio of one LFM3 turn. */
interface Lfm3TurnAudio {
  turnId: string
  frames: Buffer[]
  bytes: number
  /** Ends the turn by itself after a pause. */
  autoEnd: boolean
  detector: VoiceTurnDetector
  lastAudioAt: number
  /** The microphone has opened, or sound has arrived. */
  micOpen: boolean
  /** What LFM3 was saying when the user talked over it. */
  interrupted?: string
}

/** A reply is heard in full when no more than this of its end is missing. */
const LFM3_HEARD_MARGIN_MS = 400

/** One LFM3 reply, from the moment its turn is worked on. */
interface Lfm3Reply {
  turnId: string
  transcript: string
  /** The words so far. They run ahead of the audio. */
  text: string
  /** Audio sent to the speaker so far. */
  audioMs: number
  /** When the first of it was sent. 0 until then. */
  startedAt: number
  /** All of the audio has been produced. It may still be playing. */
  complete: boolean
  /** Its place in the conversation history. */
  memoryTurn: number
  /** Its line in the overlay, once it has one. */
  entryId: string | null
  /** The reply states what a tool did. That stays true however little was heard. */
  factual: boolean
  cut?: { reason: VoiceReplyCut; heard: string }
}

/** The runtime install is the first part of the combined setup progress. */
const RUNTIME_PERCENT = 60
const RUNTIME_SHARE = RUNTIME_PERCENT / 100

const RUNTIME_ABSENT: VoiceRuntimeStatus = {
  installed: false,
  version: null,
  modulePath: null,
  sizeBytes: VOICE_RUNTIME_APPROX_BYTES,
}

interface PendingConfirmation {
  proposal: VoiceIntentProposal
  context: VoiceUiContext
}

/**
 * How long a click waits for a model that is still loading.
 *
 * Generous: the largest catalogue model is 662 MB and a cold disk is slow.
 * Giving up early is what made a click do nothing.
 */
export const VOICE_ENGINE_READY_TIMEOUT_MS = 90_000

/**
 * How long a spoken question waits for its answer before the indicator returns
 * to rest. The answer itself is still spoken if it arrives later, because the
 * expectation lives longer than this timer.
 */
export const VOICE_ANSWER_WAIT_MS = 3 * 60 * 1000

export class VoiceSessionManager {
  private state: VoiceState = 'disabled'
  private turnId: string | null = null
  private turnMode: VoiceTurnMode = 'dictation'
  private turnContext: VoiceUiContext = {}
  private partial = ''
  private final = ''
  /** Sentences already delivered in the open turn. Reset with every turn. */
  private segmentsSent = 0
  private engine: VoiceEngineStatus = { state: 'model_missing', message: 'No speech model is installed yet.' }
  private pending = new Map<string, PendingConfirmation>()
  /** Requests on their way to the Mastermind drawer. */
  private handoffs = new Map<string, (result: VoiceMastermindResult) => void>()
  private registeredShortcut: string | null = null
  private runtime: VoiceRuntimeStatus = RUNTIME_ABSENT
  private setupPhase: 'model' | null = null
  private readonly runtimeRootDir: string
  /** The Python that runs LFM3, once one that works is found. */
  private lfm3PythonPath: string | null = null
  private readonly userDataDir: string
  private lfm3Runtime: VoiceLfm3RuntimeStatus
  /** The last detection, so concurrent callers share one. */
  private lfm3Detecting: Promise<VoiceLfm3RuntimeStatus> | null = null
  /** Directory of the LFM3 checkpoint once it is the active speech model. */
  private lfm3ModelDir: string | null = null
  /** The persistent LFM3 worker while LFM3 Audio is the active model. */
  private lfm3: Lfm3WorkerClient | null = null
  private lfm3IdleTimer: NodeJS.Timeout | null = null
  /** Audio of the open LFM3 turn. Recognised in one pass when it ends. */
  private lfm3Turn: Lfm3TurnAudio | null = null
  /** Notices that no audio arrives. Nothing else runs then. */
  private lfm3AudioTimer: NodeJS.Timeout | null = null
  /** Cancels whatever the LFM3 worker is doing for the current turn. */
  private lfm3Abort: AbortController | null = null
  /** The turn `lfm3Abort` belongs to. */
  private lfm3AbortTurnId: string | null = null
  /** The reply being prepared or spoken, until the next one. */
  private reply: Lfm3Reply | null = null
  private stateSeq = 0
  /** When the user stopped speaking, for the latency report. */
  private lfm3TurnEndedAt = 0
  private lfm3AsrMs = 0
  private readonly chat = new VoiceChatMemory()

  private readonly models: VoiceModelManager
  private readonly worker: VoiceWorkerClient
  private readonly actions: VoiceActionService
  private readonly speech: VoiceSpeechService
  /** Stops `waiting_for_agent` lasting for ever when no answer arrives. */
  private answerTimer: NodeJS.Timeout | null = null

  private readonly log: VoiceLog

  constructor(private options: VoiceSessionManagerOptions) {
    this.log = options.log ?? ((event, fields) => console.info(`[voice] ${formatVoiceLogLine(event, fields)}`))
    this.models =
      options.models ??
      new VoiceModelManager({
        rootDir: options.modelRootDir ?? join(app.getPath('userData'), 'voice-models'),
        onProgress: (state) => this.onModelProgress(state),
      })
    this.runtimeRootDir = options.runtimeRootDir ?? join(app.getPath('userData'), 'voice-runtime')
    this.userDataDir = options.userDataDir ?? safeUserDataDir()
    this.lfm3Runtime = {
      ready: false,
      pythonPath: null,
      source: null,
      pythonVersion: null,
      mlxVlmVersion: null,
      customPath: '',
      error: null,
      checked: [],
      managedDir: lfm3ManagedVenvDir(this.userDataDir),
      packages: LFM3_RUNTIME_PACKAGES,
      platformSupported: isLfm3PlatformSupported(),
      installing: false,
      percent: 0,
      log: '',
    }
    this.worker = options.worker ?? new VoiceWorkerClient()
    this.actions = new VoiceActionService({
      db: options.db,
      agents: options.agents,
      notify: options.notify,
      ...(options.taskMcpCall ? { taskMcpCall: options.taskMcpCall } : {}),
    })

    this.worker.on('status', (status: VoiceEngineStatus) => this.onEngineStatus(status))
    this.worker.on('partial', (turnId: string, text: string) => this.onPartial(turnId, text))
    this.worker.on('segment', (turnId: string, text: string, index: number) =>
      this.onSegment(turnId, text, index)
    )
    this.worker.on('final', (turnId: string, text: string) => void this.onFinal(turnId, text))
    this.worker.on('error', (message: string, code?: string) => this.onWorkerError(message, code))

    this.speech =
      options.speech ??
      new VoiceSpeechService({
        db: options.db,
        modelRootDir: options.ttsModelRootDir ?? join(app.getPath('userData'), 'voice-tts-models'),
        // Audio goes to the desktop window only.
        notifyRenderer: options.notifyRenderer ?? options.notify,
      })
    // The state machine shows one audio state for the whole feature, so the
    // speaking indicator is the same indicator the microphone uses.
    this.speech.setSpeakingListener((speaking) => {
      if (speaking) {
        this.clearAnswerTimer()
        // A card, or an open microphone, outlasts what is said meanwhile.
        if (this.state !== 'awaiting_confirmation' && this.state !== 'listening') this.setState('speaking')
      } else {
        if (this.reply?.entryId) this.reply.complete = true
        if (this.latencyPending) this.reportLatency()
        if (this.state === 'speaking') this.setState('idle')
      }
    })
    this.speech.setAudioListener?.(({ ms, source }) => {
      // The first sound of a reply, for the latency report.
      if (this.lfm3TurnEndedAt) this.noteFirstAudio()
      if (this.reply && source === 'voice_chat') {
        this.reply.audioMs += ms
        this.reply.startedAt ||= Date.now()
      }
    })
  }

  // ── Lifecycle ─────────────────────────────────────────────

  /** Called once at start-up. Never throws: voice must not block the app. */
  async initialize(): Promise<void> {
    try {
      await this.refreshRuntime()
      // Spoken answers do not need the microphone, the speech runtime or a
      // downloaded model: the system voice needs none of them. So the speech
      // engine is prepared even when voice control itself is switched off.
      await this.speech.prepare()
      if (!this.isEnabled()) {
        this.setState('disabled')
        return
      }
      this.registerShortcut(this.shortcut())
      await this.prepareEngine()
    } catch (err) {
      console.error('[voice] initialize failed', err)
      this.setState('disabled')
    }
  }

  shutdown(): void {
    this.unregisterShortcut()
    this.clearAnswerTimer()
    this.worker.stop()
    this.stopLfm3()
    this.speech.shutdown()
  }

  isEnabled(): boolean {
    return this.options.db.getSetting(VOICE_SETTING_KEYS.enabled) === 'true'
  }

  async setEnabled(enabled: boolean): Promise<VoiceSnapshot> {
    this.options.db.setSetting(VOICE_SETTING_KEYS.enabled, enabled ? 'true' : 'false')
    if (!enabled) {
      this.cancelTurn(this.turnId ?? undefined)
      this.unregisterShortcut()
      this.worker.stop()
      this.stopLfm3()
      this.clearConversation()
      this.setState('disabled')
      return this.snapshot()
    }
    this.registerShortcut(this.shortcut())
    await this.refreshRuntime()
    await this.prepareEngine()
    return this.snapshot()
  }

  /** Loads the selected model when the runtime and a model are both present. */
  async prepareEngine(): Promise<void> {
    const resolved = await this.resolveModel()
    if (resolved?.family === 'lfm3-audio-mlx') {
      this.lfm3ModelDir = resolved.dir
      // The Python runtime is looked for every time LFM3 is prepared, unless
      // one already works: a runtime set up or chosen since the last look is
      // picked up without a restart.
      if (!this.lfm3PythonPath) await this.refreshLfm3Runtime()
      if (!this.lfm3PythonPath) {
        this.engine = {
          state: 'engine_missing',
          message: this.lfm3Runtime.error ?? 'LFM3 needs its Python runtime.',
        }
        this.setState('model_needed')
        void this.broadcastStatus()
        return
      }
      this.ensureLfm3(this.lfm3PythonPath, resolved.dir)
      if (this.options.db.getSetting(VOICE_TTS_SETTING_KEYS.engine) !== 'lfm3') {
        await this.speech.setEngine('lfm3')
      }
      await this.worker.load(resolved, this.endpointSilenceSeconds())
      return
    }
    // Another model: the LFM3 worker gives its memory back.
    this.lfm3ModelDir = null
    if (this.lfm3) {
      this.stopLfm3()
      this.clearConversation()
    }
    if (this.options.db.getSetting(VOICE_TTS_SETTING_KEYS.engine) === 'lfm3') {
      this.options.db.setSetting(VOICE_TTS_SETTING_KEYS.engine, 'system')
      await this.speech.prepare()
    }
    if (!this.runtime.installed) {
      this.engine = {
        state: 'engine_missing',
        message: 'The local speech runtime is not installed yet.',
      }
      this.setState('model_needed')
      void this.broadcastStatus()
      return
    }
    if (!resolved) {
      this.engine = { state: 'model_missing', message: 'No speech model is installed yet.' }
      this.setState('model_needed')
      void this.broadcastStatus()
      return
    }
    await this.worker.load(resolved, this.endpointSilenceSeconds())
  }

  /** How long a pause must be to end a sentence. */
  private endpointSilenceSeconds(fallback = VOICE_DEFAULT_ENDPOINT_SILENCE): number {
    const raw = Number(this.options.db.getSetting(VOICE_SETTING_KEYS.endpointSilence))
    return Number.isFinite(raw) && raw > 0 ? raw : fallback
  }

  /** How long a pause must be to end a turn with LFM3. */
  private lfm3PauseMs(): number {
    return this.endpointSilenceSeconds(VOICE_LFM3_DEFAULT_ENDPOINT_SILENCE) * 1000
  }

  /** Applies a new pause length by reloading the model with it. */
  async setEndpointSilence(seconds: number): Promise<void> {
    this.cancelTurn()
    this.options.db.setSetting(VOICE_SETTING_KEYS.endpointSilence, String(seconds))
    this.worker.unload()
    await this.prepareEngine()
    await this.broadcastStatus()
  }

  // ── Permissions (design §5.9) ─────────────────────────────

  getMicrophonePermission(): MicrophonePermission {
    if (process.platform !== 'darwin') return 'unsupported'
    const status = systemPreferences.getMediaAccessStatus('microphone')
    if (status === 'granted' || status === 'denied' || status === 'not-determined') return status
    return 'unsupported'
  }

  async requestMicrophonePermission(): Promise<MicrophonePermission> {
    if (process.platform !== 'darwin') return 'unsupported'
    const granted = await systemPreferences.askForMediaAccess('microphone')
    return granted ? 'granted' : 'denied'
  }

  /**
   * Waits for a model that is on its way.
   *
   * Resolves as soon as the worker reports ready, and gives up on any other
   * outcome so a broken load cannot hold a click open for ever.
   */
  private awaitEngineReady(timeoutMs = VOICE_ENGINE_READY_TIMEOUT_MS): Promise<boolean> {
    if (this.engine.state === 'ready') return Promise.resolve(true)
    if (this.engine.state !== 'loading') return Promise.resolve(false)

    return new Promise((resolve) => {
      const settle = (ready: boolean): void => {
        clearTimeout(timer)
        this.worker.off('status', onStatus)
        resolve(ready)
      }
      const onStatus = (status: VoiceEngineStatus): void => {
        if (status.state === 'loading') return
        settle(status.state === 'ready')
      }
      const timer = setTimeout(() => settle(false), timeoutMs)
      this.worker.on('status', onStatus)
    })
  }

  // ── Turns ─────────────────────────────────────────────────

  /**
   * Opens a turn and returns its ID. A new turn always cancels the old one.
   * `interruption` says that the user is already talking, over an LFM3 reply.
   */
  async startTurn(
    mode: VoiceTurnMode,
    context: VoiceUiContext,
    interruption?: VoiceInterruption
  ): Promise<{ turnId: string; seq?: number } | { error: string }> {
    if (!this.isEnabled()) return { error: 'Voice is switched off.' }
    if (this.getMicrophonePermission() === 'denied') {
      this.log('turn refused', { reason: 'microphone permission denied' })
      return { error: VOICE_MIC_BLOCKED }
    }
    const interrupted = this.reply?.text
    this.abandonLfm3Reply('interrupted', interruption?.playedMs)
    // Barge-in (design §5.7). The moment the user speaks, 20x stops speaking.
    this.speech.stop('cancelled')
    // The worker releases the model after an idle period to give the memory
    // back. Load it again instead of failing, or voice would stop working
    // silently after a few minutes of quiet.
    if (!this.worker.isLoaded) await this.prepareEngine()
    // Loading a model takes seconds — the largest is 662 MB. `prepareEngine`
    // only asks for it; the worker answers later. Failing here because the
    // answer had not arrived yet meant a click did nothing at all, every time
    // the model had been released: after the idle unload, after a restart,
    // after a model change.
    if (this.engine.state === 'loading') await this.awaitEngineReady()
    if (this.engine.state !== 'ready') {
      this.log('turn refused', { reason: `engine ${this.engine.state}` })
      return { error: engineMessage(this.engine) }
    }
    if (this.turnId) this.cancelTurn(this.turnId)

    const turnId = createId()
    this.turnId = turnId
    this.turnMode = mode
    this.turnContext = context ?? {}
    this.partial = ''
    this.final = ''
    this.segmentsSent = 0
    if (this.lfm3 && this.isLfm3Model()) {
      // LFM3 recognises a whole utterance at once in the warm worker. The model
      // loads (if it is not warm yet) while the user is still talking.
      this.clearLfm3IdleTimer()
      void this.lfm3.start().catch(() => undefined)
      // From a card or a reply there is no direct way to `listening`.
      this.setState('idle')
      const standalone = mode === 'command' && this.isStandaloneMode()
      this.lfm3Turn = {
        turnId,
        frames: [],
        bytes: 0,
        // Talking to LFM3 ends with a pause. "Keep talking" only decides
        // whether the microphone opens again after the reply.
        autoEnd: standalone,
        detector: new VoiceTurnDetector(),
        lastAudioAt: Date.now(),
        micOpen: false,
        ...(interruption && interrupted ? { interrupted } : {}),
      }
    } else {
      this.worker.startTurn(turnId, mode)
    }
    this.watchLfm3Audio()
    this.setState('listening')
    this.log('turn start', {
      turn: turnId,
      mode,
      keepTalking: this.keepTalking(),
      ...(this.lfm3Turn
        ? { autoEnd: this.lfm3Turn.autoEnd, pauseMs: this.lfm3PauseMs(), worker: this.lfm3?.state }
        : {}),
      interruption: interruption ? true : undefined,
    })
    return { turnId, seq: this.stateSeq }
  }

  pushAudio(turnId: string, frame: Buffer): void {
    // Audio from an old turn is dropped, so a late frame cannot pollute a new
    // transcript.
    if (turnId !== this.turnId) return
    if (this.lfm3Turn) {
      this.pushLfm3Audio(turnId, frame)
      return
    }
    this.worker.pushAudio(frame)
  }

  endTurn(turnId: string, reason: 'user' | 'pause' | 'limit' | 'unsure' | 'audio stopped' = 'user'): void {
    if (turnId !== this.turnId) return
    this.log('turn end', { turn: turnId, reason, ...this.lfm3Turn?.detector.stats() })
    // The user has stopped listening, so 20x stops talking. Speaking follows
    // listening: an answer read to a closed microphone talks over whatever the
    // user turned to next.
    this.stopSpeaking()
    this.setState('transcribing', this.lfm3Turn && this.isLfm3Loading() ? 'loading' : undefined)
    if (this.lfm3Turn) {
      void this.recogniseLfm3Turn(turnId)
      return
    }
    this.worker.endTurn(turnId)
  }

  /**
   * Cancels a turn. Without an ID: the open turn, or else the LFM3 reply that
   * is being prepared or spoken.
   */
  cancelTurn(turnId?: string, reason?: VoiceCancelReason): void {
    const id = turnId ?? this.turnId
    if (!id) {
      if (this.abandonLfm3Reply('stopped')) this.speech.interrupt()
      return
    }
    if (this.turnId === id) {
      this.log('turn cancelled', { turn: id, reason: reason ?? 'user', ...this.lfm3Turn?.detector.stats() })
      this.turnId = null
      this.partial = ''
      this.segmentsSent = 0
      this.stopSpeaking()
      this.setState('idle')
    }
    // Only this turn's LFM3 work. A late cancel for an older turn must not
    // drop the audio of the turn that replaced it (that left the new turn
    // listening forever, with no audio reaching the model).
    if (this.lfm3Turn?.turnId === id) this.lfm3Turn = null
    if (this.reply?.turnId === id) this.cutReply('stopped')
    if (this.lfm3Abort && this.lfm3AbortTurnId === id) {
      this.lfm3Abort.abort()
      this.lfm3Abort = null
      this.lfm3AbortTurnId = null
    }
    this.pending.delete(id)
    this.worker.cancelTurn(id)
    this.options.notify(VOICE_EVENTS.outcome, { status: 'cancelled', turnId: id, ...(reason ? { reason } : {}) } satisfies VoiceActionOutcome)
  }

  /**
   * The window was reloaded or its renderer crashed. The microphone, the
   * speaker and any card went with it, so a turn left open here would listen to
   * nobody and stand in the way of the next one.
   */
  rendererGone(): void {
    this.cancelTurn()
    this.stopSpeaking()
    for (const requestId of [...this.handoffs.keys()]) this.mastermindResult(requestId, 'unknown')
    for (const turnId of [...this.pending.keys()]) this.dismiss(turnId)
    if (this.state === 'speaking') this.setState('idle')
  }

  // ── Cutting an LFM3 reply short ───────────────────────────

  /**
   * Stops the LFM3 reply that is being prepared or spoken, and records how far
   * it got. A tool call that is already running is left to finish: its result
   * is recorded, never repeated. Returns false when there was nothing to stop.
   */
  private abandonLfm3Reply(reason: VoiceReplyCut, playedMs?: number): boolean {
    if (!this.reply && !this.lfm3Abort) return false
    this.cutReply(reason, playedMs)
    this.lfm3Abort?.abort()
    this.lfm3Abort = null
    this.lfm3AbortTurnId = null
    if (this.state === 'transcribing' || this.state === 'executing') this.setState('idle')
    return true
  }

  /** Records that the current reply ends here, unless all of it was heard. */
  private cutReply(reason: VoiceReplyCut, playedMs?: number): void {
    const reply = this.reply
    if (!reply) return
    this.reply = null
    const elapsed = reply.startedAt ? Date.now() - reply.startedAt : 0
    const heardMs = Math.min(playedMs ?? elapsed, reply.audioMs)
    if (reply.complete && heardMs >= reply.audioMs - LFM3_HEARD_MARGIN_MS) return
    this.latencyPending = false
    reply.cut = { reason, heard: heardPart(reply.text, heardMs, reply.audioMs, reply.complete) }
    if (!reply.entryId) {
      // Still being worked on. The next turn may ask about it before it ends.
      this.chat.setTurn(reply.memoryTurn, [
        { role: 'user', content: reply.transcript },
        { role: 'assistant', content: heardForModel(reply) },
      ])
      return
    }
    this.chat.updateEntry(reply.entryId, {
      cut: reason,
      ...(reply.factual ? {} : { text: heardForUser(reply) }),
    })
    if (!reply.factual) this.chat.setReply(reply.memoryTurn, heardForModel(reply))
    this.emitConversation()
  }

  /** Records a turn that ended after the user had already cut it short. */
  private recordCutTurn(reply: Lfm3Reply, outcome: StandaloneOutcome): void {
    const cut = reply.cut?.reason ?? 'stopped'
    const steps = 'steps' in outcome ? (outcome.steps ?? []) : []
    const history = outcome.history ?? [{ role: 'user' as const, content: reply.transcript }]
    const tools = steps.length ? { tools: steps.map((step) => step.tool) } : {}
    if ((outcome.status === 'executed' || outcome.status === 'rejected') && steps.length) {
      // The tool had run by then. What it did stands, and the user has to know.
      this.chat.setTurn(reply.memoryTurn, history)
      this.chat.addEntry({ role: 'assistant', text: outcome.message, cut, ...tools })
    } else {
      const before = outcome.status === 'cancelled' ? history : history.slice(0, 1)
      this.chat.setTurn(reply.memoryTurn, [...before, { role: 'assistant', content: heardForModel(reply) }])
      this.chat.addEntry({ role: 'assistant', text: heardForUser(reply), cut, ...tools })
    }
    this.emitConversation()
    if (!this.turnId) this.armLfm3IdleTimer()
  }

  private newReply(turnId: string, transcript: string): Lfm3Reply {
    return {
      turnId,
      transcript,
      text: '',
      audioMs: 0,
      startedAt: 0,
      complete: false,
      memoryTurn: this.chat.reserveTurn(),
      entryId: null,
      factual: false,
    }
  }

  // ── Worker events ─────────────────────────────────────────

  /**
   * One finished sentence inside an open conversation. The microphone stays
   * open, so the state stays `listening` and the next sentence follows.
   *
   * A conversation never runs the intent parser, exactly like dictation, so a
   * spoken sentence cannot execute a task action.
   */
  private onSegment(turnId: string, text: string, index: number): void {
    if (turnId !== this.turnId) return
    const words = text.trim()
    // Very short output is noise, not a sentence. Sending it would be worse
    // than dropping it, because the renderer submits it straight away.
    if (words.length < VOICE_MIN_SEGMENT_CHARS) return
    this.partial = ''
    this.segmentsSent += 1
    this.options.notify(VOICE_EVENTS.segment, { turnId, text: words, index })
  }

  private onPartial(turnId: string, text: string): void {
    if (turnId !== this.turnId) return
    this.partial = text
    this.options.notify(VOICE_EVENTS.partial, { turnId, text })
  }

  private async onFinal(turnId: string, text: string): Promise<void> {
    if (turnId !== this.turnId) return
    this.final = text
    this.partial = ''
    this.options.notify(VOICE_EVENTS.final, { turnId, text })

    const mode = this.turnMode
    const context = this.turnContext
    const delivered = this.segmentsSent
    this.turnId = null
    this.segmentsSent = 0

    if (!text.trim()) {
      this.setState('idle')
      if (delivered > 0) {
        // Ending a conversation is not a failure. Every sentence already left
        // as a segment, and the recogniser was reset after each one, so this
        // closing transcript is empty by design.
        this.options.notify(VOICE_EVENTS.outcome, {
          status: 'completed',
          turnId,
          segments: delivered,
        } satisfies VoiceActionOutcome)
        return
      }
      this.options.notify(VOICE_EVENTS.outcome, {
        status: 'rejected',
        turnId,
        reason: 'unrecognized',
        message: 'Nothing was heard.',
      } satisfies VoiceActionOutcome)
      return
    }

    // Standalone LFM3 mode: a spoken command goes to the local model and the
    // allow-listed task-management tools only. The deterministic parser and the
    // agent-backed action service are not used, so nothing here can start or
    // message a coding agent.
    if (mode === 'command' && this.isStandaloneMode()) {
      await this.runStandalone(turnId, text, context)
      return
    }

    const interpretation = interpretTranscript(text, mode)
    if (interpretation.kind === 'dictation') {
      this.setState('idle')
      this.options.notify(VOICE_EVENTS.dictate, { turnId, text: interpretation.text })
      this.options.notify(VOICE_EVENTS.outcome, {
        status: 'dictation',
        turnId,
        text: interpretation.text,
      } satisfies VoiceActionOutcome)
      return
    }
    if (interpretation.kind === 'unrecognized') {
      this.setState('idle')
      this.options.notify(VOICE_EVENTS.outcome, {
        status: 'rejected',
        turnId,
        reason: 'unrecognized',
        // Naming the mode is the missing half: this only happens on the
        // global shortcut, and the user has no way to know that.
        message: `“${interpretation.transcript}” is not one of the spoken commands. To dictate it instead, use the microphone beside a message box.`,
      } satisfies VoiceActionOutcome)
      return
    }

    await this.runProposal(turnId, interpretation.proposal, context, false)
  }

  private onEngineStatus(status: VoiceEngineStatus): void {
    this.engine = status
    if (status.state === 'ready') {
      if (this.state === 'disabled' || this.state === 'model_needed' || this.state === 'error') {
        this.setState('idle')
      }
    } else if (status.state === 'engine_missing' || status.state === 'model_missing') {
      this.setState('model_needed')
    } else if (status.state === 'error') {
      this.setState('error')
    }
    void this.broadcastStatus()
  }

  private onWorkerError(message: string, code?: string): void {
    this.log('error', { turn: this.turnId ?? undefined, code, message })
    if (this.turnId) {
      this.options.notify(VOICE_EVENTS.outcome, {
        status: 'rejected',
        turnId: this.turnId,
        reason: 'failed',
        message,
      } satisfies VoiceActionOutcome)
      this.turnId = null
    }
    this.options.notify(VOICE_EVENTS.error, { message, code })
    this.setState('idle')
  }

  // ── Confirmation queue ────────────────────────────────────

  private async runProposal(
    turnId: string,
    proposal: VoiceIntentProposal,
    context: VoiceUiContext,
    confirmed: boolean
  ): Promise<void> {
    this.setState(confirmed ? 'executing' : 'transcribing')
    const outcome = await this.actions.apply(turnId, proposal, context, confirmed)

    if (outcome.status === 'needs_confirmation') {
      this.pending.set(turnId, { proposal: outcome.proposal, context })
      this.setState('awaiting_confirmation')
      this.options.notify(VOICE_EVENTS.outcome, outcome)
      return
    }
    this.pending.delete(turnId)
    // The card is shown before the speech starts, so the user reads the result
    // even when nothing is spoken.
    this.options.notify(VOICE_EVENTS.outcome, outcome)
    await this.afterExecuted(turnId, outcome)
  }

  /**
   * What happens to a finished command (design §5.7).
   *
   * A question to the agent has no answer yet, so the turn waits. Everything
   * else has its short result spoken, if the user asked for that.
   */
  private async afterExecuted(turnId: string, outcome: VoiceActionOutcome): Promise<void> {
    if (outcome.status !== 'executed') {
      this.setState('idle')
      return
    }

    if (outcome.intent === 'reply_to_agent' && outcome.taskId) {
      // Remember which turn asked, so the answer that arrives minutes later is
      // matched to this turn and no other agent answer is read out.
      this.speech.expectAnswer(outcome.taskId, turnId)
      this.setState('waiting_for_agent')
      this.armAnswerTimer(outcome.taskId)
      return
    }

    const source = outcome.intent === 'read_last_answer' ? 'read_last_answer' : 'action_result'
    const spoken = await this.speech.speak({
      text: outcome.message,
      source,
      voiceTurnId: turnId,
      ...(outcome.taskId ? { taskId: outcome.taskId } : {}),
    })
    // `speak` moves the state to `speaking` itself when it starts.
    if (!spoken) this.setState('idle')
  }

  /**
   * The user spoke a sentence and it was sent to an agent.
   *
   * This is what closes the loop in a conversation: the answer that comes back
   * is read aloud, exactly as it is for a spoken command. `taskId` is absent
   * when the sender does not know it — the Mastermind drawer sends on its own
   * behalf — and then the next answer to arrive is taken as the reply.
   */
  expectSpokenAnswer(turnId: string, taskId?: string): void {
    if (taskId) this.speech.expectAnswer(taskId, turnId)
    else this.speech.expectAnyAnswer(turnId)
  }

  /**
   * The user typed a message rather than speaking it.
   *
   * An expectation says "an answer from this task is the reply to something
   * said out loud". A typed message makes that untrue: the answer that comes
   * back is the reply to the typing. Both the named expectation and the
   * unnamed one are dropped, because the unnamed one matches any task at all.
   */
  forgetSpokenAnswer(taskId?: string): void {
    if (taskId) this.speech.forgetAnswer(taskId)
    this.speech.forgetAnyAnswer()
  }

  /**
   * The agent is writing an answer. Reads it aloud as it arrives.
   *
   * Called for every transcript change, so it must be cheap and must decide for
   * itself whether this answer may be spoken at all.
   */
  /**
   * True while the microphone is open.
   *
   * Speaking follows listening. If the user has stopped listening, 20x has
   * stopped being spoken to, and an answer that arrives after that is read to
   * nobody — it talks over whatever the user turned their attention to.
   */
  private isListening(): boolean {
    // An LFM3 turn also ends by itself, at a pause. An answer may not begin in
    // the middle of the user's sentence, nor while that sentence is worked on.
    if (this.turnId && this.turnMode === 'command' && this.isStandaloneMode()) {
      return this.lfm3Turn !== null && !this.lfm3Turn.detector.heard
    }
    return this.turnId !== null
  }

  async streamAgentAnswer(taskId: string, parts: VoiceAnswerPart[]): Promise<void> {
    if (parts.length === 0) return
    // Not listening, and not already reading this answer: stay quiet. An answer
    // that began while the microphone was open is allowed to finish.
    if (!this.isListening() && this.speech.streamingTaskId !== taskId) return
    // A passage must not even be opened for an answer the user talked over.
    // Opening one consumes the expectation left by the sentence that
    // interrupted it, and then 20x starts reading the old answer again.
    if (this.speech.audibleParts(taskId, parts).length === 0) return
    if (this.speech.streamingTaskId !== taskId) {
      if (!(await this.speech.beginStreamingAnswer(taskId, parts))) return
    }
    // The last check against hearing 20x as the user (see `isReplyEcho`).
    if (this.lfm3Turn) this.lfm3Turn.interrupted = parts.map((part) => part.content).join(' ')
    this.speech.pushStreamingAnswer(taskId, parts)
  }

  /** The agent has stopped. Reads out whatever is left of the answer. */
  finishAgentAnswer(taskId: string, parts: VoiceAnswerPart[]): boolean {
    if (this.speech.streamingTaskId !== taskId) return false
    this.speech.pushStreamingAnswer(taskId, parts, true)
    this.speech.endStreamingAnswer(taskId)
    return true
  }

  /** The messages of an answer the user has not already talked over. */
  audibleAnswerParts(taskId: string, parts: VoiceAnswerPart[]): VoiceAnswerPart[] {
    return this.speech.audibleParts(taskId, parts)
  }

  /** Speaks one finished agent answer. Called from the agent status stream. */
  async speakAgentAnswer(taskId: string, text: string): Promise<boolean> {
    if (!this.isListening()) {
      this.speech.forgetAnswer(taskId)
      if (this.state === 'waiting_for_agent') this.setState('idle')
      return false
    }
    if (this.lfm3Turn) this.lfm3Turn.interrupted = text
    const spoken = await this.speech.speakAgentAnswer(taskId, text)
    if (!spoken && this.state === 'waiting_for_agent') this.setState('idle')
    return spoken
  }

  /**
   * A question that is never answered must not leave the indicator waiting for
   * ever.
   */
  private armAnswerTimer(taskId: string): void {
    this.clearAnswerTimer()
    this.answerTimer = setTimeout(() => {
      this.speech.forgetAnswer(taskId)
      if (this.state === 'waiting_for_agent') this.setState('idle')
    }, VOICE_ANSWER_WAIT_MS)
    this.answerTimer.unref?.()
  }

  private clearAnswerTimer(): void {
    if (this.answerTimer) clearTimeout(this.answerTimer)
    this.answerTimer = null
  }

  /**
   * Runs a proposal the user confirmed on screen. `choice` carries the record
   * the user picked when the spoken reference matched more than one.
   */
  async confirm(turnId: string, choice?: { taskId?: string; agentName?: string }): Promise<void> {
    const entry = this.pending.get(turnId)
    if (!entry) {
      this.options.notify(VOICE_EVENTS.outcome, {
        status: 'rejected',
        turnId,
        reason: 'stale_turn',
        message: 'That request is no longer active.',
      } satisfies VoiceActionOutcome)
      return
    }
    this.pending.delete(turnId)
    if (entry.proposal.intent.type === 'lfm3_tool') {
      await this.runStandaloneConfirmed(turnId, entry.proposal, entry.context)
      return
    }
    const proposal = choice ? applyChoice(entry.proposal, choice) : entry.proposal
    await this.runProposal(turnId, proposal, entry.context, true)
  }

  /** The user dismissed the confirmation card. Nothing runs. */
  dismiss(turnId: string): void {
    const entry = this.pending.get(turnId)
    if (entry?.proposal.intent.type === 'lfm3_tool') {
      const text = [STANDALONE_MESSAGE_TOOL, STANDALONE_HANDOFF_TOOL].includes(entry.proposal.intent.tool) ? 'Cancelled. Nothing was sent.' : 'Cancelled. Nothing was changed.'
      this.chat.addEntry({ role: 'assistant', text })
      this.chat.addTurn([
        { role: 'user', content: entry.proposal.transcript },
        { role: 'assistant', content: text, ...cancelledMessage(entry.proposal) },
      ])
      this.emitConversation()
    }
    this.pending.delete(turnId)
    // A turn opened since then is left alone.
    if (!this.turnId) this.setState('idle')
    this.options.notify(VOICE_EVENTS.outcome, { status: 'cancelled', turnId } satisfies VoiceActionOutcome)
  }

  // ── Standalone LFM3 tool calling ──────────────────────────

  /**
   * On whenever LFM3 Audio is the active speech model, unless the user opted
   * out. The renderer receives the same answer in the snapshot, so the top-bar
   * microphone starts a command turn exactly when this loop will take it.
   */
  isStandaloneMode(): boolean {
    return isVoiceStandaloneActive({
      activeModelId: this.activeModelId(),
      setting: this.options.db.getSetting(VOICE_SETTING_KEYS.standaloneTools),
      customModelDir: this.options.db.getSetting(VOICE_SETTING_KEYS.customModelDir),
    })
  }

  /**
   * The loop for one request. Its side effects are the guarded MCP caller below
   * and the confirmed text for Mastermind, which the window sends; of the agent
   * manager it sees only whether a message can be sent.
   */
  private standaloneLoop(turnId: string, abort: AbortController | null, reply: Lfm3Reply): VoiceStandaloneToolLoop | { error: string } {
    const mcp = this.options.taskMcpCall
    if (!mcp) {
      this.log('tools offered', { turn: turnId, count: 0 })
      return { error: 'Task tools are not available.' }
    }
    let generate = this.options.standaloneGenerate
    if (!generate) {
      const client = this.lfm3
      if (!client) {
        return { error: 'LFM3 is not ready. Check Voice settings.' }
      }
      generate = (request) => this.generateWithLfm3(client, turnId, request, abort, reply)
    }
    return new VoiceStandaloneToolLoop({
      generate,
      // Defence in depth: the loop validates every call already, and this
      // caller refuses anything outside the allow-list a second time.
      callTool: async (name, args) => {
        if (!findStandaloneTool(name) || name === STANDALONE_HANDOFF_TOOL) throw new Error(`The tool ${name} is not allowed in standalone voice mode.`)
        return mcp(name, args)
      },
      agentState: (taskId) => this.messageTarget(taskId),
      mastermind: {
        state: () => this.mastermindState(),
        open: () => this.notifyWindow({ requestId: createId() }),
        send: (text) => this.sendToMastermind(turnId, text),
      },
      quickCreate: () => this.options.db.getSetting(VOICE_SETTING_KEYS.quickCreate) === 'true',
      onEvent: (event, fields) => this.log(event, { turn: turnId, ...fields }),
    })
  }

  /**
   * Whether a spoken message may go to this task. `send_message` creates a
   * session when there is none to resume, so a task that never had one is
   * refused: voice does not start agents.
   */
  private messageTarget(taskId: string): StandaloneAgentState {
    const task = this.options.db.getTask(taskId)
    if (!task) return 'none'
    const live = this.options.agents.findSessionByTaskId(taskId)
    // A triage session only picks an agent. It is not the agent on the task.
    if (live && !live.session.isTriageSession) {
      return this.options.agents.getSessionStatus(live.sessionId)?.status === 'waiting_approval' ? 'waiting' : 'ready'
    }
    return task.agent_id && task.session_id && !live ? 'ready' : 'none'
  }

  /**
   * Whether Mastermind can take a request. An agent that asked a question may
   * look idle (Claude Code ends its turn to ask), so the transcript is read too.
   */
  private mastermindState(): StandaloneMastermindState {
    if (!this.options.db.getAgents().length) return 'no_agent'
    const live = this.options.agents.findSessionByTaskId(MASTERMIND_SESSION_ID)
    if (!live) return 'ready'
    if (this.options.agents.getSessionStatus(live.sessionId)?.status === 'waiting_approval') return 'waiting'
    const asked = this.options.db.getTranscriptPartsSinceLastUserMessage(MASTERMIND_SESSION_ID).some((part) => part.partType === 'question')
    return asked ? 'waiting' : 'ready'
  }

  /** The desktop window only: a phone must not send the text a second time. */
  private notifyWindow(request: VoiceMastermindRequest): void {
    ;(this.options.notifyRenderer ?? this.options.notify)(VOICE_EVENTS.mastermind, request)
  }

  /**
   * Gives a confirmed request to the Mastermind drawer, which starts its session
   * when there is none and sends the text as if it had been typed there.
   */
  private async sendToMastermind(turnId: string, text: string): Promise<VoiceMastermindResult> {
    const requestId = createId()
    const result = await new Promise<VoiceMastermindResult>((resolve) => {
      const timer = setTimeout(() => this.mastermindResult(requestId, 'unknown'), MASTERMIND_SEND_TIMEOUT_MS + MASTERMIND_ANSWER_GRACE_MS)
      timer.unref?.()
      this.handoffs.set(requestId, (value) => {
        clearTimeout(timer)
        resolve(value)
      })
      this.notifyWindow({ requestId, text, expiresAt: Date.now() + MASTERMIND_SEND_TIMEOUT_MS })
    })
    // Asked by voice, so the answer may be read aloud like any other.
    if (result === 'sent') this.expectSpokenAnswer(turnId, MASTERMIND_SESSION_ID)
    return result
  }

  /** The window says what became of a request. Only the first answer counts. */
  mastermindResult(requestId: string, result: VoiceMastermindResult): void {
    const settle = this.handoffs.get(requestId)
    this.handoffs.delete(requestId)
    settle?.(result)
  }

  /**
   * One model step through the warm worker. A direct answer is spoken while it
   * is generated: the first audio reaches the speaker about a second after the
   * decision, instead of after the whole reply and a separate TTS pass.
   */
  private async generateWithLfm3(
    client: Lfm3WorkerClient,
    turnId: string,
    request: Parameters<StandaloneGenerate>[0],
    abort: AbortController | null,
    reply: Lfm3Reply
  ): Promise<string | StandaloneSpokenReply> {
    let speechId: string | null = null
    let replyEntry: string | null = null
    let replyText = ''
    const onAudio = (chunk: { pcm: Buffer; sampleRate: number }): void => {
      if (abort?.signal.aborted) return
      if (!speechId) {
        speechId = this.speech.openExternalSpeech({
          source: 'voice_chat',
          voiceTurnId: turnId,
          sampleRate: chunk.sampleRate,
          // Barge-in, Escape or a new turn stops the generation as well.
          onCancel: () => abort?.abort(),
        })
        if (!speechId) return
        this.noteFirstAudio()
      }
      this.speech.pushExternalSpeech(speechId, chunk.pcm, chunk.sampleRate)
    }
    try {
      const result = await client.chat(
        {
          messages: request.messages,
          tools: request.tools,
          speak: Boolean(request.speak),
          speakSystem: STANDALONE_SPEAK_PROMPT,
          voice: this.speech.lfm3Voice?.(),
          ...(request.prefix ? { prefix: request.prefix } : {}),
          ...(request.answerOnly ? { answerOnly: true } : {}),
          maxTokens: 600,
          maxSeconds: 30,
        },
        {
          ...(abort ? { signal: abort.signal } : {}),
          onText: (delta) => {
            replyText += delta
            reply.text = replyText
            if (!replyEntry) replyEntry = this.chat.addEntry({ role: 'assistant', text: replyText, pending: true })
            else this.chat.updateEntry(replyEntry, { text: replyText })
            this.emitConversation()
          },
          onAudio,
        }
      )
      if (speechId) this.speech.endExternalSpeech(speechId)
      if (replyEntry) this.chat.removeEntry(replyEntry)
      console.info(
        '[voice] LFM3 step',
        JSON.stringify({ kind: result.kind, ms: result.ms, decisionMs: result.decisionMs, speakPrefillMs: result.speakPrefillMs, firstAudioMs: result.firstAudioMs })
      )
      if (result.kind === 'tool_call') return result.text
      // Spoken only if the audio actually reached the speaker.
      if (result.spoken && speechId) return { kind: 'spoken', text: result.text }
      return result.text
    } catch (err) {
      if (speechId) this.speech.endExternalSpeech(speechId, abort?.signal.aborted ? undefined : String(err))
      if (replyEntry) this.chat.removeEntry(replyEntry)
      throw err
    }
  }

  private async runStandalone(turnId: string, transcript: string, context: VoiceUiContext): Promise<void> {
    // Stays in `transcribing` while the model decides, exactly like an
    // unconfirmed proposal, so a confirmation card can still follow.
    this.setState('transcribing')
    const abort = new AbortController()
    this.lfm3Abort = abort
    this.lfm3AbortTurnId = turnId
    this.chat.addEntry({ role: 'user', text: transcript })
    this.emitConversation()
    const history = this.chat.history()
    const reply = this.newReply(turnId, transcript)
    this.reply = reply
    const loop = this.standaloneLoop(turnId, abort, reply)
    const outcome: StandaloneOutcome =
      'error' in loop
        ? { status: 'rejected', turnId, reason: 'failed', message: loop.error }
        : await loop.run(turnId, transcript, history, {
            speak: true,
            signal: abort.signal,
            cardOpen: [...this.pending.values()].some((entry) => entry.proposal.intent.type === 'lfm3_tool'),
          })
    if (this.lfm3Abort === abort) this.lfm3Abort = null
    if (abort.signal.aborted) {
      // The user cut it short (barge-in, Escape, a new turn). Another turn may
      // be open by now, so its state is left alone.
      this.recordCutTurn(reply, outcome)
      return
    }
    await this.finishStandalone(turnId, outcome, context, reply)
  }

  private async runStandaloneConfirmed(
    turnId: string,
    proposal: VoiceIntentProposal,
    context: VoiceUiContext
  ): Promise<void> {
    const reply = this.newReply(turnId, proposal.transcript)
    // The user may already be talking about something else. The confirmed
    // change is still made, but its result is shown, not spoken over them.
    if (this.turnId || this.lfm3Abort) {
      reply.cut = { reason: 'interrupted', heard: '' }
      this.recordCutTurn(reply, await this.runConfirmedCall(turnId, proposal, reply))
      return
    }
    this.setState('executing')
    // The result is spoken now, over whatever LFM3 was still saying.
    this.cutReply('interrupted')
    this.reply = reply
    // Only silences the result. The confirmed call itself always completes.
    const abort = new AbortController()
    this.lfm3Abort = abort
    this.lfm3AbortTurnId = turnId
    // Time this step from the confirmation, not from when the words ended:
    // the wait for the user's click is not model latency.
    if (this.lfm3) {
      this.lfm3TurnEndedAt = Date.now()
      this.lfm3AsrMs = 0
      this.firstAudioAt = 0
    }
    const outcome = await this.runConfirmedCall(turnId, proposal, reply)
    if (this.lfm3Abort === abort) this.lfm3Abort = null
    if (abort.signal.aborted) {
      this.recordCutTurn(reply, outcome)
      return
    }
    await this.finishStandalone(turnId, outcome, context, reply)
  }

  private async runConfirmedCall(
    turnId: string,
    proposal: VoiceIntentProposal,
    reply: Lfm3Reply
  ): Promise<StandaloneOutcome> {
    const loop = this.standaloneLoop(turnId, null, reply)
    if ('error' in loop) return { status: 'rejected', turnId, reason: 'failed', message: loop.error }
    return loop.runConfirmed(turnId, proposal)
  }

  private async finishStandalone(
    turnId: string,
    outcome: StandaloneOutcome,
    context: VoiceUiContext,
    reply: Lfm3Reply
  ): Promise<void> {
    if (outcome.status === 'needs_confirmation') {
      // Remembered once the user has confirmed or cancelled it.
      this.chat.dropTurn(reply.memoryTurn)
      this.reply = null
      // The window shows one card. An older one is gone with this one.
      this.pending.clear()
      this.pending.set(turnId, { proposal: outcome.proposal, context })
      this.chat.addEntry({ role: 'assistant', text: outcome.say ?? `${outcome.proposal.summary}? Confirm on screen.`, tools: [outcome.proposal.intent.type === 'lfm3_tool' ? outcome.proposal.intent.tool : ''] })
      this.emitConversation()
      this.setState('awaiting_confirmation')
      this.options.notify(VOICE_EVENTS.outcome, outcome)
      if (outcome.say && !outcome.spoken) await this.speech.speak({ text: outcome.say, source: 'voice_chat', voiceTurnId: turnId })
      return
    }
    if (outcome.status === 'executed' || outcome.status === 'rejected') {
      this.chat.setTurn(reply.memoryTurn, outcome.history ?? [])
      // A spoken reply keeps its own words: the message is a shortened copy.
      if (!outcome.spoken) reply.text = outcome.message
      reply.factual = !outcome.spoken && Boolean(outcome.steps?.length)
      reply.complete = Boolean(outcome.spoken)
      reply.entryId = this.chat.addEntry({
        role: 'assistant',
        text: outcome.message,
        ...(outcome.steps?.length ? { tools: outcome.steps.map((step) => step.tool) } : {}),
        ...(outcome.status === 'rejected' ? { error: true } : {}),
      })
    }
    if (outcome.status !== 'executed' && outcome.status !== 'rejected') {
      this.options.notify(VOICE_EVENTS.outcome, outcome)
      this.setState('idle')
      return
    }
    // A reply the model did not speak yet (a grounded result, a refusal or an
    // error) is spoken now with the same LFM3 voice, before the outcome is
    // sent, so the renderer knows a reply is playing when it sees the outcome.
    let spoken = Boolean(outcome.spoken)
    if (!spoken) {
      spoken = await this.speech.speak({
        text: outcome.message,
        source: 'voice_chat',
        voiceTurnId: turnId,
        ...(outcome.status === 'executed' && outcome.taskId ? { taskId: outcome.taskId } : {}),
      })
    }
    // Nothing was said, so nothing can be interrupted.
    if (!spoken) reply.complete = true
    // The timings are complete once the reply has been produced: now if the
    // model already spoke it, else when the LFM3 voice finishes it.
    if (outcome.spoken || !spoken) this.reportLatency()
    else this.latencyPending = true
    this.options.notify(VOICE_EVENTS.outcome, outcome)
    if (!spoken && this.state !== 'speaking') this.setState('idle')
    this.armLfm3IdleTimer()
  }

  // ── The LFM3 worker and conversation ──────────────────────

  /** True when the active speech model is LFM3 Audio (whatever the opt-out). */
  private isLfm3Model(): boolean {
    return Boolean(this.lfm3ModelDir) && isLfm3VoiceModelId(this.activeModelId()) &&
      !this.options.db.getSetting(VOICE_SETTING_KEYS.customModelDir)
  }

  /** "Keep talking": the turn ends at a pause and the microphone reopens after the reply. */
  private keepTalking(): boolean {
    return this.options.db.getSetting(VOICE_SETTING_KEYS.conversation) !== 'false'
  }

  /** Creates (or reuses) the warm worker for this model and prewarms it. */
  private ensureLfm3(pythonPath: string, modelDir: string): void {
    if (this.lfm3 && (this.lfm3.pythonPath !== pythonPath || this.lfm3.modelDir !== modelDir)) {
      this.stopLfm3()
    }
    if (!this.lfm3) {
      const create =
        this.options.createLfm3Client ??
        ((python: string, dir: string) =>
          new Lfm3WorkerClient({ pythonPath: python, modelDir: dir, log: (line) => console.warn(line) }))
      this.lfm3 = create(pythonPath, modelDir)
    }
    this.speech.setLfm3Client?.(this.lfm3)
    // Load the model now, while the user is still reaching for the microphone.
    // Loading takes a few seconds and happens once.
    if (this.isEnabled()) {
      const client = this.lfm3
      void client
        .start()
        .then(() =>
          client.warm([
            { system: STANDALONE_SYSTEM_PROMPT, tools: standaloneToolsForModel() },
            { system: STANDALONE_SPEAK_PROMPT },
          ])
        )
        .catch((err) => console.warn('[voice] LFM3 prewarm failed:', err instanceof Error ? err.message : err))
      this.armLfm3IdleTimer()
    }
  }

  private stopLfm3(): void {
    this.clearLfm3IdleTimer()
    this.cutReply('stopped')
    this.lfm3Abort?.abort()
    this.lfm3Abort = null
    this.lfm3Turn = null
    if (!this.lfm3) return
    this.speech.setLfm3Client?.(null)
    this.lfm3.stop()
    this.lfm3 = null
  }

  private armLfm3IdleTimer(): void {
    this.clearLfm3IdleTimer()
    if (!this.lfm3) return
    this.lfm3IdleTimer = setTimeout(() => {
      // Free the memory; the next turn starts it again while the user talks.
      if (!this.turnId && this.state !== 'speaking') this.lfm3?.stop()
    }, LFM3_IDLE_STOP_MS)
    this.lfm3IdleTimer.unref?.()
  }

  private clearLfm3IdleTimer(): void {
    if (this.lfm3IdleTimer) clearTimeout(this.lfm3IdleTimer)
    this.lfm3IdleTimer = null
  }

  /** Keeps the turn's audio, and ends the turn when the user has finished speaking. */
  private pushLfm3Audio(turnId: string, frame: Buffer): void {
    const turn = this.lfm3Turn
    if (!turn) return
    turn.lastAudioAt = Date.now()
    turn.micOpen = true
    if (turn.bytes + frame.length > LFM3_MAX_TURN_BYTES) {
      // A minute is the limit, as for the other models.
      this.endTurn(turnId, 'limit')
      return
    }
    turn.frames.push(Buffer.from(frame))
    turn.bytes += frame.length
    const { detector } = turn
    if (detector.push(frame)) this.log('speech start', { turn: turnId, ...detector.stats() })
    if (!turn.autoEnd) return
    if (detector.heard) {
      if (detector.silenceMs >= this.lfm3PauseMs()) this.endTurn(turnId, 'pause')
      return
    }
    // Counted in audio, not on the clock: when the window is busy the audio
    // arrives late, and the words of somebody who did speak are still coming.
    if (detector.audioMs < LFM3_NO_SPEECH_TIMEOUT_MS) return
    if (detector.hasSound) this.endTurn(turnId, 'unsure')
    else this.cancelTurn(turnId, detector.isDigitalSilence ? 'no_sound' : 'no_speech')
  }

  /** Ends the LFM3 turn when its audio never arrives or stops. */
  private watchLfm3Audio(): void {
    if (this.lfm3AudioTimer) clearInterval(this.lfm3AudioTimer)
    this.lfm3AudioTimer = null
    if (!this.lfm3Turn) return
    const timer = setInterval(() => {
      const turn = this.lfm3Turn
      if (!turn || turn.turnId !== this.turnId) {
        clearInterval(timer)
        return
      }
      const limit = turn.micOpen ? LFM3_NO_AUDIO_TIMEOUT_MS : LFM3_MIC_OPEN_TIMEOUT_MS
      if (Date.now() - turn.lastAudioAt < limit) return
      clearInterval(timer)
      if (turn.detector.heard) this.endTurn(turn.turnId, 'audio stopped')
      else this.cancelTurn(turn.turnId, 'no_sound')
    }, 1000)
    timer.unref?.()
    this.lfm3AudioTimer = timer
  }

  /** The renderer owns the microphone; this puts what it saw next to the turn in the log. */
  noteCapture(report: VoiceCaptureReport): void {
    if (report.event === 'held') {
      // Sent all through an answer, and nothing to log.
      if (this.lfm3Turn) this.lfm3Turn.lastAudioAt = Date.now()
      return
    }
    if (report.event === 'open' && this.lfm3Turn) {
      this.lfm3Turn.micOpen = true
      this.lfm3Turn.lastAudioAt = Date.now()
    }
    this.log(`mic ${report.event}`, { turn: this.turnId ?? undefined, device: report.device, detail: report.detail })
  }

  private isLfm3Loading(): boolean {
    return this.lfm3?.state === 'starting' || this.lfm3?.state === 'stopped'
  }

  /** Recognises the finished LFM3 turn and hands the words on. */
  private async recogniseLfm3Turn(turnId: string): Promise<void> {
    const turn = this.lfm3Turn
    this.lfm3Turn = null
    const client = this.lfm3
    this.lfm3TurnEndedAt = Date.now()
    this.lfm3AsrMs = 0
    this.firstAudioAt = 0
    if (!turn || !client) {
      await this.onFinal(turnId, '')
      return
    }
    const abort = new AbortController()
    this.lfm3Abort = abort
    this.lfm3AbortTurnId = turnId
    let text = ''
    try {
      const loading = this.isLfm3Loading()
      this.log('submit', { turn: turnId, audioMs: Math.round(turn.bytes / 32), worker: client.state })
      await client.start()
      // `setState` drops a repeated state, and only the detail changes here.
      if (loading && turnId === this.turnId) {
        this.options.notify(VOICE_EVENTS.state, { state: this.state, turnId, seq: this.stateSeq })
      }
      const result = await client.asr(Buffer.concat(turn.frames), { signal: abort.signal, timeoutMs: LFM3_ASR_TIMEOUT_MS })
      text = result.text
      this.log('recognised', { turn: turnId, ms: Date.now() - this.lfm3TurnEndedAt, chars: text.length })
    } catch (err) {
      if (this.lfm3Abort === abort) this.lfm3Abort = null
      if (abort.signal.aborted || (err instanceof Lfm3WorkerError && err.code === 'cancelled')) return
      if (turnId !== this.turnId) return
      const message = `LFM3 could not hear that: ${err instanceof Error ? err.message : String(err)}`.slice(0, 300)
      this.log('error', { turn: turnId, message })
      this.turnId = null
      this.chat.addEntry({ role: 'assistant', text: message, error: true })
      this.emitConversation()
      this.options.notify(VOICE_EVENTS.outcome, { status: 'rejected', turnId, reason: 'failed', message } satisfies VoiceActionOutcome)
      this.setState('idle')
      return
    }
    if (this.lfm3Abort === abort) this.lfm3Abort = null
    this.lfm3AsrMs = Date.now() - this.lfm3TurnEndedAt
    if (abort.signal.aborted) return
    if (turn.interrupted && isReplyEcho(text, turn.interrupted)) {
      this.log('ignored', { turn: turnId, reason: 'LFM3 heard itself' })
      text = ''
    }
    await this.onFinal(turnId, text)
  }

  private firstAudioAt = 0

  private noteFirstAudio(): void {
    if (!this.firstAudioAt) this.firstAudioAt = Date.now()
  }

  private latency: VoiceTurnLatency | undefined
  /** The reply is still being spoken; report the timings when it ends. */
  private latencyPending = false

  private reportLatency(): void {
    this.latencyPending = false
    if (!this.lfm3TurnEndedAt) return
    const now = Date.now()
    this.latency = {
      asrMs: this.lfm3AsrMs,
      firstAudioMs: this.firstAudioAt ? this.firstAudioAt - this.lfm3TurnEndedAt : null,
      totalMs: now - this.lfm3TurnEndedAt,
    }
    console.info('[voice] LFM3 turn latency', JSON.stringify(this.latency))
    this.lfm3TurnEndedAt = 0
    this.emitConversation()
  }

  /** The conversation as the overlay shows it. */
  getConversation(): VoiceConversationEvent {
    return { entries: this.chat.view(), ...(this.latency ? { latency: this.latency } : {}) }
  }

  /** "New conversation": forgets the history and clears the overlay. */
  clearConversation(): VoiceConversationEvent {
    this.chat.clear()
    this.latency = undefined
    this.emitConversation()
    return this.getConversation()
  }

  private emitConversation(): void {
    this.options.notify(VOICE_EVENTS.conversation, this.getConversation())
  }

  // ── LFM3 Python runtime ───────────────────────────────────

  getLfm3Runtime(): VoiceLfm3RuntimeStatus {
    return this.lfm3Runtime
  }

  /**
   * Looks for a working LFM3 Python (settings, `VOICE_LFM3_PYTHON`, the app
   * data directory, development layouts) and points the workers at it.
   */
  async refreshLfm3Runtime(): Promise<VoiceLfm3RuntimeStatus> {
    if (this.lfm3Runtime.installing) return this.lfm3Runtime
    if (!this.lfm3Detecting) {
      const settingPath = this.options.db.getSetting(VOICE_SETTING_KEYS.lfm3Python) ?? ''
      const detect =
        this.options.detectLfm3Runtime ??
        ((path: string) =>
          detectLfm3Runtime({
            settingPath: path,
            envPath: process.env.VOICE_LFM3_PYTHON,
            userDataDir: this.userDataDir,
            appPath: typeof app?.getAppPath === 'function' ? app.getAppPath() : null,
          }))
      this.lfm3Detecting = detect(settingPath)
        .catch((err): VoiceLfm3RuntimeStatus => ({
          ...this.lfm3Runtime,
          ready: false,
          pythonPath: null,
          error: err instanceof Error ? err.message : String(err),
        }))
        .finally(() => {
          this.lfm3Detecting = null
        })
    }
    const status = await this.lfm3Detecting
    this.applyLfm3Runtime(status)
    return this.lfm3Runtime
  }

  private applyLfm3Runtime(status: VoiceLfm3RuntimeStatus): void {
    const pythonPath = status.ready ? status.pythonPath : null
    const previousError = this.lfm3Runtime.error
    this.lfm3Runtime = { ...status, installing: false, percent: 0, log: this.lfm3Runtime.log }
    if (pythonPath && pythonPath !== this.lfm3PythonPath) {
      console.log(`[voice] LFM3 Python runtime: ${pythonPath} (${status.source}, mlx-vlm ${status.mlxVlmVersion})`)
    } else if (!pythonPath && (this.lfm3PythonPath || status.error !== previousError)) {
      console.warn(
        `[voice] LFM3 Python runtime not found: ${status.error ?? 'unknown reason'} Checked: ${status.checked.join(', ') || 'nothing'}`
      )
    }
    if (pythonPath !== this.lfm3PythonPath) {
      this.lfm3PythonPath = pythonPath
      if (!pythonPath) this.stopLfm3()
    }
    // Injected workers in tests and embedders may not expose the optional MLX path setter.
    this.worker.setLfm3PythonPath?.(this.lfm3PythonPath)
    this.options.notify(VOICE_EVENTS.lfm3Runtime, this.lfm3Runtime)
  }

  /** Stores the Python the user chose ('' = find it automatically) and loads LFM3 with it. */
  async setLfm3PythonPath(path: string): Promise<VoiceLfm3RuntimeStatus> {
    this.options.db.setSetting(VOICE_SETTING_KEYS.lfm3Python, path.trim())
    return this.reloadLfm3Runtime()
  }

  /** "Detect again": looks for the runtime and, when LFM3 is selected, loads it. */
  async reloadLfm3Runtime(): Promise<VoiceLfm3RuntimeStatus> {
    this.lfm3PythonPath = null
    await this.refreshLfm3Runtime()
    await this.reprepareForLfm3()
    return this.lfm3Runtime
  }

  /** With LFM3 selected and voice on, loads the model with the current runtime and tells the renderer. */
  private async reprepareForLfm3(): Promise<void> {
    if (this.isEnabled() && isLfm3VoiceModelId(this.activeModelId())) {
      this.worker.unload()
      await this.prepareEngine()
    }
    await this.broadcastStatus()
  }

  /**
   * One-click setup: creates `<userData>/lfm3-runtime/venv` with the pinned
   * mlx-vlm, then loads LFM3 with it. Progress goes out as
   * `VOICE_EVENTS.lfm3Runtime`.
   */
  async installLfm3Runtime(): Promise<VoiceLfm3RuntimeStatus> {
    if (this.lfm3Runtime.installing) return this.lfm3Runtime
    const emit = (patch: Partial<VoiceLfm3RuntimeStatus>): void => {
      this.lfm3Runtime = { ...this.lfm3Runtime, ...patch }
      this.options.notify(VOICE_EVENTS.lfm3Runtime, this.lfm3Runtime)
    }
    emit({ installing: true, percent: 0, log: '', error: null })
    const install =
      this.options.installLfm3Runtime ??
      ((onProgress: (progress: Lfm3InstallProgress) => void) => installLfm3Runtime(this.userDataDir, onProgress))
    let lastEmit = 0
    try {
      await install((progress) => {
        const log = `${this.lfm3Runtime.log}${progress.output}`.slice(-4000)
        const percent = progress.percent >= 0 ? progress.percent : this.lfm3Runtime.percent
        this.lfm3Runtime = { ...this.lfm3Runtime, log, percent }
        // pip prints a lot; the renderer needs a few updates a second at most.
        const now = Date.now()
        if (now - lastEmit > 200 || progress.percent >= 100) {
          lastEmit = now
          this.options.notify(VOICE_EVENTS.lfm3Runtime, this.lfm3Runtime)
        }
      })
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      console.warn('[voice] LFM3 runtime setup failed:', message)
      emit({ installing: false, error: message, log: `${this.lfm3Runtime.log}${message}\n`.slice(-4000) })
      throw err
    }
    this.lfm3Runtime = { ...this.lfm3Runtime, installing: false }
    // Automatic detection finds the new environment. A stored path that does
    // not work would hide it, so it is cleared.
    const stored = this.options.db.getSetting(VOICE_SETTING_KEYS.lfm3Python) ?? ''
    if (stored && stored !== this.lfm3Runtime.pythonPath) {
      const probe = await this.refreshLfm3Runtime()
      if (probe.source !== 'setting') this.options.db.setSetting(VOICE_SETTING_KEYS.lfm3Python, '')
    }
    return this.reloadLfm3Runtime()
  }

  // ── Optional runtime ──────────────────────────────────────

  getRuntime(): VoiceRuntimeStatus {
    return this.runtime
  }

  /** Reads what is installed and points the worker at it. */
  async refreshRuntime(): Promise<VoiceRuntimeStatus> {
    this.runtime = await detectVoiceRuntime(this.runtimeRootDir)
    this.worker.setRuntimeModulePath(this.runtime.modulePath)
    // The neural voice uses the same runtime. The system voice does not, so it
    // keeps working whatever this reports.
    this.speech.setRuntimeModulePath(this.runtime.modulePath)
    return this.runtime
  }

  // ── Spoken answers (design §5.7) ──────────────────────────

  ttsSnapshot(): Promise<VoiceTtsSnapshot> {
    return this.speech.snapshot()
  }

  setTtsEnabled(enabled: boolean): Promise<VoiceTtsSnapshot> {
    return this.speech.setEnabled(enabled)
  }

  setTtsEngine(engine: VoiceTtsEngineId): Promise<VoiceTtsSnapshot> {
    return this.speech.setEngine(engine)
  }

  setTtsVoice(voiceId: string): Promise<VoiceTtsSnapshot> {
    return this.speech.setVoice(voiceId)
  }

  setTtsSpeed(speed: number): Promise<VoiceTtsSnapshot> {
    return this.speech.setSpeed(speed)
  }

  setTtsMaxChars(maxChars: number): Promise<VoiceTtsSnapshot> {
    return this.speech.setMaxChars(maxChars)
  }

  setTtsSpeakActionResults(on: boolean): Promise<VoiceTtsSnapshot> {
    return this.speech.setSpeakActionResults(on)
  }

  setTtsOnlyVoiceTurns(on: boolean): Promise<VoiceTtsSnapshot> {
    return this.speech.setOnlyVoiceTurns(on)
  }

  installTtsModel(id: string): Promise<VoiceTtsSnapshot> {
    return this.speech.installModel(id)
  }

  selectTtsModel(id: string): Promise<VoiceTtsSnapshot> {
    return this.speech.selectModel(id)
  }

  removeTtsModel(id: string): Promise<VoiceTtsSnapshot> {
    return this.speech.removeModel(id)
  }

  /** Plays one short sample in the speaker the user is looking at. */
  speakPreview(voiceId: string): Promise<boolean> {
    return this.speech.speak({
      text: 'This is how 20x will read an answer to you.',
      source: 'preview',
      voiceId,
    })
  }

  /** The speak button on one message. */
  speakText(text: string, taskId?: string): Promise<boolean> {
    return this.speech.speak({ text, source: 'manual', ...(taskId ? { taskId } : {}) })
  }

  stopSpeaking(): void {
    this.cutReply('stopped')
    // `interrupt`, not `stop`: the message being read must stay unread, or the
    // agent's next few words open a new passage and start it again.
    this.speech.interrupt()
  }

  /**
   * One action installs everything voice needs: the speech runtime and, if none
   * is present yet, the default speech model. It runs only after the user asks
   * for it, and the model is loaded at the end, so nothing else is left to do
   * by hand.
   *
   * The runtime is the first 60 % of the reported progress, the model the rest.
   */
  async installRuntime(): Promise<VoiceRuntimeStatus> {
    this.runtime = { ...this.runtime, installing: true, progress: 0, error: undefined }
    this.emitSetupProgress('starting', 'Preparing…\n', 0)

    try {
      if (!(await detectVoiceRuntime(this.runtimeRootDir)).installed) {
        await installVoiceRuntime(this.runtimeRootDir, (progress) => {
          // Never report 'complete' here: the model still has to arrive.
          const stage = progress.stage === 'complete' ? 'installing' : progress.stage
          this.emitSetupProgress(stage, progress.output, Math.round(progress.percent * RUNTIME_SHARE))
        })
      }
      await this.refreshRuntime()

      // Without a model the runtime can do nothing, so fetch the default one.
      if (!(await this.resolveModel())) {
        this.setupPhase = 'model'
        this.emitSetupProgress('installing', 'Downloading the English speech model…\n', RUNTIME_PERCENT)
        try {
          await this.models.install(DEFAULT_VOICE_MODEL_ID)
          this.options.db.setSetting(VOICE_SETTING_KEYS.modelId, DEFAULT_VOICE_MODEL_ID)
        } finally {
          this.setupPhase = null
        }
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      this.setupPhase = null
      this.runtime = { ...(await detectVoiceRuntime(this.runtimeRootDir)), error: message }
      this.emitSetupProgress('error', `${message}\n`, 100)
      await this.broadcastStatus()
      throw err
    }

    await this.prepareEngine()
    this.emitSetupProgress('complete', 'Voice control is ready.\n', 100)
    await this.broadcastStatus()
    return this.runtime
  }

  /** Reports one progress line for the combined runtime + model setup. */
  private emitSetupProgress(
    stage: 'starting' | 'installing' | 'complete' | 'error',
    output: string,
    percent: number
  ): void {
    this.runtime = {
      ...this.runtime,
      installing: stage !== 'complete' && stage !== 'error',
      progress: percent / 100,
    }
    this.options.notify(VOICE_EVENTS.runtimeProgress, { stage, output, percent })
  }

  /** The model paths the worker needs, or null when nothing usable is present. */
  private resolveModel(): ReturnType<VoiceModelManager['resolve']> {
    const modelId = this.options.db.getSetting(VOICE_SETTING_KEYS.modelId) || DEFAULT_VOICE_MODEL_ID
    const customDir = this.options.db.getSetting(VOICE_SETTING_KEYS.customModelDir) || undefined
    return this.models.resolve(modelId, customDir)
  }

  /** Deletes the runtime and switches voice off, because it cannot run. */
  async removeRuntime(): Promise<VoiceRuntimeStatus> {
    this.worker.stop()
    await removeVoiceRuntime(this.runtimeRootDir)
    await this.refreshRuntime()
    this.engine = {
      state: 'engine_missing',
      message: 'The local speech runtime is not installed yet.',
    }
    this.setState(this.isEnabled() ? 'model_needed' : 'disabled')
    await this.broadcastStatus()
    return this.runtime
  }

  // ── Models ────────────────────────────────────────────────

  /** The model the worker uses, whether or not it is downloaded yet. */
  activeModelId(): string {
    return this.options.db.getSetting(VOICE_SETTING_KEYS.modelId) || DEFAULT_VOICE_MODEL_ID
  }

  listModels(): Promise<VoiceModelState[]> {
    return this.models.list(this.activeModelId())
  }

  /** Switches the model the worker uses. It must already be downloaded. */
  async selectModel(id: string): Promise<VoiceModelState[]> {
    // The worker is about to swap models, so any open turn is void.
    this.cancelTurn()
    this.options.db.setSetting(VOICE_SETTING_KEYS.modelId, id)
    // A hand-installed directory would win over the choice, so it is cleared.
    this.options.db.setSetting(VOICE_SETTING_KEYS.customModelDir, '')
    this.worker.unload()
    await this.prepareEngine()
    await this.broadcastStatus()
    return this.listModels()
  }

  async installModel(id: string): Promise<VoiceModelState> {
    this.cancelTurn()
    const state = await this.models.install(id)
    this.options.db.setSetting(VOICE_SETTING_KEYS.modelId, id)
    await this.prepareEngine()
    return state
  }

  async removeModel(id: string): Promise<VoiceModelState[]> {
    this.cancelTurn()
    await this.models.remove(id)
    if (this.activeModelId() === id) {
      // Fall back to another model that is on disk, so voice keeps working.
      const remaining = (await this.models.list()).find((m) => m.installed && m.id !== id)
      this.options.db.setSetting(VOICE_SETTING_KEYS.modelId, remaining?.id ?? DEFAULT_VOICE_MODEL_ID)
      this.worker.unload()
    }
    await this.prepareEngine()
    await this.broadcastStatus()
    return this.listModels()
  }

  async removeAllModels(): Promise<void> {
    await this.models.removeAll()
    this.worker.stop()
    this.engine = { state: 'model_missing', message: 'No speech model is installed yet.' }
    this.setState(this.isEnabled() ? 'model_needed' : 'disabled')
    await this.broadcastStatus()
  }

  async setCustomModelDir(dir: string): Promise<VoiceSnapshot> {
    this.options.db.setSetting(VOICE_SETTING_KEYS.customModelDir, dir)
    await this.prepareEngine()
    return this.snapshot()
  }

  private onModelProgress(state: VoiceModelState): void {
    this.options.notify(VOICE_EVENTS.status, { model: state })
    if (this.setupPhase !== 'model') return
    // Fold the model download into the single setup progress bar.
    this.emitSetupProgress(
      'installing',
      '',
      RUNTIME_PERCENT + Math.round(state.progress * (100 - RUNTIME_PERCENT))
    )
  }

  // ── Global shortcut (design §5.8) ─────────────────────────

  shortcut(): string {
    return this.options.db.getSetting(VOICE_SETTING_KEYS.globalShortcut) || VOICE_DEFAULT_SHORTCUT
  }

  /**
   * Registers a toggle accelerator. Electron cannot report a global key
   * release, so phase 1 uses a toggle here and a true press-and-hold only
   * inside the app window.
   */
  registerShortcut(accelerator: string): boolean {
    this.unregisterShortcut()
    if (!accelerator) return false
    try {
      const ok = globalShortcut.register(accelerator, () => {
        this.options.notify(VOICE_EVENTS.hotkey, { action: 'toggle' })
      })
      if (ok) this.registeredShortcut = accelerator
      return ok
    } catch (err) {
      console.error('[voice] shortcut registration failed', err)
      return false
    }
  }

  async setShortcut(accelerator: string): Promise<VoiceSnapshot> {
    this.options.db.setSetting(VOICE_SETTING_KEYS.globalShortcut, accelerator)
    if (this.isEnabled()) this.registerShortcut(accelerator)
    return this.snapshot()
  }

  private unregisterShortcut(): void {
    if (!this.registeredShortcut) return
    try {
      globalShortcut.unregister(this.registeredShortcut)
    } catch {
      /* the accelerator was already released */
    }
    this.registeredShortcut = null
  }

  // ── State and snapshots ───────────────────────────────────

  private setState(next: VoiceState, detail?: string): void {
    if (!canTransition(this.state, next)) {
      console.warn(`[voice] blocked transition ${this.state} -> ${next}`)
      return
    }
    if (this.state === next) return
    this.state = next
    this.stateSeq += 1
    this.options.notify(VOICE_EVENTS.state, { state: next, turnId: this.turnId, detail, seq: this.stateSeq })
  }

  getState(): VoiceState {
    return this.state
  }

  async snapshot(): Promise<VoiceSnapshot> {
    return {
      enabled: this.isEnabled(),
      engine: this.engine,
      models: await this.listModels(),
      shortcut: this.shortcut(),
      runtime: this.runtime,
      state: this.state,
      turnId: this.turnId,
      partial: this.partial,
      final: this.final,
      standalone: this.isStandaloneMode(),
      lfm3Runtime: this.lfm3Runtime,
    }
  }

  private async broadcastStatus(): Promise<void> {
    this.options.notify(VOICE_EVENTS.status, await this.snapshot())
  }
}

/**
 * What the model remembers saying. Three dots and nothing else: LFM3 reads out
 * any note such as "(interrupted)" it finds in its own words.
 */
function heardForModel(reply: Lfm3Reply): string {
  return `${reply.cut?.heard ?? ''}...`
}

function heardForUser(reply: Lfm3Reply): string {
  return `${reply.cut?.heard ?? ''}…`
}

/** Electron's app data directory; a temporary one where there is no Electron app (tests). */
function safeUserDataDir(): string {
  try {
    const dir = typeof app?.getPath === 'function' ? app.getPath('userData') : ''
    return dir || tmpdir()
  } catch {
    return tmpdir()
  }
}

/** Replaces a spoken reference with the record the user picked. */
function applyChoice(
  proposal: VoiceIntentProposal,
  choice: { taskId?: string; agentName?: string }
): VoiceIntentProposal {
  let intent: VoiceIntent = proposal.intent
  if (choice.taskId && 'taskRef' in intent) {
    intent = { ...intent, taskRef: { kind: 'id', id: choice.taskId } } as VoiceIntent
  }
  if (choice.agentName && intent.type === 'assign_agent') {
    intent = { ...intent, agentName: choice.agentName }
  }
  return { ...proposal, intent, confidence: 1 }
}

/** The microphone is blocked by the operating system. */
export const VOICE_MIC_BLOCKED = 'Microphone blocked. Allow it in System Settings, Privacy.'

function engineMessage(engine: VoiceEngineStatus): string {
  switch (engine.state) {
    case 'engine_missing':
    case 'model_missing':
    case 'error':
      return engine.message
    case 'loading':
      return 'The speech model is still loading.'
    default:
      return 'Voice is not ready.'
  }
}

/** A cancelled message keeps its target and text, for "no, I meant the other task". */
function cancelledMessage({ intent, target }: VoiceIntentProposal): Pick<StandaloneChatMessage, 'ask'> {
  if (intent.type !== 'lfm3_tool' || intent.tool !== STANDALONE_MESSAGE_TOOL || !target) return {}
  const task = { id: String(intent.arguments.task_id), title: target }
  return { ask: { action: 'message', need: 'nothing', tasks: [task], text: String(intent.arguments.text) } }
}
