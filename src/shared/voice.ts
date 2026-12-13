/**
 * Shared voice-control contracts (phase 1 — speech-to-text only).
 *
 * Blueprint: research subtask "FluidVoice + local voice integration feasibility"
 * (design.md §5). Phase 1 is dictation + validated task commands. Spoken (TTS)
 * answers, wake word, and cloud realtime providers are phase 2; the contracts
 * below reserve room for them but nothing in phase 1 emits audio.
 *
 * This module is imported by the main process, the preload bridge, the renderer
 * and the mobile client, so it must stay free of Node and DOM APIs.
 */

// ── Audio format ────────────────────────────────────────────

/** Every provider consumes 16 kHz mono signed 16-bit little-endian PCM. */
export const VOICE_SAMPLE_RATE = 16000
export const VOICE_CHANNELS_COUNT = 1
/** Renderer -> main audio chunk size. 20 ms of audio at 16 kHz. */
export const VOICE_FRAME_SAMPLES = 320
/** Hard cap on a single spoken turn. Protects memory and the model worker. */
export const VOICE_MAX_TURN_MS = 60_000

// ── State machine ───────────────────────────────────────────

export type VoiceState =
  | 'disabled'
  | 'permission_needed'
  | 'model_needed'
  | 'idle'
  | 'listening'
  | 'transcribing'
  | 'awaiting_confirmation'
  | 'executing'
  | 'waiting_for_agent'
  | 'speaking'
  | 'error'

/**
 * Allowed transitions. `error` and `idle` are reachable from every active
 * state (cancellation and failure), so they are not repeated in each row.
 */
export const VOICE_TRANSITIONS: Record<VoiceState, readonly VoiceState[]> = {
  disabled: ['permission_needed', 'model_needed', 'idle'],
  permission_needed: ['model_needed', 'idle', 'disabled'],
  model_needed: ['idle', 'permission_needed', 'disabled'],
  // `idle -> speaking` covers the speak button on a message and the voice
  // sample in settings: both start speech with no turn open.
  idle: ['listening', 'permission_needed', 'model_needed', 'disabled', 'speaking'],
  listening: ['transcribing', 'idle'],
  transcribing: ['awaiting_confirmation', 'executing', 'waiting_for_agent', 'speaking', 'idle'],
  awaiting_confirmation: ['executing', 'idle'],
  executing: ['waiting_for_agent', 'speaking', 'idle'],
  waiting_for_agent: ['speaking', 'idle'],
  speaking: ['idle'],
  error: ['idle', 'disabled'],
} as const

const ALWAYS_REACHABLE: readonly VoiceState[] = ['idle', 'error', 'disabled']

/** True when `to` is a legal next state after `from`. */
export function canTransition(from: VoiceState, to: VoiceState): boolean {
  if (from === to) return true
  if (ALWAYS_REACHABLE.includes(to)) return true
  return VOICE_TRANSITIONS[from].includes(to)
}

// ── Turn model ──────────────────────────────────────────────

/**
 * `dictation` never runs the intent parser: spoken words go to the focused text
 * control verbatim. `command` parses a closed intent set. Keeping the two modes
 * apart is what stops a dictated sentence from executing a task action.
 *
 * `conversation` is dictation that does not stop: the microphone stays open,
 * each pause ends a sentence, and the sentence is sent straight away. It never
 * runs the parser either, so it cannot execute a task action.
 */
export type VoiceTurnMode = 'dictation' | 'command' | 'conversation'

export interface VoiceTurnStart {
  turnId: string
  mode: VoiceTurnMode
  context: VoiceUiContext
}

/** What the renderer is showing when the turn starts. Main trusts nothing here. */
export interface VoiceUiContext {
  selectedTaskId?: string | null
  view?: VoiceViewName
  /** The approval visible on screen right now, if any. */
  pendingApproval?: { taskId: string; sessionId: string } | null
  /** Task IDs the user can currently see. Used only to rank candidates. */
  visibleTaskIds?: string[]
}

export type VoiceViewName = 'tasks' | 'skills' | 'dashboard' | 'canvas' | 'settings'

export const VOICE_VIEW_NAMES: readonly VoiceViewName[] = [
  'tasks',
  'skills',
  'dashboard',
  'canvas',
  'settings',
]

// ── Intents (closed union — see design §5.4) ────────────────

export type VoicePriority = 'critical' | 'high' | 'medium' | 'low'

