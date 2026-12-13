import { create } from 'zustand'
import { settingsApi, voiceApi, voiceTtsApi } from '@/lib/ipc-client'
import { voiceCapture, type VoiceCaptureHandlers } from '@/lib/voice-capture'
import { voicePlayback } from '@/lib/voice-playback'
import { BargeInGate } from '@/lib/voice-barge-in'
import { ECHO_REFERENCE_RATE, InterruptDetector } from '@/lib/voice-interrupt-detector'
import { clearActiveComposer } from '@/lib/voice-dictation-target'
import { VOICE_SETTING_KEYS, isLfm3VoiceModelId } from '@shared/voice'
import type { VoiceTtsEngineId, VoiceTtsSnapshot } from '@shared/voice-tts'
import type {
  MicrophonePermission,
  VoiceActionOutcome,
  VoiceCandidate,
  VoiceConfirmReason,
  VoiceConversationEvent,
  VoiceEngineStatus,
  VoiceIntentProposal,
  VoiceInterruption,
  VoiceLfm3RuntimeStatus,
  VoiceModelState,
  VoiceRuntimeStatus,
  VoiceSnapshot,
  VoiceState,
  VoiceTurnMode,
  VoiceUiContext,
} from '@shared/voice'

/**
 * Renderer-side view of the voice session (design §5.3).
 *
 * The main process owns the state machine. This store mirrors it, owns the
 * microphone, and holds the confirmation card that the user must accept before
 * a task action runs.
 */

export interface VoiceConfirmation {
  turnId: string
  proposal: VoiceIntentProposal
  reason: VoiceConfirmReason
  candidates?: VoiceCandidate[]
}

export interface VoiceResultNotice {
  kind: 'ok' | 'error'
  message: string
  at: number
}

export interface VoiceRuntimeInstall {
  running: boolean
  percent: number
  /** The last few npm lines, so a failure is readable. */
  log: string
  error: string | null
}

interface VoiceStoreState {
  available: boolean
  enabled: boolean
  /** The optional local speech runtime. Voice UI stays hidden without it. */
  runtime: VoiceRuntimeStatus
  install: VoiceRuntimeInstall
  state: VoiceState
  engine: VoiceEngineStatus
  models: VoiceModelState[]
  shortcut: string
  permission: MicrophonePermission
  turnId: string | null
  mode: VoiceTurnMode
  partial: string
  final: string
  level: number
  confirmation: VoiceConfirmation | null
  result: VoiceResultNotice | null
  /** What the microphone heard during a test in settings. */
  testTranscript: string
  /** Keep the microphone open and send each sentence after a pause. */
  conversation: boolean
  /** Sentences already sent in the open conversation, newest last. */
  sentSentences: string[]
  /**
   * LFM3 Audio is the active model and standalone tool calling is on. The
   * top-bar microphone and the global shortcut then start a `command` turn that
   * goes to LFM3 directly instead of dictating into Mastermind. Main decides
   * this and sends it in every snapshot.
   */
  standalone: boolean
  /**
   * The LFM3 voice conversation: the user's words and LFM3's replies, newest
   * last, and the timings of the last turn. Main owns it.
   */
  chat: VoiceConversationEvent
  /** When `chat` last changed (ms). The overlay hides it after a quiet spell. */
  chatUpdatedAt: number
  /**
   * A continuous LFM3 conversation is open ("Keep talking"): the microphone
   * reopens after each spoken reply until the user stops, cancels or goes quiet.
   */
  chatSession: boolean
  /**
   * The microphone is open while LFM3 prepares and speaks its reply, so the
   * user can interrupt by talking. No turn is open then (`turnId` is null).
   */
  replyMic: boolean
  /** The open microphone delivers no frames, or only zeros. */
  micSilent: boolean
  /** A turn was asked for and the microphone is not open yet. Slow while the app starts. */
  micOpening: boolean
  /** The words are in, and wait for the LFM3 model to load. */
  modelLoading: boolean
  /** Set by the component that should receive dictated text. */
  contextProvider: (() => VoiceUiContext) | null
  /**
   * The Python runtime LFM3 Audio runs in. Null until main reports it (and in
   * builds without voice).
   */
  lfm3Runtime: VoiceLfm3RuntimeStatus | null

  // ── Spoken answers ──────────────────────────────────────
  /** Null until the first snapshot arrives. */
  tts: VoiceTtsSnapshot | null
  speaking: boolean
  /**
   * The passage being spoken. Nothing draws it while it plays; the speak
   * button on a message reads it to know which message is the one being read.
   */
  speechText: string