export type VoiceIntent =
  | { type: 'create_task'; title: string; description?: string; priority?: VoicePriority }
  | { type: 'assign_agent'; taskRef: VoiceTargetRef; agentName: string }
  | { type: 'start_task'; taskRef: VoiceTargetRef }
  | { type: 'reply_to_agent'; taskRef: VoiceTargetRef; message: string }
  | { type: 'approve_checkpoint'; taskRef: VoiceTargetRef; message?: string }
  | { type: 'reject_checkpoint'; taskRef: VoiceTargetRef; message?: string }
  | { type: 'navigate'; destination: VoiceViewName; taskRef?: VoiceTargetRef }
  | { type: 'read_last_answer'; taskRef: VoiceTargetRef }
  | { type: 'cancel' }
  /**
   * A task-management MCP tool call chosen by the local LFM3 model in
   * standalone mode. It is never produced by the deterministic parser, and
   * `isVoiceIntent` refuses it, so the agent-backed action service can never
   * run it. Only `VoiceStandaloneToolLoop` executes it, after re-validating the
   * tool name against its allow-list and the arguments against the schema.
   */
  | { type: 'lfm3_tool'; tool: string; arguments: Record<string, unknown> }

export type VoiceIntentType = VoiceIntent['type']

export const VOICE_INTENT_TYPES: readonly VoiceIntentType[] = [
  'create_task',
  'assign_agent',
  'start_task',
  'reply_to_agent',
  'approve_checkpoint',
  'reject_checkpoint',
  'navigate',
  'read_last_answer',
  'cancel',
]

/**
 * An unresolved reference to a task. The parser never invents a task ID; main
 * resolves the reference against the database (design §5.6).
 */
export type VoiceTargetRef =
  | { kind: 'current' }
  | { kind: 'title'; text: string }
  | { kind: 'id'; id: string }

/** What the interpreter produced for one final transcript. */
export type VoiceInterpretation =
  | { kind: 'dictation'; text: string }
  | { kind: 'intent'; proposal: VoiceIntentProposal }
  | { kind: 'unrecognized'; transcript: string }

export interface VoiceIntentProposal {
  intent: VoiceIntent
  /** 0..1. Below `VOICE_CONFIRM_CONFIDENCE` the action always asks first. */
  confidence: number
  transcript: string
  source: 'deterministic' | 'classifier' | 'lfm3'
  /** One short line shown on the confirmation card. */
  summary: string
  /** Title of the task an LFM3 tool call is about. */
  target?: string
}

export const VOICE_CONFIRM_CONFIDENCE = 0.8

// ── Actions ─────────────────────────────────────────────────

/** Main -> renderer answer to one command turn. */
export type VoiceActionOutcome =
  /** Nothing ran. The renderer must show a confirmation card. */
  | {
      status: 'needs_confirmation'
      turnId: string
      proposal: VoiceIntentProposal
      /** Filled when the reference matched more than one record. */
      candidates?: VoiceCandidate[]
      reason: VoiceConfirmReason
    }
  | { status: 'executed'; turnId: string; intent: VoiceIntentType; message: string; taskId?: string }
  | { status: 'rejected'; turnId: string; reason: VoiceRejectReason; message: string }
  | { status: 'dictation'; turnId: string; text: string }
  /**
   * The turn finished normally with nothing left to report — a conversation
   * whose sentences were already delivered one by one. It is not a failure and
   * must not be shown as one.
   */
  | { status: 'completed'; turnId: string; segments: number }
  | { status: 'cancelled'; turnId: string; reason?: VoiceCancelReason }

/** Why 20x ended a turn itself. Absent when the user did. */
export type VoiceCancelReason =
  /** There was sound, but nobody spoke. */
  | 'no_speech'
  /** No audio arrived, or only digital silence. */
  | 'no_sound'

/** What the renderer saw of the microphone. Goes to the voice log. */
export interface VoiceCaptureReport {
  /** `held`: the microphone works, but hears an answer being read, so no audio is sent. */
  event: 'open' | 'error' | 'silent' | 'sound' | 'lost' | 'late' | 'held'
  device?: string
  detail?: string
}

export interface VoiceCandidate {
  id: string
  label: string
  kind: 'task' | 'agent'
}

/**
 * Main asks the window to show the Mastermind drawer, and with `text` to send
 * it there once. Main has no Mastermind of its own: the drawer owns the session.
 */
export interface VoiceMastermindRequest {
  requestId: string
  text?: string
  /** After this moment (ms) nothing may be sent any more. */
  expiresAt?: number
}

export const VOICE_MASTERMIND_RESULTS = ['sent', 'waiting', 'no_agent', 'failed', 'unknown'] as const
/** `sent`: the session took the text. `unknown`: the window did not answer in time. */
export type VoiceMastermindResult = (typeof VOICE_MASTERMIND_RESULTS)[number]