  initialize: () => Promise<void>
  refreshRuntime: () => Promise<VoiceRuntimeStatus>
  /** Looks for the LFM3 Python runtime again; with LFM3 selected, loads it. */
  detectLfm3Runtime: () => Promise<void>
  /** Uses this Python for LFM3 ('' = find it automatically). */
  setLfm3Python: (path: string) => Promise<void>
  /** One-click setup of the LFM3 Python runtime in the app data directory. */
  installLfm3Runtime: () => Promise<void>
  installRuntime: () => Promise<boolean>
  removeRuntime: () => Promise<void>
  setEnabled: (enabled: boolean) => Promise<void>
  setContextProvider: (provider: (() => VoiceUiContext) | null) => void
  /** `interruption`: the user is talking over an LFM3 reply, and `words` is the audio so far. */
  startTurn: (mode: VoiceTurnMode, interruption?: VoiceInterruption & { words: Uint8Array[] }) => Promise<void>
  /** Records one turn and shows the words in settings, changing nothing else. */
  startTest: () => Promise<void>
  clearTest: () => void
  setConversation: (on: boolean) => Promise<void>
  /** Opt in or out of standalone LFM3 tool calling. On by default with LFM3. */
  setStandaloneTools: (on: boolean) => Promise<void>
  /** "New conversation": LFM3 forgets the history. */
  clearChat: () => Promise<void>
  /** Hides the conversation and ends a continuous conversation. */
  closeChat: () => void
  endTurn: () => Promise<void>
  toggleTurn: (mode: VoiceTurnMode) => Promise<void>
  cancel: () => Promise<void>
  confirm: (choice?: { taskId?: string; agentName?: string }) => Promise<void>
  dismiss: () => Promise<void>
  clearResult: () => void
  refresh: () => Promise<void>
  requestPermission: () => Promise<MicrophonePermission>
  installModel: (id: string) => Promise<void>
  removeModel: (id: string) => Promise<void>
  selectModel: (id: string) => Promise<void>
  removeAllModels: () => Promise<void>
  setCustomModelDir: (dir: string) => Promise<void>
  setShortcut: (accelerator: string) => Promise<void>

  initializeTts: () => Promise<void>
  setTtsEnabled: (enabled: boolean) => Promise<void>
  setTtsEngine: (engine: VoiceTtsEngineId) => Promise<void>
  setTtsVoice: (voiceId: string) => Promise<void>
  setTtsSpeed: (speed: number) => Promise<void>
  setTtsMaxChars: (maxChars: number) => Promise<void>
  setTtsSpeakActionResults: (on: boolean) => Promise<void>
  setTtsOnlyVoiceTurns: (on: boolean) => Promise<void>
  installTtsModel: (id: string) => Promise<void>
  selectTtsModel: (id: string) => Promise<void>
  removeTtsModel: (id: string) => Promise<void>
  previewVoice: (voiceId: string) => Promise<void>
  speakText: (text: string, taskId?: string) => Promise<void>
  stopSpeaking: () => Promise<void>
}

const IDLE_ENGINE: VoiceEngineStatus = { state: 'model_missing', message: 'No speech model is installed yet.' }

const RUNTIME_ABSENT: VoiceRuntimeStatus = {
  installed: false,
  version: null,
  modulePath: null,
  sizeBytes: 0,
}

const NO_INSTALL: VoiceRuntimeInstall = { running: false, percent: 0, log: '', error: null }

/**
 * Voice is usable only when the optional runtime is installed, a speech model
 * is loaded, and the user turned voice on. Every voice control in the app hides
 * unless this is true, so nothing is shown that cannot work.
 */
export function selectVoiceReady(state: {
  available: boolean
  enabled: boolean
  runtime: VoiceRuntimeStatus
  engine: VoiceEngineStatus
}): boolean {
  if (!state.available || !state.enabled || state.engine.state !== 'ready') return false
  // LFM3 Audio runs in its own Python runtime and does not use the optional
  // Node speech runtime, so a ready LFM3 engine is enough. Requiring the other
  // runtime hid the top-right microphone with LFM3 selected.
  return state.runtime.installed || isLfm3Engine(state.engine)
}

/**
 * What the top-bar microphone shows.
 *
 * - `ready`: voice works; the normal microphone.
 * - `setup`: voice is on and LFM3 Audio is the selected model, but LFM3 cannot
 *   run yet (usually its Python runtime is missing). The microphone stays in
 *   the bar, marked, and opens Voice settings, instead of disappearing.
 * - `hidden`: voice is off or unavailable.
 */
export type VoiceMicAvailability = 'ready' | 'setup' | 'hidden'

export function selectVoiceMicAvailability(state: {
  available: boolean
  enabled: boolean
  runtime: VoiceRuntimeStatus
  engine: VoiceEngineStatus
  models: VoiceModelState[]
}): VoiceMicAvailability {
  if (selectVoiceReady(state)) return 'ready'
  if (!state.available || !state.enabled) return 'hidden'
  return selectLfm3Selected(state) ? 'setup' : 'hidden'
}

/** LFM3 Audio is downloaded and chosen as the speech model. */
export function selectLfm3Selected(state: { models: VoiceModelState[] }): boolean {
  return state.models.some((m) => m.active && m.installed && isLfm3VoiceModelId(m.id))
}

/** Main has not looked for the LFM3 Python yet: every finished look is ready or has an error. */
export function isLfm3RuntimeUnchecked(status: VoiceLfm3RuntimeStatus | null): boolean {
  return status !== null && !status.ready && !status.installing && status.error === null
}

/** Why the LFM3 microphone cannot start yet, in one sentence. */
export function selectLfm3Problem(state: {
  engine: VoiceEngineStatus
  lfm3Runtime: VoiceLfm3RuntimeStatus | null
}): string {
  if (state.lfm3Runtime?.installing) return 'The LFM3 runtime is being set up.'
  if (state.engine.state === 'loading' || isLfm3RuntimeUnchecked(state.lfm3Runtime)) return 'LFM3 is loading.'
  if (state.lfm3Runtime && !state.lfm3Runtime.ready) {
    return 'LFM3 needs its Python runtime.'
  }
  if (state.engine.state === 'engine_missing' || state.engine.state === 'error' || state.engine.state === 'model_missing') {
    return state.engine.message
  }
  return 'LFM3 is not ready yet.'
}

/** The fields of a snapshot the store mirrors. */
function snapshotFields(snapshot: VoiceSnapshot): Partial<VoiceStoreState> {
  return {
    enabled: snapshot.enabled,
    runtime: snapshot.runtime ?? RUNTIME_ABSENT,
    state: snapshot.state,
    engine: snapshot.engine,
    models: snapshot.models,
    shortcut: snapshot.shortcut,
    standalone: snapshot.standalone === true,
    ...(snapshot.lfm3Runtime ? { lfm3Runtime: snapshot.lfm3Runtime } : {}),
  }
}

function isLfm3Engine(engine: VoiceEngineStatus): boolean {
  return engine.state === 'ready' && engine.engine === 'lfm3-audio-mlx'
}

/** True when the runtime and a speech model are both in place. */
export function selectVoiceSetupComplete(state: {
  runtime: VoiceRuntimeStatus
  models: VoiceModelState[]
  engine: VoiceEngineStatus
}): boolean {
  if (!state.runtime.installed) return isLfm3Engine(state.engine)
  return state.engine.state === 'ready' || state.models.some((m) => m.installed)
}

function hasVoiceBridge(): boolean {
  return typeof window !== 'undefined' && typeof window.electronAPI?.voice?.getSnapshot === 'function'
}

/**
 * Spoken answers have their own gate.
 *
 * They do not need the microphone, the optional speech runtime or a downloaded
 * model, because the system voice needs none of them. A build with speech to
 * text switched off can still read an answer aloud.
 */
function hasTtsBridge(): boolean {
  return typeof window !== 'undefined' && typeof window.electronAPI?.voice?.tts?.getSnapshot === 'function'
}

/**
 * Holds the microphone back while an answer is being read, and releases it the
 * moment the user talks over it (design §5.7).
 *
 * There is one for the window, beside the single microphone and the single
 * speaker, so a turn and an answer can never disagree about who is talking.
 */
/**
 * The passage the user stopped.
 *
 * Main cannot stop instantly: the voice call blocks its process, so a `cancel`
 * is only read between sentences. Until then main keeps pushing, and each push
 * is another `speechStart` and more audio for the same passage. Naming what was
 * stopped is what makes the silence hold.
 */
let stoppedSpeechId: string | null = null

/**
 * The passage main is still filling.
 *
 * An answer is read as it is written, so the playback queue empties between one
 * sentence and the next — every single time the voice produces a sentence more
 * slowly than the sentence before it takes to play. An empty queue is therefore
 * NOT the end of the answer, and treating it as the end opened the microphone
 * gate in the middle of the answer. Everything the user then said went straight
 * to the recogniser, no barge-in was ever considered, and 20x read on.
 *
 * Main says when a passage is really finished. Until then the queue draining is
 * just a pause.
 */
let openPassageId: string | null = null

/**
 * Everything the renderer does when speech is stopped by the user: barge-in,
 * the stop button, Escape, and opening a turn. It has to be one function,
 * because a path that forgets one of these steps is a path where 20x carries
 * on talking.
 */
function stopPlaybackForUser(): void {
  stoppedSpeechId = voicePlayback.currentSpeechId ?? stoppedSpeechId
  openPassageId = null
  voicePlayback.stop()
  // The gate is opened here as well. The `speechEnd` that follows names a
  // passage that is already gone and is dropped, so nothing else would open it,
  // and a gate left holding swallows every word into the open turn.
  bargeInGate.setSpeaking(false)
  useVoiceStore.setState({ speaking: false, speechText: '' })
}

const bargeInGate = new BargeInGate({
  onBargeIn: () => {
    // Stop in this tick, before the round trip to main: the user is already
    // speaking and every further word of the answer is talking over them.
    console.info('[voice] barge-in: the user is talking, stopping', {
      wasPlaying: voicePlayback.isPlaying,
      threshold: bargeInGate.threshold,
    })
    stopPlaybackForUser()
    void voiceTtsApi.stop()
  },
})

// ── Listening while LFM3 replies ────────────────────────────

/** Decides whether the microphone hears the user or LFM3's own voice. */
const interruptDetector = new InterruptDetector((ms) => voicePlayback.recentOutput(ms, ECHO_REFERENCE_RATE))

/** Audio for a turn main has not opened yet, when the microphone was open already. */
let openingAudio: Uint8Array[] | null = null
/** Counts the turns asked for, so one the user stopped meanwhile is dropped. */
let openings = 0
/** The count of main's state changes when the open turn began. */
let turnSeq = 0
let replyMicOpenings = 0
let replyMicTimer: ReturnType<typeof setTimeout> | null = null
/** The microphone stays open this long after a reply: the last word may overlap it. */
const REPLY_TAIL_MS = 300

/** The end of an answer still echoes in the room until then. */
let answerTailUntil = 0
/** Main ends a turn that gets no audio, so it is told that the audio is held on purpose. */
let heldReportAt = 0
const HELD_REPORT_MS = 2000