/** The Mastermind session is a session like any other, and this is its id. */
export const MASTERMIND_SESSION_ID = 'mastermind-session'

export type VoiceConfirmReason =
  | 'destructive'
  | 'ambiguous_task'
  | 'ambiguous_agent'
  | 'low_confidence'
  | 'policy'

export type VoiceRejectReason =
  | 'unrecognized'
  | 'no_target'
  | 'no_pending_approval'
  | 'not_found'
  | 'stale_turn'
  | 'failed'

/** At most this many choices are offered when a reference is ambiguous. */
export const VOICE_MAX_CANDIDATES = 3

// ── Engine / model status ───────────────────────────────────

export type VoiceEngineStatus =
  /** The local runtime is not installed. Voice stays disabled. */
  | { state: 'engine_missing'; message: string }
  /** The runtime is present but no speech model is downloaded yet. */
  | { state: 'model_missing'; message: string }
  | { state: 'loading' }
  | { state: 'ready'; modelId: string; engine: string }
  | { state: 'error'; message: string }

// ── Optional local runtime ──────────────────────────────────

/**
 * The local speech runtime is an optional install. It is not in the
 * application bundle, so a user who never turns voice on pays nothing for it,
 * and a missing runtime can never break the rest of the app.
 *
 * Until it is installed, every voice control is hidden.
 */
export interface VoiceRuntimeStatus {
  installed: boolean
  version: string | null
  /** Absolute path the worker loads. Null while the runtime is absent. */
  modulePath: string | null
  /** Approximate download size, shown before the user agrees. */
  sizeBytes: number
  installing?: boolean
  /** 0..1 */
  progress?: number
  error?: string
}

// ── LFM3 Audio Python runtime ───────────────────────────────

/** Where the LFM3 Python runtime was found. */
export type VoiceLfm3RuntimeSource =
  /** The path the user set in Voice settings. */
  | 'setting'
  /** The `VOICE_LFM3_PYTHON` environment variable. */
  | 'env'
  /** The environment one-click setup creates in the app data directory. */
  | 'app-data'
  /** A `lfm3-audio/.venv312` checkout next to the app (development). */
  | 'dev'
  /** A `lfm3-audio/.venv312` inside a 20x task workspace. */
  | 'workspace'
  /** `~/lfm3-audio/.venv312`. */
  | 'home'

/**
 * LFM3 Audio runs in a Python environment with MLX and mlx-vlm, not in the
 * optional Node speech runtime. 20x looks for one in the usual places and can
 * create one in the app data directory.
 */
export interface VoiceLfm3RuntimeStatus {
  /** True when a Python with mlx-vlm was found and works. */
  ready: boolean
  /** The Python that runs LFM3. Null until one is found. */
  pythonPath: string | null
  source: VoiceLfm3RuntimeSource | null
  pythonVersion: string | null
  mlxVlmVersion: string | null
  /** The path stored in settings, even when it does not work. Empty when unset. */
  customPath: string
  /** Why no runtime is usable. Null when ready. */
  error: string | null
  /** Paths that were checked, for the settings page. */
  checked: string[]
  /** Where one-click setup creates the environment. */
  managedDir: string
  /** The packages one-click setup installs, e.g. `mlx-vlm==0.8.4`. */
  packages: string[]
  /** LFM3 Audio needs an Apple Silicon Mac. */
  platformSupported: boolean
  /** One-click setup is running. */
  installing: boolean
  /** 0..100 */
  percent: number
  /** Tail of the setup log. */
  log: string
}

export interface VoiceRuntimeProgressEvent {
  stage: 'starting' | 'installing' | 'complete' | 'error'
  output: string
  /** 0..100, as npm reports nothing better. */
  percent: number
}

export interface VoiceModelFile {
  /** File name on disk inside the model directory. */
  name: string
  url: string
  /** Lower-case hex SHA-256. An empty value blocks the download (see below). */
  sha256: string
  sizeBytes: number
}

export interface VoiceModelManifestEntry {
  id: string
  /** Inference runtime for this checkpoint. */
  family?: 'sherpa-onnx' | 'lfm3-audio-mlx'
  label: string
  /** One line telling the user what this model is good for. */
  description: string
  /** BCP-47 tags the model covers. */
  languages: string[]
  /** SPDX identifier or a short licence name. Shown before the download. */
  license: string
  licenseUrl: string
  /** Refuse the download below this much free memory. */
  minMemoryBytes: number
  /**
   * Individual model files. Single files, not an archive, so nothing has to be
   * unpacked and every part is checksummed on its own.
   *
   * A checksum stays empty until the Phase 0 packaging spike measures it on
   * every supported platform. `VoiceModelManager` refuses to download an entry
   * with an empty checksum, so an unverified model can never reach a user.
   */
  files: VoiceModelFile[]
  /** File roles for the streaming Sherpa models. Unified audio models do not use these. */
  roles?: { encoder: string; decoder: string; joiner: string; tokens: string }
}