const micHandlers: VoiceCaptureHandlers = {
  onAudio: (chunk) => {
    const s = useVoiceStore.getState()
    if (openingAudio) {
      openingAudio.push(chunk)
      return
    }
    if (s.turnId && s.standalone && s.mode === 'command' && (s.speaking || Date.now() < answerTailUntil)) {
      // An agent's answer is read while LFM3 listens. The same detector as for
      // LFM3's own replies tells the user's voice from the loudspeaker's.
      const words = interruptDetector.push(chunk)
      if (!words) {
        if (Date.now() - heldReportAt > HELD_REPORT_MS) {
          heldReportAt = Date.now()
          voiceApi.noteCapture({ event: 'held' })
        }
        return
      }
      if (s.speaking) {
        stopPlaybackForUser()
        void voiceTtsApi.stop()
      }
      answerTailUntil = 0
      for (const frame of words) void voiceApi.pushAudio(s.turnId, frame)
      return
    }
    if (s.turnId) {
      // Nothing reaches the recogniser while 20x is talking, so an answer can
      // never be transcribed as if the user had said it.
      for (const frame of bargeInGate.push(chunk)) void voiceApi.pushAudio(s.turnId, frame)
      return
    }
    if (!s.replyMic) return
    if (!s.speaking && (s.state === 'transcribing' || s.state === 'executing')) {
      // Nothing to interrupt yet. Somebody still talking when the reply begins
      // interrupts it, with the words they had already said.
      interruptDetector.keep(chunk)
      return
    }
    const words = interruptDetector.push(chunk)
    if (!words) return
    const playedMs = voicePlayback.isPlaying ? voicePlayback.playedMs : undefined
    console.info('[voice] the user is talking over the LFM3 reply, stopping', { playedMs })
    void s.startTurn('command', { words, ...(playedMs === undefined ? {} : { playedMs }) })
  },
  onLevel: (level) => useVoiceStore.setState({ level }),
  onSilent: (micSilent) => useVoiceStore.setState({ micSilent }),
  onReport: (report) => voiceApi.noteCapture(report),
  onError: (message) => {
    useVoiceStore.setState({ result: { kind: 'error', message, at: Date.now() } })
    // Without a turn the microphone only listened for an interruption. The
    // reply itself is fine.
    if (useVoiceStore.getState().turnId) void useVoiceStore.getState().cancel()
  },
}

/** A reply that began without a turn (a confirmed card) opens the microphone itself. */
async function openReplyMic(): Promise<void> {
  const s = useVoiceStore.getState()
  if (!s.standalone || !s.enabled || s.turnId || s.replyMic || openingAudio) return
  const opening = ++replyMicOpenings
  interruptDetector.reset()
  useVoiceStore.setState({ replyMic: true })
  const ok = await voiceCapture.start(micHandlers)
  if (!ok && opening === replyMicOpenings) useVoiceStore.setState({ replyMic: false })
}

/** The turn is over but the microphone stays open for the reply. */
function keepMicForReply(): Partial<VoiceStoreState> {
  replyMicOpenings += 1
  interruptDetector.reset()
  return { replyMic: true }
}

/** Closes the microphone soon after there is no reply left to interrupt. */
function closeReplyMicWhenDone(): void {
  const done = (): boolean => {
    const s = useVoiceStore.getState()
    const working = s.state === 'listening' || s.state === 'transcribing' || s.state === 'executing' || s.state === 'speaking'
    return s.replyMic && !openingAudio && !s.speaking && !working
  }
  if (replyMicTimer || !done()) return
  replyMicTimer = setTimeout(() => {
    replyMicTimer = null
    // "Keep talking" takes the open microphone over for the next turn.
    if (!done() || continueChat || continueTimer) return
    voiceCapture.stop()
    useVoiceStore.setState({ replyMic: false, level: 0 })
  }, REPLY_TAIL_MS)
}

/** Set when a reply arrived in a continuous LFM3 conversation. */
let continueChat = false
/** "Keep talking" is about to open a turn. */
let reopening = false
/** The user did not press anything for this turn, so silence needs no message. */
let unasked = false
/** Turns in a row in which no words were heard. A noisy room must not go on for ever. */
let emptyTurns = 0
const MAX_EMPTY_TURNS = 2
let continueTimer: ReturnType<typeof setTimeout> | null = null

function continueChatAfterReply(): void {
  if (!useVoiceStore.getState().chatSession) return
  continueChat = true
  maybeContinueChat()
}

function maybeContinueChat(): void {
  if (!continueChat || continueTimer) return
  const s = useVoiceStore.getState()
  if (!s.chatSession || !s.standalone || !s.conversation || !s.enabled) {
    continueChat = false
    return
  }
  // Still talking, still listening, or a card is waiting for the user.
  if (s.speaking || s.turnId || s.confirmation || s.state !== 'idle') return
  continueChat = false
  continueTimer = setTimeout(() => {
    continueTimer = null
    const now = useVoiceStore.getState()
    if (!now.chatSession || now.turnId || now.speaking || now.confirmation) return
    reopening = true
    void now.startTurn('command')
  }, 300)
}

/** True when a voice is loaded and something can actually be spoken. */
export function selectSpeechReady(state: { tts: VoiceTtsSnapshot | null }): boolean {
  return state.tts?.status.state === 'ready'
}

export const useVoiceStore = create<VoiceStoreState>((set, get) => ({
  available: hasVoiceBridge(),
  enabled: false,
  runtime: RUNTIME_ABSENT,
  install: NO_INSTALL,
  state: 'disabled',
  engine: IDLE_ENGINE,
  models: [],
  shortcut: '',
  permission: 'not-determined',
  turnId: null,
  mode: 'dictation',
  partial: '',
  final: '',
  level: 0,
  confirmation: null,
  result: null,
  testTranscript: '',
  conversation: true,
  sentSentences: [],
  standalone: false,
  chat: { entries: [] },
  chatUpdatedAt: 0,
  chatSession: false,
  replyMic: false,
  micSilent: false,
  micOpening: false,
  modelLoading: false,
  contextProvider: null,
  lfm3Runtime: null,
  tts: null,
  speaking: false,
  speechText: '',

  initialize: async () => {
    if (!hasVoiceBridge()) {
      set({ available: false })
      return
    }
    const [snapshot, permission, conversation] = await Promise.all([
      voiceApi.getSnapshot(),
      voiceApi.getPermission(),
      settingsApi.get(VOICE_SETTING_KEYS.conversation),
    ])
    set({
      // Conversational is the default; only an explicit 'false' turns it off.
      conversation: conversation !== 'false',
      available: true,
      ...snapshotFields(snapshot),
      permission: permission.status,
    })
  },

  detectLfm3Runtime: async () => {
    if (!hasVoiceBridge()) return
    set({ lfm3Runtime: await voiceApi.detectLfm3Runtime() })
    await get().refresh()
  },

  setLfm3Python: async (path) => {
    if (!hasVoiceBridge()) return
    set({ lfm3Runtime: await voiceApi.setLfm3Python(path) })
    await get().refresh()
  },

  installLfm3Runtime: async () => {
    if (!hasVoiceBridge()) return
    try {
      set({ lfm3Runtime: await voiceApi.installLfm3Runtime() })
    } catch {
      // The error is in the runtime status main sent with the failure.
    }
    await get().refresh()
  },

  refreshRuntime: async () => {
    if (!hasVoiceBridge()) return RUNTIME_ABSENT
    const runtime = await voiceApi.getRuntime()
    set({ runtime })
    return runtime
  },

  installRuntime: async () => {
    set({ install: { running: true, percent: 0, log: '', error: null } })
    try {
      const runtime = await voiceApi.installRuntime()
      set({ runtime, install: { ...NO_INSTALL } })
      await get().refresh()
      return true
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      set((state) => ({ install: { ...state.install, running: false, error: message } }))
      return false
    }
  },

  removeRuntime: async () => {
    const runtime = await voiceApi.removeRuntime()
    set({ runtime, install: { ...NO_INSTALL } })
    await get().refresh()
  },

  setEnabled: async (enabled) => {
    // Ask for the microphone only after the user switches voice on (design §5.9).
    if (enabled) {
      const current = await voiceApi.getPermission()
      let status = current.status
      if (status === 'not-determined') status = (await voiceApi.requestPermission()).status
      set({ permission: status })
      if (status === 'denied') {
        set({
          result: {
            kind: 'error',
            message: 'Microphone access is blocked. Allow it in the system privacy settings.',
            at: Date.now(),
          },
        })
        return
      }
    } else {
      void voiceCapture.release()
      set({ replyMic: false })
    }
    const snapshot = await voiceApi.setEnabled(enabled)
    set({ ...snapshotFields(snapshot), runtime: snapshot.runtime ?? get().runtime })
  },

  setContextProvider: (contextProvider) => set({ contextProvider }),

  startTurn: async (mode, interruption) => {
    const { enabled, turnId, contextProvider, replyMic, micOpening } = get()
    // A second press while the first is still opening would throw that turn away
    // and begin again, so an impatient user never got a microphone.
    if (!enabled || turnId || openingAudio || micOpening) return
    const opening = ++openings
    if (!replyMic) set({ micOpening: true })
    unasked = reopening || interruption !== undefined
    if (!reopening) emptyTurns = 0
    reopening = false
    if (replyMic) {
      // The microphone is open already. What it hears from now on belongs to
      // the new turn, starting with the words that interrupted the reply.
      openingAudio = interruption?.words ?? (mode === 'command' && interruptDetector.undecided ? interruptDetector.take() : [])
    }
    // Barge-in. Playback stops here, in the same tick as the press, instead of
    // waiting for main to answer. Main stops producing the rest.
    stopPlaybackForUser()
    const started = await voiceApi
      .startTurn(
        mode,
        contextProvider?.() ?? {},
        interruption && (interruption.playedMs === undefined ? {} : { playedMs: interruption.playedMs })
      )
      .catch((err: unknown) => ({ error: err instanceof Error ? err.message : String(err) }))
    if (opening !== openings) {
      // Stopped while main was opening the turn.
      if (!('error' in started)) await voiceApi.cancelTurn(started.turnId)
      return
    }
    const heard = openingAudio ?? []
    openingAudio = null
    if ('error' in started) {
      if (replyMic) voiceCapture.stop()
      set({ replyMic: false, micOpening: false, result: { kind: 'error', message: started.error, at: Date.now() } })
      return
    }
    turnSeq = started.seq ?? 0
    continueChat = false
    set({
      replyMic: false,
      turnId: started.turnId,
      mode,
      partial: '',
      final: '',
      result: null,
      sentSentences: [],
      // Talking to LFM3 with "Keep talking" on is a conversation: the
      // microphone reopens after each reply.
      chatSession: mode === 'command' && get().standalone && get().conversation,
    })

    bargeInGate.reset()
    for (const chunk of heard) void voiceApi.pushAudio(started.turnId, chunk)
    const ok = await voiceCapture.start(micHandlers)
    if (opening === openings) set({ micOpening: false })
    if (!ok && get().turnId === started.turnId) {
      await voiceApi.cancelTurn(started.turnId)
      set({ turnId: null })
    }
  },

  startTest: async () => {
    // No composer is named, so the words are shown in settings and are
    // inserted nowhere.
    clearActiveComposer()
    set({ testTranscript: '' })
    await get().startTurn('dictation')
  },

  clearTest: () => set({ testTranscript: '' }),

  setConversation: async (on) => {
    set({ conversation: on })
    await settingsApi.set(VOICE_SETTING_KEYS.conversation, on ? 'true' : 'false')
  },

  setStandaloneTools: async (on) => {
    await settingsApi.set(VOICE_SETTING_KEYS.standaloneTools, on ? 'true' : 'false')
    // Main decides whether the mode is in effect (it also needs LFM3 active),
    // so the answer comes back from it rather than being guessed here.
    await get().refresh()
  },

  endTurn: async () => {
    const { turnId, mode, standalone } = get()
    if (!turnId) return
    // LFM3 listens while it replies. The other turns close the microphone.
    const lfm3 = mode === 'command' && standalone
    if (lfm3) voiceCapture.flush()
    else voiceCapture.stop()
    bargeInGate.reset()
    // The turn is closed here and now. Waiting for an answer from main would
    // leave the control stuck on "Stop" whenever main has already dropped the
    // turn — for example after the worker ended it at a pause.
    set({ turnId: null, level: 0, partial: '', ...(lfm3 ? keepMicForReply() : {}) })
    await voiceApi.endTurn(turnId)
  },

  toggleTurn: async (mode) => {
    if (get().turnId) {
      await get().endTurn()
      return
    }
    if (get().replyMic) {
      await get().cancel()
      return
    }
    await get().startTurn(mode)
  },

  cancel: async () => {
    const { turnId, standalone, speaking } = get()
    openings += 1
    openingAudio = null
    voiceCapture.stop()
    bargeInGate.reset()
    interruptDetector.reset()
    continueChat = false
    if (standalone && speaking) {
      stopPlaybackForUser()
      void voiceTtsApi.stop()
    }
    set({ turnId: null, partial: '', level: 0, chatSession: false, replyMic: false, micOpening: false })
    // Without a turn, main stops the LFM3 reply it is preparing or speaking.
    if (turnId || standalone) await voiceApi.cancelTurn(turnId ?? undefined)
  },

  confirm: async (choice) => {
    const confirmation = get().confirmation
    if (!confirmation) return
    set({ confirmation: null })
    await voiceApi.confirm(confirmation.turnId, choice)
  },

  dismiss: async () => {
    const confirmation = get().confirmation
    if (!confirmation) return
    set({ confirmation: null })
    await voiceApi.dismiss(confirmation.turnId)
  },

  clearResult: () => set({ result: null }),

  clearChat: async () => {
    const chat = await voiceApi.clearConversation()
    set({ chat, chatUpdatedAt: Date.now() })
  },

  closeChat: () => {
    continueChat = false
    set({ chatSession: false, chatUpdatedAt: 0 })
  },

  refresh: async () => {
    if (!hasVoiceBridge()) return
    const snapshot = await voiceApi.getSnapshot()
    set(snapshotFields(snapshot))
  },

  requestPermission: async () => {
    const { status } = await voiceApi.requestPermission()
    set({ permission: status })
    return status
  },

  installModel: async (id) => {
    try {
      await voiceApi.installModel(id)
    } catch (err) {
      set({
        result: { kind: 'error', message: err instanceof Error ? err.message : String(err), at: Date.now() },
      })
    }
    await get().refresh()
  },

  removeModel: async (id) => {
    set({ models: await voiceApi.removeModel(id) })
    await get().refresh()
  },

  selectModel: async (id) => {
    set({ models: await voiceApi.selectModel(id) })
    await get().refresh()
  },

  removeAllModels: async () => {
    await voiceApi.removeAllModels()
    await get().refresh()
  },

  setCustomModelDir: async (dir) => {
    const snapshot = await voiceApi.setCustomModelDir(dir)
    set({
      engine: snapshot.engine,
      state: snapshot.state,
      models: snapshot.models,
      standalone: snapshot.standalone === true,
    })
  },

  setShortcut: async (accelerator) => {
    const snapshot = await voiceApi.setShortcut(accelerator)
    set({ shortcut: snapshot.shortcut })
  },

  // ── Spoken answers ────────────────────────────────────────

  initializeTts: async () => {
    if (!hasTtsBridge()) return
    set({ tts: await voiceTtsApi.getSnapshot() })
  },

  setTtsEnabled: async (enabled) => set({ tts: await voiceTtsApi.setEnabled(enabled) }),
  setTtsEngine: async (engine) => set({ tts: await voiceTtsApi.setEngine(engine) }),
  setTtsVoice: async (voiceId) => set({ tts: await voiceTtsApi.setVoice(voiceId) }),
  setTtsSpeed: async (speed) => set({ tts: await voiceTtsApi.setSpeed(speed) }),
  setTtsMaxChars: async (maxChars) => set({ tts: await voiceTtsApi.setMaxChars(maxChars) }),
  setTtsSpeakActionResults: async (on) => set({ tts: await voiceTtsApi.setSpeakActionResults(on) }),
  setTtsOnlyVoiceTurns: async (on) => set({ tts: await voiceTtsApi.setOnlyVoiceTurns(on) }),

  installTtsModel: async (id) => {
    try {
      set({ tts: await voiceTtsApi.installModel(id) })
    } catch (err) {
      set({
        result: { kind: 'error', message: err instanceof Error ? err.message : String(err), at: Date.now() },
      })
      await get().initializeTts()
    }
  },

  selectTtsModel: async (id) => set({ tts: await voiceTtsApi.selectModel(id) }),
  removeTtsModel: async (id) => set({ tts: await voiceTtsApi.removeModel(id) }),

  previewVoice: async (voiceId) => {
    const { spoken } = await voiceTtsApi.preview(voiceId)
    if (spoken) return
    set({
      result: { kind: 'error', message: 'That voice is not ready yet.', at: Date.now() },
    })
  },

  speakText: async (text, taskId) => {
    const { spoken } = await voiceTtsApi.speak(text, taskId)
    if (spoken) return
    set({ result: { kind: 'error', message: 'No voice is ready to read this.', at: Date.now() } })
  },

  stopSpeaking: async () => {
    stopPlaybackForUser()
    await voiceTtsApi.stop()
  },
}))