export interface VoiceModelState {
  id: string
  label: string
  description: string
  license: string
  licenseUrl: string
  languages: string[]
  installed: boolean
  /** True for the model the worker uses. */
  active: boolean
  installing: boolean
  /** 0..1 */
  progress: number
  sizeBytes: number
  /** False when the manifest has no verified checksum yet. */
  downloadable: boolean
  error?: string
}

// ── Settings keys (stored in the `settings` table as strings) ──

export const VOICE_SETTING_KEYS = {
  enabled: 'voice_enabled',
  modelId: 'voice_model_id',
  quickCreate: 'voice_quick_create',
  globalShortcut: 'voice_global_shortcut',
  inputDeviceId: 'voice_input_device_id',
  /** Optional path to a speech model the user installed by hand. */
  customModelDir: 'voice_custom_model_dir',
  /** Keep the microphone open and send each sentence after a pause. */
  conversation: 'voice_conversation',
  /** Seconds of silence that end a sentence. */
  endpointSilence: 'voice_endpoint_silence',
  /**
   * Push-to-talk commands are handled by the local LFM3 model, which calls the
   * allow-listed task-management MCP tools directly. No coding-agent session is
   * started or required. A message to one is sent only from its card.
   *
   * An opt-out: it is on whenever LFM3 Audio is the active speech model, unless
   * the user stored 'false'. See `isVoiceStandaloneActive`.
   */
  standaloneTools: 'voice_lfm3_standalone_tools',
  /** Python executable that runs LFM3 Audio. Empty: found automatically. */
  lfm3Python: 'voice_lfm3_python',
  /** Whether each half of the voice settings page shows its extra controls. */
  advancedStt: 'voice_advanced_stt',
  advancedTts: 'voice_advanced_tts',
} as const

export const VOICE_DEFAULT_SHORTCUT = 'CommandOrControl+Shift+Space'

/** Catalogue ids of the LFM3 Audio (voice-to-voice) models start with this. */
export const VOICE_LFM3_MODEL_PREFIX = 'lfm3-'

export function isLfm3VoiceModelId(modelId: string | null | undefined): boolean {
  return typeof modelId === 'string' && modelId.startsWith(VOICE_LFM3_MODEL_PREFIX)
}

/**
 * Whether a command turn goes to the standalone LFM3 tool loop.
 *
 * Selecting LFM3 Audio is enough: the mode is on by default with LFM3 and the
 * stored setting is only an opt-out ('false'). With any other model it is off,
 * whatever the setting says, so the top-bar microphone keeps dictating.
 *
 * Main and the renderer must agree on this, or a command turn would fall
 * through to the agent-backed command path; main computes it and sends it in
 * the snapshot as `standalone`.
 */
export function isVoiceStandaloneActive(options: {
  activeModelId: string | null | undefined
  setting: string | null | undefined
  customModelDir?: string | null
}): boolean {
  // A hand-installed directory overrides the catalogue choice and is never LFM3.
  if (options.customModelDir) return false
  return isLfm3VoiceModelId(options.activeModelId) && options.setting !== 'false'
}

/** Seconds of silence that end a sentence in a conversation. */
export const VOICE_DEFAULT_ENDPOINT_SILENCE = 1.2
/**
 * The same for talking to LFM3. Longer, because the turn is over then: there is
 * no next segment that takes the rest of a sentence. People pause for up to
 * about a second while they think.
 */
export const VOICE_LFM3_DEFAULT_ENDPOINT_SILENCE = 1.6
export const VOICE_ENDPOINT_SILENCE_CHOICES = [0.8, 1.2, 1.6, 2] as const

/** A sentence shorter than this is treated as noise and is not sent. */
export const VOICE_MIN_SEGMENT_CHARS = 2

// ── IPC channel names ───────────────────────────────────────