// ── Main-process events ─────────────────────────────────────

if (hasVoiceBridge()) {
  voiceApi.onState((event) => {
    // From before the open turn began, and only delivered after it.
    if (useVoiceStore.getState().turnId && event.seq !== undefined && event.seq < turnSeq) return
    // Main owns the state machine, so it is the authority on whether a turn is
    // open. When it reports idle, any turn the renderer still holds is gone —
    // release the microphone and clear it. Without this, one stranded turn
    // disables every microphone button in the app for ever.
    if (event.state === 'idle' && useVoiceStore.getState().turnId) {
      voiceCapture.stop()
      useVoiceStore.setState({ modelLoading: false, state: event.state, turnId: null, level: 0, partial: '' })
      return
    }
    useVoiceStore.setState({ state: event.state, modelLoading: event.detail === 'loading' })
  })

  voiceApi.onPartial((event) => {
    if (event.turnId !== useVoiceStore.getState().turnId) return
    // Words reached the recogniser while an answer was being read. Whatever
    // the gate did or failed to do, the user is talking and 20x is talking
    // over them, so it stops. This is a net under barge-in, not a substitute
    // for it: the gate is what keeps 20x's own voice out of the recogniser,
    // and it fires 300 ms earlier than the first recognised word.
    if (event.text.trim() && voicePlayback.isPlaying) {
      console.warn(
        '[voice] words recognised while reading — stopping. The gate did not fire:',
        JSON.stringify({ holding: bargeInGate.isHolding, threshold: bargeInGate.threshold })
      )
      stopPlaybackForUser()
      // This handler belongs to speech to text, which can be present in a
      // build where spoken answers are not.
      if (hasTtsBridge()) void voiceTtsApi.stop()
    }
    useVoiceStore.setState({ partial: event.text })
  })

  voiceApi.onFinal((event) => {
    useVoiceStore.setState({ final: event.text, partial: '' })
    // A turn also ends by itself: the worker closes it when the speaker pauses.
    // Release the microphone here too, or it would stay open with no way to
    // stop it from the user interface.
    const { turnId, mode, standalone } = useVoiceStore.getState()
    if (turnId === event.turnId) {
      // LFM3 has something to answer, and listens while it does.
      const replying = mode === 'command' && standalone && Boolean(event.text.trim())
      if (!replying) voiceCapture.stop()
      useVoiceStore.setState({ turnId: null, level: 0, ...(replying ? keepMicForReply() : {}) })
    }
  })

  voiceApi.onOutcome((outcome: VoiceActionOutcome) => {
    // The end of an older turn says nothing about the one that is open now.
    const { turnId: openTurn, standalone: lfm3 } = useVoiceStore.getState()
    if (lfm3 && openTurn && outcome.turnId !== openTurn) return
    if (outcome.status === 'needs_confirmation') {
      useVoiceStore.setState({
        confirmation: {
          turnId: outcome.turnId,
          proposal: outcome.proposal,
          reason: outcome.reason,
          ...(outcome.candidates ? { candidates: outcome.candidates } : {}),
        },
        turnId: null,
      })
      return
    }
    // An LFM3 reply is shown in the conversation, not as a separate notice.
    const chatReply = outcome.status === 'executed' && outcome.intent === 'lfm3_tool'
    if (outcome.status === 'executed') {
      useVoiceStore.setState({
        ...(chatReply ? {} : { result: { kind: 'ok' as const, message: outcome.message, at: Date.now() } }),
        turnId: null,
      })
      emptyTurns = 0
      if (chatReply) continueChatAfterReply()
      return
    }
    if (outcome.status === 'rejected') {
      const standalone = useVoiceStore.getState().standalone
      // LFM3 says what went wrong in the conversation, except that it heard no
      // words: then the conversation has nothing to show.
      const nothingHeard = outcome.reason === 'unrecognized'
      useVoiceStore.setState({
        ...(standalone && !(nothingHeard && !unasked)
          ? {}
          : { result: { kind: 'error' as const, message: outcome.message, at: Date.now() } }),
        turnId: null,
      })
      if (!standalone) return
      emptyTurns = nothingHeard ? emptyTurns + 1 : 0
      if (emptyTurns >= MAX_EMPTY_TURNS) useVoiceStore.setState({ chatSession: false })
      else continueChatAfterReply()
      return
    }
    if (outcome.status === 'cancelled') {
      // Escape, the stop button, or nobody spoke after the microphone reopened.
      continueChat = false
      const message =
        outcome.reason === 'no_sound'
          ? 'No sound from the microphone.'
          : outcome.reason === 'no_speech' && !unasked
            ? 'Nothing was heard.'
            : null
      useVoiceStore.setState({
        chatSession: false,
        ...(message ? { result: { kind: 'error' as const, message, at: Date.now() } } : {}),
      })
    }
    // `completed` closes a conversation whose sentences were already sent. It
    // is a normal ending, so it shows nothing.
    if (
      outcome.status === 'dictation' ||
      outcome.status === 'cancelled' ||
      outcome.status === 'completed'
    ) {
      useVoiceStore.setState({ turnId: null, partial: '' })
    }
  })

  voiceApi.onStatus((event) => {
    useVoiceStore.setState((state) => ({
      engine: event.engine ?? state.engine,
      models: event.models ?? state.models,
      enabled: event.enabled ?? state.enabled,
      shortcut: event.shortcut ?? state.shortcut,
      runtime: event.runtime ?? state.runtime,
      standalone: event.standalone ?? state.standalone,
      lfm3Runtime: event.lfm3Runtime ?? state.lfm3Runtime,
    }))
    if (event.model) {
      useVoiceStore.setState((state) => ({
        models: state.models.map((m) => (m.id === event.model?.id ? { ...m, ...event.model } : m)),
      }))
    }
  })

  voiceApi.onLfm3Runtime?.((lfm3Runtime) => useVoiceStore.setState({ lfm3Runtime }))

  voiceApi.onRuntimeProgress((event) => {
    useVoiceStore.setState((state) => ({
      install: {
        running: event.stage !== 'complete' && event.stage !== 'error',
        percent: event.percent,
        // Keep the tail only: the log is a hint, not a full transcript.
        log: `${state.install.log}${event.output}`.slice(-4000),
        error: event.stage === 'error' ? event.output.trim() : state.install.error,
      },
    }))
  })

  voiceApi.onConversation((chat) => {
    useVoiceStore.setState({ chat, chatUpdatedAt: Date.now() })
  })
  void Promise.resolve()
    .then(() => voiceApi.getConversation())
    .then((chat) => {
      if (chat?.entries.length) useVoiceStore.setState({ chat })
    })
    .catch(() => undefined)

  // "Keep talking" with LFM3: reopen the microphone once the reply has been
  // heard. Waiting for the playback to drain matters: opening it earlier would
  // stop the reply (barge-in) or record it.
  useVoiceStore.subscribe(() => maybeContinueChat())
  useVoiceStore.subscribe(() => closeReplyMicWhenDone())
  useVoiceStore.subscribe((now, before) => {
    if (before.speaking && !now.speaking && now.turnId) answerTailUntil = Date.now() + REPLY_TAIL_MS
  })

  voiceApi.onError((event) => {
    useVoiceStore.setState({ result: { kind: 'error', message: event.message, at: Date.now() } })
  })
}