export const VOICE_EVENTS = {
  /** `{ state, turnId? , detail? }` */
  state: 'voice:state',
  /** `{ turnId, text }` — replaces the previous partial for the same turn. */
  partial: 'voice:partial',
  /** `{ turnId, text }` */
  final: 'voice:final',
  /** One finished sentence in a conversation: `{ turnId, text, index }`. */
  segment: 'voice:segment',
  /** `VoiceActionOutcome` */
  outcome: 'voice:outcome',
  /** `{ message, code? }` */
  error: 'voice:error',
  /** `{ engine, models }` */
  status: 'voice:status',
  /** Main asks the renderer to move: `{ destination, taskId? }` */
  navigate: 'voice:navigate',
  /** Main hands a confirmed request to the Mastermind drawer: `VoiceMastermindRequest` */
  mastermind: 'voice:mastermind',
  /** Main asks the renderer to insert dictated text: `{ turnId, text }` */
  dictate: 'voice:dictate',
  /** Main asks the renderer to start/stop a push-to-talk turn from the hotkey. */
  hotkey: 'voice:hotkey',
  /** Progress of the optional runtime install. */
  runtimeProgress: 'voice:runtimeProgress',
  /** The LFM3 voice conversation: `VoiceConversationEvent`. */
  conversation: 'voice:conversation',
  /** The LFM3 Python runtime changed or its setup made progress: `VoiceLfm3RuntimeStatus`. */
  lfm3Runtime: 'voice:lfm3Runtime',
} as const

/** One line of the LFM3 voice conversation, as the overlay shows it. */
export interface VoiceConversationEntry {
  id: string
  role: 'user' | 'assistant'
  text: string
  /** The reply is still being generated (and spoken). */
  pending?: boolean
  /** Task tools the reply used, by name. */
  tools?: string[]
  /** A failure, shown differently. */
  error?: boolean
  /**
   * The reply was cut short: the user talked over it, or stopped it. `text` is
   * then what was spoken, as best known.
   */
  cut?: VoiceReplyCut
}

export type VoiceReplyCut = 'interrupted' | 'stopped'

/** The user started talking while LFM3 was speaking. */
export interface VoiceInterruption {
  /** How much of the reply had been heard, when the speaker knows it. */
  playedMs?: number
}

/** Per-turn timings, measured from the end of the user's speech. */
export interface VoiceTurnLatency {
  /** Speech recognition. */
  asrMs: number
  /** Until the first sound of the reply was sent to the speaker. Null if nothing was spoken. */
  firstAudioMs: number | null
  /** Until the whole reply was generated. */
  totalMs: number
}

export interface VoiceConversationEvent {
  entries: VoiceConversationEntry[]
  latency?: VoiceTurnLatency
}

export interface VoiceStateEvent {
  state: VoiceState
  turnId?: string | null
  /** `loading`: the words wait for the LFM3 model to load. */
  detail?: string
  /**
   * Counts up with every state change. `startTurn` returns the count its turn
   * began at, so a state that belongs to the turn before it is recognised even
   * when it arrives later than that answer.
   */
  seq?: number
}

export interface VoiceStatusEvent {
  enabled: boolean
  engine: VoiceEngineStatus
  models: VoiceModelState[]
  shortcut: string
  runtime: VoiceRuntimeStatus
}

/** Every field the renderer needs to draw the voice UI in one payload. */
export interface VoiceSnapshot extends VoiceStatusEvent {
  state: VoiceState
  turnId: string | null
  partial: string
  final: string
  /**
   * True when command turns go to the standalone LFM3 tool loop. The top-bar
   * microphone and the global shortcut then start a `command` turn instead of
   * dictating into Mastermind.
   */
  standalone?: boolean
  /** The LFM3 Python runtime. Present on desktop builds that know LFM3. */
  lfm3Runtime?: VoiceLfm3RuntimeStatus
}

/** Microphone access as the operating system reports it. */
export type MicrophonePermission = 'granted' | 'denied' | 'not-determined' | 'unsupported'

// ── Capabilities (mobile gate — design §5.11) ───────────────

export interface VoiceCapabilities {
  /** False on mobile: phase 1 captures audio on the desktop host only. */
  available: boolean
  reason?: string
  /** Phase 2 flags. Kept here so clients never guess. */
  tts: boolean
  wakeWord: boolean
}

/**
 * Both halves of voice run on the desktop host. The microphone is captured
 * there and the speech is produced and played there, so a phone is told plainly
 * instead of being shown controls that cannot work.
 */
export const MOBILE_VOICE_CAPABILITIES: VoiceCapabilities = {
  available: false,
  reason: 'Voice control and spoken answers are available on desktop.',
  tts: false,
  wakeWord: false,
}

/** What the desktop renderer can do. Kept beside the mobile answer on purpose. */
export const DESKTOP_VOICE_CAPABILITIES: VoiceCapabilities = {
  available: true,
  tts: true,
  wakeWord: false,
}