// ── Spoken answers ──────────────────────────────────────────

if (hasTtsBridge()) {
  voiceTtsApi.onSpeechStart((event) => {
    // The user stopped this passage. Main is still finishing the sentence it
    // was inside — a `cancel` can only be read between sentences — and its
    // next push arrives as another `speechStart`. Re-opening the passage here
    // let that sentence play out in full, which is 20x finishing its sentence
    // after being told to stop.
    if (event.speechId === stoppedSpeechId) return

    if (voicePlayback.currentSpeechId !== event.speechId) {
      console.info('[voice] reading aloud', {
        speechId: event.speechId,
        microphoneOpen: Boolean(useVoiceStore.getState().turnId) || useVoiceStore.getState().replyMic,
      })
    }
    openPassageId = event.speechId
    if (!useVoiceStore.getState().speaking && useVoiceStore.getState().turnId) interruptDetector.reset()
    useVoiceStore.setState({ speaking: true, speechText: event.text })
    bargeInGate.setSpeaking(true)
    if (event.source === 'voice_chat') void openReplyMic()

    // Main announces the start on every push, not once per passage. Opening a
    // passage that is already open does nothing, so the sentence sounding now
    // is not cut off by the arrival of the next one.
    //
    // No `onLevel` handler is passed. Nothing draws the loudness of the
    // playback any more, and reporting it ran an analyser read and a store
    // write sixteen times a second for the whole of every answer.
    voicePlayback.start(event.speechId, {
      // The worker finishes producing before the last sentence finishes
      // playing, so the speaking state ends here and not on the end event.
      // The microphone stays held until this point.
      onDrained: () => {
        // A pause between sentences, not the end. The gate must keep holding,
        // or the rest of the answer is read with the microphone wide open.
        if (openPassageId === event.speechId) return
        bargeInGate.setSpeaking(false)
        useVoiceStore.setState({ speaking: false, speechText: '' })
      },
    })
  })

  voiceTtsApi.onSpeechChunk((event) => {
    if (event.speechId === stoppedSpeechId) return
    voicePlayback.play(event.speechId, event.pcm, event.sampleRate)
  })

  voiceTtsApi.onSpeechEnd((event) => {
    // `complete` only means that nothing more will arrive. Whatever is queued
    // still has to be heard, so playback is left alone and `onDrained` ends it.
    //
    // Unless nothing was ever queued: a passage can finish having produced no
    // audio at all, and then no sentence will ever end to release the
    // microphone.
    // Main will send nothing more for this passage, so the next drain is the
    // real end of it.
    if (event.speechId === openPassageId) openPassageId = null
    if (event.reason === 'complete' && voicePlayback.hasQueuedAudio) return
    if (voicePlayback.currentSpeechId !== event.speechId) {
      // The event names a passage that is already gone. Nothing is sounding,
      // so nothing may still be held back from the recogniser.
      if (!voicePlayback.isPlaying) bargeInGate.setSpeaking(false)
      return
    }
    voicePlayback.stop()
    bargeInGate.setSpeaking(false)
    useVoiceStore.setState({ speaking: false, speechText: '' })
    if (event.reason === 'error' && event.message) {
      useVoiceStore.setState({ result: { kind: 'error', message: event.message, at: Date.now() } })
    }
  })

  voiceTtsApi.onStatus((snapshot) => useVoiceStore.setState({ tts: snapshot }))

  // One voice is 26 MB or 103 MB, so its progress arrives on its own and is
  // merged into the list rather than replacing the whole snapshot.
  voiceTtsApi.onModelProgress(({ model }) => {
    useVoiceStore.setState((state) =>
      state.tts
        ? {
            tts: {
              ...state.tts,
              models: state.tts.models.map((m) => (m.id === model.id ? { ...m, ...model } : m)),
            },
          }
        : state
    )
  })
}
