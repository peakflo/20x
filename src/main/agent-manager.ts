import { sessionErrorClass, type FreshSessionIntent } from '../shared/session-lifecycle'
import { finishSessionFeedback, updateTaskFromUser } from './session-feedback'
import { serverTaskSnapshot } from './workflo-task-sync'
import { desktopBrandName, displayMcpServerName, mcpRuntimeName } from './brand'
import { EventEmitter } from 'events'
import { spawn } from 'child_process'
import { join } from 'path'
import { existsSync, copyFileSync, mkdirSync, readFileSync, readdirSync, statSync } from 'fs'
import { mkdir, writeFile } from 'fs/promises'
import { app, Notification, powerSaveBlocker } from 'electron'
import type { BrowserWindow } from 'electron'
import type { AgentRecord, CreateHarnessInstanceData, DatabaseManager, UpdateHarnessInstanceData, AgentMcpServerEntry, McpServerRecord, McpServerSource, OutputFieldRecord, SecretRecord, SkillRecord, TaskRecord, AcpAgentInstanceRecord, AgentRunIntervalRecord, TranscriptPartRecord } from './database'
import { TaskStatus, SessionStatus, isTaskClosed } from '../shared/constants'
import type { WorktreeManager } from './worktree-manager'
import type { GitHubManager } from './github-manager'
import type { GitLabManager } from './gitlab-manager'
import { OpencodeAdapter } from './adapters/opencode-adapter'
import { ClaudeCodeAdapter } from './adapters/claude-code-adapter'
import { AcpAgentAdapter } from './adapters/acp-adapter'
import { CursorSdkAdapter } from './adapters/cursor-sdk-adapter'
import { getAcpInstallManager, getAcpRegistryClient } from './acp-registry/runtime'
import { resolveAcpInstanceCommand } from './acp-registry/resolve-instance'
import { CodexAppServerAdapter } from './adapters/codex-app-server-adapter'
import { PiAdapter } from './adapters/pi-adapter'
import type { CodingAgentAdapter, SessionConfig, MessagePart, SessionMessage, McpServerConfig } from './adapters/coding-agent-adapter'
import { SessionStatusType, MessagePartType, MessageRole } from './adapters/coding-agent-adapter'
import { getTaskApiPort, waitForTaskApiServer } from './task-api-server'
import { buildTaskMcpUrl } from './task-mcp-endpoint'
import { guardChildStreams, writeToChildStdin } from './child-stream-guards'
import { randomUUID } from 'crypto'
import { ENTERPRISE_AI_GATEWAY_PROVIDER_ID } from './enterprise-ai-gateway'
import { registerSecretSession, unregisterSecretSession, getSecretBrokerPort, writeSecretShellWrapper } from './secret-broker'
import { registerMcpProxyTarget, getMcpAuthProxyPort } from './mcp-auth-proxy'
import { analytics } from './analytics-service'
import { UsageTracker, type UsageLimitsProbeTarget } from './usage/usage-tracker'
import { RateTableService } from './usage/usage-pricing-service'
import { createRateResolver } from './usage/usage-pricing'
import { listCustomModelPrices, setCustomModelPrice, resetCustomModelPrice } from './usage/usage-custom-prices'
import { agentInstanceId, harnessInstanceDisplayName, harnessTypeLabel, harnessTypeOf, defaultHarnessInstanceId, isDefaultHarnessInstanceId, isHarnessType, type HarnessInstanceView, type HarnessType } from '../shared/harness-instances'
import { instanceHomeError, instanceHomeFor, linkSharedHistory, normalizeHomePath, realHomeFor } from './harness-instances'
import { CURSOR_KEYCHAIN_ACCESS_SETTING } from './usage/cursor-limits'
import { UsageLimitRecoveryScheduler, UsageLimitRecoveryStore } from './usage/usage-limit-recovery'
import {
  AUTO_RESUME_LIMITED_TASKS_SETTING,
  LIMIT_RECOVERY_CONTINUE_MESSAGE,
  USAGE_LIMIT_RECOVERY_UPDATED_CHANNEL,
  isAutoResumeSettingEnabled,
  type UsageLimitRecovery
} from '../shared/usage-limit-recovery'
import { isUsageProvider } from '../shared/usage'
import {
  USAGE_LIMITS_UPDATED_CHANNEL,
  USAGE_MODEL_PRICES_UPDATED_CHANNEL,
  USAGE_RECORDED_CHANNEL,
  type CustomModelPrice,
  type ProviderUsageLimits,
  type UsageLimitsRefreshResult,
  type UsageProvider,
  type UsageSummary,
  type UsageSummaryQuery
} from '../shared/usage'
import { inspectTaskArtifact } from './artifacts'
import {
  buildContextHandoff,
  CONTEXT_HANDOFF_BUDGET_SETTING,
  CONTEXT_HANDOFF_DEFAULT_TOKEN_BUDGET,
  CONTEXT_HANDOFF_SEPARATOR,
  contextHandoffSettingKey,
  harnessLabel,
  parseContextHandoffMarker,
  planContinuation,
  type ContextHandoffResult,
  type ContinuationAgent,
  type ContinuationPlan
} from './context-handoff'
import { ArtifactType, pullRequestUrlFromTool, type Artifact } from '../shared/artifacts'
import { buildSystemMessage, computeDeliveryId, SystemMessageOrigin } from '../shared/system-authority'
import { sendMobilePush } from './mobile-push'
import { PromptSuggestionService, isAttendedTask, scrubSuggestionText } from './prompt-suggestions'
import { SUGGEST_NEXT_PROMPT_SETTING, isSuggestNextPromptEnabled, type PromptSuggestionEvent } from '../shared/prompt-suggestion'
import { AgentPushEvents, type QuestionPart } from './agent-push-events'
import { formatRetryDelay, isOverloadError, MAX_OVERLOAD_RETRY_ATTEMPTS, OverloadRetryTracker } from './overload-retry'
import {
  recordAgentStatusTransition,
  closeSessionIntervalOnDestroy,
  renameSessionOnRekey,
  recoverCrashedIntervals,
  runAgentRunIntervalBackfill,
  isAgentSessionStatus,
  type AgentRunContext,
  type AgentSessionStatus
} from './usage/agent-run-intervals'
import { computeParallelismSummary, periodBoundsForDays, type UsageParallelismResponse, type ParallelismSummary } from './usage/usage-parallelism'
import type { UsageParallelismQuery } from './usage/usage-query'
import { TranscriptDeltaEncoder, type TranscriptSyncResult } from '../shared/transcript-stream'

// Coding agent backend type enum
enum CodingAgentType {
  OPENCODE = 'opencode',
  CLAUDE_CODE = 'claude-code',
  CODEX = 'codex',
  CURSOR = 'cursor',
  PI = 'pi',
  /** A configured ACP (Agent Client Protocol) registry or local-command agent instance. */
  ACP = 'acp',
  /** A Spaces enterprise runner (task and chat synced to Spaces). */
  ENTERPRISE_RUNNER = 'enterprise-runner'
}

/** Handoff block ready to send with the next prompt of a session. */
interface PreparedContextHandoff {
  block: string
  carried: number
  omitted: number
  previousAgentName: string
  /** False when the transcript note was already shown for this handoff. */
  announce: boolean
}

const ARTIFACT_WORKSPACE_INSTRUCTIONS = `

[Workspace Deliverables]
Repository files are code and appear in the task's Changes view; do not treat ordinary source files as artifacts.
For every standalone user-facing deliverable, first call \`create_artifact\` on the task-management MCP server. Then use \`write_artifact_file\`, \`read_artifact_file\`, and \`edit_artifact_file\` with the returned artifact_id. Multiple supporting files belong to that one artifact; mark its preview entry file with \`preview: true\`. Do not create artifact files with generic filesystem Write/Edit tools. Screenshots and pull requests are detected automatically.
When a chart, table, diagram, image collage, or mockup would say more than prose, build a self-contained HTML page, check it with \`html_preview\`, then publish it with \`html_render\` before your final reply. The user sees it above your reply, so don't announce or restate it.`

/** Short reminder for follow-up / resume system prompts — full rules live in the initial user message. */
const ARTIFACT_WORKSPACE_REMINDER =
  '\nStandalone deliverables: if task-management is available, use create_artifact / write_artifact_file (not ordinary Write/Edit). '
  + 'For charts/tables/diagrams, prefer html_preview then html_render over describing them in prose.'

// Default OpenCode server URL (matches database default)
const DEFAULT_SERVER_URL = 'http://localhost:4096'
const WORKFLO_MCP_DEV_PATH = '/api/mcp/dev/mcp'

/**
 * Agent backends do not all pass the MCP `initialize.instructions` field to
 * the model. Put the same discovery rule in the workspace context so it is
 * present for Codex, Claude Code, OpenCode, Pi, and ACP sessions even when the
 * server's cached tool list is empty.
 */
const WORKFLO_WORKSPACE_DISCOVERY_GUIDANCE = `### Organisation Workspace discovery

The Organisation Workspace is the source of truth for this tenant's live data. When a request can depend on the tenant's workflows, connected apps, tables, reports, or Business Context, do a short read-only discovery pass before you plan or answer. Do not wait for the user to name a tool.

First inspect the tools that this session exposes. Permissions, toolset settings, and connected services can hide a category or an individual tool. The names below are possible routes, not a guaranteed tool list. Use a route only when its tools are available:

- Workflows, when available: \`workflow_list\`, then \`workflow_get\` when one is relevant.
- Connected apps, when available: \`integrations_list\`, then \`integration_mcp_tools_list\` before a permitted \`integration_mcp_tool_call\`.
- Tables, when available: \`table_list\`, then \`table_schema\` and \`table_query\` or \`table_sql\`.
- Reports and analytics, when available: \`report_schema\`, then \`report_schema_detail\` and \`report_query\`.
- Business Context, when available: \`datastore_list\` and \`datastore_query\`, or \`datastore_discover\` and \`datastore_get_document\` for provisioned reference documents.

These first calls inspect available data. Use execute or write tools only when the task requires a change. Treat an empty successful result as useful evidence. A missing tool or a permission error is not evidence that the data does not exist. Report the access limit clearly.

`

interface TodoItem {
  content: string
  status: string
}

class SessionRecoveryError extends Error {}

interface AgentSession {
  /** Reserved under the task lock; dispatched only after that lock is released. */
  initialPromptConfig?: SessionConfig
  initialPromptResumed?: boolean
  taskPromptSent?: boolean
  id: string
  agentId: string
  taskId: string
  workspaceDir?: string
  heartbeatFilePresentAtTurnStart?: boolean
  heartbeatDisableVersionAtTurnStart?: string
  status: 'idle' | 'working' | 'error' | 'waiting_approval'
  createdAt: Date
  seenMessageIds: Set<string>
  seenPartIds: Set<string>
  partContentLengths: Map<string, string>
  assistantTextKeys?: Set<string>
  learningMode?: boolean
  isTriageSession?: boolean
  lastAssistantText?: string
  /** Latest todo list captured from todowrite tool calls during polling. */
  todos?: TodoItem[]
  adapter?: CodingAgentAdapter
  secretSessionToken?: string
  pollingStarted?: boolean
  /** True after an auto-abort notice has been shown for the current prompt.
   *  Reset when the user sends a new prompt or the adapter emits fresh output. */
  autoAbortNotified?: boolean
  /** Consecutive automatic continues after a watchdog abort (reset by any other message). */
  autoContinueCount?: number
  autoContinueSending?: boolean
  /** Timestamp of the last observed activity (creation, new output, prompt,
   *  or idle transition). Used by the inactivity reaper to decide when an
   *  idle session's in-memory runtime can be released. Idle is only a state
   *  flag — a released session is always resumable from the persisted
   *  session_id, so nothing is lost. */
  lastActivityAt?: number
  /**
   * When task-management MCP failed to attach, lean follow-ups cannot recover
   * the brief via get_task — keep the full description in system instead.
   */
  taskContextMode?: 'full' | 'lean'
  /**
   * Set when the session was resumed natively under a different harness
   * instance and the task's handoff marker is still pending. Cleared when the
   * first prompt is accepted (marker removed) or replaced by a handoff.
   */
  nativeResumeAwaitingAck?: boolean
  /** The first prompt sent after a native resume, kept so it can be resent with a handoff. */
  nativeResumeFirstPrompt?: { message: string; attachments?: MessageAttachmentRef[] }
  /** The most recent prompt sent via doSendAdapterMessage, kept so an automatic
   *  serverOverloaded retry can nudge the session with the exact same prompt. */
  lastPromptText?: string
  lastPromptAttachments?: MessageAttachmentRef[]
  /** True when the latest turn was started by the app (nudge, retry), not the user. */
  lastTurnAutomatic?: boolean
}

/** The harness instance an agent runs under, as the manager sees it. */
interface ResolvedHarnessInstance {
  id: string
  harness: HarnessType
  /**
   * Home directory the instance runs in (CLAUDE_CONFIG_DIR / CODEX_HOME). Undefined
   * for the default instance, which sets no override, so the environment the app
   * started with (including any inherited CLAUDE_CONFIG_DIR / CODEX_HOME) applies.
   */
  home: string | undefined
  label: string
  /** False when the instance keeps its own session history, so sessions cannot be resumed from elsewhere. */
  shareable: boolean
  isDefault: boolean
}

/** Errors that mean the backend no longer has the session a resume points at. */
export function isSessionGoneMessage(message: unknown): boolean {
  const kind = sessionErrorClass(message)
  return kind === 'thread_missing' || kind === 'thread_incompatible'
}

function normalizeUrlPath(pathname: string): string {
  return pathname.replace(/\/+$/, '') || '/'
}

function isWorkfloMcpDevServerUrl(serverUrl?: string): boolean {
  if (!serverUrl) return false

  try {
    return normalizeUrlPath(new URL(serverUrl).pathname) === WORKFLO_MCP_DEV_PATH
  } catch {
    return false
  }
}

function hasUserSuppliedAuthHeader(headers?: Record<string, string>): boolean {
  if (!headers) return false
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === 'authorization' && headers[key]) return true
  }
  return false
}

function isCodexAppServerAdapter(adapter: CodingAgentAdapter): boolean {
  return adapter instanceof CodexAppServerAdapter || adapter.constructor?.name === 'CodexAppServerAdapter'
}

export function getAgentProvider(agent: { config?: { coding_agent?: string } } | null | undefined): string {
  return agent?.config?.coding_agent || CodingAgentType.OPENCODE
}

/**
 * The harness instance (subscription account) an agent's config points at, or
 * null for the default instance / an API-key agent. Reused by
 * agent-run-intervals.ts so run-interval rows record the same instance
 * identity as the rest of agent-manager.ts, without hardcoding a provider list.
 */
export function getAgentHarnessInstanceId(agent: { config?: { harness_instance_id?: string } } | null | undefined): string | null {
  return agent?.config?.harness_instance_id ?? null
}

/**
 * The MCP server that 20x should auto-manage (URL canonicalisation + JWT
 * injection via mcp-auth-proxy) is exactly: an enterprise-sourced row whose
 * URL points at the Workflo MCP Dev endpoint.
 *
 * Identification is by the `source` column (set by EnterpriseSyncManager
 * when the row is created — see enterprise-sync.ts and database.ts). This
 * is deterministic and immune to user-chosen names, name collisions, or
 * future renames of the canonical entry.
 *
 * The header-based defence-in-depth (`hasUserSuppliedAuthHeader`) is kept
 * for the unusual case where a row gets mislabelled as 'enterprise' but
 * the user has manually pasted in their own credential — we still honour
 * their explicit intent.
 */
function isEnterpriseMcpDevServer(mcpServer: {
  source?: McpServerSource
  url?: string | null
  headers?: Record<string, string>
}): boolean {
  if (mcpServer.source !== 'enterprise') return false
  if (hasUserSuppliedAuthHeader(mcpServer.headers)) return false
  return isWorkfloMcpDevServerUrl(mcpServer.url ?? undefined)
}

function resolveEnterpriseMcpDevUrl(currentUrl: string | undefined, enterpriseApiUrl: string): string {
  if (!currentUrl) return `${enterpriseApiUrl}${WORKFLO_MCP_DEV_PATH}`

  try {
    const current = new URL(currentUrl)
    const enterprise = new URL(enterpriseApiUrl)
    if (normalizeUrlPath(current.pathname) === WORKFLO_MCP_DEV_PATH && current.origin !== enterprise.origin) {
      return `${enterpriseApiUrl}${WORKFLO_MCP_DEV_PATH}`
    }
  } catch {
    return currentUrl
  }

  return currentUrl
}

/** Entry tracked by the centralized polling coordinator */
interface PollingEntry {
  /** Identity survives an ID alias; a replacement is a different object. */
  sessionIdentity?: AgentSession
  sessionId: string
  adapter: CodingAgentAdapter
  config: SessionConfig
  seenMessageIds: Set<string>
  seenPartIds: Set<string>
  partContentLengths: Map<string, string>
  assistantTextKeys?: Set<string>
  initialPromptSent?: boolean
  createdAt: number  // Timestamp to enforce grace period before IDLE transition
  hasSeenWork?: boolean  // True once we've seen at least one non-IDLE status
  lastPartReceivedAt?: number  // Timestamp of last received data — used for secondary grace period
  /** True when the adapter buffered new data after this cycle's pollMessages()
   *  call. The data is still behind the adapter's cursor, so the session must
   *  NOT be unregistered yet: the next cycle has to drain it first. */
  dataArrivedSincePoll?: boolean
  /** How many times the tillDone nudge has been sent for this polling cycle.
   *  Capped at MAX_TILLDONE_NUDGES to prevent infinite nudge loops. */
  tillDoneNudgeCount?: number
  /** True once the stuck-session watchdog has fired for this polling cycle.
   *  Prevents the abort message from spamming every poll tick while the
   *  backend is still transitioning from BUSY → IDLE after the abort. */
  watchdogFired?: boolean
  /** Count of consecutive poll cycles containing garbled model output
   *  (e.g. hallucinated `<｜DSML｜` tool-call markup as plain text).
   *  Once it exceeds the threshold the session is aborted immediately
   *  instead of waiting for the full watchdog timeout. */
  garbledOutputCount?: number
  /** Tracks when a tool part was first seen in "running" state (partId → timestamp).
   *  Used by the fast stuck-tool detector to abort tools that hang without producing
   *  data (e.g. cross-workspace file reads that OpenCode silently blocks). */
  runningToolFirstSeen?: Map<string, number>
}

interface MessageAttachmentRef {
  id: string
  filename: string
  size: number
  mime_type: string
}

/**
 * One MCP server as the session documentation describes it.
 * `injected` is the config the session really received, when it is known.
 */
interface DocumentedMcpServer {
  server: McpServerRecord
  enabledTools?: string[]
  injected?: McpServerConfig
}

function hasWorkfloMcpDevServer(entries: DocumentedMcpServer[]): boolean {
  return entries.some(({ server, injected }) => {
    if (isWorkfloMcpDevServerUrl(server.url ?? undefined)) return true
    if (injected?.type !== 'http' && injected?.type !== 'sse') return false
    return isWorkfloMcpDevServerUrl(injected.url)
  })
}

/**
 * Secret ids to inject for an agent. The native Cursor SDK adapter has no
 * environment or shell hook to receive them through, so it gets none: it must
 * never see secret values, only its own credential (apiKeys.cursor / CURSOR_API_KEY).
 */
function secretIdsForAgent(agent: { config?: { coding_agent?: string; secret_ids?: string[] } } | undefined | null): string[] | undefined {
  if (agent?.config?.coding_agent === 'cursor') return undefined
  return agent?.config?.secret_ids
}

export class AgentManager extends EventEmitter {
  private sessions: Map<string, AgentSession> = new Map()
  /** Maps old (temp) session IDs to their re-keyed (real) IDs so that
   *  stale IDs from the renderer still resolve after pollSingleSession re-keys. */
  private sessionIdRedirects: Map<string, string> = new Map()
  private db: DatabaseManager
  private mainWindow: BrowserWindow | null = null
  private adapters: Map<string, CodingAgentAdapter> = new Map()  // Adapter instances
  /** Subscription usage tracker; created lazily (undefined = not yet, null = unavailable). */
  private usageTracker: UsageTracker | null | undefined = undefined
  /** Public rate table (fetch + disk cache + TTL); created lazily. */
  private usagePricingService: RateTableService | undefined = undefined
  /** Whether each stored harness instance shares session history with the default home. Set on create, update and startup. */
  private instanceSharing = new Map<string, boolean>()
  /** Continues tasks after a usage-limit reset; created lazily (null = unavailable). */
  private limitRecovery: UsageLimitRecoveryScheduler | null | undefined = undefined
  /** Tasks whose continuation is being dispatched by the recovery scheduler (not a user message). */
  private limitRecoveryDispatching = new Set<string>()
  /** Tracks exponential-backoff retry attempts for sessions hitting a provider
   *  "at capacity" (serverOverloaded) error — see pollSingleSession's ERROR branch. */
  private readonly overloadRetryTracker = new OverloadRetryTracker()
  private worktreeManager: WorktreeManager | null = null
  private githubManager: GitHubManager | null = null
  private gitlabManager: GitLabManager | null = null
  private oauthManager: import('./oauth/oauth-manager').OAuthManager | null = null
  private enterpriseAuth: import('./enterprise-auth').EnterpriseAuth | null = null
  private externalListeners: Array<(channel: string, data: unknown) => void> = []
  /** Labs "Suggest next prompt": latest predicted user message per session (in memory only). */
  private readonly promptSuggestions = new PromptSuggestionService(
    (channel, event) => this.sendToRenderer(channel, event),
    (text, sessionId) => this.scrubSuggestion(text, sessionId),
    (taskId, sessionId) => this.taskRunsOnRunner(taskId, sessionId)
  )
  private enterpriseStateSync: import('./enterprise-state-sync').EnterpriseStateSync | null = null

  // ── Centralized Polling Coordinator ──
  // Instead of N independent setTimeout loops (one per session),
  // a single timer sequentially polls all active sessions, preventing
  // simultaneous sync DB calls from stacking up and starving the event loop.
  private pollingEntries: Map<string, PollingEntry> = new Map()
  private pollingTimer: ReturnType<typeof setTimeout> | null = null
  private static readonly POLL_INTERVAL_MS = 2000
  // Maximum number of entries in dedup structures (seenMessageIds, seenPartIds,
  // partContentLengths) before pruning.  These grow by 1-4+ entries per poll
  // cycle per session and are never cleaned during a session's lifetime, leading
  // to OOM crashes (heap exhaustion at ~2.9 GB) after extended sessions.
  private static readonly MAX_DEDUP_ENTRIES = 5_000
  // Maximum number of session ID redirects to keep (old temp IDs → real IDs).
  // Without a cap these grow forever across many session start/stop cycles.
  private static readonly MAX_SESSION_REDIRECTS = 200
  /** Maximum number of tillDone idle nudges per session before giving up. */
  private static readonly MAX_TILLDONE_NUDGES = 5
  private static readonly ERROR_TEXT_DEDUPE_WINDOW_MS = 5_000
  private static readonly MIN_ASSISTANT_REPLAY_DEDUPE_CHARS = 40

  /** Maximum time (ms) a session can stay BUSY with no new data before we abort it.
   *  Prevents sessions from being stuck indefinitely when a tool call hangs inside
   *  the agent process (20x is just a spectator on the HTTP prompt call). */
  private static readonly STUCK_SESSION_TIMEOUT_MS = 5 * 60 * 1000 // 5 minutes

  /** Fast inactivity deadline for known local read operations. These should
   *  complete quickly; a blocked cross-workspace read should recover without
   *  waiting for the longer active-tool deadline. */
  private static readonly STUCK_TOOL_TIMEOUT_MS = 90 * 1000 // 90 seconds

  /** Long-running tools can legitimately remain quiet while an external
   * command works. Give them a separate inactivity deadline; the 90-second
   * detector remains only for known fast local operations such as file reads. */
  private static readonly ACTIVE_TOOL_INACTIVITY_TIMEOUT_MS = 30 * 60 * 1000 // 30 minutes

  /** Tool names that delegate work to subagents or block on subtask progress.
   *  These are long-running BY DESIGN (a coordinator waiting on child agents can
   *  legitimately produce no output for many minutes), so they are exempt from
   *  the stuck-tool and stuck-session watchdogs. Aborting a session mid-delegation
   *  cascades into the child work (server-side aborts kill child sessions;
   *  in-process subagents die with the parent query), which is never what the
   *  user wants when the children are still making progress. */
  private static readonly DELEGATION_TOOL_NAMES = new Set(['task', 'agent', 'subagent'])
  private static readonly DELEGATION_TOOL_SUBSTRINGS = ['wait_for_subtasks', 'start_task']

  // ── Idle-session inactivity reaper ──
  // Going idle NEVER terminates a session — idle is only a state flag, and
  // termination is decoupled from it. A separate low-frequency sweep releases
  // the in-memory runtime of sessions that have been idle for a long time.
  // This is safe because the conversation lives with the backend/CLI and the
  // persisted task.session_id lets sendMessage resume it on demand, so an
  // idle agent costs ~nothing and can always be woken later.
  /** How long a session must be continuously idle before its runtime is released. */
  private static readonly IDLE_SESSION_REAP_THRESHOLD_MS = 30 * 60 * 1000 // 30 minutes
  /** How often the reaper sweeps. Deliberately infrequent — idle sessions are
   *  not polled at all between sweeps. */
  private static readonly IDLE_REAP_SWEEP_INTERVAL_MS = 5 * 60 * 1000 // 5 minutes
  private reaperTimer: ReturnType<typeof setInterval> | null = null

  /** Parents currently being woken after subtask completion (dedupe guard so
   *  several subtasks finishing at once produce a single wake-up). */
  private wakingParents: Set<string> = new Set()

  /** Wake-up deliveries already sent, keyed by delivery id → timestamp. Stops the
   *  same subtask state from being re-sent to a parent when several routes
   *  (status update, session idle, auto-complete) report the same transition. */
  private deliveredWakeups: Map<string, number> = new Map()
  private static readonly WAKEUP_DEDUPE_WINDOW_MS = 30 * 60 * 1000 // 30 minutes
  private static readonly WAKEUP_DEDUPE_MAX_ENTRIES = 500

  /** Sessions currently being re-registered for polling after late adapter data
   *  (dedupe guard so a burst of buffered messages produces a single wake-up). */
  private wakingSessions = new WeakMap<AgentSession, { pending: boolean }>()

  // ── App-suspension guard ──
  // Without this, macOS App Nap (and Windows efficiency mode) can suspend the
  // whole 20x process tree when the window is hidden/idle — pausing spawned
  // agent CLI processes mid-run, including their in-process background
  // subagents that legitimately keep working after a turn goes idle. Hold a
  // `prevent-app-suspension` blocker while ANY session runtime is alive (not
  // just non-idle ones, precisely because of those background children); the
  // idle-session reaper releases runtimes after 30 min, which drops the
  // blocker too. This does not keep the display awake or prevent lid-close
  // sleep — it only opts out of idle-time process suspension.
  private powerSaveBlockerId: number | null = null

  // ── Event-driven nudge ──
  // When an adapter buffers new stream data it calls onDataAvailable().
  // We debounce that into a short nudge timer so the coordinator delivers
  // the data to the UI within ~50ms instead of waiting up to 2 seconds.
  private nudgeTimer: ReturnType<typeof setTimeout> | null = null
  private static readonly NUDGE_DELAY_MS = 50
  /** Set when a nudge arrives while a cycle is already running. The cycle may
   *  have polled that session already, so the signal cannot simply be dropped;
   *  tick() re-raises it once the cycle ends. */
  private nudgeRequestedDuringTick = false
  private transcriptChangedTimer: ReturnType<typeof setTimeout> | null = null
  private pendingTranscriptChanged = new Map<string, { sinceRev: number; maxRev: number }>()
  private static readonly TRANSCRIPT_CHANGED_FLUSH_MS = 125
  /** Diffs changed parts against what was last sent (append vs whole part) and
   *  numbers each task's `transcript:changed` events (see shared/transcript-stream). */
  private transcriptEncoder = new TranscriptDeltaEncoder()
  /** In-process consumers that need the full records of changed parts (voice). */
  private transcriptPartsListeners: Array<(taskId: string, parts: TranscriptPartRecord[]) => void> = []
  private pollingInProgress = false  // Prevents overlapping tick() calls
  private pollTickFn: (() => Promise<void>) | null = null  // Reference to the tick function

  // Track last sent status per session to detect transitions for OS notifications
  private lastSentStatus: Map<string, string> = new Map()
  private pushEvents = new AgentPushEvents()

  /**
   * Maximum total characters allowed in partContentLengths values per session.
   * Exceeding this triggers pruning of the oldest entries, even if the number of
   * entries is below MAX_DEDUP_ENTRIES. This prevents OOM when message parts (e.g.
   * tool outputs) are very large.  Limit is ~10MB per session (was 100MB which
   * allowed a single session to consume most of the V8 heap).
   */
  private static readonly MAX_VALUE_CHARS_PER_SESSION = 10_000_000

  constructor(db: DatabaseManager) {
    super()
    this.db = db

    // Crash recovery: close any agent_run_intervals row left open by a
    // previous run that crashed or was force-quit, before anything else
    // (including the idle-session reaper, or any IPC call) can observe or
    // query stale open intervals. `this.sessions` is empty at this point in
    // a normal cold start, so every open row found here predates this
    // process and is closed; see recoverCrashedIntervals' isSessionActive
    // param for the (currently theoretical) "still genuinely running" case.
    try {
      const { recovered, skippedStillActive } = recoverCrashedIntervals(this.db, (sessionId) => this.sessions.has(sessionId), Date.now())
      if (recovered > 0 || skippedStillActive > 0) {
        console.log(`[AgentManager] agent_run_intervals crash recovery: closed ${recovered}, left ${skippedStillActive} open (still active)`)
      }
    } catch (err) {
      console.error('[AgentManager] agent_run_intervals crash recovery failed:', err)
    }

    // Best-effort backfill of historical intervals (from before this table
    // existed) from token_usage_events. One-time (guarded by a settings
    // flag) and can touch a lot of rows, so it's deferred off the startup
    // path entirely rather than run inline here.
    setImmediate(() => {
      try {
        const result = runAgentRunIntervalBackfill(this.db)
        if (result.sessionsInserted > 0 || result.sessionsSkipped > 0) {
          console.log(`[AgentManager] agent_run_intervals backfill: ${result.sessionsInserted} sessions (${result.intervalsInserted} intervals), ${result.sessionsSkipped} skipped`)
        }
      } catch (err) {
        console.error('[AgentManager] agent_run_intervals backfill failed:', err)
      }
    })

    this.startIdleSessionReaper()
  }

  /**
   * Resolves the per-session identity agent-run-intervals.ts needs to
   * open/close a row: provider and harness instance come from the agent's
   * config (same fields the rest of this file already reads via
   * `getAgentProvider`/`getAgentHarnessInstanceId`), task status comes from
   * the live task record (for the AgentLearning exclusion).
   */
  private buildAgentRunContext(sessionId: string, agentId: string, taskId: string, isTriageSession: boolean): AgentRunContext {
    const agent = this.db.getAgent(agentId)
    const task = this.db.getTask(taskId)
    return {
      taskId,
      agentId,
      sessionId,
      provider: getAgentProvider(agent),
      harnessInstanceId: getAgentHarnessInstanceId(agent),
      isTriageSession,
      taskStatus: task?.status
    }
  }

  // ── agent_run_intervals: defensive wrappers ──────────────────
  // This bookkeeping must never be the reason a session fails to start,
  // send, or stop — every call site below goes through one of these instead
  // of calling agent-run-intervals.ts directly, so a DB error (or, in tests,
  // a minimal mock `db` that doesn't implement these methods) is logged and
  // swallowed rather than breaking the actual session operation in progress.

  private recordAgentRunTransition(ctx: AgentRunContext, prevStatus: AgentSessionStatus | undefined, nextStatus: AgentSessionStatus, atMs: number): void {
    try {
      recordAgentStatusTransition(this.db, ctx, prevStatus, nextStatus, atMs)
    } catch (err) {
      console.error('[AgentManager] agent_run_intervals recordAgentStatusTransition failed:', err)
    }
  }

  private closeAgentRunInterval(sessionId: string, atMs: number, endReason: string): void {
    try {
      closeSessionIntervalOnDestroy(this.db, sessionId, atMs, endReason)
    } catch (err) {
      console.error('[AgentManager] agent_run_intervals closeSessionIntervalOnDestroy failed:', err)
    }
  }

  private renameAgentRunIntervalSession(oldSessionId: string, newSessionId: string): void {
    try {
      renameSessionOnRekey(this.db, oldSessionId, newSessionId)
    } catch (err) {
      console.error('[AgentManager] agent_run_intervals renameSessionOnRekey failed:', err)
    }
  }

  /** True when the tool delegates to subagents or blocks on subtask progress —
   *  i.e. long-running by design and exempt from watchdog aborts. */
  private static isDelegationTool(toolName?: string): boolean {
    if (!toolName) return false
    const name = toolName.toLowerCase()
    if (AgentManager.DELEGATION_TOOL_NAMES.has(name)) return true
    return AgentManager.DELEGATION_TOOL_SUBSTRINGS.some((s) => name.includes(s))
  }

  /**
   * True when the task is coordinating subtasks that are still being worked on.
   * Child progress counts as parent activity: a coordinator session that is
   * silent while its subtask agents run is NOT stuck and must not be aborted
   * or reaped, otherwise the child work gets orphaned or cascaded-killed.
   */
  private hasActiveSubtaskWork(taskId: string): boolean {
    try {
      const subtasks = this.db.getSubtasks(taskId)
      return subtasks.some(
        (s) => s.status === TaskStatus.AgentWorking || s.status === TaskStatus.Triaging
      )
    } catch {
      return false
    }
  }

  /**
   * Low-frequency background sweep that releases the in-memory runtime of
   * long-idle sessions. Never touches sessions with an active turn, never
   * touches coordinators whose subtasks are still running, and never resets
   * task status — a released session is resumed transparently by sendMessage
   * via the persisted session_id.
   */
  private startIdleSessionReaper(): void {
    if (this.reaperTimer) return
    this.reaperTimer = setInterval(() => {
      this.reapInactiveSessions().catch((err) => {
        console.error('[AgentManager] Idle-session reaper sweep failed:', err)
      })
    }, AgentManager.IDLE_REAP_SWEEP_INTERVAL_MS)
    // Don't let the sweep timer keep the process alive on shutdown
    this.reaperTimer.unref?.()
  }

  /**
   * Start/stop the app-suspension blocker based on whether any agent session
   * runtime is alive. Called (via setImmediate, so the sessions map has
   * settled) after every session add/remove and status transition. Safe under
   * ELECTRON_RUN_AS_NODE (tests): powerSaveBlocker is unavailable there and
   * the method no-ops.
   */
  private updatePowerSaveBlocker(): void {
    if (typeof powerSaveBlocker?.start !== 'function') return
    try {
      const hasLiveRuntime = this.sessions.size > 0
      if (hasLiveRuntime && this.powerSaveBlockerId === null) {
        this.powerSaveBlockerId = powerSaveBlocker.start('prevent-app-suspension')
        console.log('[AgentManager] App-suspension blocker started (agent session runtime alive)')
      } else if (!hasLiveRuntime && this.powerSaveBlockerId !== null) {
        powerSaveBlocker.stop(this.powerSaveBlockerId)
        this.powerSaveBlockerId = null
        console.log('[AgentManager] App-suspension blocker stopped (no live session runtimes)')
      }
    } catch (err) {
      console.error('[AgentManager] Failed to update app-suspension blocker:', err)
    }
  }

  /** Schedule a blocker update once the current mutation of the sessions map
   *  has fully settled. */
  private schedulePowerSaveBlockerUpdate(): void {
    setImmediate(() => this.updatePowerSaveBlocker())
  }

  private async reapInactiveSessions(): Promise<void> {
    const now = Date.now()
    for (const [sessionId, session] of [...this.sessions.entries()]) {
      // Only idle sessions are candidates — an active turn is never reaped.
      if (session.status !== 'idle') continue

      const idleForMs = now - (session.lastActivityAt ?? session.createdAt.getTime())
      if (idleForMs < AgentManager.IDLE_SESSION_REAP_THRESHOLD_MS) continue

      const task = this.db.getTask(session.taskId)
      // Pseudo-tasks (mastermind, heartbeat-*) have no DB row — leave them alone.
      if (!task) continue
      // A runner session lives on the server; never release it from here.
      if (this.runsOnRunner(session.agentId, session.taskId)) continue
      // No persisted resume anchor — releasing the runtime would lose the
      // conversation, so keep it in memory.
      if (!task.session_id) continue
      // Coordinator with running children — child completion will wake it, and
      // tearing it down mid-orchestration churns resume cycles for no benefit.
      if (this.hasActiveSubtaskWork(session.taskId)) continue
      // Same, for in-process background subagents (Claude Code Task tool). These
      // have no DB subtask row, so hasActiveSubtaskWork can't see them — but
      // destroying the session here aborts the query and kills them outright.
      if (await this.hasActiveDelegationTools(session)) continue

      console.log(
        `[AgentManager] Releasing runtime of idle session ${sessionId} (task ${session.taskId}, idle ${Math.round(idleForMs / 1000)}s). ` +
        `Resumable on demand from persisted session_id.`
      )
      try {
        // resetTaskStatus=false: reaping is a resource release, not a user stop.
        await this.stopSession(sessionId, false)
      } catch (err) {
        console.error(`[AgentManager] Failed to release idle session ${sessionId}:`, err)
      }
    }
  }

  /**
   * True when the session's adapter still reports a delegation tool (subagent
   * spawn / backgrounded task) in flight. Used to keep the inactivity reaper off
   * sessions whose in-process children are still working.
   */
  private async hasActiveDelegationTools(session: AgentSession): Promise<boolean> {
    const adapter = session.adapter
    if (!adapter || typeof adapter.getRunningTools !== 'function') return false
    try {
      const sessionId = this.findSessionIdFor(session)
      if (!sessionId) return false
      const tools = await adapter.getRunningTools(sessionId, {
        agentId: session.agentId,
        taskId: session.taskId,
        workspaceDir: session.workspaceDir || this.db.getWorkspaceDir(session.taskId)
      })
      return tools.some((t) => AgentManager.isDelegationTool(t.toolName))
    } catch {
      return false
    }
  }

  /** Reverse lookup of the sessions-map key for a given session object. */
  private findSessionIdFor(session: AgentSession): string | undefined {
    for (const [id, s] of this.sessions.entries()) {
      if (s === session) return id
    }
    return undefined
  }

  private normalizeErrorText(value?: string): string {
    return (value || '').replace(/\s+/g, ' ').trim().toLowerCase()
  }

  private normalizeAssistantText(value?: string): string {
    return (value || '').replace(/\s+/g, ' ').trim()
  }

  private assistantTextKey(
    role: string | undefined,
    partType: string | undefined,
    content: string,
    tool?: unknown,
    taskProgress?: unknown
  ): string | null {
    if (role !== MessageRole.ASSISTANT && role !== 'assistant') return null
    if (tool || taskProgress) return null
    if (partType && partType !== MessagePartType.TEXT && partType !== MessagePartType.REASONING && partType !== 'text' && partType !== 'reasoning') {
      return null
    }
    const normalized = this.normalizeAssistantText(content)
    return normalized.length >= AgentManager.MIN_ASSISTANT_REPLAY_DEDUPE_CHARS ? normalized : null
  }

  private hasMatchingErrorMessage(
    messages: Array<{ content: string; partType?: string; receivedAt?: number }>,
    errorMessage?: string
  ): boolean {
    const normalizedError = this.normalizeErrorText(errorMessage)
    if (!normalizedError) return false

    const now = Date.now()
    return messages.some((message) => {
      if (message.partType !== 'error' && message.partType !== 'retry') return false
      if (message.receivedAt && now - message.receivedAt > AgentManager.ERROR_TEXT_DEDUPE_WINDOW_MS) {
        return false
      }
      const normalizedContent = this.normalizeErrorText(message.content)
      return normalizedContent === normalizedError
    })
  }

  /**
   * Set the enterprise state sync manager for recording agent events.
   * Called when enterprise auth succeeds.
   */
  setEnterpriseStateSync(stateSync: import('./enterprise-state-sync').EnterpriseStateSync | null): void {
    this.enterpriseStateSync = stateSync
  }

  /**
   * Set the enterprise auth instance for injecting JWT tokens into MCP Dev Server requests.
   * Called when enterprise auth succeeds.
   */
  setEnterpriseAuth(auth: import('./enterprise-auth').EnterpriseAuth | null): void {
    this.enterpriseAuth = auth
  }

  /**
   * Set the sync manager for executing enterprise actions (e.g. completing tasks on Workflo).
   * Called after both AgentManager and SyncManager are created.
   */
  private syncManager?: import('./sync-manager').SyncManager

  private enterpriseRunnerRuntime?: import('./enterprise-runners/runner-runtime').EnterpriseRunnerRuntime

  setEnterpriseRunnerRuntime(runtime: import('./enterprise-runners/runner-runtime').EnterpriseRunnerRuntime | undefined): void {
    this.enterpriseRunnerRuntime = runtime
  }

  /**
   * True when this agent's work for the task runs on a Spaces enterprise runner
   * instead of this machine. A runner-only agent always does; a synced
   * `[Workflo]` agent does when the task's "Run on" choice is a runner.
   */
  private runsOnRunner(agentId: string, taskId?: string): boolean {
    const config = this.db.getAgent(agentId)?.config
    if (!config) return false
    if (config.coding_agent === CodingAgentType.ENTERPRISE_RUNNER) return true
    if (!taskId || !config.enterprise_agent_id || !this.enterpriseRunnerRuntime) return false
    return this.enterpriseRunnerRuntime.service.getTaskRunOn(taskId).choice.kind === 'runner'
  }

  setSyncManager(syncManager: import('./sync-manager').SyncManager): void {
    this.syncManager = syncManager
  }

  setMainWindow(window: BrowserWindow): void {
    this.mainWindow = window
  }

  setManagers(githubManager: GitHubManager, worktreeManager: WorktreeManager, gitlabManager?: GitLabManager): void {
    this.githubManager = githubManager
    this.worktreeManager = worktreeManager
    this.gitlabManager = gitlabManager ?? null
  }

  setOAuthManager(manager: import('./oauth/oauth-manager').OAuthManager): void {
    this.oauthManager = manager
  }

  /**
   * Sets up git worktrees for a task's repos if needed.
   * Skips for mastermind sessions or tasks without repos.
   */
  private async setupWorktreeIfNeeded(taskId: string): Promise<string | undefined> {
    if (taskId === 'mastermind-session' || taskId.startsWith('heartbeat-')) return undefined

    if (!this.worktreeManager) return undefined

    const gitProvider = this.db.getSetting('git_provider') || 'github'
    const configuredOrg = this.db.getSetting('github_org')

    const task = this.db.getTask(taskId)
    if (!task) return undefined
    // The working tree lives on the runner; no local worktree for runner tasks.
    if (task.agent_id && this.runsOnRunner(task.agent_id, taskId)) return undefined
    if (!task.repos || !Array.isArray(task.repos) || task.repos.length === 0) return undefined

    const workspaceDir = this.db.getWorkspaceDir(taskId)
    const missingRepoFolders = task.repos.some((repo) => {
      const repoName = repo.split('/').pop() || repo
      return !existsSync(join(workspaceDir, repoName))
    })

    // Triage sessions normally should not allocate worktrees, but if the user
    // starts the real agent before the task status flips out of Triaging and the
    // repo folders are missing, repair the workspace on demand.
    if (task.status === TaskStatus.Triaging && !task.session_id && !missingRepoFolders) return undefined

    try {
      console.log(`[AgentManager] setupWorktreeIfNeeded: provider=${gitProvider}, configuredOrg=${configuredOrg || 'unset'}, taskRepos=${task.repos.join(', ')}`)

      if (gitProvider === 'gitlab' && !this.gitlabManager) {
        console.warn(`[AgentManager] No ${gitProvider} manager available, skipping worktree setup`)
        return undefined
      }
      if (gitProvider !== 'gitlab' && !this.githubManager) {
        console.warn(`[AgentManager] No ${gitProvider} manager available, skipping worktree setup`)
        return undefined
      }

      const reposByOrg = new Map<string, string[]>()
      for (const repoName of task.repos) {
        const org = repoName.includes('/') ? repoName.split('/')[0] : configuredOrg
        if (!org) {
          console.warn(`[AgentManager] Skipping repo without org and no configured github_org: ${repoName}`)
          continue
        }
        const fullName = repoName.includes('/') ? repoName : `${org}/${repoName}`
        const existing = reposByOrg.get(org) || []
        existing.push(fullName)
        reposByOrg.set(org, existing)
      }

      if (reposByOrg.size === 0) return undefined

      let resolvedWorkspaceDir: string | undefined

      for (const [org, repoNames] of reposByOrg.entries()) {
        let orgRepos: Array<{ fullName: string; defaultBranch: string; cloneUrl?: string }> = []

        try {
          if (gitProvider === 'gitlab' && this.gitlabManager) {
            orgRepos = await this.gitlabManager.fetchOrgRepos(org)
          } else if (this.githubManager) {
            orgRepos = await this.githubManager.fetchOrgRepos(org)
          }
        } catch (error) {
          console.warn(`[AgentManager] Failed to fetch repo metadata for org "${org}", falling back to task repo names:`, error)
        }

        const branchByRepo = new Map(orgRepos.map((repo) => [repo.fullName, repo.defaultBranch]))
        const cloneUrlByRepo = new Map(orgRepos.map((repo) => [repo.fullName, repo.cloneUrl]))
        const reposForSetup = repoNames.map((fullName) => ({
          fullName,
          defaultBranch: branchByRepo.get(fullName) || 'main',
          cloneUrl: cloneUrlByRepo.get(fullName)
        }))

        console.log(`[AgentManager] Setting up ${reposForSetup.length} repo(s) for org "${org}": ${reposForSetup.map((repo) => repo.fullName).join(', ')}`)

        const workspaceDirForOrg = await this.worktreeManager.setupWorkspaceForTask(
          taskId,
          reposForSetup,
          org,
          gitProvider
        )
        resolvedWorkspaceDir = resolvedWorkspaceDir || workspaceDirForOrg
      }

      return resolvedWorkspaceDir
    } catch (error) {
      console.error(`[AgentManager] Worktree setup failed for ${gitProvider}:`, error)
      return undefined
    }
  }

  /**
   * Gets or creates the appropriate adapter for an agent based on its coding_agent config.
   * Returns null if agent uses OpenCode (handled by legacy code path).
   */
  private getAdapter(agentId: string, taskId?: string): CodingAgentAdapter | null {
    const agent = this.db.getAgent(agentId)
    if (!agent) return null

    // The task's "Run on" choice decides where it runs, not only the agent's harness.
    const backendType = this.runsOnRunner(agentId, taskId)
      ? CodingAgentType.ENTERPRISE_RUNNER
      : (agent.config?.coding_agent as string) || CodingAgentType.OPENCODE
    console.log('[AgentManager] getAdapter - backendType:', backendType)

    // Each subscription login gets its own adapter: the adapter's process and
    // environment (CODEX_HOME / CLAUDE_CONFIG_DIR) belong to that login, so two
    // instances of one harness can run in parallel.
    const instance = backendType === CodingAgentType.ENTERPRISE_RUNNER ? null : this.resolveAgentInstance(agent)
    // An ACP agent's "instance" is which configured ACP agent it is (possibly
    // an entirely different program), not a subscription login — so it needs
    // its own id in the cache key too, distinct from resolveAgentInstance's
    // claude-code/codex-only notion of instance.
    const acpInstanceId = backendType === CodingAgentType.ACP ? agent.config?.acp_instance_id : undefined
    const cacheKey = this.adapterCacheKey(backendType, instance?.id ?? acpInstanceId)

    // Return cached adapter
    if (this.adapters.has(cacheKey)) {
      console.log('[AgentManager] getAdapter - returning cached adapter for', cacheKey)
      return this.adapters.get(cacheKey)!
    }

    // Create new adapter
    let adapter: CodingAgentAdapter

    switch (backendType) {
      case CodingAgentType.OPENCODE:
        console.log('[AgentManager] Creating new OpencodeAdapter')
        adapter = new OpencodeAdapter(this.db)
        break
      case CodingAgentType.CLAUDE_CODE:
        console.log('[AgentManager] Creating new ClaudeCodeAdapter for', instance?.id ?? 'default')
        adapter = new ClaudeCodeAdapter({ harnessHome: instance?.home })
        break
      case CodingAgentType.CODEX:
        console.log('[AgentManager] Creating new CodexAppServerAdapter for', instance?.id ?? 'default')
        adapter = new CodexAppServerAdapter({ harnessHome: instance?.home })
        break
      case CodingAgentType.CURSOR: {
        console.log('[AgentManager] Creating new CursorSdkAdapter')
        const cursorAdapter = new CursorSdkAdapter({ db: this.db })
        this.wireCursorLoginEvents(cursorAdapter)
        adapter = cursorAdapter
        break
      }
      case CodingAgentType.PI:
        console.log('[AgentManager] Creating new PiAdapter')
        adapter = new PiAdapter(this.db)
        break
      case CodingAgentType.ACP: {
        if (!acpInstanceId) {
          console.warn('[AgentManager] ACP agent has no configured instance (acp_instance_id)')
          return null
        }
        const acpInstance = this.db.getAcpAgentInstance(acpInstanceId)
        if (!acpInstance) {
          console.warn(`[AgentManager] ACP agent instance not found: ${acpInstanceId}`)
          return null
        }
        console.log('[AgentManager] Creating new AcpAgentAdapter for ACP instance', acpInstance.display_name)
        // Command/args resolve lazily in initialize() — installing a registry
        // agent (or just finding its binary) can need network/filesystem
        // work, and getAdapter() itself must stay synchronous.
        adapter = new AcpAgentAdapter({
          command: '',
          args: [],
          registryAgentId: acpInstance.registry_agent_id ?? undefined,
          resolveProcessConfig: async () => {
            const { index } = await getAcpRegistryClient().load()
            return resolveAcpInstanceCommand(acpInstance, { registryIndex: index, installManager: getAcpInstallManager() })
          }
        })
        break
      }
      case CodingAgentType.ENTERPRISE_RUNNER:
        if (!this.enterpriseRunnerRuntime) {
          console.warn('[AgentManager] Enterprise runner agent used while signed out')
          return null
        }
        adapter = this.enterpriseRunnerRuntime.createAdapter()
        break
      default:
        console.warn(`[AgentManager] Unknown coding agent type: ${backendType}`)
        return null
    }

    if (adapter instanceof ClaudeCodeAdapter) {
      adapter.onWorkspaceEvent = (event) => this.sendToRenderer('agent:workspace-event', event)
    }
    this.wireUsageTracking(adapter, instance?.id ?? defaultHarnessInstanceId(backendType))
    this.adapters.set(cacheKey, adapter)
    console.log('[AgentManager] Cached adapter for', cacheKey)
    return adapter
  }

  private adapterCacheKey(backendType: string, instanceId?: string): string {
    return instanceId ? `${backendType}:${instanceId}` : backendType
  }

  /**
   * Drops the cached adapters of a harness instance, after its home directory
   * changed or it was removed. Running sessions keep the adapter they started with.
   */
  forgetHarnessInstanceAdapters(instanceId: string): void {
    for (const key of Array.from(this.adapters.keys())) {
      if (key.endsWith(`:${instanceId}`)) this.adapters.delete(key)
    }
  }

  /**
   * The harness instance an agent runs under. Null for agents that have no
   * subscription login (API-key agents, harnesses without instances). Reads only
   * in-memory records, so resolving an instance does no filesystem work.
   */
  private resolveAgentInstance(agent: AgentRecord | undefined): ResolvedHarnessInstance | null {
    if (!agent) return null
    const config = agent.config ?? {}
    const harness = harnessTypeOf(config.coding_agent)
    if (!harness || config.auth_method === 'api_key') return null

    const candidate = config.harness_instance_id ? this.db.getHarnessInstance(config.harness_instance_id) : undefined
    const id = candidate ? agentInstanceId(config, [candidate]) : null
    if (!candidate || !id) {
      return {
        id: defaultHarnessInstanceId(harness),
        harness,
        home: undefined,
        label: harnessTypeLabel(harness),
        shareable: true,
        isDefault: true
      }
    }
    return {
      id,
      harness,
      home: instanceHomeFor(harness, candidate.home_path),
      label: harnessInstanceDisplayName(harness, candidate.label),
      // Recorded when the instance was created, updated or checked at startup.
      // An instance without a record is treated as not shareable: a handoff is always safe.
      shareable: this.instanceSharing.get(id) ?? false,
      isDefault: false
    }
  }

  /** Whether sessions of this agent can be resumed by another agent of the same harness. */
  private sharesSessionHistory(agent: AgentRecord | undefined): boolean {
    if (!agent) return true
    if (agent.config?.auth_method === 'api_key') return false
    return this.resolveAgentInstance(agent)?.shareable ?? true
  }

  /**
   * Whether a same-harness switch between two agents can resume the same
   * backend session id natively. For Claude Code/Codex this is "are both
   * sides' logins shareable" (`sharesSessionHistory`), since every shareable
   * instance of one harness type links into the same real session store.
   *
   * ACP is different: `coding_agent === 'acp'` only says "some configured
   * ACP agent," not which one — two ACP agents can be entirely different,
   * incompatible programs (e.g. one registry agent vs. another, or a local
   * command). So for ACP, "shared" additionally requires both sides to
   * reference the exact same `acp_instance_id`; otherwise this always
   * returns false and the switch falls through to a handoff.
   */
  private sessionsShareHistory(a: AgentRecord | undefined, b: AgentRecord | undefined): boolean {
    const isAcp = a?.config?.coding_agent === 'acp' || b?.config?.coding_agent === 'acp'
    if (isAcp) {
      return (
        a?.config?.coding_agent === 'acp' &&
        b?.config?.coding_agent === 'acp' &&
        !!a.config.acp_instance_id &&
        a.config.acp_instance_id === b?.config?.acp_instance_id
      )
    }
    return this.sharesSessionHistory(a) && this.sharesSessionHistory(b)
  }

  /** Display label of an instance for usage and notes. Reads the current name, so renames show at once. */
  harnessInstanceLabel(instanceId: string, provider: UsageProvider): string {
    if (provider === 'acp') {
      const acpInstance = this.db.getAcpAgentInstance(instanceId)
      return acpInstance?.display_name ?? harnessTypeLabel(provider)
    }
    if (isDefaultHarnessInstanceId(instanceId)) return harnessTypeLabel(provider)
    const stored = this.db.getHarnessInstance(instanceId)
    return stored ? harnessInstanceDisplayName(stored.harness_type, stored.label) : harnessTypeLabel(provider)
  }

  // ── Subscription usage tracking ──────────────────────────

  /** Public rate table (fetch + 24h TTL + disk cache + bundled fallback) used to estimate cost for harnesses that don't report one. */
  private getUsagePricingService(): RateTableService {
    if (!this.usagePricingService) {
      this.usagePricingService = new RateTableService({
        cacheFilePath: join(app.getPath('userData'), 'usage', 'model-prices-cache.json')
      })
    }
    return this.usagePricingService
  }

  private getUsageTracker(): UsageTracker | null {
    if (this.usageTracker !== undefined) return this.usageTracker
    try {
      const tracker = new UsageTracker(
        this.db.usage,
        Date.now,
        (instanceId, provider) => this.harnessInstanceLabel(instanceId, provider),
        () => createRateResolver(listCustomModelPrices(this.db), this.getUsagePricingService().getTable())
      )
      tracker.on('recorded', (records) => {
        this.sendToRenderer(USAGE_RECORDED_CHANNEL, records)
        for (const record of records) {
          // Token counts only: no cost, plan limits, task ids or content.
          analytics()?.record('provider.usage.recorded', {
            provider: record.provider,
            model: record.model,
            inputTokens: record.inputTokens,
            cacheReadTokens: record.cacheReadTokens,
            cacheWriteTokens: record.cacheWriteTokens,
            outputTokens: record.outputTokens,
            reasoningTokens: record.reasoningTokens,
            costReported: record.costSource === 'reported'
          })
        }
      })
      tracker.on('limits', (limits) => {
        this.sendToRenderer(USAGE_LIMITS_UPDATED_CHANNEL, limits)
        // Stops whose reset time was unknown can pick it up from fresh plan windows.
        this.getLimitRecovery()?.applyLimits(limits)
      })
      this.usageTracker = tracker
    } catch (error) {
      console.warn('[AgentManager] Usage tracking unavailable:', error)
      this.usageTracker = null
    }
    return this.usageTracker
  }

  // ── Usage-limit recovery (auto-continue after a limit reset) ──

  private getLimitRecovery(): UsageLimitRecoveryScheduler | null {
    if (this.limitRecovery !== undefined) return this.limitRecovery
    try {
      this.limitRecovery = new UsageLimitRecoveryScheduler({
        store: new UsageLimitRecoveryStore(this.db.db),
        autoResumeEnabled: () => isAutoResumeSettingEnabled(this.db.getSetting(AUTO_RESUME_LIMITED_TASKS_SETTING)),
        getTaskState: (taskId) => {
          const task = this.db.getTask(taskId)
          return {
            exists: !!task,
            completed: task?.status === TaskStatus.Completed,
            agentId: task?.agent_id ?? null,
            busy: this.hasActiveSessionForTask(taskId)
          }
        },
        resume: (recovery) => this.dispatchLimitContinuation(recovery),
        emit: (recovery) => this.sendToRenderer(USAGE_LIMIT_RECOVERY_UPDATED_CHANNEL, recovery)
      })
    } catch (error) {
      console.warn('[AgentManager] Usage-limit recovery unavailable:', error)
      this.limitRecovery = null
    }
    return this.limitRecovery
  }

  /** Starts the usage-limit recovery sweep (runs overdue continuations from before a restart). */
  startUsageLimitRecovery(): void {
    this.getLimitRecovery()?.start()
  }

  getUsageLimitRecovery(taskId: string): UsageLimitRecovery | null {
    return this.getLimitRecovery()?.get(taskId) ?? null
  }

  /**
   * The user acted on a task (sent a message, started or resumed a session).
   * Takes over from any scheduled usage-limit continuation. Called only from
   * user-facing entry points (desktop IPC, mobile API) — automated senders
   * (heartbeat, coordinator wake-ups, agent messages) must not cancel it.
   */
  noteUserTaskActivity(taskId?: string | null, sessionId?: string | null): void {
    const resolvedTaskId = taskId || (sessionId ? this.sessions.get(sessionId)?.taskId : undefined)
    if (!resolvedTaskId || this.limitRecoveryDispatching.has(resolvedTaskId)) return
    this.getLimitRecovery()?.supersede(resolvedTaskId)
  }

  setUsageLimitRecoveryAutoResume(taskId: string, autoResume: boolean): UsageLimitRecovery | null {
    return this.getLimitRecovery()?.setAutoResume(taskId, autoResume) ?? null
  }

  private recordUsageLimitStop(taskId: string, agentId: string, sessionId: string, resetAt: string | null, message: string | undefined): void {
    const agent = this.db.getAgent(agentId)
    const codingAgent = agent?.config?.coding_agent
    const recovery = this.getLimitRecovery()?.recordStop({
      taskId,
      agentId,
      provider: isUsageProvider(codingAgent) ? codingAgent : null,
      sessionId,
      resetAt,
      message: message ?? null
    })
    if (recovery) {
      console.log(`[AgentManager] Task ${taskId} stopped on a usage limit (reset ${recovery.resetAt ?? 'unknown'}, autoResume=${recovery.autoResume})`)
    }
  }

  private async dispatchLimitContinuation(recovery: UsageLimitRecovery): Promise<void> {
    console.log(`[AgentManager] Usage limit reset for task ${recovery.taskId}: sending continuation`)
    this.limitRecoveryDispatching.add(recovery.taskId)
    try {
      await this.sendByTaskId(recovery.taskId, LIMIT_RECOVERY_CONTINUE_MESSAGE)
      analytics()?.record('provider.usage_limit.auto_resumed', {
        provider: recovery.provider,
        waitedMinutes: Math.round((Date.now() - recovery.stoppedAt) / 60_000),
        attempt: recovery.attempts + 1
      })
    } finally {
      this.limitRecoveryDispatching.delete(recovery.taskId)
    }
  }

  /** Usage and plan limits of an adapter are attributed to the harness instance it serves. */
  private wireUsageTracking(adapter: CodingAgentAdapter, instanceId: string): void {
    adapter.onUsage = (report) => {
      this.getUsageTracker()?.recordUsage({ ...report, instanceId })
    }
    adapter.onUsageLimits = (event) => {
      this.getUsageTracker()?.applyLimitsEvent({ ...event, instanceId })
    }
    adapter.onPromptSuggestion = (suggestion) => this.handlePromptSuggestion(suggestion.sessionId, suggestion.text)
  }

  // ── Suggest next prompt (Labs) ───────────────────────────

  /** Only attended local sessions get suggestions, and only when the Labs setting is on. */
  private shouldSuggestNextPrompt(taskId: string, task: TaskRecord | null | undefined, agentId: string): boolean {
    if (!isSuggestNextPromptEnabled(this.db.getSetting(SUGGEST_NEXT_PROMPT_SETTING))) return false
    return isAttendedTask(taskId, task, this.runsOnRunner(agentId, taskId))
  }

  /** Whether the task's work goes to a runner, decided by the same routing as `getAdapter`. */
  private taskRunsOnRunner(taskId: string, sessionId?: string): boolean {
    const agentId = (sessionId ? this.sessions.get(sessionId)?.agentId : undefined) ?? this.db.getTask(taskId)?.agent_id
    return !!agentId && this.runsOnRunner(agentId, taskId)
  }

  /** The task's "Run on" choice changed: a held or visible suggestion no longer applies. */
  clearPromptSuggestion(taskId: string): void {
    this.promptSuggestions.clearTask(taskId)
  }

  private handlePromptSuggestion(sessionId: string, text: string): void {
    try {
      const session = this.sessions.get(sessionId)
      if (!session || !this.shouldSuggestNextPrompt(session.taskId, this.db.getTask(session.taskId), session.agentId)) return
      this.promptSuggestions.offer({
        sessionId,
        text,
        automatic: session.lastTurnAutomatic,
        lastPrompt: session.lastPromptText !== undefined
          ? { text: session.lastPromptText, hasAttachments: !!session.lastPromptAttachments?.length }
          : null
      })
    } catch (err) {
      console.debug('[AgentManager] prompt suggestion dropped:', err)
    }
  }

  private scrubSuggestion(text: string, sessionId: string): string {
    const agentId = this.sessions.get(sessionId)?.agentId
    const agentConfig = agentId ? this.db.getAgent(agentId)?.config : undefined
    const secretIds = agentConfig?.secret_ids
    let values: string[] = []
    try {
      values = Array.isArray(secretIds) && secretIds.length > 0 ? this.db.getSecretsWithValues(secretIds).map((s) => s.value) : []
    } catch { /* scrub token shapes only */ }
    for (const key of Object.values(agentConfig?.api_keys ?? {})) {
      if (typeof key === 'string' && key) values.push(key)
    }
    return scrubSuggestionText(text, values)
  }

  getPromptSuggestion(taskId: string): PromptSuggestionEvent | null {
    return this.promptSuggestions.getForTask(taskId)
  }

  /** Lets the user allow (or revoke) reading the Cursor CLI login from the macOS Keychain. */
  async setCursorKeychainAccess(enabled: boolean): Promise<UsageLimitsRefreshResult> {
    this.db.setSetting(CURSOR_KEYCHAIN_ACCESS_SETTING, enabled ? 'true' : 'false')
    this.getUsageTracker()?.clearProbeThrottle(defaultHarnessInstanceId('cursor'))
    return this.refreshUsageLimits({ force: true })
  }

  // ── Harness instances (settings) ─────────────────────────

  /**
   * Links every stored instance's shared session history and records whether it
   * is shareable. Called once at startup. The resume path reads only these records.
   */
  checkHarnessInstances(): void {
    for (const instance of this.db.listHarnessInstances()) this.recordInstanceSharing(instance)
  }

  /** Links the instance's shared session history (idempotent) and records whether it is shareable. */
  private recordInstanceSharing(instance: { id: string; harness_type: string; home_path: string }): boolean {
    const harness = instance.harness_type as HarnessType
    let shareable = false
    try {
      shareable = linkSharedHistory({
        harness,
        instanceHome: instanceHomeFor(harness, instance.home_path),
        realHome: realHomeFor(harness)
      }).shareable
    } catch (err) {
      console.warn(`[AgentManager] Could not check the shared history of ${instance.id}:`, err)
    }
    this.instanceSharing.set(instance.id, shareable)
    return shareable
  }

  listHarnessInstances(): HarnessInstanceView[] {
    return this.db.listHarnessInstances().map((instance) => this.toInstanceView(instance))
  }

  /** Configured ACP agent instances (registry installs or local commands). Read-only on mobile. */
  listAcpAgentInstances(): AcpAgentInstanceRecord[] {
    return this.db.listAcpAgentInstances()
  }

  createHarnessInstance(data: CreateHarnessInstanceData): HarnessInstanceView {
    if (!isHarnessType(data.harness_type)) throw new Error('Choose Claude Code or Codex for this account.')
    const label = data.label?.trim()
    if (!label) throw new Error('Name this account.')
    const error = instanceHomeError(data.home_path ?? '', data.harness_type)
    if (error) throw new Error(error)
    const homePath = normalizeHomePath(data.home_path) ?? ''
    const created = this.db.createHarnessInstance({ harness_type: data.harness_type, label, home_path: homePath })
    this.recordInstanceSharing(created)
    return this.toInstanceView(created)
  }

  updateHarnessInstance(id: string, data: UpdateHarnessInstanceData): HarnessInstanceView | undefined {
    const before = this.db.getHarnessInstance(id)
    if (!before) return undefined
    const patch: UpdateHarnessInstanceData = {}
    if (data.label !== undefined) {
      const label = data.label.trim()
      if (!label) throw new Error('Name this account.')
      patch.label = label
    }
    if (data.home_path !== undefined) {
      const error = instanceHomeError(data.home_path, before.harness_type as HarnessType)
      if (error) throw new Error(error)
      patch.home_path = normalizeHomePath(data.home_path) ?? ''
    }
    const updated = this.db.updateHarnessInstance(id, patch)
    if (updated && patch.home_path !== undefined && patch.home_path !== before.home_path) {
      // A new folder means a new login: rebuild its adapters and re-check its history.
      this.forgetHarnessInstanceAdapters(id)
      this.recordInstanceSharing(updated)
    }
    return updated ? this.toInstanceView(updated) : undefined
  }

  /**
   * Removes an instance. Its agents continue on the default instance of their
   * harness, and their sessions keep their ids. Its plan-limit snapshot is dropped too.
   */
  deleteHarnessInstance(id: string): boolean {
    const removed = this.db.deleteHarnessInstance(id)
    if (removed) {
      this.forgetHarnessInstanceAdapters(id)
      this.instanceSharing.delete(id)
      this.getUsageTracker()?.forgetInstance(id)
    }
    return removed
  }

  private toInstanceView(instance: { id: string; harness_type: string; label: string; home_path: string; created_at: string }): HarnessInstanceView {
    return {
      ...instance,
      harness_type: instance.harness_type as HarnessType,
      shares_history: this.instanceSharing.get(instance.id) ?? false
    }
  }

  getUsageLimits(): ProviderUsageLimits[] {
    return this.getUsageTracker()?.getLimits() ?? []
  }

  getUsageSummary(query: UsageSummaryQuery = {}): UsageSummary | null {
    // Opportunistic, non-blocking: prices with whatever table is already loaded (live fetch, disk cache, or the
    // bundled fallback) and kicks off a background refresh if the 24h TTL has lapsed — never awaited here.
    void this.getUsagePricingService().ensureFresh().catch(() => undefined)
    return this.getUsageTracker()?.getSummary(query) ?? null
  }

  /**
   * The "my multiplier" card data for one of the four fixed periods
   * (7/30/90/182 days) ending now: the parallelism summary (multiplier, peak,
   * peak-day lanes, per-day run hours) plus tasks shipped and the earliest
   * interval on record (phase 2's "counting from <date>" hint when coverage
   * is thin). `nowMs` is a parameter — not read from inside this method via
   * a default — purely so callers/tests can pin it; production call sites
   * simply omit it.
   */
  getUsageParallelismSummary(query: UsageParallelismQuery, nowMs: number = Date.now()): UsageParallelismResponse {
    const { periodStartMs, periodEndMs } = periodBoundsForDays(query.days, nowMs)
    const utcOffsetMinutes = query.utcOffsetMinutes ?? -new Date(nowMs).getTimezoneOffset()

    // Only the multiplier RATIO (totalRunMs/wallMs/multiplier below) is
    // live-only — a best-effort backfilled span (derived from
    // transcript_parts/token_usage_events, not actually observed by the
    // status-transition writer) must never count toward "how much agent
    // work got done per hour you watched". Everything else the card draws
    // — peak concurrency, the peak day, and the per-day activity calendar —
    // is a plain aggregate/count, not a ratio, and backfilled history is
    // legitimate, useful context for those (that's the whole reason
    // backfill exists). So this method sweeps the SAME underlying rows
    // twice: once unfiltered (`fullSummary`, feeds peak/peakDayLanes/perDay
    // and `hasData` — whether there's anything to draw AT ALL) and once
    // live-only (`liveSummary`, feeds totalRunMs/wallMs/multiplier only).
    const allRows = this.db.getAgentRunIntervalsOverlapping(periodStartMs, periodEndMs)
    const toRawInterval = (iv: AgentRunIntervalRecord) => ({
      sessionId: iv.sessionId,
      taskId: iv.taskId,
      agentId: iv.agentId,
      provider: iv.provider,
      harnessInstanceId: iv.harnessInstanceId,
      startedAtMs: iv.startedAtMs,
      endedAtMs: iv.endedAtMs
    })
    const rawIntervalsAll = allRows.map(toRawInterval)
    const rawIntervalsLive = allRows.filter((iv) => iv.endReason !== 'backfilled').map(toRawInterval)

    const rawFocusIntervals = this.db.getAppFocusIntervalsOverlapping(periodStartMs, periodEndMs).map((iv) => ({
      startedAtMs: iv.startedAtMs,
      endedAtMs: iv.endedAtMs
    }))

    const fullSummary = computeParallelismSummary(rawIntervalsAll, rawFocusIntervals, periodStartMs, periodEndMs, utcOffsetMinutes)
    const liveSummary = computeParallelismSummary(rawIntervalsLive, rawFocusIntervals, periodStartMs, periodEndMs, utcOffsetMinutes)

    const parallelism: ParallelismSummary = {
      periodStartMs,
      periodEndMs,
      // Whether there's anything to draw at all — true if ANY agent-run
      // interval (live or backfilled) overlaps the period, matching
      // `fullSummary`'s own notion of "no data" rather than the live-only
      // sweep's (which would incorrectly report "no data" for a user with
      // only pre-release backfilled history and no live time yet).
      hasData: fullSummary.hasData,
      totalRunMs: liveSummary.totalRunMs,
      // Full (live + backfilled) total — the "agent hours" stat tile's own number, distinct
      // from the live-only totalRunMs above that feeds the ratio/sentence.
      totalRunMsAll: fullSummary.totalRunMs,
      wallMs: liveSummary.wallMs,
      screenTimeMs: liveSummary.screenTimeMs,
      multiplier: liveSummary.multiplier,
      peak: fullSummary.peak,
      peakDayLanes: fullSummary.peakDayLanes,
      perDay: fullSummary.perDay
    }

    // The multiplier needs BOTH series — agent-run intervals and app-focus
    // intervals — so "counting from" is the LATER of their two earliest
    // starts (the earlier series' head is still "no data for the ratio"
    // until the later one begins too). The agent side only counts LIVE
    // rows — backfilled history doesn't move this date forward, since this
    // date is specifically about the ratio's own evidence window, not
    // about the calendar/peak context (which has no "counting from" notion
    // — backfilled days just show up in it like any other day).
    const earliestAgent = this.db.getEarliestLiveAgentRunIntervalStart()
    const earliestFocus = this.db.getEarliestAppFocusIntervalStart()
    const countingFromMs = earliestAgent !== null && earliestFocus !== null
      ? Math.max(earliestAgent, earliestFocus)
      : null

    return {
      periodDays: query.days,
      periodStartMs,
      periodEndMs,
      parallelism,
      tasksShipped: this.db.getTasksShippedCount(periodStartMs, periodEndMs),
      countingFromMs
    }
  }

  /** Re-fetches the public rate table. `force` ignores the 24h TTL but never the 60s floor. */
  async refreshUsageRates(options: { force?: boolean } = {}): Promise<{ refreshed: boolean; fetchedAt: number }> {
    const result = await this.getUsagePricingService().refresh(options)
    return { refreshed: result.refreshed, fetchedAt: this.getUsagePricingService().getFetchedAt() }
  }

  listUsageModelPrices(): CustomModelPrice[] {
    return listCustomModelPrices(this.db)
  }

  setUsageModelPrice(price: CustomModelPrice): CustomModelPrice[] {
    const prices = setCustomModelPrice(this.db, price)
    this.sendToRenderer(USAGE_MODEL_PRICES_UPDATED_CHANNEL, prices)
    return prices
  }

  resetUsageModelPrice(model: string): CustomModelPrice[] {
    const prices = resetCustomModelPrice(this.db, model)
    this.sendToRenderer(USAGE_MODEL_PRICES_UPDATED_CHANNEL, prices)
    return prices
  }

  /**
   * Re-reads subscription plan limits for every provider that has a
   * subscription-authenticated agent configured. Automatic refreshes are
   * throttled to once per 5 minutes per provider; `force` (manual refresh)
   * to once per 15 seconds.
   */
  async refreshUsageLimits(options: { force?: boolean } = {}): Promise<UsageLimitsRefreshResult> {
    const tracker = this.getUsageTracker()
    if (!tracker) return { limits: [], refreshed: [] }

    // One probe per harness instance: each login has its own plan limits.
    const targets: UsageLimitsProbeTarget[] = []
    const probed = new Set<string>()
    for (const agent of this.db.getAgents()) {
      const provider = agent.config?.coding_agent
      if (!isUsageProvider(provider) || agent.config?.auth_method === 'api_key') continue
      // resolveAgentInstance only knows Claude Code/Codex accounts; an ACP
      // agent's instance is which configured ACP agent it is, from its own config.
      const instanceId = provider === 'acp'
        ? agent.config?.acp_instance_id ?? defaultHarnessInstanceId(provider)
        : this.resolveAgentInstance(agent)?.id ?? defaultHarnessInstanceId(provider)
      if (probed.has(instanceId)) continue
      const adapter = this.getAdapter(agent.id)
      if (!adapter?.probeUsageLimits) continue
      probed.add(instanceId)
      targets.push({ instanceId, provider, probe: () => adapter.probeUsageLimits!() })
    }
    return tracker.refreshLimits(targets, options)
  }

  /**
   * Builds MCP servers config for adapters (Claude Code, etc.)
   * Converts from database format to adapter format
   */
  private async buildMcpServersForAdapter(agentId: string, opts?: { ensureTaskManagement?: boolean; taskScope?: { taskId: string; parentTaskId: string }; artifactTaskId?: string }): Promise<Record<string, McpServerConfig>> {
    const agent = this.db.getAgent(agentId)
    const mcpEntries = agent?.config?.mcp_servers || []
    const result: Record<string, McpServerConfig> = {}
    // Ensure the task API server is ready before building MCP configs
    // (startTaskApiServer is fire-and-forget during DB init, may not be done yet)
    await waitForTaskApiServer()

    // Yield after waitForTaskApiServer + db.getAgent (sync) so the event
    // loop can process rendering before we enter the MCP server loop.
    await new Promise<void>((r) => setImmediate(r))

    for (const entry of mcpEntries) {
      const serverId = typeof entry === 'string' ? entry : (entry as AgentMcpServerEntry).serverId
      const mcpServer = this.db.getMcpServer(serverId)
      if (!mcpServer) continue

      if (mcpServer.name === 'task-management') {
        // Served in process over HTTP, so no child process is spawned. The scope
        // travels in the URL, which keeps the config identical across resumes.
        const taskManagement = this.buildTaskManagementMcpConfig(opts)
        if (taskManagement) result[mcpServer.name] = taskManagement
      } else if (mcpServer.type === 'local') {
        result[mcpRuntimeName(mcpServer)] = {
          type: 'stdio',
          command: mcpServer.command,
          args: mcpServer.args,
          env: { ...mcpServer.environment }
        }
      } else if (mcpServer.type === 'remote') {
        // Inject OAuth Bearer token if the server has one
        let finalHeaders = { ...mcpServer.headers }
        if (this.oauthManager && mcpServer.oauth_metadata && 'resource_url' in mcpServer.oauth_metadata) {
          const token = await this.oauthManager.getValidMcpServerToken(mcpServer.id)
          if (token) {
            finalHeaders = { ...finalHeaders, Authorization: `Bearer ${token}` }
          }
        }

        // Inject enterprise JWT for Workflo MCP Dev Server — route through auth proxy
        let finalUrl = mcpServer.url
        if (
          this.enterpriseAuth &&
          isEnterpriseMcpDevServer({ source: mcpServer.source, url: mcpServer.url, headers: finalHeaders })
        ) {
          finalUrl = resolveEnterpriseMcpDevUrl(mcpServer.url, this.enterpriseAuth.getApiUrl())
          const proxyPort = getMcpAuthProxyPort()
          const proxyUrl = proxyPort ? registerMcpProxyTarget(finalUrl, mcpServer.name) : null
          if (proxyUrl) {
            finalUrl = proxyUrl
            // Don't send static Authorization — proxy injects fresh JWT per request
            delete finalHeaders['Authorization']
            console.log(`[AgentManager] MCP Dev Server routed through auth proxy: ${proxyUrl} -> ${resolveEnterpriseMcpDevUrl(mcpServer.url, this.enterpriseAuth.getApiUrl())}`)
          } else {
            // Fallback: static JWT (proxy not running)
            try {
              const jwt = await this.enterpriseAuth.getJwt()
              finalHeaders = { ...finalHeaders, Authorization: `Bearer ${jwt}` }
              console.log('[AgentManager] MCP Dev Server using static JWT (proxy not available)')
            } catch (err) {
              console.warn('[AgentManager] Failed to inject enterprise JWT for MCP Dev Server:', err)
            }
          }
        }

        result[mcpRuntimeName(mcpServer)] = {
          type: 'http',
          url: finalUrl,
          headers: finalHeaders
        }
      }
    }

    // Always include task-management for mastermind/triage sessions
    if (opts?.ensureTaskManagement && !result['task-management']) {
      const taskManagement = this.buildTaskManagementMcpConfig(opts)
      if (taskManagement) result['task-management'] = taskManagement
    }

    return result
  }

  /**
   * Config for the task-management MCP server.
   *
   * The server runs inside this process, on the Task API server, and it is
   * reached over HTTP. Nothing is spawned, so there is no command, no
   * TASK_API_URL to inject into a child environment, and no process to leak. The
   * scope is part of the URL, which means every call for the same session builds
   * the same config, including after a resume.
   */
  private buildTaskManagementMcpConfig(
    opts?: { taskScope?: { taskId: string; parentTaskId: string }; artifactTaskId?: string }
  ): McpServerConfig | null {
    const apiPort = getTaskApiPort()
    if (!apiPort) {
      console.warn('[AgentManager] buildTaskManagementMcpConfig - task API port is null; task-management tools unavailable')
      return null
    }
    return {
      type: 'http',
      url: buildTaskMcpUrl(apiPort, {
        taskId: opts?.taskScope?.taskId,
        parentTaskId: opts?.taskScope?.parentTaskId,
        artifactTaskId: opts?.artifactTaskId
      })
    }
  }

  /**
   * Task-awareness reminder appended to the outgoing follow-up *message*, not
   * the system prompt. Two reasons this lives in message content instead:
   *
   * 1. Caching: `systemPrompt` should stay byte-identical for the whole
   *    session (see buildSessionConfig) so it — and everything positioned
   *    after it in the request — stays cache-eligible. A task-varying suffix
   *    glued onto `system` busts that on every turn, for both adapters: on
   *    OpenCode the server re-sends `system` on every session.prompt() call
   *    already, so a mode-dependent suffix there was never free; on Claude
   *    Code, `config.systemPrompt` is only read when a fresh `query()` process
   *    spawns (first prompt, or after a restart) — an already-live session's
   *    `sendPrompt` just enqueues the message text and never looks at
   *    `config.systemPrompt` again, so a system-prompt-only escalation
   *    silently never reaches an in-flight session at all.
   * 2. Reliability: message content is what both adapters actually read on
   *    every single turn, live process or fresh spawn. Matches the existing
   *    convention below of putting the memory-file-read instruction in the
   *    user message rather than system ("user messages are more reliably
   *    followed than system prompt instructions").
   *
   * `full` — title + description + full artifact rules. Used only when the
   * session may have lost the initial user brief (e.g. after compaction, or
   * task-management MCP failed to attach so get_task can't recover it).
   *
   * `lean` — id + title + pointers. Enough to stay oriented without replaying
   * the brief; call get_task when the live description is needed.
   */
  private buildTaskContextReminder(
    task: Pick<TaskRecord, 'id' | 'title' | 'description'>,
    mode: 'full' | 'lean'
  ): string {
    if (mode === 'full') {
      return `\n\n[Task Context]\nTask: "${task.title}"\n${task.description || ''}${ARTIFACT_WORKSPACE_INSTRUCTIONS}`
    }
    return (
      `\n\n[Task Context]\nTask id: ${task.id}\nTitle: "${task.title}"\n` +
      `Full brief is in earlier conversation messages. If task-management tools are available, call get_task for the live description or status.` +
      ARTIFACT_WORKSPACE_REMINDER
    )
  }

  private async buildSessionConfig(
    agentId: string,
    taskId: string,
    workspaceDir?: string
  ): Promise<SessionConfig> {
    const agent = this.db.getAgent(agentId)
    if (!agent) {
      throw new Error(`Agent not found: ${agentId}`)
    }

    const isMastermind = taskId === 'mastermind-session'
    const task = this.db.getTask(taskId)
    const isTriageSession = this.isTriageSessionTask(taskId, task)
    const isSubtask = !!task?.parent_task_id
    const taskScope = isSubtask && task?.parent_task_id ? { taskId, parentTaskId: task.parent_task_id } : undefined
    const mcpServers = await this.buildMcpServersForAdapter(agentId, { ensureTaskManagement: isMastermind || isTriageSession || isSubtask || !!task, taskScope, artifactTaskId: task ? taskId : undefined })

    // systemPrompt is intentionally task-agnostic and identical every time this
    // is called for a given agent — it must stay byte-for-byte frozen for the
    // life of the session so it (and anything positioned after it) stays
    // cache-eligible. Turn-specific task-context reminders are appended to the
    // outgoing *message* instead — see buildTaskContextReminder and its call
    // site in doSendAdapterMessage.
    const baseSystemPrompt = agent.config?.system_prompt || ''
    // Runner sessions never get local secrets, the broker or local API keys.
    const onRunner = this.runsOnRunner(agentId, taskId)

    const config: SessionConfig = {
      agentId,
      taskId,
      workspaceDir: workspaceDir || this.db.getWorkspaceDir(taskId),
      model: agent.config?.model,
      reasoningEffort: agent.config?.reasoning_effort,
      speedMode: agent.config?.speed_mode,
      systemPrompt: baseSystemPrompt,
      mcpServers,
      authMethod: agent.config?.auth_method,
      harnessHome: this.resolveAgentInstance(agent)?.home,
      permissionMode: agent.config?.permission_mode,
      sandboxMode: agent.config?.sandbox_mode,
      apiKeys: onRunner ? undefined : agent.config?.api_keys,
      tillDone: this.shouldEnableTillDone(taskId, task),
      suggestNextPrompt: this.shouldSuggestNextPrompt(taskId, task, agentId)
    }

    // Attach secret broker info if agent session has an active secret token
    const session = this.findSessionByTask(agentId, taskId)
    if (!onRunner && session?.secretSessionToken) {
      const brokerPort = getSecretBrokerPort()
      if (brokerPort) {
        config.secretBrokerPort = brokerPort
        config.secretSessionToken = session.secretSessionToken
        config.secretShellPath = writeSecretShellWrapper()
      }
    }

    // Populate secret env vars and system prompt awareness
    const secretIds = onRunner ? undefined : secretIdsForAgent(agent)
    // secretIds checked for agent config
    if (secretIds && secretIds.length > 0) {
      const secretRecords = this.db.getSecretsByIds(secretIds)
      const secretsWithValues = this.db.getSecretsWithValues(secretIds)

      // Attach decrypted values for injection (hooks or direct env)
      if (secretsWithValues.length > 0) {
        config.secretEnvVars = {}
        for (const s of secretsWithValues) {
          config.secretEnvVars[s.env_var_name] = s.value
        }
      }

      // Append secret awareness to system prompt so the agent knows what's available
      if (secretRecords.length > 0) {
        config.systemPrompt = (config.systemPrompt || '') + this.buildSecretsSystemPrompt(secretRecords)
      }
    }

    return config
  }

  private shouldEnableTillDone(taskId: string, task?: TaskRecord | null): boolean {
    if (taskId === 'mastermind-session') return false
    if (taskId.startsWith('heartbeat-')) return false
    if (this.isTriageSessionTask(taskId, task)) return false
    if (task?.status === TaskStatus.AgentLearning) return false
    return true
  }

  private isTriageSessionTask(taskId: string, task?: TaskRecord | null): boolean {
    if (!task) return false
    if (taskId === 'mastermind-session') return false
    if (taskId.startsWith('heartbeat-')) return false
    return task.status === TaskStatus.Triaging ||
      (Object.prototype.hasOwnProperty.call(task, 'agent_id') && !task.agent_id)
  }

  /**
   * Returns the memory file name for an agent based on its type.
   * Claude Code agents use CLAUDE.md; all other agents use AGENTS.md.
   */
  /**
   * Syncs task attachments from the database storage directory into the workspace.
   * Returns an array of relative path references (e.g., "- attachments/file.pdf")
   * for use in prompts. Safe to call multiple times — already-copied files are
   * overwritten (cheap for small attachments, guarantees freshness).
   */
  private syncAttachmentsToWorkspace(taskId: string, workspaceDir: string): string[] {
    const task = this.db.getTask(taskId)
    const refs: string[] = []
    if (!task?.attachments?.length) return refs

    const attachDir = this.db.getAttachmentsDir(taskId)
    const destDir = join(workspaceDir, 'attachments')
    if (!existsSync(destDir)) mkdirSync(destDir, { recursive: true })

    for (const att of task.attachments) {
      const srcPath = join(attachDir, `${att.id}-${att.filename}`)
      if (!existsSync(srcPath)) continue
      const destPath = join(destDir, att.filename)
      try {
        copyFileSync(srcPath, destPath)
        refs.push(`- attachments/${att.filename}`)
      } catch {
        continue
      }
    }
    return refs
  }

  private getMemoryFileName(agentId: string): string {
    const agent = this.db.getAgent(agentId)
    const backendType = (agent?.config?.coding_agent as string) || CodingAgentType.OPENCODE
    return backendType === CodingAgentType.CLAUDE_CODE ? 'CLAUDE.md' : 'AGENTS.md'
  }

  private formatAttachmentSize(bytes: number): string {
    if (!Number.isFinite(bytes) || bytes <= 0) return 'unknown size'
    if (bytes < 1024) return `${bytes} B`
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  }

  private isTextAttachment(mimeType: string, filename: string): boolean {
    if (mimeType.startsWith('text/')) return true
    const lower = filename.toLowerCase()
    return (
      lower.endsWith('.md') ||
      lower.endsWith('.txt') ||
      lower.endsWith('.json') ||
      lower.endsWith('.yaml') ||
      lower.endsWith('.yml') ||
      lower.endsWith('.xml') ||
      lower.endsWith('.csv') ||
      lower.endsWith('.ts') ||
      lower.endsWith('.tsx') ||
      lower.endsWith('.js') ||
      lower.endsWith('.jsx') ||
      lower.endsWith('.py') ||
      lower.endsWith('.java') ||
      lower.endsWith('.go') ||
      lower.endsWith('.rb') ||
      lower.endsWith('.rs') ||
      lower.endsWith('.sql')
    )
  }

  private buildMessageWithAttachmentContext(
    session: AgentSession,
    message: string,
    attachments?: MessageAttachmentRef[]
  ): string {
    if (!attachments || attachments.length === 0) return message

    const capped = attachments.slice(0, 10)
    const omittedCount = attachments.length - capped.length
    const refs = capped.map(
      (att) => `- attachments/${att.filename} (${att.mime_type || 'application/octet-stream'}, ${this.formatAttachmentSize(att.size)})`
    )

    const previewBlocks: string[] = []
    const MAX_PREVIEWS = 3
    const MAX_PREVIEW_FILE_SIZE = 24 * 1024
    const MAX_PREVIEW_CHARS = 1200
    const workspaceDir = session.workspaceDir

    if (workspaceDir) {
      for (const att of capped) {
        if (previewBlocks.length >= MAX_PREVIEWS) break
        if (!this.isTextAttachment(att.mime_type || '', att.filename)) continue
        if (att.size > MAX_PREVIEW_FILE_SIZE) continue

        const absPath = join(workspaceDir, 'attachments', att.filename)
        if (!existsSync(absPath)) continue

        try {
          const text = readFileSync(absPath, 'utf-8')
          const truncated = text.slice(0, MAX_PREVIEW_CHARS)
          const suffix = text.length > MAX_PREVIEW_CHARS ? '\n...[truncated]' : ''
          previewBlocks.push(`### attachments/${att.filename}\n\`\`\`\n${truncated}${suffix}\n\`\`\``)
        } catch {
          continue
        }
      }
    }

    let attachmentContext = '\n\nMessage attachments (already available in your workspace):\n'
    attachmentContext += refs.join('\n')
    if (omittedCount > 0) {
      attachmentContext += `\n- ... and ${omittedCount} more attachment(s) omitted to keep context focused`
    }
    attachmentContext += '\n\nContext loading guidance:'
    attachmentContext += '\n- Start with only the listed files relevant to the user request.'
    attachmentContext += '\n- Do not load full file contents unless necessary.'
    attachmentContext += '\n- For large/binary files, inspect metadata or selective excerpts first.'

    if (previewBlocks.length > 0) {
      attachmentContext += '\n\nSmall text previews (use only if relevant):\n'
      attachmentContext += previewBlocks.join('\n\n')
    }

    return `${message}${attachmentContext}`
  }

  private buildDisplayMessage(message: string, attachments?: MessageAttachmentRef[]): string {
    if (!attachments || attachments.length === 0) return message
    const capped = attachments.slice(0, 10)
    const omittedCount = attachments.length - capped.length
    const refs = capped.map((att) => `- ${att.filename}`)
    const omitted = omittedCount > 0 ? `\n- ... and ${omittedCount} more` : ''
    return `${message}\n\nAttached to this message:\n${refs.join('\n')}${omitted}`
  }

  /**
   * Builds a system prompt snippet describing available secrets.
   * Tells the agent which env vars exist and how to use them in bash commands.
   */
  private buildSecretsSystemPrompt(secrets: SecretRecord[]): string {
    let prompt = '\n\n## Available Secrets\n\n'
    prompt += 'The following environment variables are automatically injected into every bash command you run. '
    prompt += 'Use them with `$VAR_NAME` in bash — do NOT hardcode, echo, or log their values.\n\n'
    for (const s of secrets) {
      prompt += `- \`$${s.env_var_name}\` — ${s.name}`
      if (s.description) prompt += `: ${s.description}`
      prompt += '\n'
    }
    return prompt
  }

  /**
   * Sets up a secret broker session for an agent, registering its secrets.
   * Returns the token, or undefined if no secrets are configured.
   */
  private setupSecretSession(agentId: string): string | undefined {
    const agent = this.db.getAgent(agentId)
    const secretIds = secretIdsForAgent(agent)
    if (!secretIds || secretIds.length === 0) return undefined

    const brokerPort = getSecretBrokerPort()
    if (!brokerPort) {
      console.warn('[AgentManager] Secret broker not running — secrets will not be injected')
      return undefined
    }

    const token = randomUUID()
    registerSecretSession(token, agentId, secretIds)
    console.log(`[AgentManager] Secret session registered for agent ${agentId} with ${secretIds.length} secret(s)`)
    return token
  }

  /** Find an active session by agentId and taskId */
  private findSessionByTask(agentId: string, taskId: string): AgentSession | undefined {
    for (const session of this.sessions.values()) {
      if (session.agentId === agentId && session.taskId === taskId) {
        return session
      }
    }
    return undefined
  }

  /**
   * Sanitizes a string for safe use as a YAML double-quoted scalar.
   * Escapes backslashes and double quotes so the value can be wrapped in
   * double quotes in the frontmatter template.  This avoids the class of
   * bugs where colons, brackets, or other YAML-special characters in skill
   * names/descriptions cause "mapping values are not allowed" parse errors
   * (e.g. a description containing "latest: true" or a name like "[Workflo] foo").
   */
  private static sanitizeYamlValue(value: string): string {
    return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').trim()
  }

  /**
   * Writes only selected SKILL.md files to the workspace directory.
   * Merges task and agent selections, removes duplicates, and never falls back
   * to all skills.
   * Also generates AGENTS.md and CLAUDE.md with skill directory.
   */
  private async writeSkillFiles(
    taskId: string,
    agentId: string,
    workspaceDir: string,
    injectedMcpServers?: Record<string, McpServerConfig>
  ): Promise<void> {
    try {
      const task = this.db.getTask(taskId)
      const agent = this.db.getAgent(agentId)
      const agentConfig = agent?.config
      const skillIds = [...new Set([
        ...(task?.skill_ids ?? []),
        ...(agentConfig?.skill_ids ?? []),
      ])]
      const skills = skillIds.length > 0 ? this.db.getSkillsByIds(skillIds) : []

      // Write individual SKILL.md files using async I/O so the event loop
      // can process IPC/rendering between writes (avoids startup UI freeze).
      // Claude Code agent: .claude/skills/<name>/SKILL.md
      // Other agents: .agents/skills/<name>/SKILL.md
      if (skills.length > 0) {
        const backendType = (agentConfig?.coding_agent as string) || CodingAgentType.OPENCODE
        const isClaudeCode = backendType === CodingAgentType.CLAUDE_CODE
        const skillsDir = isClaudeCode
          ? join(workspaceDir, '.claude', 'skills')
          : join(workspaceDir, '.agents', 'skills')
        for (const skill of skills) {
          const dir = join(skillsDir, skill.name)
          await mkdir(dir, { recursive: true })
          const safeName = AgentManager.sanitizeYamlValue(skill.name)
          const desc = skill.description || skill.name
          const safeDesc = AgentManager.sanitizeYamlValue(desc)
          const content = `---\nname: "${safeName}"\ndescription: "${safeDesc}"\n---\n\n${skill.content}`
          await writeFile(join(dir, 'SKILL.md'), content, 'utf-8')
        }
        console.log(`[AgentManager] Wrote ${skills.length} SKILL.md file(s) to ${skillsDir}`)
      }

      // Generate AGENTS.md and CLAUDE.md with skill directory
      await this.writeAgentsDocumentation(workspaceDir, skills, task?.repos || [], agentId, injectedMcpServers)
    } catch (error) {
      console.error('[AgentManager] Error writing skill files:', error)
    }
  }

  /**
   * Generates AGENTS.md and CLAUDE.md with skill directory and metadata.
   * Both files are written to the workspace root directory.
   */
  private async writeAgentsDocumentation(
    workspaceDir: string,
    skills: SkillRecord[],
    repos: string[],
    agentId?: string,
    injectedMcpServers?: Record<string, McpServerConfig>
  ): Promise<void> {
    try {
      // Sort skills by confidence (high to low)
      const sortedSkills = [...skills].sort((a, b) => b.confidence - a.confidence)

      // Generate AGENTS.md — write to workspace root (async to avoid blocking)
      const agentsMd = this.generateAgentsMd(sortedSkills, repos, workspaceDir, agentId, injectedMcpServers)
      await writeFile(join(workspaceDir, 'AGENTS.md'), agentsMd, 'utf-8')

      // Generate CLAUDE.md — write to workspace root
      const claudeMd = this.generateClaudeMd(sortedSkills, repos, workspaceDir, agentId, injectedMcpServers)
      await writeFile(join(workspaceDir, 'CLAUDE.md'), claudeMd, 'utf-8')

      console.log('[AgentManager] Generated AGENTS.md and CLAUDE.md in workspace root')
    } catch (error) {
      console.error('[AgentManager] Error writing agent documentation:', error)
    }
  }

  /**
   * Names of MCP servers that a session was given but that are not attached to
   * the backend. Only the OpenCode adapter can report this: the Claude Code
   * adapter passes the server map on every CLI spawn, so it cannot drift.
   */
  private static getAdapterMcpAttachFailures(adapter: CodingAgentAdapter, sessionId: string): string[] {
    const reporter = adapter as unknown as { getMcpAttachFailures?: (id: string) => string[] }
    if (typeof reporter.getMcpAttachFailures !== 'function') return []
    try {
      return reporter.getMcpAttachFailures(sessionId) ?? []
    } catch {
      return []
    }
  }

  /**
   * Resolves which MCP servers the session documentation must describe.
   *
   * The list has to come from the servers that are really injected into the
   * session (see buildMcpServersForAdapter), not from the agent configuration
   * alone. The agent configuration is wrong in both directions: task-management
   * is force-added for every real task, so a session that has it is not listed,
   * and a configured server whose DB row is gone is listed but never injected.
   * That is how AGENTS.md came to advertise 35 task-management tools to sessions
   * that had none of them.
   *
   * When the caller gives no injected names, fall back to the agent
   * configuration, which keeps standalone documentation generation working.
   */
  private resolveDocumentedMcpServers(
    agentId: string | undefined,
    injectedServers?: Record<string, McpServerConfig>
  ): DocumentedMcpServer[] {
    if (!agentId) return []
    const agent = this.db.getAgent(agentId)
    const entries = agent?.config?.mcp_servers || []

    const configured = new Map<string, DocumentedMcpServer>()
    for (const entry of entries) {
      const serverId = typeof entry === 'string' ? entry : (entry as AgentMcpServerEntry).serverId
      const enabledTools = typeof entry === 'string' ? undefined : (entry as AgentMcpServerEntry).enabledTools
      const server = this.db.getMcpServer(serverId)
      if (!server) continue
      configured.set(mcpRuntimeName(server), { server, enabledTools })
    }

    if (!injectedServers) return [...configured.values()]

    const documented: DocumentedMcpServer[] = []
    for (const [name, injected] of Object.entries(injectedServers)) {
      const fromConfig = configured.get(name)
      if (fromConfig) {
        documented.push({ ...fromConfig, injected })
        continue
      }
      // Force-added server (task-management): present in the session but absent
      // from the agent configuration, so it must be looked up by name.
      const server = this.db.getMcpServers().find(s => s.name === name)
      if (server) documented.push({ server, injected })
    }
    return documented
  }

  /**
   * How the session reaches a server, as one line of documentation.
   *
   * It reads the config the session really received, because the stored record
   * can disagree with it. task-management is the case that matters: the record
   * still describes a command, but sessions now reach it over HTTP in this
   * process, and no command runs at all.
   */
  private static describeMcpTransport(entry: DocumentedMcpServer): { type: string; detail: string } {
    const injected = entry.injected
    if (injected?.type === 'http' || injected?.type === 'sse') {
      return { type: 'Local (HTTP, in-process)', detail: `**Endpoint:** \`${injected.url}\`` }
    }
    if (injected?.type === 'stdio') {
      return { type: 'Local (stdio)', detail: `**Command:** \`${injected.command} ${(injected.args || []).join(' ')}\`` }
    }
    return entry.server.type === 'local'
      ? { type: 'Local (stdio)', detail: `**Command:** \`${entry.server.command} ${entry.server.args.join(' ')}\`` }
      : { type: 'Remote (HTTP)', detail: `**URL:** \`${entry.server.url}\`` }
  }

  /**
   * Generates AGENTS.md content with skill directory.
   */
  private generateAgentsMd(
    skills: SkillRecord[],
    repos: string[],
    workspaceDir: string,
    agentId?: string,
    injectedMcpServers?: Record<string, McpServerConfig>
  ): string {
    const now = new Date().toISOString()

    let md = `# Agent Session Configuration\n\n`
    md += `**Generated:** ${now}\n`
    md += `---\n\n`

    // Add MCP Servers section
    {
      const documentedServers = this.resolveDocumentedMcpServers(agentId, injectedMcpServers)
      if (documentedServers.length > 0) {
        md += `## Available MCP Servers & Tools\n\n`
        md += `This session has access to the following Model Context Protocol (MCP) servers and their tools:\n\n`
        md += `Schemas are already attached to the session. This file only names the tools.\n\n`

        if (hasWorkfloMcpDevServer(documentedServers)) {
          md += WORKFLO_WORKSPACE_DISCOVERY_GUIDANCE
        }

        for (const entry of documentedServers) {
          const { server: mcpServer, enabledTools } = entry
          const transport = AgentManager.describeMcpTransport(entry)
          const displayName = displayMcpServerName(mcpServer)
          md += `### ${displayName}${displayName === mcpServer.name ? '' : ` (runtime: ${mcpServer.name}; tool prefix: workflo)`}\n\n`
          md += `**Type:** ${transport.type}\n\n`
          md += `${transport.detail}\n\n`

          if (mcpServer.tools && mcpServer.tools.length > 0) {
            const toolsToShow = enabledTools
              ? mcpServer.tools.filter(t => enabledTools.includes(t.name))
              : mcpServer.tools

            md += `**Tools (${toolsToShow.length}):** ${toolsToShow.map((tool) => `\`${tool.name}\``).join(', ')}\n\n`
          }

          md += `---\n\n`
        }
      }
    }

    // Add secrets section — name and description only, never the value
    if (agentId) {
      const agent2 = this.db.getAgent(agentId)
      const secretIds = secretIdsForAgent(agent2)
      if (secretIds && secretIds.length > 0) {
        const secrets = this.db.getSecretsByIds(secretIds)
        if (secrets.length > 0) {
          md += `## Available Secrets\n\n`
          md += `These variables are injected into bash commands. Use \`$VAR_NAME\`. Do not hardcode, echo, log, or ask for the values. They are not available outside bash.\n\n`
          for (const secret of secrets) {
            md += `- **\`$${secret.env_var_name}\`** — ${secret.name}`
            if (secret.description) md += `: ${secret.description}`
            md += `\n`
          }
          md += `\n---\n\n`
        }
      }
    }

    // Add repository information
    if (repos.length > 0) {
      md += `## Repositories\n\n`
      md += `This task has ${repos.length} repository/repositories checked out in the workspace:\n\n`
      for (const repo of repos) {
        const repoName = repo.split('/').pop() || repo
        const repoPath = `${repoName}/`
        md += `- **${repo}** → \`${repoPath}\`\n`
      }
      md += `\n`
      md += `**Workspace Directory:** \`${workspaceDir}\`\n\n`
      md += `**Important:** All repository code is in subdirectories. For example, to access files in ${repos[0].split('/').pop()}, use \`${repos[0].split('/').pop()}/src/...\` as paths.\n\n`
      md += `---\n\n`
    }

    md += `## Available Skills\n\n`

    if (skills.length === 0) {
      md += `No skills configured for this session.\n\n`
    } else {
      md += `${skills.length} skill(s), highest confidence first. Open a skill file only when it applies.\n\n`

      for (const skill of skills) {
        md += `- **[${skill.name}](.agents/skills/${skill.name}/SKILL.md)** — ${skill.description}\n`
      }
      md += `\n`
    }

    return md
  }

  /**
   * Generates CLAUDE.md content with skill directory.
   */
  private generateClaudeMd(
    skills: SkillRecord[],
    repos: string[],
    workspaceDir: string,
    agentId?: string,
    injectedMcpServers?: Record<string, McpServerConfig>
  ): string {
    const now = new Date().toISOString()

    let md = `# Claude Code Configuration\n\n`
    md += `**Session Started:** ${now}\n`
    md += `---\n\n`

    // Add MCP Servers section
    {
      const documentedServers = this.resolveDocumentedMcpServers(agentId, injectedMcpServers)
      if (documentedServers.length > 0) {
        md += `## MCP Tools Available\n\n`
        md += `You have access to the following tools through Model Context Protocol (MCP) servers:\n\n`
        md += `Schemas are already attached to the session. This file only names the tools.\n\n`

        if (hasWorkfloMcpDevServer(documentedServers)) {
          md += WORKFLO_WORKSPACE_DISCOVERY_GUIDANCE
        }

        for (const { server: mcpServer, enabledTools } of documentedServers) {
          if (mcpServer.tools && mcpServer.tools.length > 0) {
            const toolsToShow = enabledTools
              ? mcpServer.tools.filter(t => enabledTools.includes(t.name))
              : mcpServer.tools

            const displayName = displayMcpServerName(mcpServer)
            md += `### ${displayName}${displayName === mcpServer.name ? '' : ` (runtime: ${mcpServer.name}; Pi prefix: workflo; Claude Code prefix: mcp___Workflo__Organisation_Workspace__)`} (${toolsToShow.length} tools)\n\n`
            md += `${toolsToShow.map((tool) => `\`${tool.name}\``).join(', ')}\n\n`
          }
        }

        md += `---\n\n`
      }
    }

    // Add secrets section — name and description only, never the value
    if (agentId) {
      const agentForSecrets = this.db.getAgent(agentId)
      const secretIds = secretIdsForAgent(agentForSecrets)
      if (secretIds && secretIds.length > 0) {
        const secrets = this.db.getSecretsByIds(secretIds)
        if (secrets.length > 0) {
          md += `## Available Secrets\n\n`
          md += `These variables are injected into bash commands. Use \`$VAR_NAME\`. Do not hardcode, echo, log, or ask for the values. They are not available outside bash.\n\n`
          for (const secret of secrets) {
            md += `- **\`$${secret.env_var_name}\`** — ${secret.name}`
            if (secret.description) md += `: ${secret.description}`
            md += `\n`
          }
          md += `\n---\n\n`
        }
      }
    }

    // Add repository information
    if (repos.length > 0) {
      md += `## Workspace Structure\n\n`
      md += `Your working directory is \`${workspaceDir}\`\n\n`
      md += `This task has ${repos.length} repository/repositories checked out:\n\n`
      for (const repo of repos) {
        const repoName = repo.split('/').pop() || repo
        md += `- **${repo}** is checked out in \`./${repoName}/\`\n`
      }
      md += `\n`
      md += `**IMPORTANT:** All repository code is in subdirectories, not in the root workspace directory. When reading or editing files, use paths like \`${repos[0].split('/').pop()}/src/...\`, not just \`src/...\`\n\n`
      md += `---\n\n`
    }

    md += `## Skills Reference\n\n`

    if (skills.length === 0) {
      md += `No skills are available for this session.\n\n`
    } else {
      md += `${skills.length} skill(s), highest confidence first. Open a skill file only when it applies.\n\n`

      for (const skill of skills) {
        md += `- **[${skill.name}](.claude/skills/${skill.name}/SKILL.md)** — ${skill.description}\n`
      }
      md += `\n`
    }

    return md
  }

  async stopServer(): Promise<void> {
    // Delegate to the OpenCode adapter if it exists
    const adapter = this.adapters.get(CodingAgentType.OPENCODE)
    if (adapter && 'stopServer' in adapter && typeof (adapter as { stopServer: () => Promise<void> }).stopServer === 'function') {
      console.log('[AgentManager] Delegating server stop to OpencodeAdapter')
      await (adapter as { stopServer: () => Promise<void> }).stopServer()
    }
  }

  /**
   * Starts a session using a coding agent adapter (Claude Code, etc.)
   */
  private async startAdapterSession(
    adapter: CodingAgentAdapter,
    agentId: string,
    taskId: string,
    workspaceDir?: string,
    skipInitialPrompt?: boolean,
    fresh?: FreshSessionIntent
  ): Promise<string> {
    // A task that runs on a runner is a Spaces task: sync it before the
    // local-help guard looks for a pending upload.
    const onRunner = this.runsOnRunner(agentId, taskId)
    if (onRunner && this.enterpriseRunnerRuntime) await this.enterpriseRunnerRuntime.ensureServerTask(taskId)
    this.assertLocalHelpAllowed(taskId)
    // Helper: yield event loop between bursts of synchronous DB / FS calls
    // so the renderer can process IPC and paint frames during session setup.
    const yieldEL = (): Promise<void> => new Promise((r) => setImmediate(r))

    const agent = this.db.getAgent(agentId)!

    // Always use a dedicated workspace directory
    if (!workspaceDir) {
      workspaceDir = this.db.getWorkspaceDir(taskId)
    }

    // Check if this is a triage session or subtask
    const task = this.db.getTask(taskId)
    const isTriageSession = this.isTriageSessionTask(taskId, task)
    const isSubtask = !!task?.parent_task_id
    const taskScope = isSubtask && task?.parent_task_id ? { taskId, parentTaskId: task.parent_task_id } : undefined
    await yieldEL()

    // Build MCP servers config for adapter
    // Real task sessions always get task-management access so they can triage,
    // orchestrate subtasks, and inspect live task state without depending on
    // per-agent MCP configuration.
    const isMastermind = taskId === 'mastermind-session'
    const ensureTaskManagement = isMastermind || isTriageSession || isSubtask || !!task
    const mcpServers = await this.buildMcpServersForAdapter(agentId, { ensureTaskManagement, taskScope, artifactTaskId: task ? taskId : undefined })

    // Write SKILL.md files and the session documentation (async to avoid
    // blocking the event loop). This runs AFTER the MCP map is built so the
    // documentation describes the servers this session really gets, instead of
    // the agent configuration, which both over- and under-reports them.
    await this.writeSkillFiles(taskId, agentId, workspaceDir, mcpServers)
    await yieldEL()

    // Build session config
    const sessionConfig: SessionConfig = {
      agentId,
      taskId,
      workspaceDir,
      model: agent.config?.model,
      reasoningEffort: agent.config?.reasoning_effort,
      speedMode: agent.config?.speed_mode,
      systemPrompt: agent.config?.system_prompt,
      mcpServers,
      authMethod: agent.config?.auth_method,
      harnessHome: this.resolveAgentInstance(agent)?.home,
      permissionMode: agent.config?.permission_mode,
      sandboxMode: agent.config?.sandbox_mode,
      apiKeys: onRunner ? undefined : agent.config?.api_keys,
      tillDone: this.shouldEnableTillDone(taskId, task),
      suggestNextPrompt: this.shouldSuggestNextPrompt(taskId, task, agentId)
    }

    // Setup secret broker session if agent has secrets
    // Never for a runner: local secrets and the broker are 127.0.0.1-only.
    const secretToken = onRunner ? undefined : this.setupSecretSession(agentId)
    if (secretToken) {
      const brokerPort = getSecretBrokerPort()
      if (brokerPort) {
        sessionConfig.secretBrokerPort = brokerPort
        sessionConfig.secretSessionToken = secretToken
        sessionConfig.secretShellPath = writeSecretShellWrapper()
      }
    }

    // Populate secret env vars + system prompt awareness
    const secretIds = onRunner ? undefined : secretIdsForAgent(agent)
    if (secretIds && secretIds.length > 0) {
      const secretRecords = this.db.getSecretsByIds(secretIds)
      const secretsWithValues = this.db.getSecretsWithValues(secretIds)
      if (secretsWithValues.length > 0) {
        sessionConfig.secretEnvVars = {}
        for (const s of secretsWithValues) {
          sessionConfig.secretEnvVars[s.env_var_name] = s.value
        }
      }
      if (secretRecords.length > 0) {
        sessionConfig.systemPrompt = (sessionConfig.systemPrompt || '') + this.buildSecretsSystemPrompt(secretRecords)
      }
    }
    await yieldEL()

    // Refresh the AI gateway virtual key before building the provider config
    // so the adapter gets the latest key from the backend (handles key rotation,
    // admin plan changes, etc.). Best-effort — fall back to the cached key.
    // Note: we do NOT call adapter.notifyConfigChanged() here because that would
    // push config to the OpenCode server and abort all running sessions. The config
    // is already pushed once on first server connection (ensureServerRunning), and
    // the key rarely rotates mid-session. If it does, the retry mechanism handles
    // transient auth errors, and the next server reconnection picks up the new key.
    if (this.enterpriseAuth) {
      try {
        await this.enterpriseAuth.refreshAiGatewayVirtualKey()
      } catch (err) {
        console.warn('[AgentManager] AI gateway key refresh failed (will use cached key):', err)
      }
    }

    // Initialize adapter
    console.log(`[AgentManager] startAdapterSession: agent=${agent.name}, coding_agent=${agent.config?.coding_agent || 'opencode'}, model=${agent.config?.model}, adapter=${adapter.constructor.name}`)
    await this.runAdapterOperation(taskId, adapter, 'initialize', sessionConfig, () => adapter.initialize())

    // Check before the external create as well as at the saved-ID write.
    this.assertSessionReplacement(taskId, fresh)
    // Completed triage is history, never a resumable work session.
    const previousSessionId = this.db.getTask(taskId)?.session_id || this.findSessionByTaskId(taskId)?.sessionId
      || (fresh?.reason === 'triage_handoff' ? this.db.getSetting(`triage-session:${taskId}`) : null)
    const previousHandoff = parseContextHandoffMarker(this.db.getSetting(contextHandoffSettingKey(taskId)))
    if (previousSessionId && (!previousHandoff || previousHandoff.fromAgentId === agentId)) {
      this.db.setSetting(contextHandoffSettingKey(taskId), JSON.stringify({
        fromAgentId: null, recordedAt: Date.now(), announced: false
      }))
    }
    this.recordSessionDecision(taskId, fresh?.caller || 'start', previousSessionId || null, null, fresh?.reason || 'create_requested')
    // Create session via adapter
    const finish = async (adapterSessionId: string, late = false, stillOwned?: () => boolean): Promise<string> => {
      if (late && !stillOwned?.()) throw new SessionRecoveryError('Late session ownership changed')
      console.log(`[AgentManager] Session created: ${adapterSessionId}, workspaceDir=${workspaceDir}`)

      // OpenCode receives its MCP servers through runtime calls, so attachment can
      // still fail after the documentation was written. Rewrite the documentation
      // without the servers that are not attached: an agent that is told it has 35
      // task-management tools it cannot call behaves far worse than one that knows
      // it has none.
      const attachFailures = AgentManager.getAdapterMcpAttachFailures(adapter, adapterSessionId)
      if (attachFailures.length > 0) {
        console.error(
          `[AgentManager] MCP servers NOT attached for session ${adapterSessionId}: ${attachFailures.join(', ')} — ` +
          `rewriting session documentation without them`
        )
        const attached = Object.fromEntries(
          Object.entries(mcpServers).filter(([name]) => !attachFailures.includes(name))
        )
        await this.writeSkillFiles(taskId, agentId, workspaceDir, attached)
      }
      const taskContextMode: 'full' | 'lean' = attachFailures.includes('task-management') ? 'full' : 'lean'

      analytics()?.record('provider.session.started', {
        provider: getAgentProvider(agent),
        runtimeMode: sessionConfig.sandboxMode,
        hasResumeCursor: false,
        hasCwd: typeof workspaceDir === 'string' && workspaceDir.trim().length > 0,
        hasModel: typeof sessionConfig.model === 'string' && sessionConfig.model.trim().length > 0,
        isTriageSession,
        isSubtask,
        skipInitialPrompt: !!skipInitialPrompt
      })

      // Store session in sessions map
      this.schedulePowerSaveBlockerUpdate()
      const newSession: AgentSession = {
        id: adapterSessionId,
        agentId,
        taskId,
        workspaceDir,
        heartbeatFilePresentAtTurnStart: this.hasHeartbeatFile(taskId),
        heartbeatDisableVersionAtTurnStart: this.db.getSetting(`heartbeat-manual-disable:${taskId}`),
        status: late ? 'idle' : 'working',
        createdAt: new Date(),
        lastActivityAt: Date.now(),
        seenMessageIds: new Set(),
        seenPartIds: new Set(),
        partContentLengths: new Map(),
        assistantTextKeys: new Set(),
        adapter,
        isTriageSession,
        secretSessionToken: secretToken,
        taskContextMode
      }
      try {
        // Store session ID in database
        if (late && !stillOwned?.()) throw new SessionRecoveryError('Late session ownership changed')
        this.assertSessionReplacement(taskId, fresh)
        const currentAnchor = this.db.getTask(taskId)?.session_id
        if (currentAnchor && currentAnchor !== previousSessionId) throw new Error('Task session changed during creation; saved session preserved')
        if (previousSessionId && previousSessionId !== adapterSessionId) {
          this.recordSessionDecision(taskId, fresh!.caller, previousSessionId, adapterSessionId, fresh!.reason)
        } else {
          this.recordSessionDecision(taskId, fresh?.caller || 'start', null, adapterSessionId, 'created')
        }
        if (previousSessionId && previousSessionId !== adapterSessionId) {
          // Fail closed if the durable notice cannot be saved. Do not publish the new anchor.
          this.persistTranscriptEvent('agent:output', {
            sessionId: adapterSessionId, taskId, data: {
              id: `session-replaced-${adapterSessionId}`, role: 'system', partType: 'text',
              content: onRunner
                ? `Session replaced (${fresh!.reason}). Previous session: ${previousSessionId}. The runner session starts without local context.`
                : `Session replaced (${fresh!.reason}). Previous session: ${previousSessionId}. Prior context will be sent with the next prompt.`
            }
          })
        }
        this.db.setSetting(`session-harness:${adapterSessionId}`, this.sessionHarnessFor(agentId, taskId))
        this.updateTaskFromLocalAgent(taskId, { session_id: adapterSessionId })
        this.sessions.set(adapterSessionId, newSession)
        this.sendToRenderer('task:updated', { taskId, updates: { session_id: adapterSessionId } })
        // The explicit Reassign is acted on, whichever way the session started.
        this.db.deleteSetting(AgentManager.runnerFreshKey(taskId))
        if (onRunner) {
          // No handoff ever goes to a runner, so a pending marker would only make a
          // later resolve plan a replacement.
          this.db.deleteSetting(contextHandoffSettingKey(taskId))
        }
      } catch (error) {
        // A failed write or notice must not leave a candidate available for reuse.
        try { await adapter.destroySession(adapterSessionId, sessionConfig) } catch { /* best effort */ }
        this.recordSessionDecision(taskId, fresh?.caller || 'start', previousSessionId || null, this.db.getTask(taskId)?.session_id || null, 'replacement_failed', sessionErrorClass(error))
        throw error
      }
      console.log(`[SessionTracker] CREATED session=${adapterSessionId} task=${taskId} agent=${agentId} reason=new_session`)

      // Update task status (preserve Triaging status for triage sessions)
      if (!late && !isTriageSession) {
        this.updateTaskFromLocalAgent(taskId, { status: TaskStatus.AgentWorking })

        // Notify renderer about task status change
        this.sendToRenderer('task:updated', {
          taskId,
          updates: { status: TaskStatus.AgentWorking }
        })
      }
      await yieldEL()

      // Notify renderer
      this.sendToRenderer('agent:status', {
        sessionId: adapterSessionId,
        agentId,
        taskId,
        status: late ? 'idle' : 'working'
      })

      // Record enterprise sync event: agent run started
      if (!late && this.enterpriseStateSync && task && !isTriageSession && taskId !== 'mastermind-session' && !taskId.startsWith('heartbeat-')) {
        this.enterpriseStateSync.recordAgentRunStarted(task, agent.name)
      }

      // Start polling adapter for messages.
      // Pass initialPromptSent=true BEFORE starting the poller so the first
      // tick() won't forward the duplicate user message echoed by the adapter.
      if (!late) this.startAdapterPolling(adapterSessionId, adapter, sessionConfig, !skipInitialPrompt)

      if (!late && !skipInitialPrompt) newSession.initialPromptConfig = sessionConfig
      return adapterSessionId
    }
    const adapterSessionId = await this.runAdapterOperation(taskId, adapter, 'create', sessionConfig,
      () => adapter.createSession(sessionConfig), undefined,
      (value, stillOwned) => finish(value, true, stillOwned))
    return finish(adapterSessionId)
  }

  private dispatchInitialTaskPrompt(sessionId: string): void {
    const session = this.sessions.get(sessionId)
    const config = session?.initialPromptConfig
    if (!session || !config) return
    delete session.initialPromptConfig
    if (session.initialPromptResumed) {
      delete session.initialPromptResumed
      this.updateTaskFromLocalAgent(session.taskId, { status: TaskStatus.AgentWorking })
      this.sendToRenderer('task:updated', { taskId: session.taskId, updates: { status: TaskStatus.AgentWorking } })
      this.sendToRenderer('agent:status', { taskId: session.taskId, agentId: session.agentId, sessionId, status: 'working' })
      this.startAdapterPolling(sessionId, session.adapter!, config, true)
    }
    void this.sendInitialTaskPrompt(sessionId, session, config).catch(error => this.handleSessionError(sessionId, session, error))
  }

  private async sendInitialTaskPrompt(adapterSessionId: string, newSession: AgentSession, sessionConfig: SessionConfig): Promise<void> {
    const { taskId, agentId, workspaceDir, isTriageSession } = newSession
    newSession.taskPromptSent = true
    this.db.setSetting(`task-prompt-sent:${taskId}`, adapterSessionId)
    const adapter = newSession.adapter!
    const task = this.db.getTask(taskId)
    const onRunner = this.runsOnRunner(agentId, taskId)
    let promptText: string

    if (isTriageSession && task) {
      // Refresh plan limits (throttled) so list_agents reports current usage
      // when the triage agent compares agents. Never blocks the triage start.
      void this.refreshUsageLimits().catch((err) => {
        console.warn('[AgentManager] Plan-limit refresh before triage failed:', err)
      })
      // Use triage-specific prompt
      promptText = this.buildTriagePrompt(task)
    } else if (onRunner) {
      // The runner has no local MCP, skills files or attachments: send only the task.
      const runnerTask = task || this.db.getTask(taskId)
      promptText = runnerTask ? `Work on task: "${runnerTask.title}"\n\n${runnerTask.description || ''}` : `Work on task: ${taskId}`
    } else {
      // Reuse the task we already fetched above instead of hitting the DB again
      const currentTask = task || this.db.getTask(taskId)
      promptText = currentTask
        ? `Work on task: "${currentTask.title}"\n\n${currentTask.description || ''}${ARTIFACT_WORKSPACE_INSTRUCTIONS}`
        : `Work on task: ${taskId}`

      // Add subtask context: if this is a subtask, include parent and sibling info
      if (currentTask?.parent_task_id) {
        const parentTask = this.db.getTask(currentTask.parent_task_id)
        if (parentTask) {
          promptText += `\n\n## Parent Task Context\nThis is a subtask of: "${parentTask.title}" (id: ${parentTask.id})\nParent description: ${parentTask.description || '(none)'}\nParent status: ${parentTask.status}`
          if (parentTask.output_fields && parentTask.output_fields.length > 0) {
            promptText += '\nParent output fields:'
            for (const field of parentTask.output_fields) {
              const val = (field as unknown as { value?: string }).value ?? '(not set)'
              promptText += `\n  - ${field.name}: ${val}`
            }
          }

          // Include sibling subtasks for coordination
          const siblings = this.db.getSubtasks(currentTask.parent_task_id)
          const otherSubtasks = siblings.filter(s => s.id !== currentTask.id)
          if (otherSubtasks.length > 0) {
            promptText += '\n\n## Sibling Subtasks'
            for (const sibling of otherSubtasks) {
              const resolution = sibling.resolution ? ` | Resolution: ${sibling.resolution}` : ''
              const outputSummary = sibling.output_fields && sibling.output_fields.length > 0
                ? ` | Outputs: ${sibling.output_fields.length} field(s)`
                : ''
              promptText += `\n- "${sibling.title}" (id: ${sibling.id}, status: ${sibling.status}${resolution}${outputSummary})`
            }
            promptText += '\n\nCoordinate with sibling subtasks — avoid duplicating work and ensure compatibility.'
            promptText += '\nUse `get_task` with a sibling ID to read its full output fields and resolution.'
          }
        }
        promptText += '\n\nYou can call `list_subtasks` or `get_task` via the `task-management` MCP server at any time for live data on parent and sibling tasks.'
        promptText += '\nIMPORTANT: For all task operations (update_task, get_task, list_subtasks), use ONLY the `task-management` MCP server tools. Do NOT use integration tools like `pf-workflo-integrations` — those are for external system sync only.'
      }

      // If this task has subtasks, mention them
      if (currentTask) {
        const subtasks = this.db.getSubtasks(currentTask.id)
        if (subtasks.length > 0) {
          promptText += '\n\n## Subtasks'
          for (const sub of subtasks) {
            const subResolution = sub.resolution ? ` | Resolution: ${sub.resolution}` : ''
            promptText += `\n- "${sub.title}" (id: ${sub.id}, status: ${sub.status}, agent: ${sub.agent_id || 'unassigned'}${subResolution})`
          }
          promptText += '\n\nThis task has subtasks. Each subtask has its own agent. Focus on coordination and any work not covered by subtasks.'
          promptText += '\nUse `list_subtasks` or `get_task` via MCP tools to check live subtask status and outputs.'
        }

        promptText += '\n\nYou can use the `task-management` MCP server to orchestrate execution instead of doing everything yourself.'
        promptText += '\n- Use `create_subtask` to break work down.'
        promptText += '\n- Use `start_task` to triage+start an unassigned task, start an assigned task, or start a specific subtask by ID.'
        promptText += '\n- Use `wait_for_subtasks` to block until subtasks reach `ready_for_review` or `completed` before continuing coordination.'
      }

      // Append output field instructions
      if (currentTask?.output_fields && Array.isArray(currentTask.output_fields) && currentTask.output_fields.length > 0) {
        promptText += this.buildOutputFieldInstructions(currentTask.output_fields)
      }

      // Copy attachments and build references
      const attachmentRefs = workspaceDir ? this.syncAttachmentsToWorkspace(taskId, workspaceDir) : []
      if (attachmentRefs.length > 0) {
        promptText += `\n\nAttached files (relative to your working directory):\n${attachmentRefs.join('\n')}`
      }
    }

    if (!onRunner) {
      // Append heartbeat monitoring instructions
      promptText += `\n\n## Heartbeat Monitoring (Optional)

If a PR, deploy, or linked issue should be checked after this task, write \`heartbeat.md\` in the working directory as a checklist that includes the URLs. Skip it when the task is self-contained.`

      // Append memory file read instruction to user message
      // (user messages are more reliably followed than system prompt instructions)
      const memoryFileName = this.getMemoryFileName(agentId)
      promptText += `\n\nIMPORTANT: First, read the \`${memoryFileName}\` file in the working directory — it has workspace config, skills, and project context.`
    }

    // A reassigned task's earlier conversation is prepared here, before the
    // prompt is shown, so the transcript note sits ahead of the prompt.
    // A runner prompt never carries local transcripts (they can hold secrets or local URLs).
    const nativeFirstPrompt = newSession.nativeResumeAwaitingAck === true
    const handoff = nativeFirstPrompt || onRunner ? null : this.prepareContextHandoff(taskId, agentId)
    if (handoff?.announce) this.announceContextHandoff(adapterSessionId, taskId, handoff)

    // Show the full prompt in the UI so the user can see the complete
    // context sent to the agent (repos, skills, secrets, heartbeat, etc.)
    this.sendToRenderer('agent:output', {
      sessionId: adapterSessionId,
      taskId,
      type: 'message',
      data: {
        id: `user-initial-${Date.now()}`,
        role: 'user',
        content: promptText,
        partType: 'text'
      }
    })

    // initialPromptSent was pre-set in startAdapterPolling() to prevent
    // the race where the first tick() runs before we get here and forwards
    // the duplicate user message echoed by the adapter.

    // Remember the prompt so an automatic serverOverloaded retry (whether
    // reported later via polling, or thrown directly below) can nudge the
    // session with the exact same prompt instead of a generic 'continue'.
    newSession.lastPromptText = promptText

    // Send prompt via adapter. A reassigned task's earlier conversation goes
    // in front of the prompt; the UI keeps showing only the prompt itself.
    const parts: MessagePart[] = [
      { type: MessagePartType.TEXT, text: handoff ? handoff.block + CONTEXT_HANDOFF_SEPARATOR + promptText : promptText }
    ]
    if (nativeFirstPrompt) newSession.nativeResumeFirstPrompt = { message: promptText }
    try {
      await adapter.sendPrompt(adapterSessionId, parts, sessionConfig)
      this.sessionResumeFailures.delete(taskId)
      if (handoff) this.completeContextHandoff(taskId)
    } catch (sendError) {
      const sendErrorMessage = sendError instanceof Error ? sendError.message : String(sendError)
      if (nativeFirstPrompt && isSessionGoneMessage(sendErrorMessage)) {
        await this.fallBackToHandoff(adapterSessionId, newSession, promptText, undefined, sendError)
        return
      }
      // The provider can reject the very first turn outright (e.g. an HTTP
      // 503/"at capacity" response to the initial request) instead of
      // accepting it and reporting the failure later via polling. Route
      // that case through the same backoff-retry path as a polled
      // serverOverloaded error, rather than failing session creation.
      if (isOverloadError(sendErrorMessage) && this.scheduleOverloadRetry(adapterSessionId, taskId, agentId, sendErrorMessage)) {
        return
      }
      console.error(`[AgentManager] sendPrompt FAILED:`, sendError)
      throw sendError
    }
  }

  /**
   * Prunes dedup structures (seenMessageIds, seenPartIds, partContentLengths)
   * when they exceed MAX_DEDUP_ENTRIES.  Keeps only the most recent half of
   * entries to avoid immediate re-growth.  Sets preserve insertion order so
   * deleting from the front discards the oldest entries first.
   */
  private pruneDedup(
    seenMessageIds: Set<string>,
    seenPartIds: Set<string>,
    partContentLengths: Map<string, string>
  ): void {
    const max = AgentManager.MAX_DEDUP_ENTRIES
    const pruneToSize = Math.floor(max / 2)

    if (seenMessageIds.size > max) {
      let toDelete = seenMessageIds.size - pruneToSize
      for (const id of seenMessageIds) {
        if (toDelete-- <= 0) break
        seenMessageIds.delete(id)
      }
    }

    if (seenPartIds.size > max) {
      let toDelete = seenPartIds.size - pruneToSize
      for (const id of seenPartIds) {
        if (toDelete-- <= 0) break
        seenPartIds.delete(id)
      }
    }

    // Prune partContentLengths based on entry count AND total value size.
    // When the size limit is hit, prune 50% (was 10% which was too conservative —
    // with large tool outputs re-growth is fast and 10% barely frees memory).
    let totalChars = 0
    for (const val of partContentLengths.values()) {
      totalChars += val.length
    }

    if (partContentLengths.size > max || totalChars > AgentManager.MAX_VALUE_CHARS_PER_SESSION) {
      const toDelete = partContentLengths.size > max
        ? partContentLengths.size - pruneToSize
        : Math.ceil(partContentLengths.size * 0.5) // Delete 50% when size limit hit

      let deleted = 0
      for (const key of partContentLengths.keys()) {
        if (deleted >= toDelete) break
        partContentLengths.delete(key)
        deleted++
      }
    }
  }

  // ── Centralized Polling Coordinator ──────────────────────────────
  //
  // Instead of N independent setTimeout loops (one per session that can fire
  // simultaneously, stacking sync DB calls and starving the event loop),
  // a SINGLE timer sequentially polls all registered sessions.

  /**
   * Registers a session for centralized polling and starts the coordinator
   * if it isn't already running.
   */
  private startAdapterPolling(
    initialSessionId: string,
    adapter: CodingAgentAdapter,
    config: SessionConfig,
    initialPromptSent?: boolean,
    existingSession?: AgentSession
  ): void {
    const entry: PollingEntry = {
      sessionId: initialSessionId,
      sessionIdentity: existingSession || this.sessions.get(initialSessionId),
      adapter,
      config,
      seenMessageIds: existingSession?.seenMessageIds ?? new Set<string>(),
      seenPartIds: existingSession?.seenPartIds ?? new Set<string>(),
      partContentLengths: existingSession?.partContentLengths ?? new Map<string, string>(),
      assistantTextKeys: existingSession?.assistantTextKeys ?? new Set<string>(),
      createdAt: Date.now(),
      // Always start fresh: each call to startAdapterPolling corresponds to a
      // newly-sent (fire-and-forget) prompt.  The IDLE grace period must apply
      // to every new prompt — not only to brand-new sessions — because the
      // backend can briefly report IDLE after a follow-up prompt while it is
      // still ingesting the request.  Pre-setting this to true when resuming
      // with an existing session caused follow-up messages (especially on
      // opencode) to transition to idle before any response was produced.
      hasSeenWork: false,
      initialPromptSent: initialPromptSent || false
    }

    this.pollingEntries.set(initialSessionId, entry)
    console.log(`[AgentManager] Registered session ${initialSessionId} for polling (${this.pollingEntries.size} active)`)

    // Wire up event-driven nudge so the adapter can trigger an immediate
    // poll cycle when new stream data is buffered (instead of waiting for
    // the 2-second heartbeat).
    if (!adapter.onDataAvailable) {
      adapter.onDataAvailable = (dataSessionId: string) => {
        // A session whose polling was already stopped (it went idle) can still
        // produce data later — Claude Code backgrounds subagents, so the turn
        // ends first and the children report back afterwards. Re-register it,
        // otherwise nudgePollingCoordinator() is a no-op and the work is lost.
        this.wakeSessionOnAdapterData(dataSessionId)
        // Remember that data landed. If it landed after this cycle already
        // polled the session, the cycle must not unregister it — see the
        // IDLE branch of pollSingleSession().
        const dataEntry = this.pollingEntries.get(dataSessionId)
        if (dataEntry) dataEntry.dataArrivedSincePoll = true
        this.nudgePollingCoordinator()
      }
    }

    // Start the coordinator if not already running
    this.ensurePollingCoordinator()
  }

  /**
   * Re-registers a session for polling when its adapter buffers new data after
   * polling was already stopped.
   *
   * Claude Code runs Task-tool subagents in the background: the coordinator's
   * turn ends (and the session is unregistered from polling) while the children
   * keep working and report back minutes later.  Without this, that later output
   * is buffered in the adapter forever — `nudgePollingCoordinator()` bails out
   * when `pollingEntries` is empty, so `onDataAvailable` was a dead callback.
   *
   * Drain late output even if the adapter is idle. Only resume polling and
   * change task status when the adapter reports work or pending approval.
   */
  private wakeSessionOnAdapterData(sessionId: string): void {
    const targetId = this.sessions.has(sessionId) ? sessionId : this.sessionIdRedirects.get(sessionId)
    if (!targetId || this.pollingEntries.has(targetId)) return
    const owner = this.sessions.get(targetId)
    if (!owner?.adapter) return

    // The poller is removed before transitionToIdle finishes, so a session
    // can still say "working" here. Use the adapter's current status.
    const adapter = owner.adapter
    const active = this.wakingSessions.get(owner)
    if (active) {
      active.pending = true
      return
    }
    const wake = { pending: false }
    this.wakingSessions.set(owner, wake)
    void (async () => {
      try {
        const config: SessionConfig = {
          agentId: owner.agentId,
          taskId: owner.taskId,
          workspaceDir: owner.workspaceDir || this.db.getWorkspaceDir(owner.taskId)
        }
        const status = await adapter.getStatus(targetId, config)
        if (this.sessions.get(targetId) !== owner || this.pollingEntries.has(targetId)) return
        wake.pending = false
        if (status.type === SessionStatusType.IDLE) {
          // A final answer can arrive after the last poll and idle replay.
          // Drain the same cursor without starting another completion cycle.
          const parts = await adapter.pollMessages(
            targetId, owner.seenMessageIds, owner.seenPartIds, owner.partContentLengths, config
          )
          if (this.sessions.get(targetId) !== owner) return
          this.pruneDedup(owner.seenMessageIds, owner.seenPartIds, owner.partContentLengths)
          this.publishPolledParts(targetId, config, owner, parts)
          return
        }
        if (status.type !== SessionStatusType.BUSY && status.type !== SessionStatusType.WAITING_APPROVAL) {
          return
        }

        console.log(
          `[AgentManager] Session ${targetId} produced data after going idle and is ${status.type} again ` +
          `(background subagent work) — resuming polling`
        )

        // transitionToIdle may already have flipped the task to ready_for_review;
        // put it back to working so the UI reflects the still-running children.
        const task = this.db.getTask(owner.taskId)
        if (task && task.status === TaskStatus.ReadyForReview) {
          this.updateTaskFromLocalAgent(owner.taskId, { status: TaskStatus.AgentWorking })
          this.sendToRenderer('task:updated', {
            taskId: owner.taskId,
            updates: { status: TaskStatus.AgentWorking }
          })
        }

        this.resumeAdapterPollingAfterPrematureIdle(targetId, owner)
      } catch (err) {
        console.error(`[AgentManager] wakeSessionOnAdapterData failed for ${targetId}:`, err)
      } finally {
        this.wakingSessions.delete(owner)
        // A notification during pollMessages may refer to a later buffer.
        if (wake.pending && this.sessions.get(targetId) === owner) {
          this.wakeSessionOnAdapterData(targetId)
        }
      }
    })()
  }

  /**
   * Unregisters a session from the polling coordinator.
   */
  private stopAdapterPolling(sessionId: string): void {
    this.pollingEntries.delete(sessionId)
    console.log(`[AgentManager] Unregistered session ${sessionId} from polling (${this.pollingEntries.size} remaining)`)

    // Stop coordinator if no sessions left
    if (this.pollingEntries.size === 0) {
      if (this.pollingTimer) {
        clearTimeout(this.pollingTimer)
        this.pollingTimer = null
      }
      if (this.nudgeTimer) {
        clearTimeout(this.nudgeTimer)
        this.nudgeTimer = null
      }
      console.log('[AgentManager] Polling coordinator stopped (no active sessions)')
    }
  }

  private static readonly MAX_AUTO_CONTINUES = 3
  private static readonly AUTO_CONTINUE_DELAY_MS = 3_000
  private static readonly AUTO_CONTINUE_MESSAGE =
    'The previous turn was automatically aborted because it stopped responding (a tool call may have hung). Continue the task where you left off; if the last tool call hung, retry it differently or move on.'

  /** After a watchdog abort, automatically send a "continue" message (capped). */
  private scheduleAutoContinue(sessionId: string, session: AgentSession): void {
    const count = session.autoContinueCount ?? 0
    if (count >= AgentManager.MAX_AUTO_CONTINUES) {
      console.log(`[AgentManager] Auto-continue limit reached for ${sessionId}`)
      return
    }
    session.autoContinueCount = count + 1
    setTimeout(() => {
      if (this.findSessionByTaskId(session.taskId)?.session !== session || session.status === 'working') return
      session.autoContinueSending = true
      this.continueTask(session.taskId, AgentManager.AUTO_CONTINUE_MESSAGE, undefined, { automatic: true, caller: 'watchdog' })
        .catch((err) => console.error(`[AgentManager] Auto-continue failed for ${sessionId}:`, err))
        .finally(() => { session.autoContinueSending = false })
    }, AgentManager.AUTO_CONTINUE_DELAY_MS)
  }

  private sendAutoAbortMessageOnce(
    sessionId: string,
    session: AgentSession,
    taskId: string,
    idPrefix: string,
    content: string,
    suppressTranscript = false
  ): boolean {
    if (session.autoAbortNotified) return false
    session.autoAbortNotified = true
    if (suppressTranscript) return true
    this.sendToRenderer('agent:output', {
      sessionId,
      taskId,
      type: 'message',
      data: {
        id: `${idPrefix}-${Date.now()}`,
        role: 'system',
        content,
        partType: 'error'
      }
    })
    return true
  }

  /**
   * Ensures the single polling coordinator timer is running.
   */
  private ensurePollingCoordinator(): void {
    if (this.pollingTimer || this.pollingInProgress) return // Already running or executing

    const tick = async (): Promise<void> => {
      // Prevent overlapping tick() calls from nudge + heartbeat firing together
      if (this.pollingInProgress) return
      this.pollingInProgress = true

      // Clear the timer reference — this tick is now executing, not pending.
      // ensurePollingCoordinator checks this to know whether to start a new loop.
      this.pollingTimer = null

      try {
        // Snapshot current entries (entries may be removed during iteration)
        const entries = [...this.pollingEntries.values()]

        // Poll each session SEQUENTIALLY — never concurrently — to avoid
        // stacking sync DB calls that starve the event loop.
        for (const entry of entries) {
          // Check if entry was removed while we were iterating
          if (!this.pollingEntries.has(entry.sessionId)) continue

          await this.pollSingleSession(entry)

          // Yield the event loop between sessions so IPC, timers, and
          // rendering callbacks can run between polls.
          await new Promise<void>((r) => setImmediate(r))
        }
      } catch (error) {
        console.error('[AgentManager] Polling coordinator error:', error)
      } finally {
        this.pollingInProgress = false
      }

      // ALWAYS reschedule if there are active sessions (even after errors).
      if (this.pollingEntries.size > 0) {
        this.pollingTimer = setTimeout(tick, AgentManager.POLL_INTERVAL_MS)
      }

      // Re-raise any nudge that arrived while this cycle was running, so data
      // buffered mid-cycle is delivered in ~50ms rather than at the next
      // heartbeat — or, for a session polled before the data landed, at all.
      if (this.nudgeRequestedDuringTick) {
        this.nudgeRequestedDuringTick = false
        this.nudgePollingCoordinator()
      }
    }

    // Store reference so nudgePollingCoordinator can invoke it
    this.pollTickFn = tick

    // Start after a short initial delay
    this.pollingTimer = setTimeout(tick, 1000)
    console.log('[AgentManager] Polling coordinator started')
  }

  /**
   * Nudges the polling coordinator to run a poll cycle within NUDGE_DELAY_MS
   * instead of waiting for the next 2-second heartbeat.  Called by adapters
   * (via onDataAvailable) when new stream data is buffered.
   *
   * The short debounce (50ms) batches rapid-fire stream events so we don't
   * run a poll cycle for every single streaming chunk.
   */
  private nudgePollingCoordinator(): void {
    // Already have a nudge scheduled, no need to double-schedule
    if (this.nudgeTimer) return

    // A running tick only picks the data up if it has not polled this session
    // yet. Once it has, dropping the signal here leaves the data buffered with
    // nothing scheduled to collect it, so the request is re-raised instead.
    if (this.pollingInProgress) {
      this.nudgeRequestedDuringTick = true
      return
    }

    // No active sessions → nothing to nudge
    if (this.pollingEntries.size === 0) return

    this.nudgeTimer = setTimeout(() => {
      this.nudgeTimer = null

      // Guard: still have sessions and tick isn't already running
      if (this.pollingEntries.size === 0 || this.pollingInProgress) return

      // Cancel the pending heartbeat timer — the nudge replaces it.
      // tick() will reschedule the heartbeat after it finishes.
      if (this.pollingTimer) {
        clearTimeout(this.pollingTimer)
        this.pollingTimer = null
      }

      // Run a poll cycle immediately (catch to avoid unhandled rejection on OOM)
      if (this.pollTickFn) {
        this.pollTickFn().catch((err) => {
          console.error('[AgentManager] Nudge tick error:', err)
        })
      }
    }, AgentManager.NUDGE_DELAY_MS)
  }

  private publishPolledParts(
    sessionId: string,
    config: SessionConfig,
    entry: Pick<PollingEntry, 'seenPartIds' | 'assistantTextKeys'>,
    newParts: MessagePart[],
    adapter?: CodingAgentAdapter
  ) {
    // Collect all parts into a batch instead of sending individually.
    // This avoids flooding the renderer with N separate IPC messages
    // that each trigger a Zustand state update + React re-render.
    const batchMessages: Array<{ id: string; role: string; content: string; partType?: string; tool?: unknown; update?: boolean; taskProgress?: unknown; receivedAt?: number }> = []
    for (const part of newParts) {
      // Skip ALL user/human messages from polling — we already show them in the UI
      // via sendToRenderer in startAdapterSession (initial) and doSendAdapterMessage (follow-ups).
      // The adapter echoes them back with different IDs so seenPartIds won't catch duplicates.
      if (part.role === 'user' || (part.role as string) === 'human') {
        continue
      }
      const role = part.role || 'assistant'
      const content = part.content || part.text || ''
      const partType = part.type
      const assistantKey = this.assistantTextKey(
        role,
        partType,
        content,
        part.tool,
        part.taskProgress
      )
      if (assistantKey) {
        entry.assistantTextKeys ??= new Set<string>()
        entry.assistantTextKeys.add(assistantKey)
      }
      batchMessages.push({
        id: part.id || `part-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        role,
        content,
        partType,
        tool: part.tool,
        update: part.update,
        taskProgress: part.taskProgress,
        receivedAt: part.receivedAt
      })
    }

    // Check for pending approval (ACP + OpenCode adapters) — include in same batch
    if (adapter && 'getPendingApproval' in adapter && typeof adapter.getPendingApproval === 'function') {
      const approval = (adapter as unknown as AcpAgentAdapter).getPendingApproval(sessionId)
      if (approval && !entry.seenPartIds.has(`approval-${approval.toolCallId}`)) {
        entry.seenPartIds.add(`approval-${approval.toolCallId}`)

        batchMessages.push({
          id: `question-${approval.toolCallId}`,
          role: 'assistant',
          content: approval.question,
          partType: 'question',
          tool: {
            name: 'permission',
            status: 'running',
            requestId: approval.requestId,
            questions: [{
              header: 'Permission Required',
              question: approval.question,
              options: approval.options.map((opt: { name: string }) => ({
                label: opt.name
              }))
            }]
          }
        })
      }
    }

    // Capture last assistant text (used by HeartbeatScheduler to read results)
    // Concatenate all text parts from this batch to avoid missing tokens
    // that appear in earlier parts
    const currentSession = this.sessions.get(sessionId)
    if (currentSession) {
      const assistantTexts: string[] = []
      for (const msg of batchMessages) {
        if (msg.role === 'assistant' && msg.partType === 'text' && msg.content) {
          assistantTexts.push(msg.content)
        }
        // Capture todo list from todowrite tool calls — used to nudge the
        // agent when it goes idle with incomplete items.  Works for all
        // coding agents (Claude Code, OpenCode, etc.) without adapter-specific hooks.
        const toolObj = msg.tool as { todos?: unknown } | undefined
        if (toolObj?.todos && Array.isArray(toolObj.todos)) {
          currentSession.todos = (toolObj.todos as Array<Record<string, unknown>>)
            .filter(Boolean)
            .map((t) => ({
              content: String(t.content || t.text || t.title || ''),
              status: String(t.status || 'pending')
            }))
        }
      }
      if (assistantTexts.length > 0) {
        // Replace (not append) and cap at 50 KB to prevent unbounded string growth
        const joined = assistantTexts.join('\n')
        currentSession.lastAssistantText = joined.length > 50_000
          ? joined.slice(-50_000)
          : joined
      }
    }

    // Send all parts in a single IPC call
    if (batchMessages.length > 0) {
      this.sendToRenderer('agent:output-batch', {
        sessionId,
        taskId: config.taskId,
        messages: batchMessages
      })
    }
    return batchMessages
  }

  /**
   * Polls a single session for new messages and status changes.
   * Extracted from the old per-session polling loop.
   */
  private async pollSingleSession(entry: PollingEntry): Promise<void> {
    const { adapter, config } = entry

    try {
      // Resolve current session ID (might have changed due to re-keying)
      let sessionId = entry.sessionId
      const sessionByOldId = this.sessions.get(sessionId)
      if (!sessionByOldId) {
        // Session might have been re-keyed, find it by taskId
        for (const [sid, sess] of this.sessions.entries()) {
          if (sess.taskId === config.taskId && (!entry.sessionIdentity || entry.sessionIdentity === sess)) {
            sessionId = sid
            // Re-key the polling entry
            this.pollingEntries.delete(entry.sessionId)
            entry.sessionId = sid
            this.pollingEntries.set(sid, entry)
            break
          }
        }
      }

      // Early exit if session was destroyed (e.g. by stopSession)
      const activeSession = this.sessions.get(sessionId)
      if (!activeSession) {
        console.log(`[AgentManager] Session ${sessionId} no longer exists, removing from polling`)
        this.stopAdapterPolling(entry.sessionId)
        return
      }

      // Cleared immediately before the poll, so anything the adapter buffers
      // from here on is known to be undelivered even if this poll returns it
      // (at worst that costs one extra cycle; it can never lose a message).
      entry.dataArrivedSincePoll = false

      // Poll for new messages
      const newParts = await adapter.pollMessages(
        sessionId,
        entry.seenMessageIds,
        entry.seenPartIds,
        entry.partContentLengths,
        config
      )

      // A stop/restart can finish while pollMessages is awaiting the adapter.
      // That old poll must never publish an ID or data for the replacement.
      if (this.sessions.get(sessionId) !== activeSession) {
        this.recordSessionDecision(config.taskId, 'poll', sessionId, this.db.getTask(config.taskId)?.session_id || null, 'ignored_stale_poll')
        if (this.pollingEntries.get(entry.sessionId) === entry) this.stopAdapterPolling(entry.sessionId)
        return
      }

      // Prune dedup structures to prevent unbounded memory growth (OOM)
      this.pruneDedup(entry.seenMessageIds, entry.seenPartIds, entry.partContentLengths)

      // Check if the real session ID has been provided by the adapter
      const realSessionId = newParts.find(p => p.realSessionId)?.realSessionId
      if (realSessionId && realSessionId !== sessionId) {
        const anchor = this.db.getTask(config.taskId)?.session_id
        if (anchor && anchor !== sessionId) {
          this.recordSessionDecision(config.taskId, 'poll', sessionId, anchor, 'ignored_stale_poll')
          this.stopAdapterPolling(sessionId)
          return
        }
        console.log(`[AgentManager] Session ID updated: ${sessionId} -> ${realSessionId}`)
        console.log(`[SessionTracker] REKEYED old=${sessionId} new=${realSessionId} task=${config.taskId} reason=adapter_provided_real_id`)

        this.recordSessionDecision(config.taskId, 'poll', sessionId, realSessionId, 'adapter_id_resolved')
        this.persistTranscriptEvent('agent:output', { taskId: config.taskId, data: {
          id: `session-id-resolved-${realSessionId}`, role: 'system', partType: 'text',
          content: `Session ID confirmed by the adapter: ${sessionId} → ${realSessionId}. The same conversation continues.`
        } })
        this.sendToRenderer('task:updated', { taskId: config.taskId, updates: { session_id: realSessionId } })
        const harness = this.db.getSetting(`session-harness:${sessionId}`)
        if (harness) this.db.setSetting(`session-harness:${realSessionId}`, harness)
        // Update database with real session ID
        this.updateTaskFromLocalAgent(config.taskId, { session_id: realSessionId })
        if (this.db.getSetting(`task-prompt-sent:${config.taskId}`) === sessionId) {
          this.db.setSetting(`task-prompt-sent:${config.taskId}`, realSessionId)
        }

        // Re-key the sessions map
        const session = this.sessions.get(sessionId)
        if (session) {
          this.sessions.delete(sessionId)
          this.sessions.set(realSessionId, session)
          // An open run interval (if any) was opened under the temp id — carry it over,
          // otherwise it would never close (nothing else ever queries the old id again).
          this.renameAgentRunIntervalSession(sessionId, realSessionId)
          this.promptSuggestions.renameSession(sessionId, realSessionId)

          // Record redirect so stale IDs from the renderer still resolve.
          // Cap the redirects map to prevent unbounded growth across many sessions.
          if (this.sessionIdRedirects.size >= AgentManager.MAX_SESSION_REDIRECTS) {
            // Evict oldest entries (Maps preserve insertion order)
            const toEvict = Math.ceil(AgentManager.MAX_SESSION_REDIRECTS * 0.5)
            let evicted = 0
            for (const oldKey of this.sessionIdRedirects.keys()) {
              if (evicted >= toEvict) break
              this.sessionIdRedirects.delete(oldKey)
              evicted++
            }
          }
          this.sessionIdRedirects.set(sessionId, realSessionId)

          // Re-key the polling entry
          this.pollingEntries.delete(sessionId)
          entry.sessionId = realSessionId
          this.pollingEntries.set(realSessionId, entry)

          sessionId = realSessionId
        }
      }

      // Update last activity timestamp when new parts arrive. This supports
      // the secondary grace period for models with brief idle gaps.
      if (newParts.length > 0) {
        entry.lastPartReceivedAt = Date.now()
        activeSession.lastActivityAt = Date.now()
        // Reset the polling-entry watchdog because new data means this polling
        // cycle is alive. Keep the session-level one-shot guard intact: late
        // output from an interrupted turn must not re-arm the same abort.
        entry.watchdogFired = false
      }

      // ── Garbled output detection ──
      // Some models hallucinate tool-call markup as plain text (e.g. outputting
      // `<｜DSML｜tool_calls>` character-by-character). This wastes tokens and
      // never resolves. Detect the pattern and abort early instead of waiting
      // for the full watchdog timeout (which can be 5+ minutes).
      if (newParts.length > 0) {
        const GARBLED_PATTERNS = ['<｜DSML｜', '<│DSML│', 'DSML｜tool_calls', 'DSML｜invoke']
        let hasGarbled = false
        for (const part of newParts) {
          const text = part.content || part.text || ''
          if (text.length > 50 && GARBLED_PATTERNS.some(p => text.includes(p))) {
            hasGarbled = true
            break
          }
        }
        if (hasGarbled) {
          entry.garbledOutputCount = (entry.garbledOutputCount || 0) + 1
          // Abort after 2 consecutive detections to avoid false positives
          if (entry.garbledOutputCount >= 2 && !entry.watchdogFired) {
            entry.watchdogFired = true
            console.warn(
              `[AgentManager] Session ${sessionId}: garbled model output detected (${entry.garbledOutputCount} cycles). Aborting to prevent token waste.`
            )
            this.sendAutoAbortMessageOnce(
              sessionId,
              activeSession,
              config.taskId,
              'garbled-abort',
              'Session aborted: model is producing garbled output (hallucinated tool-call markup). You can send a new message to continue.'
            )
            try {
              await adapter.abortPrompt(sessionId, config)
            } catch (abortErr) {
              console.error(`[AgentManager] Failed to abort garbled session ${sessionId}:`, abortErr)
            }
            return
          }
        } else {
          // Reset counter when output looks normal
          entry.garbledOutputCount = 0
        }
      }

      // hasSeenWork is set exclusively in the BUSY / WAITING_APPROVAL status
      // handler below — not here.  Message content is unreliable (user echoes,
      // stale fingerprint updates from previous turns can produce non-user parts
      // before the backend has started processing the new prompt).

      const batchMessages = this.publishPolledParts(sessionId, config, entry, newParts, adapter)

      // Check status
      const status = await adapter.getStatus(sessionId, config)
      const session = this.sessions.get(sessionId)

      // First prompt of a natively resumed session: the backend's answer decides
      // whether the task keeps its session or continues by handoff.
      if (session?.nativeResumeAwaitingAck) {
        const settled = await this.settleNativeResume(sessionId, session, status, batchMessages)
        if (settled === 'fell-back') return
      }

      // Check for errors first (higher priority than idle)
      if (status.type === SessionStatusType.ERROR) {
        if (status.message?.includes('INCOMPATIBLE_SESSION_ID')) {
          console.warn('[AgentManager] Incompatible session detected during polling:', sessionId)
          // Keep the resume anchor, including when polling reports incompatibility.
          this.sendToRenderer('agent:incompatible-session', {
            taskId: config.taskId,
            agentId: config.agentId,
            error: status.message.replace('INCOMPATIBLE_SESSION_ID: ', '')
          })
          this.stopAdapterPolling(sessionId)
          return
        }

        if (status.message?.includes('Client not found')) {
          console.log(`[AgentManager] Client not found for session ${sessionId}, stopping polling`)
          this.stopAdapterPolling(sessionId)
          return
        }

        // Provider-level capacity error (Codex serverOverloaded and similar
        // "at capacity" responses). Instead of leaving the session idle until
        // a human retries it, schedule an automatic retry with exponential
        // backoff (base cadence 5 minutes) that nudges the session with the
        // same prompt. Capped at MAX_OVERLOAD_RETRY_ATTEMPTS; the backoff
        // resets once the session is confirmed busy again (see the BUSY branch).
        if (session && isOverloadError(status.message)) {
          if (this.scheduleOverloadRetry(sessionId, config.taskId, config.agentId, status.message, batchMessages)) {
            return
          }
          console.log(`[AgentManager] serverOverloaded retry cap (${MAX_OVERLOAD_RETRY_ATTEMPTS}) reached for ${sessionId}; surfacing as a terminal error`)
        }

        if (status.usageLimit) {
          this.recordUsageLimitStop(config.taskId, config.agentId, sessionId, status.usageLimit.resetAt, status.message)
        } else {
          // A continuation that failed for another reason shows as failed, not resumed.
          this.limitRecovery?.markFailedIfRecent(config.taskId, status.message)
          // Terminal model/provider error (not a usage limit, which keeps its
          // own status/recovery flow) — surface it on the task.
          this.markTaskModelError(config.taskId)
        }

        // Regular error (e.g., rate limit). If the same poll already delivered
        // the provider error as a transcript part, do not inject a second copy.
        if (!this.hasMatchingErrorMessage(batchMessages, status.message)) {
          this.sendToRenderer('agent:output', {
            sessionId,
            taskId: config.taskId,
            type: 'message',
            data: {
              id: `error-${Date.now()}`,
              role: 'system',
              content: status.message || 'An unexpected error occurred. Check logs for details.',
              partType: 'error'
            }
          })
        }

        if (session) {
          session.status = 'error'
          session.pollingStarted = false
          this.sendToRenderer('agent:status', {
            sessionId,
            agentId: config.agentId,
            taskId: config.taskId,
            status: 'error'
          })

          // Record enterprise sync event: agent run failed
          const task = this.db.getTask(config.taskId)
          if (this.enterpriseStateSync && task && !session.isTriageSession && session.taskId !== 'mastermind-session' && !session.taskId.startsWith('heartbeat-')) {
            const durationMinutes = (Date.now() - session.createdAt.getTime()) / (1000 * 60)
            const agent = this.db.getAgent(session.agentId)
            this.enterpriseStateSync.recordAgentRunCompleted(task, {
              agentName: agent?.name,
              durationMinutes: Math.round(durationMinutes * 10) / 10,
              success: false
            })
          }
        }
        this.stopAdapterPolling(sessionId)
        return
      } else if (status.type === SessionStatusType.WAITING_APPROVAL && session) {
        // Backend is actively processing — disable the IDLE grace period.
        const peWA = this.pollingEntries.get(sessionId)
        if (peWA && !peWA.hasSeenWork) {
          peWA.hasSeenWork = true
        }
        if (session.status !== 'waiting_approval') {
          session.status = 'waiting_approval'
          this.sendToRenderer('agent:status', {
            sessionId,
            agentId: config.agentId,
            taskId: config.taskId,
            status: 'waiting_approval'
          })
        }
        return
      } else if (status.type === SessionStatusType.BUSY && session) {
        // The provider accepted a turn again — the session has recovered
        // from any serverOverloaded error, so the next overload drops back
        // to the base backoff instead of continuing to escalate.
        if (this.overloadRetryTracker.getAttempts(sessionId) > 0) {
          console.log(`[AgentManager] Session ${sessionId} recovered from serverOverloaded; resetting retry backoff`)
          this.overloadRetryTracker.reset(sessionId)
        }

        // Backend is actively processing — disable the IDLE grace period.
        const peBusy = this.pollingEntries.get(sessionId)
        if (peBusy) {
          if (!peBusy.hasSeenWork) peBusy.hasSeenWork = true
          // Agent resumed work (possibly after a tillDone nudge) — reset the
          // nudge counter so the next idle cycle gets a fresh allowance.
          if (peBusy.tillDoneNudgeCount) peBusy.tillDoneNudgeCount = 0

          // Fetch currently running tools once — shared by the stuck-tool
          // detector and the stuck-session watchdog's delegation check below.
          let runningTools: Array<{ partId: string; toolName: string; startTime?: number; lastActivityTime?: number; lastActivityMonotonicTime?: number; input?: Record<string, unknown> }> = []
          if ('getRunningTools' in adapter && typeof adapter.getRunningTools === 'function') {
            try {
              // eslint-disable-next-line @typescript-eslint/no-explicit-any
              const getRunningToolsFn = (adapter as any).getRunningTools.bind(adapter)
              runningTools = await getRunningToolsFn(sessionId, config)
            } catch {
              // Non-fatal — watchdogs fall back to their other signals
            }
          }

          // ── Fast stuck-tool detector ──
          // Some tools (notably `read` on cross-workspace files) silently hang
          // without producing any output or asking for permission. The general
          // watchdog below waits 5 minutes, which is far too long for a single
          // tool. Here we check for tools that have produced no activity for
          // >90s. Total runtime alone is not a hang signal: commands such as
          // test and CI watchers can legitimately stream output for minutes.
          //
          // Delegation tools (subagent spawns, subtask waits) are exempt: they
          // run for minutes by design, and aborting them kills the child work.
          if (!peBusy.watchdogFired && runningTools.length > 0) {
            try {
              const now = Date.now()
              const monotonicNow = performance.now()
              for (const tool of runningTools) {
                if (!tool.startTime) continue
                if (AgentManager.isDelegationTool(tool.toolName)) continue
                const elapsed = now - tool.startTime
                const inactiveFor = tool.lastActivityMonotonicTime !== undefined
                  ? monotonicNow - tool.lastActivityMonotonicTime
                  : now - (tool.lastActivityTime ?? tool.startTime)
                const normalizedToolName = tool.toolName.toLowerCase().replace(/[^a-z]/g, '')
                const timeout = normalizedToolName === 'read' || normalizedToolName === 'readfile'
                  ? AgentManager.STUCK_TOOL_TIMEOUT_MS
                  : AgentManager.ACTIVE_TOOL_INACTIVITY_TIMEOUT_MS
                if (inactiveFor > timeout) {
                  // Build a descriptive reason
                  let reason = `Tool "${tool.toolName}" has been running for ${Math.round(elapsed / 1000)}s with no activity for ${Math.round(inactiveFor / 1000)}s`
                  const filePath = tool.input?.filePath as string | undefined
                  if (filePath && config.workspaceDir && !filePath.startsWith(config.workspaceDir)) {
                    reason = `Tool "${tool.toolName}" stuck trying to access file outside workspace: ${filePath}`
                  }

                  peBusy.watchdogFired = true
                  const shouldAbort = this.sendAutoAbortMessageOnce(
                    sessionId,
                    session,
                    config.taskId,
                    'stuck-tool',
                    `Session auto-aborted: ${reason}. You can send a new message to continue.`,
                    isCodexAppServerAdapter(adapter)
                  )
                  if (!shouldAbort) return
                  console.warn(`[AgentManager] Session ${sessionId}: ${reason}. Aborting.`)
                  try {
                    await adapter.abortPrompt(sessionId, config)
                  } catch (abortErr) {
                    console.error(`[AgentManager] Failed to abort stuck-tool session ${sessionId}:`, abortErr)
                  }
                  this.scheduleAutoContinue(sessionId, session)
                  return
                }
              }
            } catch {
              // Non-fatal — fall through to the general watchdog
            }
          }

          // ── Stuck session watchdog ──
          // If the session has been BUSY but hasn't received any new data for
          // STUCK_SESSION_TIMEOUT_MS, a tool call is likely hung inside the agent
          // process. Abort the prompt so the session can recover instead of
          // staying stuck indefinitely.
          //
          // Exception: if the last polled message is a `question` tool in running
          // state, the session is waiting for user input — not stuck. This can
          // happen when the OpenCode question.list() check fails silently and
          // getStatus() reports BUSY instead of WAITING_APPROVAL.
          const lastDataAt = peBusy.lastPartReceivedAt || peBusy.createdAt
          const silentDuration = Date.now() - lastDataAt
          if (silentDuration > AgentManager.STUCK_SESSION_TIMEOUT_MS && !peBusy.watchdogFired) {
            // Check if the session is actually waiting for user input.
            // This can happen when OpenCode's question.list() check fails silently
            // and getStatus() reports BUSY instead of WAITING_APPROVAL, even though
            // the agent is just waiting for the user to answer a question.
            //
            // We check three signals:
            // 1. Session was in waiting_approval from a previous poll cycle
            // 2. Current batch has a question/permission tool
            // 3. Adapter has pending permissions (SSE-based)
            let isWaitingForInput = false

            // Signal 1: session was previously in waiting_approval
            if (session.status === 'waiting_approval') {
              isWaitingForInput = true
            }

            // Signal 2: current batch has question/permission tool
            if (!isWaitingForInput) {
              for (const msg of batchMessages) {
                const tool = msg.tool as { name?: string; questions?: unknown[] } | undefined
                if (tool?.name === 'question' || tool?.name === 'permission') {
                  isWaitingForInput = true
                  break
                }
              }
            }

            // Signal 3: adapter has pending permissions from SSE events
            if (!isWaitingForInput && 'getPendingApproval' in adapter && typeof adapter.getPendingApproval === 'function') {
              const pending = (adapter as unknown as { getPendingApproval: (sid: string) => unknown }).getPendingApproval(sessionId)
              if (pending) isWaitingForInput = true
            }

            // ── Active delegation check ──
            // A coordinator that has handed work to subagents or is blocked on
            // subtask progress produces no output itself for long stretches —
            // that is delegation, not a hang. Child progress counts as parent
            // activity. Aborting here would cascade into the children (the
            // exact "subagents killed when the main agent went quiet" failure),
            // so the watchdog stands down while delegation is active. If the
            // delegation ends and the session is still silent, the abort fires
            // on a later tick as usual.
            //
            // Signal 4: a delegation tool (subagent spawn / subtask wait) is running
            let hasActiveDelegation = runningTools.some((tool) =>
              AgentManager.isDelegationTool(tool.toolName)
            )
            // Signal 5: the task has subtasks that are still being worked on
            if (!hasActiveDelegation) {
              hasActiveDelegation = this.hasActiveSubtaskWork(config.taskId)
            }

            if (isWaitingForInput) {
              console.log(
                `[AgentManager] Session ${sessionId} BUSY for ${Math.round(silentDuration / 1000)}s but has pending user input — not aborting`
              )
            } else if (hasActiveDelegation) {
              console.log(
                `[AgentManager] Session ${sessionId} BUSY for ${Math.round(silentDuration / 1000)}s but has active delegation (subagents/subtasks in progress) — not aborting`
              )
            } else if (runningTools.length > 0) {
              console.log(
                `[AgentManager] Session ${sessionId} BUSY for ${Math.round(silentDuration / 1000)}s but has an active tool — using the tool-specific inactivity deadline`
              )
            } else {
              // Mark the watchdog as fired BEFORE sending the message/abort.
              // This prevents the abort notification from spamming every poll
              // tick while the backend transitions from BUSY → IDLE.
              peBusy.watchdogFired = true
              // Notify the user that the session was auto-aborted
              const shouldAbort = this.sendAutoAbortMessageOnce(
                sessionId,
                session,
                config.taskId,
                'stuck-abort',
                `Session auto-aborted: no activity for ${Math.round(silentDuration / 1000)}s. A tool call may have hung. You can send a new message to continue.`,
                isCodexAppServerAdapter(adapter)
              )
              if (!shouldAbort) return
              console.warn(
                `[AgentManager] Session ${sessionId} stuck: BUSY for ${Math.round(silentDuration / 1000)}s with no new data. Aborting prompt.`
              )
              // Abort the prompt — this will cause executePromptWithRetry to exit,
              // and the next poll cycle will detect IDLE status.
              try {
                await adapter.abortPrompt(sessionId, config)
              } catch (abortErr) {
                console.error(`[AgentManager] Failed to abort stuck session ${sessionId}:`, abortErr)
              }
              this.scheduleAutoContinue(sessionId, session)
              return
            }
          }
        }
        if (session.status !== 'working') {
          session.status = 'working'
          this.sendToRenderer('agent:status', {
            sessionId,
            agentId: config.agentId,
            taskId: config.taskId,
            status: 'working'
          })
        }
      } else if (status.type === SessionStatusType.IDLE && session) {
        // Grace period: don't transition to IDLE within the first 15 seconds of
        // session creation. The prompt is sent asynchronously (fire-and-forget) and
        // the backend may not have started processing it yet. Without this grace
        // period, polling sees IDLE immediately, stops permanently, and the agent
        // appears stuck showing only the system prompt.
        const pollingEntry = this.pollingEntries.get(sessionId)
        const sessionAge = pollingEntry ? Date.now() - pollingEntry.createdAt : Infinity
        const IDLE_GRACE_PERIOD_MS = 15_000

        if (!pollingEntry?.hasSeenWork && sessionAge < IDLE_GRACE_PERIOD_MS) {
          return
        }

        // Secondary grace period: after receiving data, don't immediately declare
        // IDLE. Models like featherless kimi k2.5 may have brief idle gaps between
        // tool call rounds where the status API momentarily reports idle before the
        // next tool execution starts. Wait at least 5 seconds after the last
        // received data before allowing IDLE transition.
        const POST_DATA_GRACE_MS = 5_000
        if (pollingEntry?.lastPartReceivedAt) {
          const timeSinceLastData = Date.now() - pollingEntry.lastPartReceivedAt
          if (timeSinceLastData < POST_DATA_GRACE_MS) {
            return
          }
        }

        // ── TillDone nudge: if the agent created a todo list (via todowrite)
        // and went idle with incomplete items, prompt it to continue instead
        // of transitioning to idle. Works for ALL coding agents — todos are
        // captured from polled messages, not from adapter-specific state files.
        if (pollingEntry && session.todos && session.todos.length > 0) {
          const DONE_STATUSES = ['completed', 'cancelled', 'done', 'removed']
          const incomplete = session.todos.filter(t => !DONE_STATUSES.includes(t.status))
          const nudgeCount = pollingEntry.tillDoneNudgeCount || 0

          if (incomplete.length > 0 && nudgeCount < AgentManager.MAX_TILLDONE_NUDGES) {
            const completed = session.todos.length - incomplete.length
            const lines = [
              `TillDone: you went idle but your to-do list is NOT finished (${completed}/${session.todos.length} completed).`,
              '',
              'Remaining items:'
            ]
            for (const t of incomplete) {
              lines.push(`- [${t.status}] ${t.content}`)
            }
            lines.push('')
            lines.push('Continue working on the remaining items above. Update todowrite as you progress and only stop once every item is completed or explicitly removed.')
            const nudgeText = lines.join('\n')

            pollingEntry.tillDoneNudgeCount = nudgeCount + 1
            console.log(`[AgentManager] TillDone nudge #${nudgeCount + 1} for ${sessionId}: ${incomplete.length} incomplete todo(s)`)
            // Send nudge via the standard message path which resets status
            // to 'working' and keeps polling alive.
            this.doSendAdapterMessage(session, sessionId, nudgeText, undefined, { automatic: true }).catch((err) => {
              console.error(`[AgentManager] TillDone nudge failed for ${sessionId}:`, err)
            })
            return
          } else if (incomplete.length > 0) {
            console.log(`[AgentManager] TillDone nudge limit (${AgentManager.MAX_TILLDONE_NUDGES}) reached for ${sessionId}, transitioning to idle`)
          }
        }

        // The adapter buffered data after this cycle polled it, and the turn's
        // `result` came with that data — which is why the status now reads
        // IDLE. Unregistering here strands the buffered part: the nudge that
        // announced it was swallowed because a cycle was already running, and
        // stopAdapterPolling() cancels both the nudge and the heartbeat. The
        // part then sits in the adapter until the NEXT prompt polls it out,
        // which is how an agent's closing message ended up below the user's
        // following message. Give the next cycle a chance to drain it.
        if (pollingEntry?.dataArrivedSincePoll) {
          console.log(`[AgentManager] IDLE for ${sessionId} deferred: adapter buffered data after this poll`)
          return
        }

        console.log(`[AgentManager] Detected IDLE status for ${sessionId}, calling transitionToIdle`)
        // Sync dedup state from polling entry back to the session so that
        // if polling restarts (follow-up message), we preserve what was already seen.
        if (pollingEntry) {
          for (const id of pollingEntry.seenMessageIds) session.seenMessageIds.add(id)
          for (const id of pollingEntry.seenPartIds) session.seenPartIds.add(id)
          for (const [k, v] of pollingEntry.partContentLengths) session.partContentLengths.set(k, v)
          session.assistantTextKeys ??= new Set<string>()
          for (const key of pollingEntry.assistantTextKeys ?? []) session.assistantTextKeys.add(key)
          // Prune after merging to keep session-level structures bounded
          this.pruneDedup(session.seenMessageIds, session.seenPartIds, session.partContentLengths)
        }
        session.pollingStarted = false
        // Remove from polling FIRST so other sessions aren't starved while
        // transitionToIdle runs (it can be slow due to extractOutputValues).
        this.stopAdapterPolling(sessionId)
        // Fire-and-forget: transitionToIdle runs without blocking the coordinator.
        this.transitionToIdle(sessionId, session).catch((err) => {
          console.error(`[AgentManager] transitionToIdle error for ${sessionId}:`, err)
        })
        return
      }
    } catch (error: unknown) {
      console.error('[AgentManager] Adapter polling error:', error)
    }
  }

  /**
   * Resumes a session using a coding agent adapter (Claude Code, etc.)
   */
  private async resumeAdapterSession(
    adapter: CodingAgentAdapter,
    agentId: string,
    taskId: string,
    adapterSessionId: string
  ): Promise<string> {
    this.assertLocalHelpAllowed(taskId)
    // A rejected retry must not claim a new generation or invalidate late adoption.
    this.assertNoPendingAdapterResume(adapter, adapterSessionId)
    // Helper: yield event loop between bursts of sync DB/FS calls
    const yieldEL = (): Promise<void> => new Promise((r) => setImmediate(r))

    const agent = this.db.getAgent(agentId)!

    // A stale client can still request the ID after the task was detached.
    if (this.db.getSetting(`triage-session:${taskId}`) === adapterSessionId) return ''
    const resumePlan = this.planResume(taskId, agentId, adapterSessionId)
    if (resumePlan !== 'native-resume') {
      // The caller starts a new session, which receives the handoff. The old
      // session id stays until that session replaces it, so no context is lost.
      console.log(`[AgentManager] Session ${adapterSessionId} is not resumed (${resumePlan}); task ${taskId} continues by a new session.`)
      return ''
    }

    // Use the same workspace resolution as startSession: try git worktree first,
    // then fall back to the default workspace dir. This is critical because Claude
    // Code stores session files under ~/.claude/projects/<encoded-workspaceDir>/,
    // so resuming with a different workspaceDir produces a different path and the
    // session file won't be found.
    let workspaceDir = await this.setupWorktreeIfNeeded(taskId)
    if (!workspaceDir) {
      workspaceDir = this.db.getWorkspaceDir(taskId)
    }

    // Sync any attachments added since the session was started/last resumed
    if (workspaceDir) {
      this.syncAttachmentsToWorkspace(taskId, workspaceDir)
    }

    // Build MCP servers config
    const isMastermind = taskId === 'mastermind-session'
    const task = this.db.getTask(taskId)
    const isTriageSession = this.isTriageSessionTask(taskId, task)
    const isSubtask = !!task?.parent_task_id
    const taskScope = isSubtask && task?.parent_task_id ? { taskId, parentTaskId: task.parent_task_id } : undefined
    await yieldEL()

    const mcpServers = await this.buildMcpServersForAdapter(agentId, { ensureTaskManagement: isMastermind || isTriageSession || isSubtask || !!task, taskScope, artifactTaskId: task ? taskId : undefined })

    // Rewrite the memory file before the harness reads it. A resumed session
    // otherwise keeps the catalog written at start, and that file is reloaded
    // on every turn, outside compaction.
    await this.writeSkillFiles(taskId, agentId, workspaceDir, mcpServers)

    // systemPrompt stays task-agnostic here too — same reasoning as
    // buildSessionConfig. The next doSendAdapterMessage call appends the
    // task-context reminder to the outgoing message instead of system.
    const baseSystemPrompt = agent.config?.system_prompt || ''

    // Runner sessions never get local secrets, the broker or local API keys.
    const onRunner = this.runsOnRunner(agentId, taskId)

    // Build session config
    const sessionConfig: SessionConfig = {
      agentId,
      taskId,
      workspaceDir,
      model: agent.config?.model,
      reasoningEffort: agent.config?.reasoning_effort,
      speedMode: agent.config?.speed_mode,
      systemPrompt: baseSystemPrompt,
      mcpServers,
      authMethod: agent.config?.auth_method,
      harnessHome: this.resolveAgentInstance(agent)?.home,
      permissionMode: agent.config?.permission_mode,
      sandboxMode: agent.config?.sandbox_mode,
      apiKeys: onRunner ? undefined : agent.config?.api_keys,
      tillDone: this.shouldEnableTillDone(taskId, task),
      suggestNextPrompt: this.shouldSuggestNextPrompt(taskId, task, agentId)
    }

    // Setup secret broker session if agent has secrets
    const secretToken = onRunner ? undefined : this.setupSecretSession(agentId)
    if (secretToken) {
      const brokerPort = getSecretBrokerPort()
      if (brokerPort) {
        sessionConfig.secretBrokerPort = brokerPort
        sessionConfig.secretSessionToken = secretToken
        sessionConfig.secretShellPath = writeSecretShellWrapper()
      }
    }

    // Populate secret env vars + system prompt awareness
    const secretIds = onRunner ? undefined : secretIdsForAgent(agent)
    if (secretIds && secretIds.length > 0) {
      const secretRecords = this.db.getSecretsByIds(secretIds)
      const secretsWithValues = this.db.getSecretsWithValues(secretIds)
      if (secretsWithValues.length > 0) {
        sessionConfig.secretEnvVars = {}
        for (const s of secretsWithValues) {
          sessionConfig.secretEnvVars[s.env_var_name] = s.value
        }
      }
      if (secretRecords.length > 0) {
        sessionConfig.systemPrompt = (sessionConfig.systemPrompt || '') + this.buildSecretsSystemPrompt(secretRecords)
      }
    }
    await yieldEL()

    // Initialize adapter
    await this.runAdapterOperation(taskId, adapter, 'initialize', sessionConfig, () => adapter.initialize())

    // A failed resume never clears the saved ID. Only the task resolver may replace it.
    const finish = async (messages: SessionMessage[], stillOwned?: () => boolean): Promise<string> => {
      if (stillOwned && !stillOwned()) throw new SessionRecoveryError('Late session ownership changed')
      // A native resume under another instance keeps the handoff marker until the
      // first prompt is accepted (see completeNativeResume). If that prompt finds
      // no session, the handoff is sent instead. Here we only note the continuation.
      const pendingMarker = resumePlan === 'native-resume'
        ? parseContextHandoffMarker(this.db.getSetting(contextHandoffSettingKey(taskId)))
        : null
      if (pendingMarker && !pendingMarker.continuedNoteShown) {
        const from = pendingMarker.fromAgentId ? this.db.getAgent(pendingMarker.fromAgentId) : undefined
        const fromInstance = this.resolveAgentInstance(from)
        const toInstance = this.resolveAgentInstance(this.db.getAgent(agentId))
        if (fromInstance && toInstance && fromInstance.id !== toInstance.id) {
          this.announceContinuedOn(adapterSessionId, taskId, toInstance.label)
        }
        this.db.setSetting(contextHandoffSettingKey(taskId), JSON.stringify({ ...pendingMarker, continuedNoteShown: true }))
      }

      // Same attach-truthfulness rewrite as startAdapterSession: OpenCode may fail
      // to re-attach MCP on resume after the memory file was already written.
      const resumeAttachFailures = AgentManager.getAdapterMcpAttachFailures(adapter, adapterSessionId)
      if (resumeAttachFailures.length > 0) {
        console.error(
          `[AgentManager] MCP servers NOT attached on resume for session ${adapterSessionId}: ${resumeAttachFailures.join(', ')} — ` +
          `rewriting session documentation without them`
        )
        const attached = Object.fromEntries(
          Object.entries(mcpServers).filter(([name]) => !resumeAttachFailures.includes(name))
        )
        await this.writeSkillFiles(taskId, agentId, workspaceDir, attached)
      }
      // NOTE: `sessionConfig` was already consumed by `adapter.resumeSession(...)`
      // above and no adapter re-reads it afterward, so mutating its systemPrompt
      // here would be dead code. The mechanism that actually matters is
      // `resumeTaskContextMode`, persisted onto the stored AgentSession below —
      // `doSendAdapterMessage` reads `session.taskContextMode` and rebuilds a
      // fresh SessionConfig (via `buildSessionConfig`) with the full task
      // context for every follow-up until it's cleared.
      const resumeTaskContextMode: 'full' | 'lean' =
        resumeAttachFailures.includes('task-management') ? 'full' : 'lean'

      // Build the session's dedup state from the resumed history so adapter
      // polling won't re-emit historical parts as new streaming output. The
      // transcript itself is NOT pushed to clients here — clients render the
      // durable projection (snapshot + `transcript:changed` deltas); resume's
      // only transcript role is seeding the projection, which the one-time
      // backfill (getTranscriptSnapshot) handles independently.
      const resumedSeenMessageIds = new Set<string>()
      const resumedSeenPartIds = new Set<string>()
      const resumedPartContentLengths = new Map<string, string>()
      const resumedAssistantTextKeys = new Set<string>()
      for (const message of messages) {
        if (message.id) resumedSeenMessageIds.add(message.id)
        for (const part of message.parts) {
          const partId = part.id || `${message.role}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
          const content = part.content || part.text || ''
          resumedSeenPartIds.add(partId)
          if (content) {
            resumedPartContentLengths.set(partId, String(content.length))
          }
          // Seed the codex reconciled-text dedup key set (#427) so polling won't
          // re-emit finalized items whose ids differ from the streamed ids.
          const assistantKey = this.assistantTextKey(message.role, part.type, content, part.tool, part.taskProgress)
          if (assistantKey) {
            resumedAssistantTextKeys.add(assistantKey)
          }
          // NOTE: resume no longer replays history to the renderer — clients render
          // the durable projection (snapshot + `transcript:changed` deltas). We only
          // seed the in-memory dedup state here.
        }
      }

      if (stillOwned && !stillOwned()) throw new SessionRecoveryError('Late session ownership changed')
      const anchor = this.db.getTask(taskId)?.session_id
      if (anchor && anchor !== adapterSessionId) throw new Error('Task session changed during resume; saved session preserved')

      // Store session in sessions map — idle until user sends a message
      this.schedulePowerSaveBlockerUpdate()
      this.sessions.set(adapterSessionId, {
        id: adapterSessionId,
        agentId,
        taskId,
        workspaceDir,
        heartbeatFilePresentAtTurnStart: this.hasHeartbeatFile(taskId),
        heartbeatDisableVersionAtTurnStart: this.db.getSetting(`heartbeat-manual-disable:${taskId}`),
        status: 'idle',
        createdAt: new Date(),
        lastActivityAt: Date.now(),
        seenMessageIds: resumedSeenMessageIds,
        seenPartIds: resumedSeenPartIds,
        partContentLengths: resumedPartContentLengths,
        assistantTextKeys: resumedAssistantTextKeys,
        adapter,
        pollingStarted: false,
        isTriageSession,
        secretSessionToken: secretToken,
        taskContextMode: resumeTaskContextMode,
        nativeResumeAwaitingAck: true,
        taskPromptSent: this.db.getSetting(`task-prompt-sent:${taskId}`) === adapterSessionId
      })

      // Persist the resumed session binding and tell the renderer BEFORE any
      // follow-up prompt starts. Without this, a silent main-process resume
      // (e.g. an event-driven wake-up after the runtime was released) leaves the
      // renderer bound to a stale session id and the wake turn's output renders
      // late or not at all.
      this.db.setSetting(`session-harness:${adapterSessionId}`, this.sessionHarnessFor(agentId, taskId))
      this.updateTaskFromLocalAgent(taskId, { session_id: adapterSessionId })
      this.sendToRenderer('task:updated', { taskId, updates: { session_id: adapterSessionId } })

      // Notify renderer — session is resumed but idle (no work in progress)
      this.sendToRenderer('agent:status', {
        sessionId: adapterSessionId,
        agentId,
        taskId,
        status: 'idle'
      })
      // A runner kept working while the app was closed: show what it did since the saved rev.
      const drainBackfill = (adapter as unknown as { drainBackfill?: (id: string) => MessagePart[] }).drainBackfill
      if (onRunner && typeof drainBackfill === 'function') {
        const missed = drainBackfill.call(adapter, adapterSessionId)
        if (missed.length > 0) {
          const session = this.sessions.get(adapterSessionId)
          for (const part of missed) if (part.id) session?.seenPartIds.add(part.id)
          this.sendToRenderer('agent:output-batch', {
            sessionId: adapterSessionId,
            taskId,
            messages: missed.map((part) => ({
              id: part.id, role: part.role ?? 'assistant', content: part.content || part.text || '',
              partType: String(part.type), tool: part.tool, taskProgress: part.taskProgress, receivedAt: part.receivedAt
            }))
          })
        }
      }
      analytics()?.record('provider.session.recovered', {
        provider: getAgentProvider(agent),
        strategy: 'resume-thread',
        hasResumeCursor: true
      })

      this.sessionResumeFailures.delete(taskId)
      return adapterSessionId
    }
    const messages = await this.runAdapterOperation(taskId, adapter, 'resume', sessionConfig,
      () => adapter.resumeSession(adapterSessionId, sessionConfig), adapterSessionId,
      (value, stillOwned) => finish(value, stillOwned))
    return finish(messages)
  }

  /**
   * Creates an OpenCode session and returns the sessionId immediately.
   * Uses promptAsync to send the initial prompt without blocking.
   */
  private assertLocalHelpAllowed(taskId: string): void {
    if (this.db.getSetting(`workflo-upload:${taskId}`)) throw new Error(`Wait for the ${desktopBrandName()} task upload to finish.`)
    const task = serverTaskSnapshot(this.db, taskId)
    if (!task) return
    if (task.executionMode !== 'human') throw new Error(`Agent-assigned tasks run through ${desktopBrandName()}, not a local help session.`)
    if (task.isRecurring || ['completed', 'cancelled', 'expired'].includes(task.status)) {
      throw new Error(`This ${desktopBrandName()} task cannot start a help session.`)
    }
  }

  /** Local help can save its session and results, but cannot set canonical status. */
  private updateTaskFromLocalAgent(taskId: string, updates: Parameters<DatabaseManager['updateTask']>[1]): TaskRecord | undefined {
    const fields = { ...updates }
    if (serverTaskSnapshot(this.db, taskId) || (fields.status === TaskStatus.AgentWorking && this.db.getTask(taskId)?.status === TaskStatus.AgentLearning)) delete fields.status
    if (Object.keys(fields).length === 0) return this.db.getTask(taskId)
    return this.db.updateTask(taskId, fields)
  }

  /**
   * Surfaces a terminal model/provider error on the task — set when polling
   * observes a session error that is NOT a transient/retryable one the
   * adapter already recovers from (see `isOverloadError`/overload retry) and
   * NOT a usage-limit stop (that has its own dedicated recovery banner/flow —
   * see `recordUsageLimitStop` — and deliberately keeps whatever status it
   * already had). Users then see at a glance that the task stopped because
   * of the model, not because the work is done.
   *
   * The status clears back to `AgentWorking` automatically the next time the
   * user sends a message or restarts the agent (see the "Allow recovery from
   * non-fatal errors" / fresh-session paths in this file) — no extra code
   * needed there since those paths already set AgentWorking unconditionally.
   *
   * No-ops for:
   *  - pseudo-task sessions (`mastermind-session`, `heartbeat-*`): these have
   *    no DB row, so `getTask` returns undefined.
   *  - tasks already closed (completed/cancelled/expired) or already flagged.
   *  - server-managed tasks: `updateTaskFromLocalAgent` already drops a local
   *    status write for those (Workflo owns their status).
   *
   * Also wakes a live, idle parent coordinator immediately — mirroring the
   * ready_for_review/completed wake-up path — so a coordinator doesn't sit
   * waiting forever on a subtask that stopped for good without "completing".
   */
  private markTaskModelError(taskId: string): void {
    const task = this.db.getTask(taskId)
    if (!task || isTaskClosed(task.status) || task.status === TaskStatus.ModelError) return
    this.updateTaskFromLocalAgent(taskId, { status: TaskStatus.ModelError })
    this.sendToRenderer('task:updated', { taskId, updates: { status: TaskStatus.ModelError } })
    if (task.parent_task_id) {
      this.notifyParentOfSubtaskCompletion(task.parent_task_id, taskId).catch((err) => {
        console.error(`[AgentManager] Failed to wake parent ${task.parent_task_id} after subtask ${taskId} errored:`, err)
      })
    }
  }

  private taskSessionOperations = new Map<string, Promise<unknown>>()

  private static readonly TASK_SESSION_LOCK_WAIT_MS = 30_000

  private async withTaskSessionLock<T>(taskId: string, operation: () => Promise<T>): Promise<T> {
    this.taskSessionOperations ||= new Map()
    const previous = this.taskSessionOperations.get(taskId) || Promise.resolve()
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeoutError = new Error('Session operation wait timed out. The saved session is preserved. Retry after the current operation finishes.')
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        cancelled = true
        const saved = this.db.getTask(taskId)?.session_id || null
        this.recordSessionDecision(taskId, 'task_lock', saved, saved, 'lock_wait_timeout', 'lock')
        reject(timeoutError)
      }, AgentManager.TASK_SESSION_LOCK_WAIT_MS)
    })
    const next = previous.catch(() => undefined).then(() => {
      if (cancelled) throw timeoutError
      clearTimeout(timer)
      return operation()
    })
    this.taskSessionOperations.set(taskId, next)
    // A timed-out waiter must not run later or release an operation that is still active.
    void next.finally(() => {
      if (this.taskSessionOperations.get(taskId) === next) this.taskSessionOperations.delete(taskId)
    }).catch(() => undefined)
    try { return await Promise.race([next, timeout]) } finally { clearTimeout(timer) }
  }

  private static readonly ADAPTER_INITIALIZE_TIMEOUT_MS = 30_000
  private static readonly ADAPTER_SESSION_TIMEOUT_MS = 180_000
  private adapterOperationGenerations = new Map<string, number>()
  private pendingAdapterResumes = new WeakMap<CodingAgentAdapter, Set<string>>()

  private assertNoPendingAdapterResume(adapter: CodingAgentAdapter, sessionId: string): void {
    if (this.pendingAdapterResumes.get(adapter)?.has(sessionId)) {
      throw new SessionRecoveryError('A previous resume is still pending. The saved session is preserved. Retry when it finishes, or use Restart.')
    }
  }

  private async runAdapterOperation<T>(
    taskId: string, adapter: CodingAgentAdapter, kind: 'initialize' | 'create' | 'resume',
    config: SessionConfig, operation: () => Promise<T>, resumeId?: string,
    adoptLate?: (value: T, stillOwned: () => boolean) => Promise<unknown>
  ): Promise<T> {
    let pending = this.pendingAdapterResumes.get(adapter)
    if (!pending) { pending = new Set(); this.pendingAdapterResumes.set(adapter, pending) }
    if (resumeId) this.assertNoPendingAdapterResume(adapter, resumeId)
    if (resumeId) pending.add(resumeId)
    const taskAtStart = this.db.getTask(taskId)
    const originalAnchor = taskAtStart?.session_id || null
    const generation = (this.adapterOperationGenerations.get(taskId) || 0) + 1
    this.adapterOperationGenerations.set(taskId, generation)
    const stillOwned = (): boolean => {
      const current = this.db.getTask(taskId)
      return this.adapterOperationGenerations.get(taskId) === generation
        && !this.findSessionByTaskId(taskId)
        && (current?.session_id || null) === originalAnchor
        && (!taskAtStart || !!current)
        && current?.agent_id === taskAtStart?.agent_id
    }
    const progress = kind === 'resume' ? 'Still resuming the saved session…' : kind === 'create' ? 'Still creating the session…' : 'Preparing the agent…'
    const statusId = resumeId || originalAnchor || ''
    this.sendToRenderer('agent:status', { taskId, agentId: config.agentId, sessionId: statusId, status: 'idle', systemStatus: progress, pendingSend: true })
    let expired = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const error = new SessionRecoveryError(`Adapter ${kind} operation timed out. The saved session is preserved. Retry, or use Restart.`)
    const dispose = async (id?: string): Promise<void> => {
      if (id && !this.sessions.has(id)) {
        try { await adapter.destroySession(id, config) } catch { /* best effort */ }
      }
    }
    const result = Promise.resolve().then(operation).then(async value => {
      if (expired || this.adapterOperationGenerations.get(taskId) !== generation) {
        const lateId = kind === 'create' ? value as string : resumeId
        let adopted = false
        if (expired && adoptLate) {
          try {
            await this.withTaskSessionLock(taskId, async () => {
              if (!stillOwned()) return
              await adoptLate(value, stillOwned)
              adopted = true
              this.sessionResumeFailures.delete(taskId)
              this.recordSessionDecision(taskId, kind, lateId || null, lateId || null, 'late_adapter_result_adopted', 'transient')
              this.sendToRenderer('agent:output', { taskId, sessionId: lateId, type: 'message', data: {
                id: `late-session-adopted-${lateId}`, role: 'system', partType: 'text',
                content: 'The session became available after the timeout. Its ID is kept. Use Continue to send a message.'
              } })
            })
          } catch { /* Ownership or registration failed; keep the current anchor. */ }
        }
        if (!adopted) {
          await dispose(lateId)
          this.recordSessionDecision(taskId, kind, lateId || null, lateId || null, 'late_adapter_result_discarded', 'transient')
        }
        throw error // The original caller has already received the timeout.
      }
      return value
    }, async failure => {
      if (expired || this.adapterOperationGenerations.get(taskId) !== generation) {
        await dispose(resumeId)
        this.recordSessionDecision(taskId, kind, resumeId || null, resumeId || null, 'late_adapter_error_discarded', sessionErrorClass(failure))
      }
      throw failure
    }).finally(() => { if (resumeId) pending.delete(resumeId) })
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        expired = true
        const saved = this.db.getTask(taskId)?.session_id || null
        this.recordSessionDecision(taskId, kind, saved, saved, 'adapter_operation_timeout', 'transient')
        reject(error)
      }, kind === 'initialize' ? AgentManager.ADAPTER_INITIALIZE_TIMEOUT_MS : AgentManager.ADAPTER_SESSION_TIMEOUT_MS)
    })
    try { return await Promise.race([result, timeout]) } finally {
      clearTimeout(timer)
      if (this.adapterOperationGenerations.get(taskId) === generation) {
        this.sendToRenderer('agent:status', { taskId, agentId: config.agentId, sessionId: statusId, status: 'idle', systemStatus: null, pendingSend: false })
      }
    }
  }

  private assertSessionReplacement(taskId: string, fresh?: FreshSessionIntent): void {
    if ((this.db.getTask(taskId)?.session_id || this.findSessionByTaskId(taskId)) && !fresh) {
      throw new Error('An existing task session requires an explicit replacement reason')
    }
    if (fresh && (!fresh.caller || !['user_restart', 'agent_changed', 'thread_missing', 'thread_incompatible', 'triage_handoff'].includes(fresh.reason))) {
      throw new Error('Invalid session replacement intent')
    }
  }

  /** Settings are persistent SQLite rows. Keep history separately from the bounded log.
   * Only IDs, fixed decisions and safe error classes are stored here. */
  private recordSessionDecision(taskId: string, caller: string, oldId: string | null, newId: string | null, decision: string, errorClass?: string): void {
    const replacement = !!oldId && !!newId && oldId !== newId && decision !== 'ignored_stale_poll'
    if (!replacement && !errorClass && !/failed|error|timeout/.test(decision)) return
    const entry = { timestamp: new Date().toISOString(), taskId, caller, oldId, newId, decision, errorClass }
    const readEntries = (key: string): unknown[] => {
      try {
        const value: unknown = JSON.parse(this.db.getSetting(key) || '[]')
        return Array.isArray(value) ? value : []
      } catch { return [] }
    }
    // Diagnostic logging must never prevent a send or a session operation.
    try {
      const key = 'session-lifecycle-log'
      this.db.setSetting(key, JSON.stringify([...readEntries(key).slice(-499), entry]))
    } catch { console.warn('[AgentManager] Could not save session lifecycle log') }
    if (replacement) {
      const key = `session-history:${taskId}`
      // Replacement history is mandatory; a write failure keeps the old anchor.
      this.db.setSetting(key, JSON.stringify([...readEntries(key).slice(-49), entry]))
    }
  }

  /** Caller holds the task lock. Renderer IDs never decide whether to create. */
  private async resolveTaskSession(agentId: string, taskId: string, workspaceDir?: string, skipInitialPrompt?: boolean, fresh?: FreshSessionIntent, existingOnly = false): Promise<string> {
    this.assertLocalHelpAllowed(taskId)
    const agent = this.db.getAgent(agentId)
    if (!agent) throw new Error(`Agent not found: ${agentId}`)
    const live = this.findSessionByTaskId(taskId)
    // An explicit Reassign of a runner task is the user's authorization to replace its
    // session. It is acted on before a live session is reused or a saved one resumed.
    const reassign = fresh ? null : this.pendingRunnerFresh(taskId, agentId)
    if (existingOnly || (!fresh && !reassign && this.db.getTask(taskId)?.status === TaskStatus.Triaging)) {
      // A reassigned runner task must not re-attach to the session it was moved from.
      if (reassign) return ''
      if (live?.session.agentId === agentId) return live.sessionId
      const saved = this.db.getTask(taskId)?.session_id
      if (!saved) return ''
      const adapter = this.getAdapter(agentId, taskId)
      if (!adapter) throw new Error(`No adapter available for agent ${agentId}`)
      try { return await this.resumeAdapterSession(adapter, agentId, taskId, saved) } catch (error) {
        this.recordSessionDecision(taskId, 'resume', saved, saved, 'preserved_error', sessionErrorClass(error))
        if (isSessionGoneMessage(error instanceof Error ? error.message : error)) return ''
        throw error
      }
    }
    if (reassign) fresh = reassign
    // #734: a live session of another harness than the agent's current one is replaced by
    // handoff. A runner session is compared by where it runs, not by the agent's harness
    // setting, and is never replaced here: only an explicit Reassign or Restart does that.
    const liveHarness = live && this.db.getSetting(`session-harness:${live.sessionId}`)
    if (!fresh && live?.session.agentId === agentId && liveHarness && !this.runsOnRunner(agentId, taskId)
      && liveHarness !== this.sessionHarnessFor(agentId, taskId)) {
      fresh = { reason: 'agent_changed', caller: 'resolveTaskSession' }
    }
    if (!fresh && live && live.session.agentId === agentId && (!live.session.isTriageSession || this.db.getTask(taskId)?.status === TaskStatus.Triaging)) {
      this.recordSessionDecision(taskId, 'continue', live.sessionId, live.sessionId, 'reuse_live')
      return live.sessionId
    }
    if (live && !fresh) {
      if (live.session.isTriageSession) fresh = { reason: 'triage_handoff', caller: 'triage_completion' }
      else {
        const marker = parseContextHandoffMarker(this.db.getSetting(contextHandoffSettingKey(taskId)))
        if (!marker || this.db.getTask(taskId)?.agent_id !== agentId) {
          throw new Error('A different live agent session requires an explicit replacement intent')
        }
        // A recorded reassignment may still support native resume on the same harness.
        await this.stopSession(live.sessionId, false)
      }
    }
    const adapter = this.getAdapter(agentId, taskId)
    if (!adapter) throw new Error(`No adapter available for agent ${agentId}`)
    const saved = this.db.getTask(taskId)?.session_id
    const triageId = this.db.getSetting(`triage-session:${taskId}`)
    if (!fresh && triageId && (!saved || saved === triageId)) {
      fresh = { reason: 'triage_handoff', caller: 'resolveTaskSession' }
    }
    if (saved && !fresh) {
      if (this.planResume(taskId, agentId, saved) !== 'native-resume') fresh = { reason: 'agent_changed', caller: 'resolveTaskSession' }
      else {
        try {
          const resumed = await this.resumeAdapterSession(adapter, agentId, taskId, saved)
          if (resumed) {
            this.recordSessionDecision(taskId, 'continue', saved, resumed, 'resume')
            return resumed
          }
          throw new Error('Resume did not return a session; saved session preserved')
        } catch (error) {
          const gone = this.runnerGoneError(taskId, agentId, error)
          if (gone) {
            this.recordSessionDecision(taskId, 'resume', saved, saved, 'preserved_error', 'thread_missing')
            throw gone
          }
          const kind = sessionErrorClass(error)
          if (kind === 'thread_missing' || kind === 'thread_incompatible') {
            fresh = { reason: kind, caller: 'resume' }
          } else {
            this.recordSessionDecision(taskId, 'resume', saved, saved, 'preserved_error', kind)
            if (kind === 'lock') throw new Error('Cannot resume this conversation. The existing session has been preserved. Retry after its runtime releases the writer lock.')
            if (error instanceof SessionRecoveryError) throw error
            if (kind === 'unknown') throw new Error(`${error instanceof Error ? error.message : String(error)}. The saved session is preserved. Retry, or use Restart to start a new session with prior context.`)
            throw error
          }
        }
      }
    }
    if (live && this.sessions.has(live.sessionId)) await this.stopSession(live.sessionId, false)
    // An explicit restart or Reassign on a runner ends the saved Spaces session and
    // forgets its record, so the new session cannot reuse a dead or old one.
    if (fresh && this.runsOnRunner(agentId, taskId)) await this.enterpriseRunnerRuntime?.service.discardSession(taskId)
    workspaceDir ||= await this.setupWorktreeIfNeeded(taskId)
    return this.startAdapterSession(adapter, agentId, taskId, workspaceDir, skipInitialPrompt, fresh)
  }

  async startSession(agentId: string, taskId: string, workspaceDir?: string, skipInitialPrompt?: boolean, fresh?: FreshSessionIntent, runTaskPrompt = false): Promise<string> {
    const task = this.db.getTask(taskId)
    // Renderer triage starts enter the same authoritative startTask path.
    if (!fresh && !skipInitialPrompt && !runTaskPrompt && task?.status === TaskStatus.NotStarted && !task.agent_id) {
      const result = await this.startTask(taskId, { preferSubtasks: false })
      if (!result.sessionId) throw new Error(result.reason || 'No session was started. Assign an agent to this subtask, then use Start.')
      return result.sessionId
    }
    const sessionId = await this.withTaskSessionLock(taskId, async () => {
      const promptAllowed = this.db.getTask(taskId)?.status === TaskStatus.NotStarted
      const id = await this.resolveTaskSession(agentId, taskId, workspaceDir, skipInitialPrompt, fresh, runTaskPrompt && !promptAllowed)
      const session = this.sessions.get(id)
      if (runTaskPrompt && promptAllowed && session?.status === 'idle' && !session.initialPromptConfig
        && this.db.getSetting(`task-prompt-sent:${taskId}`) !== id) {
        const config = await this.buildSessionConfig(agentId, taskId, session.workspaceDir)
        if (this.db.getTask(taskId)?.status === TaskStatus.NotStarted) {
          session.initialPromptConfig = config
          session.initialPromptResumed = true
          session.status = 'working'
        }
      }
      return id
    })
    if (!sessionId) throw new Error('No session was started. Use Start or Restart after assigning an agent.')
    this.dispatchInitialTaskPrompt(sessionId)
    if (sessionId) this.sessionResumeFailures.delete(taskId)
    return sessionId
  }

  async continueTask(
    taskId: string,
    message: string,
    attachments?: MessageAttachmentRef[],
    opts: { automatic?: boolean; caller?: string; agentId?: string; onSendError?: (error: unknown) => void } = {}
  ): Promise<{ newSessionId: string }> {
    const resolved = await this.withTaskSessionLock(taskId, async () => {
      const live = this.findSessionByTaskId(taskId)
      const task = this.db.getTask(taskId)
      if (task?.status === TaskStatus.Triaging && !task.session_id && !live) throw new Error('No session was saved for this triage task. Use Start or Restart.')
      const agentId = task?.agent_id || opts.agentId || live?.session.agentId
      if (!agentId) throw new Error(`No agent assigned to task ${taskId}. The saved session is preserved. Assign an agent and use Restart.`)
      const sessionId = await this.resolveTaskSession(agentId, taskId, undefined, true)
      const session = this.sessions.get(sessionId)
      if (!session) throw new Error('The saved session cannot resume. Use Restart to start a new session with prior context.')
      return { sessionId, session }
    })
    const { sessionId, session } = resolved
    this.dispatchInitialTaskPrompt(sessionId)
    this.doSendAdapterMessage(session, sessionId, message, attachments, opts.automatic ? { automatic: true } : {}).catch(error => {
      this.handleSessionError(sessionId, session, error)
      opts.onSendError?.(error)
    })
    return { newSessionId: sessionId }
  }

  async startTask(taskId: string, opts?: { preferSubtasks?: boolean; allowTriage?: boolean }): Promise<{
    action: 'task_started' | 'subtask_started' | 'triage_started' | 'already_running' | 'no_action'
    sessionId?: string
    startedTaskId?: string
    agentId?: string
    reason?: string
  }> {
    this.assertLocalHelpAllowed(taskId)
    const task = this.db.getTask(taskId)
    if (!task) {
      throw new Error(`Task not found: ${taskId}`)
    }

    if (task.status !== TaskStatus.NotStarted) {
      const live = this.findSessionByTaskId(taskId)
      if (live?.session.status === 'working' || live?.session.status === 'waiting_approval') {
        return { action: 'already_running', sessionId: live.sessionId, startedTaskId: taskId, agentId: live.session.agentId }
      }
      const sessionId = live?.sessionId || (task.agent_id && task.session_id
        ? await this.resumeSession(task.agent_id, taskId, task.session_id) : undefined)
      const reason = sessionId
        ? `Session ${live ? 'available' : 'resumed'}, no prompt sent for status ${task.status}`
        : `No session resumed, no prompt sent for status ${task.status}`
      return { action: 'no_action', reason, sessionId: sessionId || undefined, startedTaskId: taskId, agentId: task.agent_id || live?.session.agentId || undefined }
    }

    const preferSubtasks = opts?.preferSubtasks !== false
    const allowTriage = opts?.allowTriage !== false

    if (preferSubtasks) {
      const subtasks = this.db.getSubtasks(taskId)
        .sort((a, b) => (a.sort_order ?? 0) - (b.sort_order ?? 0))

      const activeSubtask = subtasks.find((subtask) =>
        subtask.status === TaskStatus.AgentWorking ||
        subtask.status === TaskStatus.ReadyForReview ||
        subtask.status === TaskStatus.Triaging ||
        subtask.status === TaskStatus.AgentLearning
      )
      if (activeSubtask) {
        return {
          action: 'already_running',
          startedTaskId: activeSubtask.id,
          agentId: activeSubtask.agent_id ?? undefined
        }
      }

      const nextSubtask = subtasks.find((subtask) => subtask.status === TaskStatus.NotStarted && !!subtask.agent_id)
      if (nextSubtask?.agent_id) {
        const sessionId = await this.startSession(nextSubtask.agent_id, nextSubtask.id, undefined, false, undefined, true)
        return {
          action: !sessionId ? 'no_action' : this.sessions.get(sessionId)?.status === 'idle' ? 'already_running' : 'subtask_started',
          sessionId,
          startedTaskId: nextSubtask.id,
          agentId: nextSubtask.agent_id
        }
      }
    }

    const runningSession = this.findSessionByTaskId(taskId)
    if (runningSession && runningSession.session.status !== 'idle' && runningSession.session.status !== 'error') {
      return {
        action: 'already_running',
        sessionId: runningSession.sessionId,
        startedTaskId: taskId,
        agentId: runningSession.session.agentId
      }
    }

    if (!task.agent_id) {
      if (!allowTriage || task.parent_task_id) {
        return { action: 'no_action', startedTaskId: taskId, reason: task.parent_task_id ? 'Subtask triage is not available. Assign an agent to this subtask, then use Start.' : 'Triage is disabled for this request.' }
      }

      const defaultAgentId = this.resolveDefaultAgentId()
      if (!defaultAgentId) {
        return { action: 'no_action', startedTaskId: taskId }
      }

      this.updateTaskFromLocalAgent(taskId, { status: TaskStatus.Triaging })
      this.sendToRenderer('task:updated', {
        taskId,
        updates: { status: TaskStatus.Triaging }
      })

      let sessionId: string
      try {
        sessionId = await this.startSession(defaultAgentId, taskId, undefined, false, { reason: 'triage_handoff', caller: 'start_task_triage' })
      } catch (error) {
        this.updateTaskFromLocalAgent(taskId, { status: TaskStatus.NotStarted })
        this.sendToRenderer('task:updated', { taskId, updates: { status: TaskStatus.NotStarted } })
        throw error
      }
      return {
        action: 'triage_started',
        sessionId,
        startedTaskId: taskId,
        agentId: defaultAgentId
      }
    }

    const sessionId = await this.startSession(task.agent_id, taskId, undefined, false, undefined, true)
    const started = sessionId ? this.sessions.get(sessionId) : undefined
    return {
      action: !sessionId ? 'no_action' : started?.status === 'idle' ? 'already_running' : 'task_started',
      sessionId,
      startedTaskId: taskId,
      agentId: task.agent_id
    }
  }

  /**
   * Send a heartbeat check via a dedicated heartbeat session for this task.
   * Uses a separate session (heartbeat-{taskId}) to keep checks out of the task's working session.
   * Each task gets its own heartbeat session so checks don't mix across tasks.
   * Uses the real task's workspace dir so the agent has repo context for gh commands.
   */
  async sendHeartbeatViaMastermind(agentId: string, taskId: string, heartbeatPrompt: string): Promise<string> {
    if (!this.canRunHeartbeatForTask(taskId)) throw new Error('Heartbeat is inactive for this task.')
    const heartbeatTaskId = `heartbeat-${taskId}`

    // Check if heartbeat session for this task exists in memory
    let sessionId: string | undefined
    for (const [id, session] of this.sessions.entries()) {
      if (session.taskId === heartbeatTaskId) {
        sessionId = id
        break
      }
    }

    if (!sessionId) {
      // Use the real task's workspace dir so the agent has repo context
      const workspaceDir = this.db.getWorkspaceDir(taskId)
      console.log(`[AgentManager] Heartbeat: creating heartbeat session for task ${taskId}`)
      sessionId = await this.startSession(agentId, heartbeatTaskId, workspaceDir, true /* skipInitialPrompt */)
    }

    if (!this.canRunHeartbeatForTask(taskId)) throw new Error('Heartbeat is inactive for this task.')
    console.log(`[AgentManager] Heartbeat: sending check via heartbeat session ${sessionId} for task ${taskId}`)
    const result = await this.sendMessage(sessionId, heartbeatPrompt, heartbeatTaskId, agentId)
    return result.newSessionId || sessionId
  }

  /**
   * Send action findings to the task agent's own session.
   * Only called when mastermind detected something that needs the task agent to act on.
   */
  async startHeartbeatSession(agentId: string, taskId: string, heartbeatPrompt: string): Promise<string> {
    if (!this.canRunHeartbeatForTask(taskId)) throw new Error('Heartbeat is inactive for this task.')
    const task = this.db.getTask(taskId)
    let sessionId = task?.session_id

    if (!sessionId) {
      console.log(`[AgentManager] Heartbeat: no session for task ${taskId}, creating new session`)
      sessionId = await this.startSession(agentId, taskId, undefined, true /* skipInitialPrompt */)
    }

    if (!this.canRunHeartbeatForTask(taskId)) throw new Error('Heartbeat is inactive for this task.')
    console.log(`[AgentManager] Heartbeat: forwarding action to task session ${sessionId} for task ${taskId}`)

    // sendMessage handles everything: resume if dead, send the prompt, start polling
    const result = await this.sendMessage(sessionId, heartbeatPrompt, taskId, agentId, undefined, { automatic: true })
    const activeSessionId = result.newSessionId || sessionId

    return activeSessionId
  }

  /**
   * Get a session's current state (used by HeartbeatScheduler to poll status).
   */
  getSession(sessionId: string): AgentSession | undefined {
    return this.sessions.get(sessionId)
  }

  /**
   * Remove a heartbeat session from memory after the check completes.
   * Prevents heartbeat-{taskId} sessions from accumulating indefinitely.
   */
  async cleanupHeartbeatSession(taskId: string): Promise<void> {
    const heartbeatTaskId = `heartbeat-${taskId}`
    for (const [id, session] of this.sessions.entries()) {
      if (session.taskId === heartbeatTaskId) {
        await this.stopSession(id, false)
        console.log(`[AgentManager] Cleaned up heartbeat session ${id} for task ${taskId}`)
        return
      }
    }
  }

  /**
   * Find a session by its taskId. Returns the current session ID and session object.
   * Used by HeartbeatScheduler to recover from session ID re-keying: when the adapter
   * provides a real session ID, pollSingleSession re-keys the sessions map, but
   * waitForSessionResult still holds the old temp ID. This method looks up by taskId
   * which is stable across re-keying.
   */
  findSessionByTaskId(taskId: string): { sessionId: string; session: AgentSession } | undefined {
    for (const [id, session] of this.sessions.entries()) {
      if (session.taskId === taskId) {
        return { sessionId: id, session }
      }
    }
    return undefined
  }


  /**
   * Check if a task has a live (working) session in memory.
   * Used by HeartbeatScheduler to avoid interrupting active user sessions.
   */
  hasActiveSessionForTask(taskId: string): boolean {
    for (const session of this.sessions.values()) {
      if (session.taskId === taskId && session.status === 'working') {
        return true
      }
    }
    return false
  }

  /**
   * Get the last assistant message text from a session's conversation.
   * Used by HeartbeatScheduler to extract the heartbeat result.
   */
  /**
   * Event-driven coordinator wake-up.
   *
   * Called when a subtask reaches a terminal state (ready_for_review or
   * completed). If the parent coordinator's session is idle — or its runtime
   * has already been released — it is resumed with a summary prompt so it can
   * review outputs and continue orchestration.
   *
   * This inverts the old model where a parent had to stay resident (and be
   * polled) while blocking on subtask progress: the parent may go idle at any
   * time, and exactly one session is touched when there is new work to do.
   *
   * Guards:
   * - If the parent session is live and NOT idle (e.g. blocked inside a
   *   wait_for_subtasks call), nothing is injected — it will observe the
   *   subtask state itself.
   * - The wake-up fires once no subtask is still in agent_working (all
   *   terminal, or a mix where the last working child just finished), so a
   *   coordinator that went idle while creating children is resumed the moment
   *   the pipeline drains — it can start the next child or consolidate. A
   *   parent with several children still gets a single wake-up instead of one
   *   per child.
   * - A dedupe set prevents double-wakes when several children finish at once.
   */
  async notifyParentOfSubtaskCompletion(parentTaskId: string, subtaskId: string): Promise<void> {
    const parentTask = this.db.getTask(parentTaskId)
    if (!parentTask) return
    if (isTaskClosed(parentTask.status)) return

    const live = this.findSessionByTaskId(parentTaskId)
    if (live && live.session.status !== 'idle') {
      console.log(
        `[AgentManager] Subtask ${subtaskId} terminal, but parent ${parentTaskId} session is ${live.session.status} — no wake-up needed`
      )
      return
    }

    const subtasks = this.db.getSubtasks(parentTaskId)
    if (subtasks.length === 0) return

    // Wake the parent once no subtask is still actively being worked on —
    // not only when every child is terminal. A coordinator that created
    // children and then went idle must be told the pipeline drained so it can
    // start the next not_started child, spawn follow-ups, or consolidate,
    // instead of being left suspended while work sits in not_started.
    const stillWorking = subtasks.some(
      (s) => s.status === TaskStatus.AgentWorking || s.status === TaskStatus.Triaging
    )
    if (stillWorking) {
      console.log(
        `[AgentManager] Subtask ${subtaskId} terminal, but parent ${parentTaskId} still has a subtask being worked on — deferring wake-up`
      )
      return
    }

    if (this.wakingParents.has(parentTaskId)) return
    this.wakingParents.add(parentTaskId)
    try {
      // Do not ask the coordinator to review closed (completed / cancelled /
      // expired) subtasks again.
      const pendingSubtasks = subtasks.filter((s) => !isTaskClosed(s.status))
      const summary = pendingSubtasks
        .map((s) => `- "${s.title}" (id: ${s.id}) → ${s.status}`)
        .join('\n') || 'No subtasks remain open.'
      // A subtask stuck in model_error will never move itself to
      // ready_for_review/completed — it needs the coordinator's attention,
      // not more waiting — so it counts as terminal here too. Closed children
      // (completed / cancelled / expired) are terminal as well.
      const allTerminal = subtasks.every(
        (s) => s.status === TaskStatus.ReadyForReview || s.status === TaskStatus.ModelError || isTaskClosed(s.status)
      )
      const instructions = allTerminal
        ? `Use \`get_task\` / \`list_subtasks\` via the task-management MCP server to ` +
          `${pendingSubtasks.length > 0 ? 'review the listed subtasks and ' : ''}consolidate results, fill in the parent task's output fields, ` +
          `and complete the task — or create follow-up subtasks if more work is needed.`
        : `Use \`get_task\` / \`list_subtasks\` via the task-management MCP server to review the ready subtask's outputs, ` +
          `then continue coordination: start the next not_started subtask, create follow-up subtasks if more work ` +
          `is needed, or consolidate results and complete the task.`
      const trigger = subtasks.find((s) => s.id === subtaskId)
      const header = allTerminal
        ? 'All subtasks of this task have reached a terminal state.'
        : `No subtask of this task is in agent_working anymore — ` +
          `${trigger ? `subtask ${trigger.id} just reached ${trigger.status}` : 'the last working subtask finished'}; ` +
          `other subtasks are still open.`
      // Dedupe on the exact subtask state (status + last update per child), so the
      // same transition reported by several routes wakes the parent once, while a
      // child that is reworked and returns to review still produces a new wake-up.
      const stateFingerprint = subtasks
        .map((s) => `${s.id}:${s.status}:${s.updated_at ?? ''}`)
        .join('|')
      const deliveryId = computeDeliveryId(parentTaskId, `${header}\n${summary}\n${stateFingerprint}`)
      const now = Date.now()
      this.pruneDeliveredWakeups(now)
      if (this.deliveredWakeups.has(deliveryId)) {
        console.log(`[AgentManager] Wake-up ${deliveryId} for parent ${parentTaskId} already delivered — skipping duplicate`)
        return
      }
      // Subtask titles are agent-authored text. Fencing them and stating the authority
      // boundary keeps a wake-up from reading as a human go-ahead for privileged work.
      const message = buildSystemMessage(
        {
          origin: SystemMessageOrigin.Coordinator,
          taskId: parentTaskId,
          deliveryId,
          generatedAt: new Date().toISOString()
        },
        header,
        summary,
        instructions
      )
      console.log(`[AgentManager] Waking parent coordinator ${parentTaskId}: no subtask in agent_working (${subtasks.length} subtask(s))`)
      // The adapter send is fire-and-forget inside continueTask, so resolving here does
      // not mean the message was delivered. Reserve the id now (blocks duplicate routes)
      // and release it if the session cannot resume or the adapter send fails later, so
      // the id does not block a later wake-up for the dedupe window. Only a failure that
      // throws before the send (session cannot resume) is retried by the next trigger: a
      // failed adapter send puts the parent session into `error` via handleSessionError,
      // and later triggers return early for a non-idle session, so the parent stays
      // asleep until a human uses Continue.
      const reservedAt = Date.now()
      this.deliveredWakeups.set(deliveryId, reservedAt)
      const release = (): void => {
        if (this.deliveredWakeups.get(deliveryId) === reservedAt) this.deliveredWakeups.delete(deliveryId)
      }
      try {
        await this.sendByTaskId(parentTaskId, message, undefined, {
          onSendError: (error) => {
            console.warn(`[AgentManager] Wake-up ${deliveryId} for parent ${parentTaskId} failed to send — parent session is now in error state and needs a manual Continue (no automatic retry):`, error)
            release()
          }
        })
      } catch (error) {
        release()
        throw error
      }
    } finally {
      this.wakingParents.delete(parentTaskId)
    }
  }

  /** Drop expired wake-up delivery ids and cap the map size (oldest first). */
  private pruneDeliveredWakeups(now: number): void {
    for (const [id, at] of this.deliveredWakeups) {
      if (now - at > AgentManager.WAKEUP_DEDUPE_WINDOW_MS) this.deliveredWakeups.delete(id)
    }
    while (this.deliveredWakeups.size >= AgentManager.WAKEUP_DEDUPE_MAX_ENTRIES) {
      const oldest = this.deliveredWakeups.keys().next().value
      if (oldest === undefined) break
      this.deliveredWakeups.delete(oldest)
    }
  }

  /** Tasks whose projection backfill is in flight (dedupe guard). */
  private backfillInFlight: Set<string> = new Set()
  /** Tasks whose full adapter history has already been ingested THIS app run. */
  private ingestedTasks: Set<string> = new Set()

  /**
   * Snapshot of the durable transcript projection for a task.
   * Clients (renderer, mobile) render from this instead of relying on having
   * observed every live event.
   *
   * On the first read per app run, if the projection is EMPTY, seed it from the
   * task's persisted session history (a one-time backfill for sessions that
   * predate the store). A task that already has parts is returned as-is — its
   * live write-through capture is authoritative and is never re-ingested.
   */
  async getTranscriptSnapshot(taskId: string, sinceSeq?: number): Promise<ReturnType<DatabaseManager['getTranscriptParts']>> {
    if (!this.ingestedTasks.has(taskId)) {
      await this.backfillTranscriptProjection(taskId)
    }
    return this.db.getTranscriptPartsAsync(taskId, sinceSeq)
  }

  /**
   * Delta query for the projection-cache client: parts changed since `sinceRev`,
   * plus the current maxRev. Ensures the one-time backfill has run so the first
   * delta after a fresh start is complete.
   */
  async getTranscriptDelta(taskId: string, sinceRev: number): Promise<ReturnType<DatabaseManager['getTranscriptDelta']>> {
    if (!this.ingestedTasks.has(taskId)) {
      await this.backfillTranscriptProjection(taskId)
    }
    return this.db.getTranscriptDelta(taskId, sinceRev)
  }

  /**
   * Idempotent ingest of a task's persisted session history into the durable
   * projection — runs once per app run per task. Reuses the adapter's
   * side-effect-free persisted-history read (no CLI spawn). Upsert-by-part-id +
   * created_at ordering means re-ingesting is safe, never duplicates, and fills
   * gaps (e.g. assistant messages missing from a partially-populated projection).
   * Best-effort: silently no-ops when unavailable.
   */
  private async backfillTranscriptProjection(taskId: string): Promise<void> {
    if (this.backfillInFlight.has(taskId) || this.ingestedTasks.has(taskId)) return

    // Seed EMPTY projections ONLY. If the task already has parts, the live
    // session was captured by write-through — re-ingesting the persisted session
    // history (whose part ids differ from the live-captured ids) would duplicate
    // messages under mismatched ids. And because every upsert broadcasts a
    // `transcript:changed` delta to ALL connected clients, those duplicates would
    // leak to the desktop view too: a mobile (or any) reader connecting to an
    // already-populated task must never mutate the projection. Backfill is a
    // one-time seed for sessions that predate the store, nothing more.
    if (this.db.hasTranscriptParts(taskId)) {
      this.ingestedTasks.add(taskId)
      return
    }

    const task = this.db.getTask(taskId)
    const sessionId = task?.session_id
    const agentId = task?.agent_id
    if (!sessionId || !agentId) return

    const adapter = this.getAdapter(agentId, taskId)
    if (!adapter || typeof adapter.getPersistedMessages !== 'function') return

    this.backfillInFlight.add(taskId)
    try {
      const workspaceDir = this.db.getWorkspaceDir(taskId)
      const messages = await adapter.getPersistedMessages(sessionId, { agentId, taskId, workspaceDir })

      // The projection is empty here (guarded above), so this is a pure seed —
      // no dedup against existing parts is needed. Upsert-by-part-id keeps it
      // idempotent if two seeds ever race.
      const parts: Parameters<DatabaseManager['upsertTranscriptParts']>[1] = []
      for (const message of messages) {
        const role = message.role === MessageRole.USER ? 'user'
          : message.role === MessageRole.SYSTEM ? 'system' : 'assistant'
        for (const part of message.parts) {
          if (!part.id) continue
          const partType = String(part.type)
          if (AgentManager.EPHEMERAL_PART_TYPES.has(partType)) continue
          const content = part.content || part.text || ''
          if (!content && !part.tool && !part.taskProgress) continue
          parts.push({
            id: part.id,
            role,
            content,
            partType,
            tool: part.tool,
            payload: part.taskProgress ? { taskProgress: part.taskProgress } : undefined,
            receivedAt: part.receivedAt
          })
        }
      }
      if (parts.length > 0) {
        this.db.upsertTranscriptParts(taskId, parts)
        console.log(`[AgentManager] Backfilled ${parts.length} transcript part(s) into the projection for task ${taskId}`)
      }
    } catch (err) {
      console.error(`[AgentManager] Transcript projection backfill failed for task ${taskId}:`, err)
    } finally {
      this.backfillInFlight.delete(taskId)
      // A real ingest attempt ran (adapter + session present) — don't repeat the
      // full history read on every subsequent snapshot this app run. Write-through
      // keeps the projection current from here.
      this.ingestedTasks.add(taskId)
    }
  }

  getLastAssistantMessage(sessionId: string): string | null {
    const session = this.sessions.get(sessionId)
    if (!session?.adapter) return null

    // The adapter should have the session's messages accessible
    // We use the polling entry's seenPartIds to reconstruct content
    // For simplicity, we store the last assistant text during polling
    return session.lastAssistantText ?? null
  }

  /**
   * Get raw transcript for debugging. Returns all message parts with full tool
   * input/output, thinking blocks, errors, etc. Used by the renderer's hidden
   * "Copy Debug Info" feature to include raw coding agent data.
   * Truncates individual fields to keep the payload manageable.
   */
  async getRawTranscriptForDebug(taskId: string): Promise<Array<{ role: string; parts: Array<{ type: string; content?: string; tool?: { name: string; status?: string; input?: string; output?: string; error?: string } }> }>> {
    let session: AgentSession | undefined
    for (const s of this.sessions.values()) {
      if (s.taskId === taskId) {
        session = s
        break
      }
    }

    if (!session?.adapter?.getAllMessages) {
      return []
    }

    const MAX_FIELD = 3000
    const truncField = (val: unknown): string | undefined => {
      if (val == null) return undefined
      const s = typeof val === 'string' ? val : JSON.stringify(val)
      return s.length > MAX_FIELD ? s.slice(0, MAX_FIELD) + `… (${s.length - MAX_FIELD} more)` : s
    }

    try {
      const config: SessionConfig = {
        agentId: session.agentId,
        taskId: session.taskId,
        workspaceDir: session.workspaceDir || this.db.getWorkspaceDir(taskId)
      }
      const messages = await session.adapter.getAllMessages(session.id, config)
      return messages
        .filter(m => m.parts && m.parts.length > 0)
        .slice(-100) // Last 100 messages only
        .map(m => ({
          role: m.role,
          parts: m.parts.map(p => ({
            type: p.type,
            content: truncField(p.content || p.text),
            tool: p.tool ? {
              name: p.tool.name,
              status: p.tool.status,
              input: truncField(p.tool.input),
              output: truncField(p.tool.output),
              error: p.tool.error
            } : undefined
          }))
        }))
    } catch (err) {
      console.error(`[AgentManager] Failed to get raw transcript for task ${taskId}:`, err)
      return []
    }
  }

  /**
   * Get a summary transcript for a task's session.
   * Returns assistant text messages suitable for sibling subtask coordination.
   * Used by the task-api-server to serve transcript data to subtask MCP agents.
   */
  async getTranscriptForTask(taskId: string): Promise<Array<{ role: string; text: string }>> {
    // Find the active session for this task
    let session: AgentSession | undefined
    for (const s of this.sessions.values()) {
      if (s.taskId === taskId) {
        session = s
        break
      }
    }

    if (!session?.adapter?.getAllMessages) {
      return []
    }

    try {
      const config: SessionConfig = {
        agentId: session.agentId,
        taskId: session.taskId,
        workspaceDir: session.workspaceDir || this.db.getWorkspaceDir(taskId)
      }
      const messages = await session.adapter.getAllMessages(session.id, config)
      // Return a simplified transcript with role + text content only
      return messages
        .filter(m => m.parts && m.parts.length > 0)
        .map(m => ({
          role: m.role,
          text: m.parts
            .filter(p => p.type === 'text')
            .map(p => p.content || '')
            .join('\n')
        }))
        .filter(m => m.text.length > 0)
    } catch (err) {
      console.error(`[AgentManager] Failed to get transcript for task ${taskId}:`, err)
      return []
    }
  }

  /**
   * Reconnects to an existing session by its persisted session ID.
   * Replays all messages to the renderer and resumes polling.
   */
  private sessionResumeFailures = new Map<string, string>()

  getSessionResumeFailure(taskId: string): string | undefined {
    return this.sessionResumeFailures.get(taskId)
  }

  async resumeSession(agentId: string, taskId: string, sessionId: string): Promise<string> {
    this.assertLocalHelpAllowed(taskId)
    if (!this.db.getAgent(agentId)) throw new Error(`Agent not found: ${agentId}`)
    return this.withTaskSessionLock(taskId, async () => {
      // A reassigned runner task does not re-attach to the session it was moved from.
      if (this.pendingRunnerFresh(taskId, agentId)) {
        this.sessionResumeFailures.set(taskId, 'This task was moved to another runner. Send a message to start the new session.')
        return ''
      }
      const live = this.findSessionByTaskId(taskId)
      if (live?.session.agentId === agentId && (!live.session.isTriageSession || this.db.getTask(taskId)?.status === TaskStatus.Triaging)) {
        this.sessionResumeFailures.delete(taskId)
        return live.sessionId
      }
      const saved = this.db.getTask(taskId)?.session_id || sessionId
      const adapter = this.getAdapter(agentId, taskId)
      if (!adapter) throw new Error(`No adapter available for agent ${agentId}`)
      try {
        const id = await this.resumeAdapterSession(adapter, agentId, taskId, saved)
        if (id) this.sessionResumeFailures.delete(taskId)
        else this.sessionResumeFailures.set(taskId, 'The assigned agent cannot use the saved conversation. Use Restart to start a new session with prior context.')
        return id
      } catch (error) {
        const gone = this.runnerGoneError(taskId, agentId, error)
        if (gone) {
          this.recordSessionDecision(taskId, 'attach', saved, saved, 'preserved_error', 'thread_missing')
          throw gone
        }
        this.recordSessionDecision(taskId, 'attach', saved, saved, 'preserved_error', sessionErrorClass(error))
        if (isSessionGoneMessage(error instanceof Error ? error.message : error)) {
          const reason = sessionErrorClass(error) === 'thread_missing' ? 'The saved conversation is missing.' : 'The agent cannot use the saved conversation.'
          this.sessionResumeFailures.set(taskId, `${reason} Use Restart to start a new session with prior context.`)
          this.sendToRenderer('agent:output', { sessionId: saved, taskId, type: 'message', data: {
            id: `resume-unavailable-${saved}`, role: 'system', partType: 'error',
            content: this.sessionResumeFailures.get(taskId)!
          } })
          return ''
        }
        if (error instanceof SessionRecoveryError) throw error
        if (sessionErrorClass(error) === 'unknown') throw new Error(`${error instanceof Error ? error.message : String(error)}. The saved session is preserved. Retry, or use Restart.`)
        throw error
      }
    })
  }

  /**
   * Transitions a session to idle and notifies the renderer.
   * Extracts output field values BEFORE notifying so the renderer
   * picks up the updated task data on re-fetch.
   */
  private async replayMissedTranscriptPartsBeforeIdle(sessionId: string, session: AgentSession): Promise<number> {
    if (!session.adapter?.getAllMessages) return 0

    try {
      const config: SessionConfig = {
        agentId: session.agentId,
        taskId: session.taskId,
        workspaceDir: session.workspaceDir || this.db.getWorkspaceDir(session.taskId)
      }
      const owner = this.sessions.get(sessionId)
      const messages = await session.adapter.getAllMessages(sessionId, config)
      if (this.sessions.get(sessionId) !== owner) return 0
      const batchMessages: Array<{ id: string; role: string; content: string; partType?: string; tool?: unknown; taskProgress?: unknown; receivedAt?: number }> = []

      // Dedup against the durable projection by CONTENT, not just by part id.
      // Some adapters (codex app-server) give a message's live streaming delta a
      // DIFFERENT part id (e.g. `agent-msg_<hash>`) than its finalized thread
      // item (`agent-item-N`). seenPartIds holds the live ids, so an id-only
      // check would treat every finalized item as brand-new and re-emit it —
      // duplicating each assistant message on every idle transition. Skipping
      // parts whose text is already persisted makes this safety-net re-read
      // truly additive (it only fills GENUINELY missing content).
      const normalize = (s: string): string => s.replace(/\s+/g, ' ').trim().toLowerCase()
      const stored = this.db.getTranscriptParts(session.taskId)
      const storedById = new Map(stored.map((p) => [p.partId, p]))
      const existingContent = new Set(
        stored
          .filter((p) => p.content)
          .map((p) => normalize(p.content))
      )

      for (const message of messages) {
        if (message.role === MessageRole.USER) continue

        for (const part of message.parts) {
          const partId = part.id
          if (!partId) continue
          const partType = String(part.type)
          if (partType === 'step-start' || partType === 'step-finish' || partType === 'system-status') {
            continue
          }
          const content = part.content || part.text || ''
          if (session.seenPartIds.has(partId)) {
            // A streamed id can refer to an unfinished prefix. Only extend
            // that exact answer, never overwrite newer text with stale history.
            const previous = storedById.get(partId)
            if (message.role !== MessageRole.ASSISTANT || partType !== MessagePartType.TEXT ||
                previous?.role !== 'assistant' || !previous.content ||
                content.length <= previous.content.length || !content.startsWith(previous.content)) continue
          }
          const assistantKey = this.assistantTextKey(
            message.role,
            partType,
            content,
            part.tool,
            part.taskProgress
          )
          session.assistantTextKeys ??= new Set<string>()
          // Already emitted this reconciled assistant text under a different
          // codex item id (#427)? remember the id and skip re-emit.
          if (assistantKey && session.assistantTextKeys.has(assistantKey)) {
            session.seenPartIds.add(partId)
            continue
          }
          // Already in the durable projection under a different id (id-scheme
          // mismatch)? remember the id and skip re-emit.
          if (content && existingContent.has(normalize(content))) {
            session.seenPartIds.add(partId)
            continue
          }

          session.seenPartIds.add(partId)
          if (content) {
            // Store actual text content, NOT length — partContentLengths is used
            // for chunk accumulation in streaming; storing a length string causes
            // the number to be prepended to the next streamed chunk.
            session.partContentLengths.set(partId, content)
          }
          if (assistantKey) {
            session.assistantTextKeys.add(assistantKey)
          }

          batchMessages.push({
            id: partId,
            role: message.role,
            content,
            partType,
            tool: part.tool,
            taskProgress: part.taskProgress,
            receivedAt: part.receivedAt
          })
        }
      }

      if (batchMessages.length > 0) {
        console.log(`[AgentManager] Replaying ${batchMessages.length} missed transcript part(s) for ${sessionId} before idle`)
        this.sendToRenderer('agent:output-batch', {
          sessionId,
          taskId: session.taskId,
          messages: batchMessages
        })
      }
      return batchMessages.length
    } catch (err) {
      console.error(`[AgentManager] replayMissedTranscriptPartsBeforeIdle error for ${sessionId}:`, err)
      return 0
    }
  }

  private resumeAdapterPollingAfterPrematureIdle(sessionId: string, session: AgentSession): void {
    if (!session.adapter) return

    const sessionConfig: SessionConfig = {
      agentId: session.agentId,
      taskId: session.taskId,
      workspaceDir: session.workspaceDir || this.db.getWorkspaceDir(session.taskId)
    }

    session.status = 'working'
    session.pollingStarted = true
    this.startAdapterPolling(sessionId, session.adapter, sessionConfig, true, session)

    const pollingEntry = this.pollingEntries.get(sessionId)
    if (pollingEntry) {
      pollingEntry.hasSeenWork = true
      pollingEntry.lastPartReceivedAt = Date.now()
    }

    this.sendToRenderer('agent:status', {
      sessionId,
      agentId: session.agentId,
      taskId: session.taskId,
      status: 'working'
    })
  }

  /**
   * Completes a task that must not wait for a human review.
   *
   * This is deliberately session-independent: a task can reach this point
   * without a live agent session — the TaskAutomationScheduler reconciliation
   * sweep finds tasks left in review while their auto_complete_without_review
   * flag was set, a coordinator marks its parent, an MCP client sets the
   * status. Every route that honours the flag funnels through here.
   *
   * Only a task 20x itself owns may close here. A task with a source_id (or a
   * server snapshot) is owned by its source — local help must not use the
   * human owner's token to accept its own result there (#521), so it is left
   * for review and the source's own completion flow decides.
   *
   * Returns false when the task was left for review instead.
   */
  async completeTaskWithoutReview(taskId: string, knownTask?: TaskRecord): Promise<boolean> {
    const task = knownTask ?? this.db.getTask(taskId)
    if (!task) return false

    const yieldEventLoop = (): Promise<void> => new Promise((r) => setImmediate(r))

    if (task.source_id || serverTaskSnapshot(this.db, taskId)) {
      console.log(
        `[AgentManager] Task ${taskId} is owned by its source — completion must be confirmed there, leaving it for review`
      )
      return false
    }

    // A coordinator is not finished while its children are still to run.
    //
    // An agent that creates subtasks and then stops leaves them in
    // not_started. Completing the parent there would mark the whole recurring
    // occurrence done while none of the actual work had run. Park it in review
    // instead; the parent is woken again by notifyParentOfSubtaskCompletion
    // once every child reaches a terminal state, and completes then.
    //
    // Closed children (completed / cancelled / expired) and children in review
    // do not block: a cancelled or expired child will never run, so waiting on
    // it would park the parent forever. But if EVERY child was cancelled or
    // expired, none of the delegated work actually ran — that is not a finished
    // coordinator, so it is left for a human to review rather than auto-closed.
    const subtasks = this.db.getSubtasks(taskId)
    const pendingSubtasks = subtasks.filter(
      (subtask) => !isTaskClosed(subtask.status) && subtask.status !== TaskStatus.ReadyForReview
    )
    const allChildrenAbandoned =
      subtasks.length > 0 &&
      subtasks.every((subtask) => subtask.status === TaskStatus.Cancelled || subtask.status === TaskStatus.Expired)
    if (pendingSubtasks.length > 0 || allChildrenAbandoned) {
      console.log(
        allChildrenAbandoned
          ? `[AgentManager] Task ${taskId} completes without review, but every subtask was cancelled or expired — leaving it for review`
          : `[AgentManager] Task ${taskId} completes without review, but ${pendingSubtasks.length} ` +
            `subtask(s) have not finished — leaving it for review`
      )
      if (task.status !== TaskStatus.ReadyForReview) {
        this.db.updateTask(taskId, { status: TaskStatus.ReadyForReview })
        await yieldEventLoop()
        this.sendToRenderer('task:updated', {
          taskId,
          updates: { status: TaskStatus.ReadyForReview }
        })
      }
      return false
    }

    this.db.updateTask(taskId, { status: TaskStatus.Completed })
    await yieldEventLoop()
    this.sendToRenderer('task:updated', {
      taskId,
      updates: { status: TaskStatus.Completed }
    })

    // A subtask that finishes must still wake its parent.
    if (task.parent_task_id) {
      this.notifyParentOfSubtaskCompletion(task.parent_task_id, taskId).catch((err) => {
        console.error(`[AgentManager] Failed to wake parent ${task.parent_task_id} after subtask ${taskId} completed:`, err)
      })
    }
    return true
  }

  private async transitionToIdle(sessionId: string, session: AgentSession): Promise<void> {
    if (session.status === 'idle') {
      console.log(`[AgentManager] transitionToIdle: session ${sessionId} already idle, skipping`)
      return
    }
    console.log(`[AgentManager] Session ${sessionId} preparing to transition idle`)

    // Helper: yield event loop between synchronous DB operations so IPC,
    // timers and rendering callbacks can run.  transitionToIdle chains many
    // sync better-sqlite3 calls; without yields this blocks the main thread
    // for the entire duration and freezes the UI.
    const yieldEventLoop = (): Promise<void> => new Promise((r) => setImmediate(r))

    // In learning mode, skip output extraction, task status, and renderer notification
    if (session.learningMode) {
      // No agent:status broadcast follows on this path, so the usual hook
      // never runs — close directly. (`learningMode` is not currently set
      // anywhere, but this keeps the status mutation and the interval close
      // inseparable regardless.)
      this.closeAgentRunInterval(sessionId, Date.now(), 'idle')
      session.status = 'idle'
      return
    }

    // In triage mode, set status back to NotStarted (now with agent_id assigned) and return early
    if (session.isTriageSession) {
      if (this.sessions.get(sessionId) !== session) return
      session.status = 'idle'
      // A delayed poll must not reset a task that has already started work.
      if (this.db.getTask(session.taskId)?.session_id === sessionId) {
        console.log(`[AgentManager] Triage session completed for task ${session.taskId}, reverting to NotStarted`)
        this.db.setSetting(`triage-session:${session.taskId}`, sessionId)
        const updated = this.updateTaskFromLocalAgent(session.taskId, { status: TaskStatus.NotStarted, session_id: null })

        this.sendToRenderer('task:updated', {
          taskId: session.taskId,
          updates: updated || { status: TaskStatus.NotStarted, session_id: null }
        })
        this.sendToRenderer('agent:status', {
          sessionId, agentId: session.agentId, taskId: session.taskId, status: 'idle', completedTriageId: session.id
        })
      }
      // Capture the adapter for cleanup and detach before yielding to a new Start.
      const release = this.releaseAdapterSession(sessionId, 'triage_completed')
      this.sessions.delete(sessionId)
      this.schedulePowerSaveBlockerUpdate()
      await release
      console.log(`[SessionTracker] DESTROYED session=${sessionId} task=${session.taskId} reason=triage_completed`)
      return
    }

    // Polling can observe IDLE in the same tick that the adapter persists the
    // final assistant message. Reconcile once against the stored transcript so
    // the UI doesn't miss the last response.
    const replayedPartCount = await this.replayMissedTranscriptPartsBeforeIdle(sessionId, session)
    await yieldEventLoop()

    if (session.adapter) {
      try {
        const config: SessionConfig = {
          agentId: session.agentId,
          taskId: session.taskId,
          workspaceDir: session.workspaceDir || this.db.getWorkspaceDir(session.taskId)
        }
        const statusAfterReplay = await session.adapter.getStatus(sessionId, config)
        if (statusAfterReplay.type !== SessionStatusType.IDLE) {
          console.log(
            `[AgentManager] Idle transition for ${sessionId} deferred after replay: replayed=${replayedPartCount}, adapterStatus=${statusAfterReplay.type}`
          )
          this.resumeAdapterPollingAfterPrematureIdle(sessionId, session)
          return
        }
      } catch (err) {
        console.error(`[AgentManager] Failed to re-check adapter status before idle for ${sessionId}:`, err)
      }
    }

    // Idle is a state flag only — it never terminates the session or any
    // subagent/subtask work. Termination is decoupled and handled solely by
    // the inactivity reaper (long threshold) or an explicit user stop.
    session.status = 'idle'
    session.lastActivityAt = Date.now()
    console.log(`[AgentManager] Session ${sessionId} → idle`)

    // Check if task exists (e.g., orchestrator-session doesn't have a real task)
    const task = this.db.getTask(session.taskId)
    await yieldEventLoop()

    if (!task) {
      console.log(`[AgentManager] No task found for ${session.taskId}, sending idle status only`)
      this.sendToRenderer('agent:status', {
        sessionId, agentId: session.agentId, taskId: session.taskId, status: 'idle'
      })
      return
    }

    console.log(`[AgentManager] transitionToIdle checking task status: ${task.status} (looking for ${TaskStatus.AgentLearning})`)
    if (task.status === TaskStatus.AgentLearning) {
      console.log(`[AgentManager] Task in learning mode, syncing skills and marking as completed`)

      // Sync skills from workspace
      try {
        await this.syncSkillsFromWorkspace(sessionId)
      } catch (err) {
        console.error(`[AgentManager] Skill sync error:`, err)
        updateTaskFromUser(this.db, session.taskId, {status: TaskStatus.ReadyForReview})
        this.sendToRenderer('task:updated', {taskId: session.taskId, updates: this.db.getTask(session.taskId)})
        this.sendToRenderer('agent:status', {sessionId, agentId: session.agentId, taskId: session.taskId, status: 'idle'})
        return
      }
      await yieldEventLoop()

      try {
        const completed = await finishSessionFeedback(this.db, this.syncManager, session.taskId)
        if (completed?.parent_task_id) {
          await this.notifyParentOfSubtaskCompletion(completed.parent_task_id, session.taskId)
        }
        if (!completed && this.db.getTask(session.taskId)?.status !== TaskStatus.Completed) this.updateTaskFromLocalAgent(session.taskId, {status: TaskStatus.ReadyForReview})
      } catch (error) {
        this.sendToRenderer('task:source-action-failed', {taskId: session.taskId, taskTitle: task.title, error: error instanceof Error ? error.message : String(error)})
      }
      this.sendToRenderer('task:updated', {taskId: session.taskId, updates: this.db.getTask(session.taskId)})
      this.sendToRenderer('agent:status', {
        sessionId, agentId: session.agentId, taskId: session.taskId, status: 'idle'
      })
      return
    }

    // Extract output field values BEFORE notifying the renderer
    try {
      await this.extractOutputValues(sessionId)
    } catch (err) {
      console.error(`[AgentManager] extractOutputValues error:`, err)
    }
    await yieldEventLoop()

    // Check again if task is still in a state where we should update it
    // (frontend might have already completed it during feedback flow)
    const taskAfterExtract = this.db.getTask(session.taskId)
    await yieldEventLoop()

    if (taskAfterExtract?.status === TaskStatus.AgentLearning || taskAfterExtract?.status === TaskStatus.Completed) {
      console.log(`[AgentManager] Task already in final state (${taskAfterExtract.status}), skipping status update`)
      this.sendToRenderer('agent:status', {
        sessionId, agentId: session.agentId, taskId: session.taskId, status: 'idle'
      })
      return
    }

    // A task told to finish without review finishes here, in main — but only
    // when 20x owns the task. A source-linked task still goes to review: the
    // source system must confirm completion first (see #521), and
    // completeTaskWithoutReview refuses it anyway.
    if (task.auto_complete_without_review && !task.source_id) {
      console.log(`[AgentManager] Task ${session.taskId} completes without review`)
      const completed = await this.completeTaskWithoutReview(session.taskId, task)
      if (completed) this.autoEnableHeartbeat(session)
      this.sendToRenderer('agent:status', {
        sessionId, agentId: session.agentId, taskId: session.taskId, status: 'idle'
      })
      return
    }

    // Desktop agent work is help for source-owned tasks. Only the source can
    // accept their completion.

    // Update task status to ready_for_review (only if task exists)
    if (task) {
      console.log(`[AgentManager] Updating task ${session.taskId} status to ReadyForReview`)
      this.updateTaskFromLocalAgent(session.taskId, { status: TaskStatus.ReadyForReview })
      await yieldEventLoop()

      // Auto-enable heartbeat if agent wrote a heartbeat.md file
      this.autoEnableHeartbeat(session)
      await yieldEventLoop()

      // Get updated task with output fields and notify renderer
      const updatedTask = this.db.getTask(session.taskId)
      this.sendToRenderer('task:updated', {
        taskId: session.taskId,
        updates: {
          status: TaskStatus.ReadyForReview,
          output_fields: updatedTask?.output_fields,
          heartbeat_enabled: updatedTask?.heartbeat_enabled,
          heartbeat_interval_minutes: updatedTask?.heartbeat_interval_minutes,
          heartbeat_next_check_at: updatedTask?.heartbeat_next_check_at
        }
      })

      // Event-driven coordinator wake-up: if this was a subtask, tell the
      // parent's session that a child reached a terminal state. The parent
      // does not need to stay resident polling for child status — it can go
      // idle (or even have its runtime released) and is resumed exactly when
      // there is something to act on.
      if (task.parent_task_id) {
        this.notifyParentOfSubtaskCompletion(task.parent_task_id, session.taskId).catch((err) => {
          console.error(`[AgentManager] Failed to wake parent ${task.parent_task_id} after subtask ${session.taskId} completed:`, err)
        })
      }
    }

    this.sendToRenderer('agent:status', {
      sessionId, agentId: session.agentId, taskId: session.taskId, status: 'idle'
    })

    // Record enterprise sync event: agent run completed
    if (this.enterpriseStateSync && task && !session.isTriageSession && session.taskId !== 'mastermind-session' && !session.taskId.startsWith('heartbeat-')) {
      const durationMinutes = (Date.now() - session.createdAt.getTime()) / (1000 * 60)
      const agent = this.db.getAgent(session.agentId)
      this.enterpriseStateSync.recordAgentRunCompleted(task, {
        agentName: agent?.name,
        durationMinutes: Math.round(durationMinutes * 10) / 10,
        messageCount: session.seenMessageIds.size || undefined,
        success: true
      })
    }
  }

  /**
   * Interrupts the current generation, stops polling, keeps transcript.
   */
  async abortSession(sessionId: string): Promise<void> {
    let session = this.sessions.get(sessionId)

    // Fallback: session ID may have been re-keyed (temp → real) by pollSingleSession
    if (!session) {
      const redirectedId = this.sessionIdRedirects.get(sessionId)
      if (redirectedId) {
        const originalId = sessionId
        console.log(`[AgentManager] Session ${sessionId} re-keyed, redirecting abort to ${redirectedId}`)
        console.log(`[SessionTracker] REDIRECT from=${originalId} to=${redirectedId} reason=stale_id_in_abortSession`)
        sessionId = redirectedId
        session = this.sessions.get(sessionId)
      }
    }
    if (!session) return

    console.log(`[AgentManager] Aborting session ${sessionId}`)

    // Stop polling for this session
    this.stopAdapterPolling(sessionId)

    // Abort via adapter
    const adapter = this.getAdapter(session.agentId, session.taskId)
    if (adapter) {
      try {
        const sessionConfig = await this.buildSessionConfig(session.agentId, session.taskId, session.workspaceDir)
        await adapter.abortPrompt(sessionId, sessionConfig)
      } catch (error) {
        console.error(`[AgentManager] Error aborting adapter session:`, error)
      }
    }

    session.status = 'idle'
    // Don't change task status on abort - preserve current state
    this.sendToRenderer('agent:status', {
      sessionId,
      agentId: session.agentId,
      taskId: session.taskId,
      status: 'idle'
    })
  }

  /**
   * Releases the backend session behind a tracked session, without touching task
   * status or renderer state.
   *
   * Dropping a session from `this.sessions` is not enough: the backend session
   * owns the agent CLI process and its MCP stdio children, and after the drop no
   * handle to them is left, so they run until the app quits. Callers that finish
   * a session on their own terms (triage, learning) use this to release it.
   */
  private async releaseAdapterSession(sessionId: string, reason: string): Promise<void> {
    const session = this.sessions.get(sessionId)
    if (!session) return

    // Defensive close, independent of the agent:status broadcast hook: both
    // callers of this method (triage completion, learn-from-session) release
    // the backend session without necessarily going through a 'working' ->
    // other status broadcast first. No-op if nothing is open (the common
    // case — the session was already idle, or excluded).
    this.closeAgentRunInterval(sessionId, Date.now(), reason)
    this.promptSuggestions.endSession(sessionId)

    this.stopAdapterPolling(sessionId)
    const adapter = session.adapter ?? this.getAdapter(session.agentId, session.taskId)
    if (!adapter) return
    try {
      const sessionConfig = await this.buildSessionConfig(session.agentId, session.taskId, session.workspaceDir)
      await adapter.destroySession(sessionId, sessionConfig)
      console.log(`[AgentManager] Released backend session ${sessionId} (${reason})`)
    } catch (error) {
      console.error(`[AgentManager] Error releasing backend session ${sessionId} (${reason}):`, error)
    }
  }

  /**
   * Fully destroys the session — stops polling, removes from map.
   * @param resetTaskStatus - If true, resets task status to NotStarted (default: true)
   */
  async stopSession(sessionId: string, resetTaskStatus: boolean = true): Promise<void> {
    const session = this.sessions.get(sessionId)
    if (!session) {
      console.log(`[AgentManager] Session ${sessionId} not found`)
      return
    }

    console.log(`[AgentManager] Destroying session ${sessionId} (resetTaskStatus=${resetTaskStatus})`)
    analytics()?.record('provider.session.stopped', {
      provider: getAgentProvider(this.db.getAgent(session.agentId)),
      resetTaskStatus
    })

    // Defensive close, independent of the agent:status broadcast hook: this
    // method's own final 'idle' broadcast (below) fires AFTER `this.sessions`
    // and `this.lastSentStatus` are already cleared, so the broadcast hook
    // has no session to look up and no real prevStatus to compare against by
    // then. Close here instead, while `session` is still known. No-op if
    // nothing is open (session was already idle, or excluded).
    this.closeAgentRunInterval(sessionId, Date.now(), 'stopped')
    this.promptSuggestions.endSession(sessionId)

    // Stop polling for this session
    this.stopAdapterPolling(sessionId)
    // Cancel any pending serverOverloaded retry — the session is going away.
    this.overloadRetryTracker.reset(sessionId)

    // Destroy via adapter
    const adapter = this.getAdapter(session.agentId, session.taskId)
    if (adapter) {
      try {
        const sessionConfig = await this.buildSessionConfig(session.agentId, session.taskId, session.workspaceDir)
        // A user Stop (resetTaskStatus) ends a runner session on the server.
        // Quit and the idle release only detach, so it resumes after a restart.
        if (resetTaskStatus && typeof adapter.endSession === 'function') await adapter.endSession(sessionId, sessionConfig)
        await adapter.destroySession(sessionId, sessionConfig)
      } catch (error) {
        console.error(`[AgentManager] Error destroying adapter session:`, error)
      }
    }

    // Clean up secret broker session
    if (session.secretSessionToken) {
      unregisterSecretSession(session.secretSessionToken)
      console.log(`[AgentManager] Unregistered secret session for ${sessionId}`)
    }

    // Eagerly clear dedup structures to free memory immediately (don't wait for GC)
    session.seenMessageIds.clear()
    session.seenPartIds.clear()
    session.partContentLengths.clear()

    this.sessions.delete(sessionId)
    this.lastSentStatus.delete(sessionId)
    this.schedulePowerSaveBlockerUpdate()
    console.log(`[SessionTracker] DESTROYED session=${sessionId} task=${session.taskId} resetStatus=${resetTaskStatus} reason=stop_session`)

    // Clean up any redirect entries pointing to this session
    for (const [oldId, newId] of this.sessionIdRedirects.entries()) {
      if (newId === sessionId) {
        this.sessionIdRedirects.delete(oldId)
      }
    }

    // Only reset task status if explicitly requested (e.g., user manually stopped, not app shutdown)
    // But never reset if task is already Completed
    if (resetTaskStatus) {
      const task = this.db.getTask(session.taskId)
      if (task?.status !== TaskStatus.Completed) {
        this.updateTaskFromLocalAgent(session.taskId, { status: TaskStatus.NotStarted })
      }
    }

    this.sendToRenderer('agent:status', {
      sessionId,
      agentId: session.agentId,
      taskId: session.taskId,
      status: 'idle'
    })
  }

  /**
   * Stops a session by taskId — used when the renderer's session mapping
   * is broken (Session: none) and the normal stop-by-sessionId path fails.
   */
  async stopByTaskId(taskId: string): Promise<{ sessionId: string | null }> {
    const found = this.findSessionByTaskId(taskId)
    if (!found) {
      console.log(`[AgentManager] stopByTaskId: no active session found for task ${taskId}`)
      return { sessionId: null }
    }
    console.log(`[AgentManager] stopByTaskId: found session ${found.sessionId} for task ${taskId}, stopping`)
    await this.stopSession(found.sessionId)
    return { sessionId: found.sessionId }
  }

  /**
   * Sends a message by taskId — used when the renderer's session mapping
   * is broken and the normal send-by-sessionId path can't resolve a sessionId.
   * Tries to find a live in-memory session first, then falls back to
   * sendMessage's built-in resume/create logic.
   */
  async sendByTaskId(
    taskId: string,
    message: string,
    attachments?: MessageAttachmentRef[],
    opts: { onSendError?: (error: unknown) => void } = {}
  ): Promise<{ sessionId: string | null; newSessionId?: string }> {
    const result = await this.continueTask(taskId, message, attachments, { caller: 'sendByTaskId', onSendError: opts.onSendError })
    return { sessionId: result.newSessionId, ...result }
  }

  async sendMessage(
    sessionId: string,
    message: string,
    taskId?: string,
    agentId?: string,
    attachments?: MessageAttachmentRef[],
    opts: { automatic?: boolean } = {}
  ): Promise<{ newSessionId?: string }> {
    const found = this.sessions.get(this.sessionIdRedirects.get(sessionId) || sessionId)
    const resolvedTaskId = taskId || found?.taskId
    if (resolvedTaskId) {
      const result = await this.continueTask(resolvedTaskId, message, attachments, { ...opts, agentId, caller: 'sendMessage' })
      return found && this.sessions.get(result.newSessionId) === found ? {} : result
    }
    throw new Error(`Session not found: ${sessionId}`)
  }

  /**
   * Handles errors from fire-and-forget doSendAdapterMessage calls.
   * Sends error status AND the real message to the renderer so the transcript
   * shows why the send failed (instead of a generic "session did not start")
   * and the user can retry with "continue". The session stays recoverable:
   * the next send clears the error state (see doSendAdapterMessage).
   */
  private handleSessionError(sessionId: string, session: AgentSession, err: unknown): void {
    const message = err instanceof Error ? err.message : String(err)
    console.error(`[AgentManager] Session ${sessionId} error:`, message)
    session.status = 'error'
    this.sendToRenderer('agent:output', {
      sessionId,
      taskId: session.taskId,
      type: 'message',
      data: {
        id: `send-error-${Date.now()}`,
        role: 'system',
        content: `Could not send the message: ${message}\n\nThe session is still here. Retry with Continue. If the error persists, use Restart to start a new session with prior context.`,
        partType: 'error'
      }
    })
    this.sendToRenderer('agent:status', {
      sessionId,
      agentId: session.agentId,
      taskId: session.taskId,
      status: 'error'
    })
  }

  /**
   * Schedules an exponential-backoff retry for a session that just hit a
   * provider "at capacity" error — called both from the ERROR branch of
   * pollSingleSession (the error arrived via polling, after sendPrompt had
   * already returned) and from startAdapterSession's sendPrompt catch (the
   * provider rejected the very first turn outright). Marks the session
   * 'error', stops polling, and shows a "Retrying automatically…" notice.
   *
   * Returns false when overloadRetryTracker's attempt cap has already been
   * reached — the caller should then fall through to its normal terminal-
   * error handling instead of retrying again.
   */
  private scheduleOverloadRetry(
    sessionId: string,
    taskId: string,
    agentId: string,
    errorMessage: string | undefined,
    dedupeAgainst?: Array<{ content: string; partType?: string; receivedAt?: number }>
  ): boolean {
    const session = this.sessions.get(sessionId)
    if (!session) return false

    const scheduled = this.overloadRetryTracker.scheduleRetry(sessionId, () => {
      void this.retryOverloadedSession(sessionId)
    })
    if (!scheduled) return false

    console.log(`[AgentManager] serverOverloaded detected for ${sessionId}; scheduling retry ${scheduled.attempt + 1}/${MAX_OVERLOAD_RETRY_ATTEMPTS} in ${Math.round(scheduled.delayMs / 1000)}s`)
    session.status = 'error'
    session.pollingStarted = false
    if (!dedupeAgainst || !this.hasMatchingErrorMessage(dedupeAgainst, errorMessage)) {
      this.sendToRenderer('agent:output', {
        sessionId,
        taskId,
        type: 'message',
        data: {
          id: `overload-retry-${Date.now()}`,
          role: 'system',
          content: `${errorMessage || 'The provider reported it is at capacity.'}\n\nRetrying automatically in ${formatRetryDelay(scheduled.delayMs)} (attempt ${scheduled.attempt + 1}/${MAX_OVERLOAD_RETRY_ATTEMPTS}).`,
          partType: 'error'
        }
      })
    }
    this.sendToRenderer('agent:status', { sessionId, agentId, taskId, status: 'error' })
    this.stopAdapterPolling(sessionId)
    return true
  }

  /**
   * Fires when a scheduled serverOverloaded backoff timer elapses (see
   * scheduleOverloadRetry). Nudges the session with the same prompt that was
   * in flight when the provider reported it was at capacity, reusing
   * doSendAdapterMessage's existing error-recovery path (it clears the
   * 'error' status and restarts polling) — the same plumbing the tillDone
   * idle nudge uses to resend a continuation prompt.
   */
  private async retryOverloadedSession(sessionId: string): Promise<void> {
    const session = this.sessions.get(sessionId)
    if (!session || session.status !== 'error') {
      // The user already intervened (sent a message, stopped the session,
      // or the session is gone) — don't stomp on whatever state it's in now.
      console.log(`[AgentManager] Skipping serverOverloaded retry for ${sessionId}: session no longer in error state`)
      return
    }
    console.log(`[AgentManager] Retrying serverOverloaded session ${sessionId} with the same prompt`)
    try {
      await this.doSendAdapterMessage(session, sessionId, session.lastPromptText || 'continue', session.lastPromptAttachments, { redisplay: false })
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error)
      // The retried prompt can itself be rejected outright as serverOverloaded
      // (rather than being accepted and failing later via polling). Without
      // this, a direct rejection would consume the attempt scheduleRetry()
      // already counted and then fall straight to handleSessionError with no
      // further retry scheduled — escalation would silently stop after one
      // attempt. Keep going through the same capped backoff instead.
      if (isOverloadError(errorMessage) && this.scheduleOverloadRetry(sessionId, session.taskId, session.agentId, errorMessage)) {
        return
      }
      console.error(`[AgentManager] serverOverloaded retry failed for ${sessionId}:`, error)
      this.handleSessionError(sessionId, session, error)
    }
  }

  private async doSendAdapterMessage(
    session: AgentSession,
    sessionId: string,
    message: string,
    attachments?: MessageAttachmentRef[],
    opts: { redisplay?: boolean; automatic?: boolean } = {}
  ): Promise<void> {
    // A send (including /clear) makes any suggestion stale.
    this.promptSuggestions.clearTask(session.taskId)
    session.lastTurnAutomatic = opts.automatic === true
    if (session.status !== 'working') {
      session.heartbeatFilePresentAtTurnStart = this.hasHeartbeatFile(session.taskId)
      session.heartbeatDisableVersionAtTurnStart = this.db.getSetting(`heartbeat-manual-disable:${session.taskId}`)
    }
    session.autoAbortNotified = false
    if (!session.autoContinueSending) session.autoContinueCount = 0
    // Remember the prompt so an automatic serverOverloaded retry can nudge
    // the session with the exact same prompt (see retryOverloadedSession).
    session.lastPromptText = message
    session.lastPromptAttachments = attachments

    if (session.status === 'error') {
      // Check if this is an incompatible session error (non-recoverable)
      if (session.adapter) {
        const adapterStatus = await session.adapter.getStatus(sessionId, {} as SessionConfig)
        if (adapterStatus.message?.includes('INCOMPATIBLE_SESSION_ID')) {
          throw new Error('Session is in error state: incompatible session')
        }
      }
      // Allow recovery from non-fatal errors (e.g., rate limits)
      console.log(`[AgentManager] Clearing error state for session ${sessionId} to allow recovery`)
      session.status = 'working'
      // Reset polling flag so polling restarts with the new message
      session.pollingStarted = false
    }
    if (!session.adapter) throw new Error('Adapter not initialized')

    // Sync any attachments added mid-session into the workspace so
    // the agent can reference them immediately.
    if (session.workspaceDir && !this.runsOnRunner(session.agentId, session.taskId)) {
      this.syncAttachmentsToWorkspace(session.taskId, session.workspaceDir)
    }

    // Update status to working (but preserve AgentLearning if set)
    session.status = 'working'
    session.lastActivityAt = Date.now()
    const currentTask = this.db.getTask(session.taskId)
    if (currentTask?.status !== TaskStatus.AgentLearning && currentTask?.status !== TaskStatus.Triaging) {
      const updatedTask = this.updateTaskFromLocalAgent(session.taskId, { status: TaskStatus.AgentWorking })
      if (updatedTask?.status === TaskStatus.AgentWorking) {
        this.sendToRenderer('task:updated', {
          taskId: session.taskId,
          updates: { status: TaskStatus.AgentWorking }
        })
      }
    }
    this.sendToRenderer('agent:status', {
      sessionId,
      agentId: session.agentId,
      taskId: session.taskId,
      status: 'working'
    })

    // Record enterprise sync event: agent run started (follow-up message)
    // Each working→idle cycle is a separate agent run. Without this,
    // follow-up messages produce agent_run_completed without a matching started.
    if (this.enterpriseStateSync && currentTask && !session.isTriageSession && session.taskId !== 'mastermind-session' && !session.taskId.startsWith('heartbeat-')) {
      const agent = this.db.getAgent(session.agentId)
      this.enterpriseStateSync.recordAgentRunStarted(currentTask, agent?.name)
    }

    const userFacingMessage = this.buildDisplayMessage(message, attachments)

    // The first prompt of a natively resumed session carries no handoff. The
    // handoff is only sent if that prompt finds no session (see fallBackToHandoff).
    const nativeFirstPrompt = session.nativeResumeAwaitingAck === true
    // First message of a session that took over a reassigned task: announce the carried-over context.
    const onRunnerSend = this.runsOnRunner(session.agentId, session.taskId)
    const handoff = nativeFirstPrompt || onRunnerSend ? null : this.prepareContextHandoff(session.taskId, session.agentId)
    if (handoff?.announce) this.announceContextHandoff(sessionId, session.taskId, handoff)

    // Show user's message in UI
    if (opts.redisplay !== false) this.sendToRenderer('agent:output', {
      sessionId,
      taskId: session.taskId,
      type: 'message',
      data: {
        id: `user-message-${Date.now()}`,
        role: 'user',
        content: userFacingMessage,
        partType: 'text'
      }
    })

    // Build session config (includes secret broker fields if agent has secrets).
    // systemPrompt inside is task-agnostic and frozen — see buildSessionConfig.
    const sessionConfig = await this.buildSessionConfig(
      session.agentId,
      session.taskId,
      session.workspaceDir || process.cwd()
    )

    // Live chats skip startAdapterSession. Wait for any confirmed retirement
    // to be handled before sending the user's message, once, on the same chat.
    if (!opts.automatic && opts.redisplay !== false && this.enterpriseAuth &&
        sessionConfig.model?.startsWith(ENTERPRISE_AI_GATEWAY_PROVIDER_ID + '/')) {
      await this.enterpriseAuth.prepareGatewayMessage()
      if (this.sessions.get(sessionId) !== session) return
    }

    // Default lean; escalate to full when task-management failed to attach.
    // Re-checked on every send rather than trusting a value frozen at
    // start/resume: some adapters (e.g. Claude Code) only learn their real MCP
    // attach status after the session's first prompt has gone out, so the
    // escalation would otherwise never take effect for them. For adapters
    // whose attach status can't change turn-to-turn (or isn't reported at
    // all), this recomputes to the same value session.taskContextMode already
    // held, so it's a no-op there.
    const liveAttachFailures = AgentManager.getAdapterMcpAttachFailures(session.adapter, sessionId)
    const liveTaskContextMode: 'full' | 'lean' = liveAttachFailures.includes('task-management') ? 'full' : 'lean'
    session.taskContextMode = liveTaskContextMode

    // Send prompt via adapter. The task-context reminder is appended to the
    // *message*, not sessionConfig.systemPrompt — see buildTaskContextReminder
    // for why (caching: keeps systemPrompt frozen; reliability: message
    // content is what every adapter actually reads on every turn, unlike
    // systemPrompt which some adapters only consult when spawning a fresh
    // process). It's appended here, not shown in the UI (userFacingMessage
    // above), same treatment as the attachment-context block below.
    // Runner follow-ups carry only the user's text: local tools, attachment
    // paths and artifact instructions mean nothing there and web participants see them.
    let promptText = onRunnerSend ? message : this.buildMessageWithAttachmentContext(session, message, attachments)
    if (currentTask && !onRunnerSend) {
      promptText += this.buildTaskContextReminder(currentTask, liveTaskContextMode)
    }
    if (handoff) promptText = handoff.block + CONTEXT_HANDOFF_SEPARATOR + promptText
    const parts: MessagePart[] = [{ type: MessagePartType.TEXT, text: promptText }]
    // Set before the send: the backend can report "session not found" while the send is still in flight.
    if (nativeFirstPrompt) session.nativeResumeFirstPrompt = { message, attachments }
    try {
      await session.adapter.sendPrompt(sessionId, parts, sessionConfig)
      this.sessionResumeFailures.delete(session.taskId)
    } catch (error) {
      if (nativeFirstPrompt && isSessionGoneMessage(error instanceof Error ? error.message : String(error))) {
        await this.fallBackToHandoff(sessionId, session, message, attachments, error)
        return
      }
      throw error
    }
    if (handoff) this.completeContextHandoff(session.taskId)
    analytics()?.record('provider.turn.sent', {
      provider: getAgentProvider(this.db.getAgent(session.agentId)),
      model: sessionConfig.model,
      interactionMode: 'message',
      attachmentCount: attachments?.length ?? 0,
      hasInput: typeof message === 'string' && message.trim().length > 0
    })

    // Start polling if not already started (for Claude Code after resume)
    if (!session.pollingStarted) {
      console.log(`[AgentManager] Starting polling for session ${sessionId} (preserving dedup state)`)
      session.pollingStarted = true
      // Pass existing session so dedup state (seenMessageIds, seenPartIds) is preserved
      // from previous polling cycle — prevents old messages from being re-sent to renderer
      this.startAdapterPolling(sessionId, session.adapter, sessionConfig, undefined, session)
    }
  }

  async respondToPermission(
    sessionId: string,
    approved: boolean,
    message?: string,
    optionId?: string,
    responseType?: 'permission' | 'question',
    requestId?: string
  ): Promise<void> {
    let session = this.sessions.get(sessionId)

    // Fallback: session ID may have been re-keyed (temp → real) by pollSingleSession.
    // The renderer might still hold the stale temp ID. Check the redirect map.
    if (!session) {
      const redirectedId = this.sessionIdRedirects.get(sessionId)
      if (redirectedId) {
        console.log(`[AgentManager] Session ${sessionId} re-keyed, redirecting to ${redirectedId}`)
        console.log(`[SessionTracker] REDIRECT from=${sessionId} to=${redirectedId} reason=stale_id_in_respondToPermission`)
        sessionId = redirectedId
        session = this.sessions.get(sessionId)
      }
    }
    if (!session) throw new Error(`Session not found: ${sessionId}`)
    analytics()?.record('provider.request.responded', {
      provider: getAgentProvider(this.db.getAgent(session.agentId)),
      decision: approved ? 'approved' : 'rejected'
    })

    const adapter = this.getAdapter(session.agentId, session.taskId)

    // A runner approval is answered by Allow / Reject only, never by free text: a
    // message must be one of the options the runner offered. (Clients send the boolean
    // alone, or the option's label.) Questions still take typed answers.
    if (this.runsOnRunner(session.agentId, session.taskId) && responseType !== 'question' && message && message.trim()) {
      const pending = (adapter as unknown as { getPendingApproval?: (id: string) => { options: Array<{ name: string }> } | null })?.getPendingApproval?.(sessionId)
      const labels = (pending?.options ?? [{ name: 'Allow' }, { name: 'Reject' }]).map((o) => o.name.trim().toLowerCase())
      if (!labels.includes(message.trim().toLowerCase())) throw new Error('A runner approval is answered with Allow or Reject only.')
    }

    const approvalAdapter = adapter && 'respondToApproval' in adapter
      && typeof (adapter as unknown as AcpAgentAdapter).respondToApproval === 'function'

    // --- Question responses: pass structured answers ---
    // OpenCode implements both response methods. The renderer must identify a
    // question response so it does not go to the permission endpoint first.
    if (adapter && typeof adapter.respondToQuestion === 'function'
      && (responseType === 'question' || !approvalAdapter)) {
      if (!approved) {
        console.log(`[AgentManager] Question rejected for session ${sessionId}`)
        session.status = 'idle'
        this.sendToRenderer('agent:status', {
          sessionId, agentId: session.agentId, taskId: session.taskId, status: 'idle'
        })
        return
      }

      // Parse structured answers from message text
      // Format from renderer: "Header1: Answer1\nHeader2: Answer2" or single answer
      const answers: Record<string, string> = {}
      if (message) {
        const lines = message.split('\n')
        for (const line of lines) {
          const colonIdx = line.indexOf(':')
          if (colonIdx > 0) {
            answers[line.slice(0, colonIdx).trim()] = line.slice(colonIdx + 1).trim()
          } else {
            answers['answer'] = line.trim()
          }
        }
      }

      console.log(`[AgentManager] Responding to question via adapter for session ${sessionId}`)

      const adapterConfig = await this.buildSessionConfig(session.agentId, session.taskId, session.workspaceDir)
      const response = requestId
        ? await adapter.respondToQuestion(sessionId, answers, adapterConfig, requestId)
        : await adapter.respondToQuestion(sessionId, answers, adapterConfig)
      const handled = typeof response === 'object' ? response.handled : response
      if (handled === false) {
        console.log(`[AgentManager] Ignored stale question response for session ${sessionId}`)
        if (typeof response === 'object' && response.resolutionPart) {
          const part = response.resolutionPart
          this.sendToRenderer('agent:output', {
            sessionId,
            taskId: session.taskId,
            type: 'message',
            data: {
              id: part.id,
              role: part.role || 'assistant',
              content: part.content || part.text || '',
              partType: part.type,
              tool: part.tool,
              update: part.update,
            },
          })
        }
        return
      }

      // Update session and task state after the adapter accepts the response.
      session.status = 'working'
      const currentTask = this.db.getTask(session.taskId)
      if (currentTask?.status !== TaskStatus.AgentLearning) {
        const updatedTask = this.updateTaskFromLocalAgent(session.taskId, { status: TaskStatus.AgentWorking })
        if (updatedTask?.status === TaskStatus.AgentWorking) {
          this.sendToRenderer('task:updated', {
            taskId: session.taskId,
            updates: { status: TaskStatus.AgentWorking }
          })
        }
      }
      this.sendToRenderer('agent:status', {
        sessionId, agentId: session.agentId, taskId: session.taskId, status: 'working'
      })

      // Show user's answer in UI
      if (message) {
        this.sendToRenderer('agent:output', {
          sessionId,
          taskId: session.taskId,
          type: 'message',
          data: {
            id: `user-answer-${Date.now()}`,
            role: 'user',
            content: message,
            partType: 'text'
          }
        })
      }

      // Restart polling if it was stopped (session may have gone idle before answer)
      if (!session.pollingStarted && session.adapter) {
        console.log(`[AgentManager] Restarting polling after question answer for session ${sessionId}`)
        session.pollingStarted = true
        this.startAdapterPolling(sessionId, session.adapter, adapterConfig)
      }
      return
    }

    // --- ACP/OpenCode permission responses: use permission-style options ---
    if (approvalAdapter) {
      let selectedOption = optionId
      if (!selectedOption && message) {
        const answerMap: Record<string, string> = {
          'Always': 'approved-for-session',
          'Yes': 'approved',
          'No, provide feedback': 'abort',
          'No': 'abort'
        }
        selectedOption = answerMap[message] || (approved ? 'approved' : 'abort')
      }
      console.log(`[AgentManager] Responding to ACP adapter approval with: ${selectedOption}`)
      // OpenCode adapter returns boolean (true=handled, false=no permission found).
      // AcpAgentAdapter returns void. Cast to boolean|void to handle both.
      const handled = await (adapter as unknown as {
        respondToApproval: (sid: string, approved: boolean, opt?: string, requestId?: string) => Promise<boolean | void>
      }).respondToApproval(sessionId, approved, selectedOption, requestId)

      // Provider callbacks do not survive a restored session. Resolve the old
      // card immediately instead of approving a newer request or sending a
      // continuation into a session that is already idle.
      if (handled === false && requestId) {
        console.log(`[AgentManager] Ignored stale approval response for session ${sessionId}`)
        this.sendToRenderer('agent:output', {
          sessionId,
          taskId: session.taskId,
          type: 'message',
          data: {
            id: `question-${requestId}`,
            role: 'assistant',
            content: '',
            partType: 'question',
            tool: {
              name: 'permission',
              status: 'cancelled',
              requestId,
              output: 'This request expired when the session ended. Restart the turn to continue.'
            },
            update: true
          }
        })
        return
      }

      // If no pending permission was found (stale prompt after watchdog abort
      // or app restart), send a continuation message so the session recovers.
      // AcpAgentAdapter returns void (undefined), which won't match === false.
      if (handled === false && approved) {
        console.log(`[AgentManager] No pending permission found for ${sessionId}, sending continuation message to recover session`)
        this.doSendAdapterMessage(session, sessionId, 'continue', undefined, { automatic: true }).catch((err) => {
          console.error(`[AgentManager] Continuation message failed for session ${sessionId}:`, err)
          this.handleSessionError(sessionId, session!, err)
        })
      }
      return
    }

    console.warn(`[AgentManager] No adapter handler for permission response in session ${sessionId}`)
  }

  async stopAllSessions(): Promise<void> {
    console.log(`[AgentManager] Stopping all ${this.sessions.size} sessions`)
    analytics()?.record('provider.sessions.stopped_all', {
      sessionCount: this.sessions.size
    })

    // Stop the centralized polling coordinator first
    if (this.pollingTimer) {
      clearTimeout(this.pollingTimer)
      this.pollingTimer = null
    }
    this.pollingEntries.clear()

    // Stop the idle-session reaper sweep
    if (this.reaperTimer) {
      clearInterval(this.reaperTimer)
      this.reaperTimer = null
    }

    await Promise.allSettled(
      [...this.sessions.keys()].map((sessionId) => {
        // Don't reset task status during app shutdown - preserve current status
        return this.stopSession(sessionId, false)
      })
    )
  }

  getSessionStatus(sessionId: string): { status: string; agentId: string; taskId: string } | null {
    let session = this.sessions.get(sessionId)

    // Fallback: session ID may have been re-keyed (temp → real) by pollSingleSession.
    // The mobile client might still hold the stale temp ID. Check the redirect map.
    if (!session) {
      const redirectedId = this.sessionIdRedirects.get(sessionId)
      if (redirectedId) {
        session = this.sessions.get(redirectedId)
      }
    }

    if (!session) return null
    return { status: session.status, agentId: session.agentId, taskId: session.taskId }
  }


  getActiveSessionsForTask(taskId: string): string[] {
    const sessionIds: string[] = []
    for (const [sessionId, session] of this.sessions.entries()) {
      if (session.taskId === taskId && session.status !== 'error') {
        sessionIds.push(sessionId)
      }
    }
    return sessionIds
  }

  /**
   * True if any live session (not idle/error) belongs to an agent configured
   * for the given harness. Used by harness maintenance to warn that running
   * tasks keep the old binary until restarted — it never kills a session.
   */
  hasActiveSessionForCodingAgent(codingAgent: string): boolean {
    for (const session of this.sessions.values()) {
      if (session.status === 'idle' || session.status === 'error') continue
      const agent = this.db.getAgent(session.agentId)
      if (agent?.config?.coding_agent === codingAgent) return true
    }
    return false
  }

  /**
   * Tests an MCP server by speaking the MCP protocol directly
   * (JSON-RPC over stdio for local, HTTP POST for remote).
   */
  async testMcpServer(serverData: { name: string; type?: string; command?: string; args?: string[]; url?: string; headers?: Record<string, string>; environment?: Record<string, string> }): Promise<{ status: 'connected' | 'failed'; error?: string; toolCount?: number; tools?: { name: string; description: string }[] }> {
    if (serverData.name === 'task-management') {
      return this.testTaskManagementMcpServer()
    }
    if (serverData.type === 'remote') {
      return this.testRemoteMcpServer(serverData)
    }
    return this.testLocalMcpServer(serverData)
  }

  /**
   * Probes the built-in task-management server where agents actually reach it:
   * the in-process HTTP endpoint (see buildTaskManagementMcpConfig).
   *
   * The stored row still carries a stdio command (`node task-management-mcp.js`
   * on macOS, because the packaged app disables Electron's RunAsNode fuse).
   * Spawning that command failed with "spawn node ENOENT" whenever no standalone
   * Node.js was on the PATH, so Settings showed the server as broken even
   * though no agent session ever uses that command.
   */
  private async testTaskManagementMcpServer(): Promise<{ status: 'connected' | 'failed'; error?: string; toolCount?: number; tools?: { name: string; description: string }[] }> {
    const apiPort = (await waitForTaskApiServer()) ?? getTaskApiPort()
    if (!apiPort) {
      return { status: 'failed', error: 'Task API server is not running' }
    }
    return this.testRemoteMcpServer({ name: 'task-management', url: buildTaskMcpUrl(apiPort) })
  }

  private testLocalMcpServer(serverData: { name: string; command?: string; args?: string[]; environment?: Record<string, string> }): Promise<{ status: 'connected' | 'failed'; error?: string; errorDetail?: string; toolCount?: number; tools?: { name: string; description: string }[] }> {
    if (!serverData.command) {
      return Promise.resolve({ status: 'failed', error: 'No command specified' })
    }

    return new Promise((resolve) => {
      let resolved = false
      const finish = (result: { status: 'connected' | 'failed'; error?: string; errorDetail?: string; toolCount?: number; tools?: { name: string; description: string }[] }): void => {
        if (resolved) return
        resolved = true
        clearTimeout(timer)
        try { proc.kill('SIGTERM') } catch {}
        resolve(result)
      }

      const timer = setTimeout(() => {
        finish({ status: 'failed', error: 'Connection timeout (30s)' })
      }, 30000)

      // Spawn directly with args array (no shell quoting) to avoid Windows single-quote issues.
      // Only use shell mode for commands that need it (npx, .cmd/.bat wrappers).
      const needsShell = /^(npx|uvx|bunx)\b/.test(serverData.command!) || (process.platform === 'win32' && /\.(cmd|bat)$/i.test(serverData.command!))
      const proc = spawn(serverData.command!, serverData.args || [], {
        stdio: ['pipe', 'pipe', 'pipe'],
        ...(needsShell ? { shell: true } : {}),
        env: { ...process.env, npm_config_yes: 'true', ...(serverData.environment || {}) }
      })

      // Every pipe needs an error listener before the first write. A server that
      // exits mid-probe must not crash the main process with EPIPE.
      guardChildStreams(proc, 'mcp-probe')

      let buffer = ''
      let stderrBuf = ''
      let phase: 'init' | 'tools' = 'init'

      proc.stderr.on('data', (chunk: Buffer) => {
        stderrBuf += chunk.toString()
      })

      const handleMessage = (msg: { id?: number; error?: { message?: string }; result?: { tools?: { name?: string; description?: string }[] } }): void => {
        if (msg.error) {
          finish({ status: 'failed', error: msg.error.message || JSON.stringify(msg.error) })
          return
        }

        if (phase === 'init' && msg.id === 1 && msg.result) {
          phase = 'tools'
          // Send initialized notification + tools/list request
          writeToChildStdin(proc, JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n', 'mcp-probe')
          writeToChildStdin(proc, JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) + '\n', 'mcp-probe')
        } else if (phase === 'tools' && msg.id === 2 && msg.result) {
          const rawTools = Array.isArray(msg.result.tools) ? msg.result.tools : []
          const tools = rawTools.map((t) => ({ name: t.name || '', description: t.description || '' }))
          finish({ status: 'connected', toolCount: tools.length, tools })
        }
      }

      proc.stdout.on('data', (chunk: Buffer) => {
        buffer += chunk.toString()
        // Parse newline-delimited JSON messages
        let idx: number
        while ((idx = buffer.indexOf('\n')) !== -1) {
          const line = buffer.slice(0, idx).trim()
          buffer = buffer.slice(idx + 1)
          if (!line) continue
          try { handleMessage(JSON.parse(line)) } catch {}
        }
        // Try parsing buffer as complete JSON (server may not send trailing newline)
        if (buffer.trim()) {
          try {
            const msg = JSON.parse(buffer.trim())
            buffer = ''
            handleMessage(msg)
          } catch {}
        }
      })

      proc.on('error', (err) => {
        finish({ status: 'failed', error: err.message })
      })

      proc.on('exit', (code) => {
        const lines = stderrBuf.trim().split('\n')
        // Find a line matching an error pattern (e.g. "TypeError: ...", "Error [ERR_...]: ...")
        const errorLine = lines.find((l) => /\bError\b/.test(l) && !/^\s+at /.test(l) && !/^Node\.js v/.test(l))
        const errMsg = errorLine?.trim() || `Process exited with code ${code}`
        const detail = stderrBuf.trim().replace(/\nNode\.js v.+$/, '').trim()
        finish({ status: 'failed', error: errMsg, errorDetail: detail || undefined })
      })

      // Send initialize
      writeToChildStdin(proc, JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'pf-desktop', version: '1.0.0' }
        }
      }) + '\n', 'mcp-probe')
    })
  }

  private async testRemoteMcpServer(serverData: { name: string; url?: string; headers?: Record<string, string> }): Promise<{ status: 'connected' | 'failed'; error?: string; toolCount?: number; tools?: { name: string; description: string }[] }> {
    if (!serverData.url) {
      return { status: 'failed', error: 'No URL specified' }
    }

    try {
      const headers: Record<string, string> = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...serverData.headers }

      // Inject enterprise JWT for servers hosted on the enterprise API
      if (this.enterpriseAuth) {
        try {
          const apiUrl = this.enterpriseAuth.getApiUrl()
          if (serverData.url.startsWith(apiUrl)) {
            const jwt = await this.enterpriseAuth.getJwt()
            headers['Authorization'] = `Bearer ${jwt}`
          }
        } catch { /* proceed without JWT — will likely get 401/403 */ }
      }

      // Try streamable HTTP — POST initialize directly
      const initRes = await fetch(serverData.url, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          jsonrpc: '2.0', id: 1, method: 'initialize',
          params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'pf-desktop', version: '1.0.0' } }
        }),
        signal: AbortSignal.timeout(10000)
      })

      if (!initRes.ok) {
        return { status: 'failed', error: `HTTP ${initRes.status}: ${initRes.statusText}` }
      }

      const contentType = initRes.headers.get('content-type') || ''

      if (contentType.includes('application/json')) {
        const initData = await initRes.json()
        if (initData.error) {
          return { status: 'failed', error: initData.error.message || 'Initialize failed' }
        }

        // Send initialized notification (fire-and-forget)
        fetch(serverData.url, {
          method: 'POST', headers,
          body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })
        }).catch(() => {})

        // Request tools
        const toolsRes = await fetch(serverData.url, {
          method: 'POST', headers,
          body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
          signal: AbortSignal.timeout(10000)
        })
        const toolsData = await toolsRes.json()
        const rawTools = Array.isArray(toolsData.result?.tools) ? toolsData.result.tools : []
        const tools = rawTools.map((t: { name?: string; description?: string }) => ({ name: t.name || '', description: t.description || '' }))
        return { status: 'connected', toolCount: tools.length, tools }
      }

      // Non-JSON response (SSE or other) — server is reachable but uses SSE transport
      return { status: 'connected' }
    } catch (error: unknown) {
      return { status: 'failed', error: error instanceof Error ? error.message : 'Connection failed' }
    }
  }


  async getProviders(serverUrl?: string, directory?: string, backendType?: string): Promise<{ providers: { id: string; name: string; [key: string]: unknown }[]; default: Record<string, string> } | null> {
    try {
      return await this.fetchProviders(serverUrl, directory, backendType, false)
    } catch (error: unknown) {
      console.log('[AgentManager] Could not get providers:', error instanceof Error ? error.message : error)
      return null
    }
  }

  /**
   * Connection check for the Settings > Agents status badge. Unlike
   * getProviders it reports WHY the backend is unreachable (e.g. `opencode`
   * binary not on PATH, server exited on startup) instead of collapsing every
   * failure into null.
   */
  async testProvidersConnection(
    serverUrl?: string,
    backendType?: string
  ): Promise<
    | { success: true; providers: { id: string; name: string; [key: string]: unknown }[]; default: Record<string, string> }
    | { success: false; error: string }
  > {
    try {
      const result = await this.fetchProviders(serverUrl, undefined, backendType, true)
      if (!result) {
        return { success: false, error: 'Backend returned no provider list' }
      }
      return { success: true, providers: result.providers, default: result.default }
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error)
      console.log('[AgentManager] Provider connection check failed:', message)
      return { success: false, error: message }
    }
  }

  private async fetchProviders(
    serverUrl: string | undefined,
    directory: string | undefined,
    backendType: string | undefined,
    strict: boolean
  ): Promise<{ providers: { id: string; name: string; [key: string]: unknown }[]; default: Record<string, string> } | null> {
    // Determine which server URL to use
    const baseUrl = serverUrl || (() => {
      const agents = this.db.getAgents()
      const defaultAgent = agents.find((a) => a.is_default) || agents[0]
      return defaultAgent?.server_url || DEFAULT_SERVER_URL
    })()

    // Identify the backend type: use the explicit parameter, fall back to default agent config
    const resolvedBackend = backendType || (() => {
      const agents = this.db.getAgents()
      const defaultAgent = agents.find((a) => a.is_default) || agents[0]
      return (defaultAgent?.config?.coding_agent as string) || CodingAgentType.OPENCODE
    })()

    // OpenCode, Pi and Cursor expose configurable providers/models.
    if (resolvedBackend !== CodingAgentType.OPENCODE && resolvedBackend !== CodingAgentType.PI && resolvedBackend !== CodingAgentType.CURSOR) {
      console.log(`[AgentManager] Backend "${resolvedBackend}" does not support provider listing, skipping`)
      return null
    }

    // Refresh the AI gateway virtual key before querying providers so the
    // OpenCode server config includes the Peakflo provider. This handles
    // plans activated after the initial tenant selection (same pattern as
    // startAdapterSession). Best-effort — fall back to the cached key.
    // Since this is user-initiated (settings UI), notify the adapter so it
    // pushes the updated config — this is safe because the user is in settings,
    // not actively running parallel tasks.
    if (this.enterpriseAuth) {
      try {
        await this.enterpriseAuth.refreshAiGatewayVirtualKey()
      } catch (err) {
        console.warn('[AgentManager] AI gateway key refresh before getProviders failed (will use cached key):', err)
      }
    }

    const adapter = this.getAdapterByType(resolvedBackend)
    if (!adapter?.getProviders) {
      console.log(`[AgentManager] Adapter for "${resolvedBackend}" does not support getProviders`)
      return null
    }

    // Push updated config to the server before querying providers. This is
    // user-initiated (settings UI) so it's safe to push even if sessions are
    // running — the user explicitly opened settings to change config.
    if (adapter.notifyConfigChanged) {
      try {
        await adapter.notifyConfigChanged()
      } catch {
        // notifyConfigChanged already logs; proceed with cached config
      }
    }

    if (strict && adapter.getProvidersOrThrow) {
      return await adapter.getProvidersOrThrow(baseUrl, directory)
    }
    return await adapter.getProviders(baseUrl, directory)
  }

  /**
   * Gets or creates an adapter by backend type (without requiring an agent ID).
   */
  private getAdapterByType(backendType: string): CodingAgentAdapter | null {
    const instanceId = harnessTypeOf(backendType) ? defaultHarnessInstanceId(backendType) : undefined
    const cacheKey = this.adapterCacheKey(backendType, instanceId)
    if (this.adapters.has(cacheKey)) {
      return this.adapters.get(cacheKey)!
    }

    let adapter: CodingAgentAdapter | null = null
    switch (backendType) {
      case CodingAgentType.OPENCODE:
        adapter = new OpencodeAdapter(this.db)
        break
      case CodingAgentType.CLAUDE_CODE:
        adapter = new ClaudeCodeAdapter()
        break
      case CodingAgentType.PI:
        adapter = new PiAdapter(this.db)
        break
      case CodingAgentType.CURSOR: {
        const cursorAdapter = new CursorSdkAdapter({ db: this.db })
        this.wireCursorLoginEvents(cursorAdapter)
        adapter = cursorAdapter
        break
      }
    }

    if (adapter) {
      if (adapter instanceof ClaudeCodeAdapter) {
        adapter.onWorkspaceEvent = (event) => this.sendToRenderer('agent:workspace-event', event)
      }
      this.wireUsageTracking(adapter, instanceId ?? defaultHarnessInstanceId(backendType))
      this.adapters.set(cacheKey, adapter)
    }
    return adapter
  }

  /** Forwards a Cursor SDK adapter's browser-login outcome to the renderer (Settings → Agents card). */
  private wireCursorLoginEvents(adapter: CursorSdkAdapter): void {
    adapter.onLoginComplete = (result) => {
      this.sendToRenderer('cursor:loginComplete', result)
    }
  }

  private getCursorAdapter(): CursorSdkAdapter | null {
    return this.getAdapterByType(CodingAgentType.CURSOR) as CursorSdkAdapter | null
  }

  /** "Am I signed in, as whom" for the Settings → Agents Cursor card. Always live, never cached. */
  async cursorAuthStatus(): Promise<{ authenticated: boolean; email?: string; reason?: string }> {
    const adapter = this.getCursorAdapter()
    if (!adapter) return { authenticated: false, reason: 'Cursor adapter unavailable' }
    return adapter.whoAmI()
  }

  /** Starts a Cursor browser sign-in; resolves with the URL to show (with explicit consent) before opening it. */
  async startCursorBrowserLogin(): Promise<{ url: string }> {
    const adapter = this.getCursorAdapter()
    if (!adapter) throw new Error('Cursor adapter unavailable')
    return adapter.startBrowserLogin()
  }

  /** Cancels an in-flight Cursor browser sign-in. */
  cancelCursorBrowserLogin(): void {
    this.getCursorAdapter()?.cancelBrowserLogin()
  }

  /** Forgets the stored Cursor browser-login credential. */
  async cursorLogout(): Promise<void> {
    await this.getCursorAdapter()?.logout()
  }

  /**
   * Builds instructions for the agent about output fields to fill.
   */
  private buildOutputFieldInstructions(fields: OutputFieldRecord[]): string {
    const lines: string[] = [
      '\n\n---',
      'When you complete this task, provide the following outputs.',
      'Include your answers in a JSON code block at the end of your final message.',
      'Use the exact field names as keys:\n'
    ]

    // Build example JSON
    const exampleObj: Record<string, string> = {}
    for (const field of fields) {
      const attrs: string[] = [field.type]
      if (field.required) attrs.push('required')
      if (field.multiple) attrs.push('multiple')
      if (field.options?.length) attrs.push(`options: ${field.options.join(', ')}`)

      lines.push(`- ${field.name} (${attrs.join(', ')})`)
      exampleObj[field.name] = field.type === 'file' ? '</absolute/path/to/file>' : `<${field.type} value>`
    }

    const hasFileFields = fields.some((f) => f.type === 'file')
    if (hasFileFields) {
      lines.push('\nFor file fields, return the absolute path to the file you created in the workspace.')
    }

    lines.push('\nExample output format (if you have ``` inside the output - escape with \\`\\`\\`):')
    lines.push('```json')
    lines.push(JSON.stringify(exampleObj, null, 2))
    lines.push('```')

    return lines.join('\n')
  }

  private resolveDefaultAgentId(): string | null {
    const agents = this.db.getAgents()
    const defaultAgent = agents.find((agent) => agent.is_default)
    return defaultAgent?.id ?? agents[0]?.id ?? null
  }

  private buildTriagePrompt(task: TaskRecord): string {
    return `You are triaging a new task. Your job is to analyze this task and assign the best agent, skills, repos, priority, and labels. Do NOT work on the task itself.

Task ID: ${task.id}
Title: ${task.title}
Description: ${task.description || '(none)'}
Type: ${task.type || 'general'}
Current Priority: ${task.priority || 'medium'}
Current Labels: ${JSON.stringify(task.labels || [])}
Current Output Fields: ${JSON.stringify(task.output_fields || [])}
Parent Task: ${task.parent_task_id ? `This is a subtask of task ${task.parent_task_id}` : 'None (top-level task)'}

IMPORTANT: For ALL task operations below, use ONLY the \`task-management\` MCP server tools (e.g. \`mcp__task-management__update_task\`, \`mcp__task-management__create_subtask\`). Do NOT use integration/sync tools like \`pf-workflo-integrations\` for updating tasks — those are for external system sync only.

Follow these steps:

1. Call \`find_similar_tasks\` with individual keywords extracted from the title/description. Pass them as space-separated words in \`title_keywords\` (e.g. "login bug fix" not the full title). Do NOT set \`completed_only\` — search all tasks so you find patterns even if tasks are still in progress.
2. Call \`list_agents\` to see available agents, their capabilities, and the current subscription plan usage of each agent's harness (\`usage_limits\`).
3. Call \`list_skills\` to see available skills.
4. Call \`list_repos\` to see known repositories.
5. Based on the similar tasks and available resources, determine:
   - The best agent_id to assign (REQUIRED — you must set this). Choose in this order:
     1. Fit comes first: the agent whose purpose, system prompt, MCP servers, skills and past similar tasks best match this task. Never pick a worse-fitting agent only because it has more headroom.
     2. Among agents that fit equally well, prefer the one whose \`usage_limits\` shows the lowest usage (highest \`headroom_percent\`). This matters most when usage is high: avoid agents at \`critical\` or \`exhausted\` level when an equally suitable agent has headroom.
     3. Treat \`unknown\` (including stale readings) as having headroom, but below a known \`low\` level.
     4. \`not_applicable\` means an API-key login billed per token: among equally suitable agents, prefer a subscription agent that still has headroom; use the API-key agent when subscription agents are \`critical\` or \`exhausted\`, or when it is the better fit.
   - Relevant skill_ids (if any match the task)
   - Appropriate repos (if the task relates to specific repositories)
   - Priority (critical/high/medium/low) — adjust if the current priority seems wrong
   - Labels — suggest relevant labels based on similar tasks
   - output_fields — define the expected structured outputs for this task. Think about what concrete deliverables or data the agent should produce. Each output field needs an id (snake_case), name (human-readable), and type (text, number, url, file, boolean, textarea, list, date, email, country, currency). Mark fields as required if they are essential. Examples:
     - A coding task might have: { id: "pr_url", name: "Pull Request URL", type: "url", required: true }
     - A research task might have: { id: "summary", name: "Summary", type: "textarea", required: true }
     - A review task might have: { id: "approved", name: "Approved", type: "boolean", required: true }
6. If the task is complex and clearly involves multiple distinct steps that would benefit from separate agents or sequential human review, create subtasks using \`create_subtask\` from the \`task-management\` MCP server. Each subtask should:
   - Have a clear, specific title describing one step
   - Be assigned to the most appropriate agent_id (REQUIRED for each subtask), using the same order: fit first, then the lowest current plan usage among equally suitable agents
   - Have relevant skill_ids assigned based on what skills match that subtask's work
   - Have repos set to the repositories relevant to that subtask (inherits from parent if not specified)
   - Include a description explaining the subtask's scope, expected output, and how it relates to other subtasks
   - Have output_fields defined to specify what structured data the subtask agent should produce
   - NOT overlap with other subtasks — each subtask should be a distinct, self-contained piece of work
   Only create subtasks when clearly needed — simple tasks should remain as single tasks.
   When creating subtasks, consider the order of execution and dependencies between them.
   Each subtask will run as a separate agent session with access to the parent task and sibling subtask outputs for coordination.
7. Call \`update_task\` ONCE with task_id "${task.id}" and all the values you determined. You MUST include agent_id and output_fields.
   If you created subtasks, the parent task's agent will coordinate the overall work.

Important:
- You MUST assign an agent_id to the parent task. If only one agent exists, assign that one.
- You MUST also assign an agent_id to each subtask you create.
- Do NOT change the task status — it will be handled automatically.
- Do NOT attempt to work on or solve the task. Only triage it.
- If no similar tasks exist, use your best judgment based on the title, description, and type.
- Be efficient — make your tool calls and finish quickly.
- If the task already has output_fields defined (from an external source), preserve them and only add additional fields if needed. Do not remove existing output fields.
- When creating subtasks, the parent task's agent will coordinate — subtask agents handle individual pieces.
- Subtask agents can see the parent task, all sibling subtasks' status/resolution/outputs, and sibling transcripts for coordination.
- NEVER use external integration MCP tools (like pf-workflo-integrations) for local task updates — always use task-management tools.`
  }

  /**
   * Extracts output field values from the last assistant message
   * and from the outputs directory on session completion.
   */
  private async extractOutputValues(sessionId: string): Promise<void> {
    const session = this.sessions.get(sessionId)
    if (!session?.adapter) return

    const task = this.db.getTask(session.taskId)
    if (!task?.output_fields || task.output_fields.length === 0) return

    console.log(`[AgentManager] Extracting output values for task ${session.taskId}`)

    try {
      // Use standardized getAllMessages from adapter
      let messages: SessionMessage[] = []

      if (session.adapter.getAllMessages) {
        messages = await session.adapter.getAllMessages(sessionId, {
          agentId: session.agentId,
          taskId: session.taskId,
          workspaceDir: session.workspaceDir || process.cwd()
        })
      } else {
        console.warn('[AgentManager] Adapter does not implement getAllMessages')
        return
      }

      if (messages.length === 0) {
        console.log('[AgentManager] No messages found')
        return
      }

      // Filter for assistant messages
      const assistantMessages = messages.filter((m) => m.role === 'assistant')
      let parsedValues: Record<string, unknown> = {}

      // Collect file paths from completed write/edit tool calls
      const writtenFiles: string[] = []
      for (const msg of assistantMessages) {
        if (!msg.parts) continue
        for (const part of msg.parts) {
          if (part.type !== 'tool' || part.state?.status !== 'completed') continue
          const toolName = (typeof part.tool === 'string' ? part.tool : part.tool?.name || '').toLowerCase()
          if (toolName === 'write' || toolName === 'edit' || toolName === 'create_file') {
            const input = (part.state?.input || {}) as Record<string, string | undefined>
            const filePath = input.file_path || input.path || input.filename
            if (filePath) writtenFiles.push(filePath)
          }
        }
      }
      if (writtenFiles.length > 0) {
        console.log(`[AgentManager] Found ${writtenFiles.length} written file(s):`, writtenFiles)
      }

      // Extract JSON block from ALL assistant text (search last message first, then earlier ones)
      for (let i = assistantMessages.length - 1; i >= 0; i--) {
        const msg = assistantMessages[i]
        if (!msg.parts) continue

        const fullText = msg.parts
          .filter((p) => p.type === 'text' && p.text)
          .map((p) => p.text)
          .join('\n')

        if (!fullText) continue

        const jsonMatch = fullText.match(/```json\s*\n?([\s\S]*?)\n?\s*```/)
          || fullText.match(/```\s*\n?([\s\S]*?)\n?\s*```/)

        if (jsonMatch) {
          const raw = jsonMatch[1].trim()
          try {
            parsedValues = JSON.parse(raw)
            break
          } catch (err) {
            // JSON truncated — extract complete key-value pairs via regex
            parsedValues = this.extractPartialJson(raw)
            if (Object.keys(parsedValues).length > 0) {
              break
            }
          }
        }
      }

      if (Object.keys(parsedValues).length === 0) {
        console.log(`[AgentManager] No JSON output block found in assistant messages`)
      }

      // Build lookup maps: name → value and id → value (case-insensitive name match)
      const byName = new Map<string, unknown>()
      const byId = new Map<string, unknown>()
      for (const [key, value] of Object.entries(parsedValues)) {
        byId.set(key, value)
        byName.set(key.toLowerCase(), value)
      }

      // Map parsed values to fields — match by name first, then by id
      const updatedFields = task.output_fields.map((field) => {
        const updated = { ...field }

        const valueByName = byName.get(field.name.toLowerCase())
        const valueById = byId.get(field.id)
        if (valueByName !== undefined) {
          updated.value = valueByName
        } else if (valueById !== undefined) {
          updated.value = valueById
        }

        // For file fields: use written file paths from tool calls
        if (field.type === 'file' && !updated.value && writtenFiles.length > 0) {
          updated.value = field.multiple ? writtenFiles : writtenFiles[0]
        }

        return updated
      })

      // Save updated output fields
      this.updateTaskFromLocalAgent(session.taskId, { output_fields: updatedFields })
      console.log(`[AgentManager] Extracted output values for task ${session.taskId}`)
    } catch (error) {
      console.error(`[AgentManager] Error extracting output values:`, error)
    }
  }

  /**
   * Extracts complete key-value pairs from truncated JSON.
   * Handles cases where LLM output was cut off mid-value.
   */
  private extractPartialJson(raw: string): Record<string, unknown> {
    const result: Record<string, unknown> = {}
    // Match "key": "value" pairs that are fully closed (string values)
    const stringPairs = raw.matchAll(/"([^"]+)"\s*:\s*"((?:[^"\\]|\\.)*)"/g)
    for (const m of stringPairs) {
      result[m[1]] = m[2].replace(/\\n/g, '\n').replace(/\\"/g, '"').replace(/\\\\/g, '\\')
    }
    // Match "key": number/boolean/null pairs
    const literalPairs = raw.matchAll(/"([^"]+)"\s*:\s*(true|false|null|-?\d+(?:\.\d+)?)\s*[,}\n]/g)
    for (const m of literalPairs) {
      result[m[1]] = JSON.parse(m[2])
    }
    return result
  }

  /**
   * Parses a SKILL.md file's raw content into name, description, and content.
   * Expected format: ---\nname: ...\ndescription: ...\n---\n\ncontent
   */
  private parseSkillMd(raw: string): { name: string; description: string; content: string; confidence?: number; uses?: number; last_used?: string | null; tags?: string[] } | null {
    const match = raw.match(/^---\s*\n([\s\S]*?)\n---\s*\n\n?([\s\S]*)$/)
    if (!match) return null

    const frontmatter = match[1]
    const content = match[2].trim()

    const nameMatch = frontmatter.match(/^name:\s*(.+)$/m)
    const descMatch = frontmatter.match(/^description:\s*(.+)$/m)
    if (!nameMatch) return null

    // Strip surrounding double quotes — writeSkillFiles now wraps values in
    // double quotes to prevent YAML parsing errors from colons/brackets.
    const stripQuotes = (v: string): string => {
      const t = v.trim()
      if (t.startsWith('"') && t.endsWith('"')) return t.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\')
      return t
    }
    const name = stripQuotes(nameMatch[1])
    const description = descMatch ? stripQuotes(descMatch[1]) : ''

    // Validate name pattern
    if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(name)) return null

    // Parse optional metadata
    const confidenceMatch = frontmatter.match(/^confidence:\s*([0-9.]+)$/m)
    const usesMatch = frontmatter.match(/^uses:\s*(\d+)$/m)
    const lastUsedMatch = frontmatter.match(/^lastUsed:\s*(.+)$/m)
    const tagsMatch = frontmatter.match(/^tags:\s*\n((?:  - .+\n?)+)/m)

    const confidence = confidenceMatch ? parseFloat(confidenceMatch[1]) : undefined
    const uses = usesMatch ? parseInt(usesMatch[1], 10) : undefined
    const last_used = lastUsedMatch ? lastUsedMatch[1].trim() : undefined

    let tags: string[] | undefined
    if (tagsMatch) {
      tags = tagsMatch[1]
        .split('\n')
        .map(line => line.trim().replace(/^- /, ''))
        .filter(Boolean)
    }

    return { name, description, content, confidence, uses, last_used, tags }
  }

  /**
   * Scans .opencode/skills/ in the session's workspace, compares with DB,
   * and creates/updates skills that have changed.
   */
  syncSkillsFromWorkspace(sessionId: string): { created: string[]; updated: string[]; unchanged: string[] } {
    const session = this.sessions.get(sessionId)
    if (!session?.workspaceDir) {
      console.log(`[AgentManager] syncSkillsFromWorkspace: no session or workspaceDir for ${sessionId} (sessions count: ${this.sessions.size})`)
      return { created: [], updated: [], unchanged: [] }
    }

    // Scan .claude/skills/ (Claude Code), .agents/skills/ (other agents), and .opencode/skills/ (legacy)
    const skillsDirs = [
      join(session.workspaceDir, '.claude', 'skills'),
      join(session.workspaceDir, '.agents', 'skills'),
      join(session.workspaceDir, '.opencode', 'skills')
    ].filter(existsSync)
    console.log(`[AgentManager] syncSkillsFromWorkspace: workspaceDir=${session.workspaceDir}, skillsDirs found=${skillsDirs.length}`, skillsDirs)
    if (skillsDirs.length === 0) {
      return { created: [], updated: [], unchanged: [] }
    }

    const result = { created: [] as string[], updated: [] as string[], unchanged: [] as string[] }
    const seen = new Set<string>()

    for (const skillsDir of skillsDirs) {
    let entries: string[]
    try {
      entries = readdirSync(skillsDir)
    } catch {
      continue
    }

    for (const entry of entries) {
      const entryPath = join(skillsDir, entry)
      let skillFile: string
      let fallbackName: string | undefined

      try {
        const st = statSync(entryPath)
        if (st.isDirectory()) {
          // .opencode/skills/<name>/SKILL.md
          skillFile = join(entryPath, 'SKILL.md')
          if (!existsSync(skillFile)) continue
          fallbackName = entry.replace(/_/g, '-')
        } else if (entry.endsWith('.md')) {
          // .opencode/skills/<name>.md (flat file)
          skillFile = entryPath
          fallbackName = entry.replace(/\.md$/, '').replace(/_/g, '-')
        } else {
          continue
        }
      } catch {
        continue
      }

      let raw: string
      try {
        raw = readFileSync(skillFile, 'utf-8')
      } catch {
        continue
      }

      // Try frontmatter parse; fall back to deriving name from filename
      let parsed = this.parseSkillMd(raw)
      if (!parsed && fallbackName && /^[a-z0-9]+(-[a-z0-9]+)*$/.test(fallbackName)) {
        parsed = { name: fallbackName, description: '', content: raw.trim() }
      }
      if (!parsed) continue
      if (seen.has(parsed.name)) continue
      seen.add(parsed.name)

      const existing = this.db.getSkillByName(parsed.name)
      if (existing) {
        // Check if any field changed
        const contentChanged = existing.content !== parsed.content
        const descChanged = existing.description !== parsed.description
        const confidenceChanged = parsed.confidence !== undefined && existing.confidence !== parsed.confidence
        const usesChanged = parsed.uses !== undefined && existing.uses !== parsed.uses
        const lastUsedChanged = parsed.last_used !== undefined && existing.last_used !== parsed.last_used
        const tagsChanged = parsed.tags !== undefined && JSON.stringify(existing.tags) !== JSON.stringify(parsed.tags)

        if (contentChanged || descChanged || confidenceChanged || usesChanged || lastUsedChanged || tagsChanged) {
          this.db.updateSkill(existing.id, {
            description: parsed.description,
            content: parsed.content,
            ...(parsed.confidence !== undefined && { confidence: parsed.confidence }),
            ...(parsed.uses !== undefined && { uses: parsed.uses }),
            ...(parsed.last_used !== undefined && { last_used: parsed.last_used }),
            ...(parsed.tags !== undefined && { tags: parsed.tags })
          })
          result.updated.push(parsed.name)
        } else {
          result.unchanged.push(parsed.name)
        }
      } else {
        this.db.createSkill({
          name: parsed.name,
          description: parsed.description,
          content: parsed.content,
          confidence: parsed.confidence,
          uses: parsed.uses,
          last_used: parsed.last_used,
          tags: parsed.tags
        })
        result.created.push(parsed.name)
      }
    }
    } // end skillsDirs loop

    console.log(`[AgentManager] Skill sync: created=${result.created.length}, updated=${result.updated.length}, unchanged=${result.unchanged.length}`)
    return result
  }

  /**
   * Finds the session for a given taskId and syncs skills from its workspace.
   */
  syncSkillsForTask(taskId: string): { created: string[]; updated: string[]; unchanged: string[] } {
    for (const [sessionId, session] of this.sessions.entries()) {
      if (session.taskId === taskId) {
        return this.syncSkillsFromWorkspace(sessionId)
      }
    }
    return { created: [], updated: [], unchanged: [] }
  }

  /**
   * Syncs skills from workspace and cleans up session.
   * Does NOT change task status at any point.
   */
  async learnFromSession(sessionId: string, _feedbackMessage: string): Promise<{ created: string[]; updated: string[]; unchanged: string[] }> {
    const session = this.sessions.get(sessionId)
    if (!session) {
      return { created: [], updated: [], unchanged: [] }
    }

    console.log(`[AgentManager] Learning from session ${sessionId}`)

    // Sync skills from workspace
    const result = this.syncSkillsFromWorkspace(sessionId)

    // Clean up session without changing task status. Release the backend session
    // too, so the agent CLI process and its MCP stdio children stop instead of
    // running on untracked until the app quits.
    await this.releaseAdapterSession(sessionId, 'learn_from_session')
    this.sessions.delete(sessionId)
    this.schedulePowerSaveBlockerUpdate()
    console.log(`[AgentManager] Learning complete for session ${sessionId}:`, result)
    return result
  }

  /**
   * Register an external listener that receives all events sent to the renderer.
   * Used by the mobile API server to broadcast via WebSocket.
   */
  addExternalListener(fn: (channel: string, data: unknown) => void): void {
    this.externalListeners.push(fn)
  }

  /**
   * Register an in-process listener for the full records of changed transcript
   * parts. `transcript:changed` itself only carries deltas (appended text), so
   * consumers that read whole parts (voice) subscribe here instead.
   */
  addTranscriptPartsListener(fn: (taskId: string, parts: TranscriptPartRecord[]) => void): void {
    this.transcriptPartsListeners.push(fn)
  }

  private hasHeartbeatFile(taskId: string): boolean {
    try {
      return existsSync(join(this.db.getWorkspaceDir(taskId), 'heartbeat.md'))
    } catch (err) {
      console.error(`[AgentManager] Error checking heartbeat.md for task ${taskId}:`, err)
      return false
    }
  }

  private canRunHeartbeatForTask(taskId: string): boolean {
    const task = this.db.getTask(taskId)
    if (!task?.heartbeat_enabled || isTaskClosed(task.status)) return false
    if (!task.parent_task_id) return true
    const parent = this.db.getTask(task.parent_task_id)
    return !parent || !isTaskClosed(parent.status)
  }

  /** Check whether the task workspace has useful heartbeat instructions. */
  private hasUsefulHeartbeatFile(taskId: string): boolean {
    try {
      const workspaceDir = this.db.getWorkspaceDir(taskId)
      const heartbeatPath = join(workspaceDir, 'heartbeat.md')
      if (!existsSync(heartbeatPath)) return false
      const content = readFileSync(heartbeatPath, 'utf-8').trim()
      return !!content && !/^(#[^\n]*\n?\s*)*$/.test(content)
    } catch (err) {
      console.error(`[AgentManager] Error reading heartbeat.md for task ${taskId}:`, err)
      return false
    }
  }

  /** True when the task has a parent and that parent is completed, cancelled or expired. */
  private isParentClosed(parentTaskId: string | null | undefined): boolean {
    if (!parentTaskId) return false
    const parent = this.db.getTask(parentTaskId)
    return !!parent && isTaskClosed(parent.status)
  }

  /** Auto-enable only when the agent added a useful heartbeat file in this turn. */
  private autoEnableHeartbeat(session: AgentSession): void {
    const taskId = session.taskId
    if (session.heartbeatFilePresentAtTurnStart !== false || !this.hasUsefulHeartbeatFile(taskId)) return
    if (session.heartbeatDisableVersionAtTurnStart !== this.db.getSetting(`heartbeat-manual-disable:${taskId}`)) return

    const task = this.db.getTask(taskId)
    if (!task || isTaskClosed(task.status) || this.isParentClosed(task.parent_task_id)) return

    const defaultInterval = parseInt(this.db.getSetting('heartbeat_default_interval') || '30', 10)
    const nextCheck = new Date(Date.now() + defaultInterval * 60_000)
    this.updateTaskFromLocalAgent(taskId, {
      heartbeat_enabled: true,
      heartbeat_interval_minutes: defaultInterval,
      heartbeat_next_check_at: nextCheck.toISOString()
    })
    console.log(`[AgentManager] Auto-enabled heartbeat for task ${taskId} (new heartbeat.md)`)
  }

  /** Part types that are absorbed by clients (never rendered as messages) —
   *  not worth persisting in the durable transcript. */
  private static readonly EPHEMERAL_PART_TYPES = new Set(['step-start', 'step-finish', 'system-status'])

  /**
   * Write-through persistence for the durable transcript projection.
   * Called for every agent:output / agent:output-batch emission — the single
   * chokepoint where live streaming output is ingested into the durable log.
   *
   * Upserts are keyed by stable part id (idempotent), so re-emitting an already
   * persisted part is a no-op. Historical seeding for sessions that predate the
   * store is handled separately by the one-time backfill
   * (backfillTranscriptProjection), which writes directly to the projection.
   */
  private persistTranscriptEvent(channel: string, data: unknown): void {
    if (!data || typeof data !== 'object') return
    const event = data as {
      taskId?: string
      messages?: Array<{ id?: string; role?: string; content?: string; partType?: string; tool?: unknown; questions?: unknown; todos?: unknown; taskProgress?: unknown; receivedAt?: number }>
      data?: { id?: string; role?: string; content?: string; partType?: string; tool?: unknown; questions?: unknown; todos?: unknown; taskProgress?: unknown; receivedAt?: number }
    }
    const taskId = event.taskId
    if (!taskId) return

    const rawParts = channel === 'agent:output-batch'
      ? (event.messages || [])
      : (event.data ? [event.data] : [])

    const parts = rawParts
      .filter((p) => p && p.id)
      .filter((p) => !p.partType || !AgentManager.EPHEMERAL_PART_TYPES.has(p.partType))
      .filter((p) => (p.content && p.content.length > 0) || p.tool || p.questions || p.todos || p.taskProgress)
      .map((p) => ({
        id: p.id as string,
        role: p.role,
        content: p.content,
        partType: p.partType,
        tool: p.tool,
        payload: (p.questions || p.todos || p.taskProgress)
          ? { questions: p.questions, todos: p.todos, taskProgress: p.taskProgress }
          : undefined,
        receivedAt: p.receivedAt
      }))

    if (parts.length > 0) {
      const result = this.db.upsertTranscriptParts(taskId, parts)
      if (!result) return
      const { maxRev, changedPartIds } = result
      // Event-sourced push: notify clients of the delta (the parts just written),
      // applied idempotently by part id on the client. This is BOTH the durable
      // update and the low-latency streaming path — a single authoritative source.
      if (changedPartIds.length > 0) {
        const prevRev = maxRev - changedPartIds.length
        this.emitTranscriptChanged(taskId, prevRev, maxRev)
      }
    }
  }

  /**
   * Emit a transcript delta directly to clients (NOT via sendToRenderer — that
   * would recurse through persistTranscriptEvent). The renderer/mobile apply
   * these parts into their projection cache by id; order/dedup are guaranteed by
   * the cache being keyed on part id and sorted by created_at.
   */
  private emitTranscriptChanged(taskId: string, sinceRev: number, maxRev: number): void {
    const pending = this.pendingTranscriptChanged.get(taskId)
    this.pendingTranscriptChanged.set(taskId, {
      sinceRev: pending ? Math.min(pending.sinceRev, sinceRev) : sinceRev,
      maxRev: pending ? Math.max(pending.maxRev, maxRev) : maxRev
    })

    if (this.transcriptChangedTimer) return
    this.transcriptChangedTimer = setTimeout(() => {
      this.transcriptChangedTimer = null
      this.flushTranscriptChanged()
    }, AgentManager.TRANSCRIPT_CHANGED_FLUSH_MS)
  }

  private flushTranscriptChanged(): void {
    const pending = this.pendingTranscriptChanged
    this.pendingTranscriptChanged = new Map()
    for (const [taskId, range] of pending) this.flushTranscriptChangedRange(taskId, range)
  }

  /** Send a task's queued changes now (before a resync read, so the read and
   *  the stream position agree). */
  private flushTranscriptChangedFor(taskId: string): void {
    const range = this.pendingTranscriptChanged.get(taskId)
    if (!range) return
    this.pendingTranscriptChanged.delete(taskId)
    this.flushTranscriptChangedRange(taskId, range)
  }

  private flushTranscriptChangedRange(taskId: string, { sinceRev, maxRev: queuedMaxRev }: { sinceRev: number; maxRev: number }): void {
    const { parts, maxRev } = this.db.getTranscriptDelta(taskId, sinceRev)
    const effectiveMaxRev = Math.max(maxRev, queuedMaxRev)
    if (parts.length === 0 && effectiveMaxRev <= sinceRev) return
    this.sendTranscriptChangedNow(taskId, parts, effectiveMaxRev)
  }

  private sendTranscriptChangedNow(taskId: string, parts: TranscriptPartRecord[], maxRev: number): void {
    // Window and mobile get the same numbered delta: appended text for a part
    // that only grew, the whole part otherwise.
    const payload = this.transcriptEncoder.encode(taskId, parts, maxRev)
    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      this.mainWindow.webContents.send('transcript:changed', payload)
    }
    for (const fn of this.externalListeners) {
      try { fn('transcript:changed', payload) } catch { /* ignore */ }
    }
    for (const fn of this.transcriptPartsListeners) {
      try { fn(taskId, parts) } catch { /* ignore */ }
    }
    this.emitArtifactUpdatesFromParts(taskId, parts)
  }

  /**
   * Resync for a `transcript:changed` receiver (first bind, gap, reconnect):
   * the whole transcript, or the parts changed since `sinceRev`, plus the
   * stream position they are consistent with. Pending changes for the task are
   * sent first, so the receiver can apply the event with `seq + 1` next.
   *
   * `backfill: false` keeps the read pure for mobile readers (no one-time
   * history ingest, which writes to the projection).
   */
  async getTranscriptSync(taskId: string, sinceRev?: number, options: { backfill?: boolean } = {}): Promise<TranscriptSyncResult<TranscriptPartRecord>> {
    if (options.backfill !== false && !this.ingestedTasks.has(taskId)) {
      await this.backfillTranscriptProjection(taskId)
    }
    this.flushTranscriptChangedFor(taskId)
    const full = typeof sinceRev !== 'number'
    let parts: TranscriptPartRecord[]
    let maxRev: number
    if (full) {
      parts = this.db.getTranscriptParts(taskId)
      maxRev = parts.reduce((m, p) => Math.max(m, p.rev || 0), 0)
    } else {
      ({ parts, maxRev } = this.db.getTranscriptDelta(taskId, sinceRev))
    }
    return {
      taskId,
      epoch: this.transcriptEncoder.epoch,
      seq: this.transcriptEncoder.currentSeq(taskId),
      maxRev,
      full,
      parts
    }
  }

  /** Broadcast automatically discovered URL/screenshot artifacts. Durable file
   * workpieces are emitted directly by the task-management artifact tools;
   * generic repository Write/Edit calls must never create artifact identity. */
  private emitArtifactUpdatesFromParts(taskId: string, parts: ReturnType<DatabaseManager['getTranscriptParts']>): void {
    const prUrls = new Set<string>()
    for (const part of parts) {
      const url = pullRequestUrlFromTool(part.tool)
      if (url) prUrls.add(url)
    }
    for (const url of prUrls) {
      const number = url.match(/\/(\d+)$/)?.[1]
      this.sendArtifactUpdated({
        id: `${taskId}:${ArtifactType.PR}:${encodeURIComponent(url)}`,
        taskId,
        type: ArtifactType.PR,
        title: number ? `Pull request #${number}` : 'Pull request',
        url,
        updatedAt: Date.now(),
        reloadTrigger: 0
      })
    }

    const screenshotPaths = new Set<string>()
    for (const part of parts) {
      if (part.partType !== 'tool' || !part.tool || typeof part.tool !== 'object') continue
      const tool = part.tool as { name?: string; status?: string; input?: unknown; output?: unknown }
      const name = (tool.name || '').toLowerCase()
      const status = (tool.status || '').toLowerCase()
      const completed = ['success', 'succeeded', 'complete', 'completed'].includes(status)
      if (!completed || !name.includes('screenshot')) continue

      const parseRecord = (value: unknown): Record<string, unknown> | null => {
        if (value && typeof value === 'object') return value as Record<string, unknown>
        if (typeof value !== 'string' || !value.trim()) return null
        try {
          const parsed = JSON.parse(value)
          return parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : null
        } catch {
          return null
        }
      }
      const findPath = (record: Record<string, unknown> | null): string | undefined => {
        if (!record) return undefined
        for (const key of ['file_path', 'path', 'filename', 'notebook_path']) {
          const value = record[key]
          if (typeof value === 'string' && value.trim()) return value.trim()
        }
        return undefined
      }
      const path = findPath(parseRecord(tool.input)) || findPath(parseRecord(tool.output))
      if (path) screenshotPaths.add(path)
    }
    if (screenshotPaths.size === 0) return

    const workspaceDir = this.db.getWorkspaceDir(taskId)
    void Promise.all([...screenshotPaths].map((path) => inspectTaskArtifact(workspaceDir, path))).then((entries) => {
      for (const discovered of entries) {
        const entry = discovered && {
          ...discovered,
          title: discovered.path.split('/').pop() || discovered.title,
          workpieceKey: undefined
        }
        if (!entry) continue
        const artifact: Artifact = {
          id: `${taskId}:${entry.type}:${encodeURIComponent(entry.path)}`,
          taskId,
          type: entry.type,
          title: entry.title,
          path: entry.path,
          updatedAt: entry.updatedAt,
          reloadTrigger: Math.floor(entry.updatedAt)
        }
        this.sendArtifactUpdated(artifact)
      }
    }).catch((error) => {
      console.warn(`[AgentManager] Failed to refresh artifacts for task ${taskId}:`, error)
    })
  }

  private sendArtifactUpdated(artifact: Artifact): void {
    const artifactPayload = { taskId: artifact.taskId, artifact }
    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      this.mainWindow.webContents.send('artifact:updated', artifactPayload)
    }
    for (const fn of this.externalListeners) {
      try { fn('artifact:updated', artifactPayload) } catch { /* ignore */ }
    }
  }

  /** Setting written by the runner service when the user reassigns a runner task. */
  private static runnerFreshKey(taskId: string): string { return `enterprise-runner:fresh:${taskId}` }

  /**
   * The user's explicit "Reassign" of a runner task, if it has not been acted on
   * yet. It only ever applies to a task that runs on a runner: on any other task
   * it is stale (the user went back to This Mac or changed the agent) and is dropped,
   * so it can never replace a local session.
   */
  private pendingRunnerFresh(taskId: string, agentId: string): FreshSessionIntent | null {
    const key = AgentManager.runnerFreshKey(taskId)
    if (!this.db.getSetting(key)) return null
    if (this.runsOnRunner(agentId, taskId)) return { reason: 'user_restart', caller: 'reassign_runner' }
    this.db.deleteSetting(key)
    return null
  }

  /** A runner session that was deleted in Spaces is not a recoverable thread: say so plainly. */
  private runnerGoneError(taskId: string, agentId: string, error: unknown): Error | null {
    if (!(error instanceof Error) || error.name !== 'RunnerSessionGoneError' || !this.runsOnRunner(agentId, taskId)) return null
    const message = 'This session was deleted in Spaces. Start a new session, or reassign the task to another runner.'
    this.sessionResumeFailures.set(taskId, message)
    return new Error(message)
  }

  /** True when this task's running state lives on a runner (a session in flight or a live one). */
  isTaskSessionBusy(taskId: string): boolean {
    return !!this.findSessionByTaskId(taskId) || this.taskSessionOperations.has(taskId)
  }

  /** Runs `operation` under the task's session lock, like a resume or a start would. */
  runExclusive<T>(taskId: string, operation: () => Promise<T>): Promise<T> {
    return this.withTaskSessionLock(taskId, operation)
  }

  /**
   * The harness that owns a session started for this task now: where it runs, so a runner
   * session is `enterprise-runner` whatever the synced agent's own harness setting says.
   */
  private sessionHarnessFor(agentId: string, taskId: string): string {
    if (this.runsOnRunner(agentId, taskId)) return CodingAgentType.ENTERPRISE_RUNNER
    return this.db.getAgent(agentId)?.config?.coding_agent || 'opencode'
  }

  /**
   * Plans a resume using the saved session's harness before consulting handoff
   * markers. Legacy sessions without provenance retain the previous behavior.
   * With a marker, the agent changed since the session last ran: the same harness
   * under a shareable instance resumes natively, anything else continues by handoff.
   */
  private planResume(taskId: string, agentId: string, sessionId: string): ContinuationPlan {
    // A runner session is never replaced by a plan: it resumes from Spaces, or the
    // user restarts it. (No handoff is ever sent to a runner, so neither a marker nor
    // #734's harness check can apply to it.)
    if (this.runsOnRunner(agentId, taskId) && this.enterpriseRunnerRuntime?.service.isRunnerSession(taskId, sessionId)) return 'native-resume'
    // Session ownership survives edits to the agent's current backend. For old
    // installations only Pi paths identify their source unambiguously; UUIDs
    // are shared by several harnesses and must never be guessed.
    const source = this.db.getSetting(`session-harness:${sessionId}`)
      || (/[\\/]\.pi[\\/]agent[\\/]sessions[\\/].*\.jsonl$/i.test(sessionId) ? 'pi' : null)
    const target = this.sessionHarnessFor(agentId, taskId)
    const marker = parseContextHandoffMarker(this.db.getSetting(contextHandoffSettingKey(taskId)))
    if (source && source !== target) {
      // Keep the original source and delivery state across planning retries.
      if (!marker) {
        this.db.setSetting(contextHandoffSettingKey(taskId), JSON.stringify({
          fromAgentId: null, recordedAt: Date.now(), announced: false
        }))
      }
      return 'handoff'
    }
    if (!marker) return 'native-resume'
    const from = marker.fromAgentId ? this.db.getAgent(marker.fromAgentId) : undefined
    const to = this.db.getAgent(agentId)
    return planContinuation(
      { session_id: sessionId },
      from ? this.continuationAgent(from.id, from.config?.coding_agent) : null,
      this.continuationAgent(agentId, to?.config?.coding_agent),
      {
        // An existing session id is history in its own right, even when no transcript was stored.
        hasHistory: !!sessionId || this.db.getTranscriptParts(taskId).length > 0,
        // Reachability is only known once the first prompt is answered. A
        // missing session then falls back to a handoff (see fallBackToHandoff).
        sessionReachable: true,
        sessionsShared: this.sessionsShareHistory(from, to)
      }
    )
  }

  private continuationAgent(id: string, codingAgent: string | undefined): ContinuationAgent {
    return { id, codingAgent }
  }

  /**
   * Builds the handoff block when a task was moved to the agent that is starting
   * a session and its earlier conversation has not been handed over yet. Returns
   * null otherwise. Only the task's current agent receives the block, so a
   * session still running for the previous agent is left alone.
   */
  private prepareContextHandoff(taskId: string, agentId: string): PreparedContextHandoff | null {
    const key = contextHandoffSettingKey(taskId)
    const marker = parseContextHandoffMarker(this.db.getSetting(key))
    if (!marker) return null
    const task = this.db.getTask(taskId)
    if (!task || (task.agent_id !== agentId && !this.isTriageSessionTask(taskId, task))) return null
    if (marker.fromAgentId === agentId) {
      this.db.deleteSetting(key)
      return null
    }

    // This runs for a session that was NOT resumed natively: a new session, or a live one
    // started without a resume. A native resume consumes the marker before it gets here.
    // So a pending marker always means the backend session does not hold the conversation,
    // whatever session_id the task has now. The session id saved by a fresh start must not
    // make a same-harness handoff look native, so the reachability is always false here.
    const previous = marker.fromAgentId ? this.db.getAgent(marker.fromAgentId) : undefined
    const current = this.db.getAgent(agentId)
    const transcript = this.db.getTranscriptParts(taskId)
    const plan = planContinuation(
      { session_id: null },
      previous ? this.continuationAgent(previous.id, previous.config?.coding_agent) : null,
      this.continuationAgent(agentId, current?.config?.coding_agent),
      {
        hasHistory: transcript.length > 0,
        sessionReachable: false,
        sessionsShared: this.sessionsShareHistory(previous, current)
      }
    )
    if (plan !== 'handoff') {
      this.db.deleteSetting(key)
      return null
    }

    const budgetSetting = Number(this.db.getSetting(CONTEXT_HANDOFF_BUDGET_SETTING))
    const tokenBudget = Number.isFinite(budgetSetting) && budgetSetting > 0
      ? budgetSetting
      : CONTEXT_HANDOFF_DEFAULT_TOKEN_BUDGET

    const built: ContextHandoffResult | null = buildContextHandoff(transcript, {
      previousAgentLabel: previous
        ? `${previous.name} (${harnessLabel(previous.config?.coding_agent)})`
        : 'a previous agent',
      tokenBudget,
      // The task's own request, not the previous agent's startup prompt.
      request: { title: task.title, description: task.description }
    })
    if (!built) {
      this.db.deleteSetting(key)
      return null
    }
    console.log(`[AgentManager] Context handoff for task ${taskId} to ${current?.name ?? agentId}: ${built.carried} carried, ${built.omitted} omitted, ~${built.usedTokens} tokens`)
    return {
      block: built.text,
      carried: built.carried,
      omitted: built.omitted,
      previousAgentName: previous?.name ?? 'previous agent',
      announce: !marker.announced
    }
  }

  /** Shows the transcript note saying which context was carried over, once per handoff. */
  private announceContextHandoff(sessionId: string, taskId: string, handoff: PreparedContextHandoff): void {
    this.sendToRenderer('agent:output', {
      sessionId,
      taskId,
      type: 'message',
      data: {
        id: `context-handoff-${taskId}-${Date.now()}`,
        role: 'system',
        partType: 'context-handoff',
        content: `Context from ${handoff.previousAgentName} carried over (${handoff.carried} messages, ${handoff.omitted} omitted)`
      }
    })
    const key = contextHandoffSettingKey(taskId)
    const marker = parseContextHandoffMarker(this.db.getSetting(key))
    if (marker) this.db.setSetting(key, JSON.stringify({ ...marker, announced: true }))
  }

  /** Transcript note for a native continue under another harness instance. Shown once per marker. */
  private announceContinuedOn(sessionId: string, taskId: string, instanceLabel: string): void {
    this.sendToRenderer('agent:output', {
      sessionId,
      taskId,
      type: 'message',
      data: {
        id: `harness-instance-continued-${taskId}-${Date.now()}`,
        role: 'system',
        partType: 'harness-instance-continued',
        content: `Continued on ${instanceLabel}`
      }
    })
  }

  /** Called once the handoff has reached the adapter. Until then the marker stays, so a failed send is retried. */
  private completeContextHandoff(taskId: string): void {
    this.db.deleteSetting(contextHandoffSettingKey(taskId))
  }

  /**
   * Decides the first prompt of a natively resumed session from what the backend reports.
   *
   * - Acknowledged on assistant output, or on idle after the turn started (the
   *   result came back). BUSY alone does not count: Claude Code reports a
   *   missing session only after it has started the turn, so an early
   *   acknowledgement would drop the handoff.
   * - A session-gone error before the acknowledgement hands the task over: a new
   *   session starts with the carried context and the same message. No dialog.
   */
  private async settleNativeResume(
    sessionId: string,
    session: AgentSession,
    status: { type: string; message?: string },
    batchMessages: ReadonlyArray<{ role: string }>
  ): Promise<'pending' | 'acknowledged' | 'fell-back'> {
    if (batchMessages.some((message) => message.role === 'assistant')) {
      this.completeNativeResume(session)
      return 'acknowledged'
    }
    if (status.type === SessionStatusType.ERROR && isSessionGoneMessage(status.message) && session.nativeResumeFirstPrompt) {
      const pending = session.nativeResumeFirstPrompt
      try {
        await this.fallBackToHandoff(sessionId, session, pending.message, pending.attachments, status.message)
      } catch (error) {
        this.handleSessionError(sessionId, session, error)
      }
      return 'fell-back'
    }
    const entry = this.pollingEntries.get(sessionId)
    if (status.type === SessionStatusType.IDLE && entry?.hasSeenWork) {
      this.completeNativeResume(session)
      return 'acknowledged'
    }
    return 'pending'
  }

  /**
   * The backend accepted the first prompt of a natively resumed session, so the
   * session really holds the conversation. The handoff marker is no longer needed.
   */
  private completeNativeResume(session: AgentSession): void {
    session.nativeResumeAwaitingAck = false
    session.nativeResumeFirstPrompt = undefined
    this.db.deleteSetting(contextHandoffSettingKey(session.taskId))
  }

  /**
   * The first prompt of a natively resumed session found no session on the
   * backend (for example a missing session file, or a session that belongs to
   * another login). The task continues by handoff: a new session starts and the
   * same message is sent with the carried conversation. The session id is replaced
   * only by that new session, after the context is in the prompt.
   */
  private async fallBackToHandoff(
    sessionId: string,
    session: AgentSession,
    message: string,
    attachments: MessageAttachmentRef[] | undefined,
    cause: unknown
  ): Promise<void> {
    // A runner session is never replaced by a fallback: surface the error, keep the session.
    if (this.runsOnRunner(session.agentId, session.taskId)) throw cause instanceof Error ? cause : new Error(String(cause))
    const reason = cause instanceof Error ? cause.message : String(cause)
    console.warn(`[AgentManager] Native resume of ${sessionId} failed on its first prompt (${reason}); task ${session.taskId} continues by handoff`)
    session.nativeResumeAwaitingAck = false
    session.nativeResumeFirstPrompt = undefined
    const kind = sessionErrorClass(cause)
    if (kind !== 'thread_missing' && kind !== 'thread_incompatible') throw new Error('Session replacement requires a missing or incompatible thread')
    const newSessionId = await this.withTaskSessionLock(session.taskId, async () => {
      // A concurrent send may already have recovered this task.
      const current = this.findSessionByTaskId(session.taskId)
      if (current && current.session !== session) return current.sessionId
      await this.stopSession(sessionId, false)
      return this.resolveTaskSession(session.agentId, session.taskId, undefined, true, { reason: kind, caller: 'first_prompt' })
    })
    const next = this.sessions.get(newSessionId)
    if (!next) throw new Error('Failed to start a session for the handoff')
    // The user's message is already in the transcript, so it is not shown twice.
    await this.doSendAdapterMessage(next, newSessionId, message, attachments, { redisplay: false })
  }

  /**
   * Called after the user reassigns a task in the agent dropdown. Stops the
   * live session of the previous agent. The task's session_id was already
   * cleared by the database write, so the next session starts from a handoff.
   */
  async handleTaskAgentChanged(taskId: string): Promise<void> {
    this.promptSuggestions.clearTask(taskId)
    // A pending Reassign belonged to the previous agent.
    this.db.deleteSetting(AgentManager.runnerFreshKey(taskId))
    await this.stopByTaskId(taskId)
  }

  private sendToRenderer(channel: string, data: unknown): void {
    if (channel === 'task:updated' && data && typeof data === 'object') {
      const event = data as { taskId?: string; updates?: Record<string, unknown> }
      if (event.taskId && event.updates && serverTaskSnapshot(this.db, event.taskId)) {
        const updates = { ...event.updates }
        delete updates.status
        if (Object.keys(updates).length === 0) return
        data = { ...event, updates }
      }
    }
    // Status pushes here are often partial ({ status }). The database stamps
    // review_entered_at when a task enters review, so carry the review seen
    // fields along — otherwise clients would keep the previous round's
    // timestamps and show a fresh review as already seen.
    if (channel === 'task:updated' && data && typeof data === 'object') {
      const event = data as { taskId?: string; updates?: Record<string, unknown> }
      if (event.taskId && event.updates && 'status' in event.updates && !('review_entered_at' in event.updates)) {
        let current: TaskRecord | undefined
        try { current = this.db?.getTask?.(event.taskId) } catch { current = undefined }
        if (current && current.review_entered_at !== undefined) {
          data = {
            ...event,
            updates: { ...event.updates, review_entered_at: current.review_entered_at, review_seen_at: current.review_seen_at }
          }
        }
      }
    }
    // Durable transcript projection: persist every transcript part BEFORE any
    // client sees it. The main process owns the source of truth; renderer and
    // mobile hydrate from snapshots (transcript:get) instead of depending on
    // catching live events, so output produced while no view is bound
    // (background wake-ups, silently resumed sessions) is never lost.
    if (channel === 'agent:output' || channel === 'agent:output-batch') {
      try {
        this.persistTranscriptEvent(channel, data)
      } catch (err) {
        console.error('[AgentManager] Failed to persist transcript parts:', err)
      }
    }

    // The window renders the durable projection only (`transcript:changed`,
    // emitted by persistTranscriptEvent above). Nothing in the renderer listens
    // to raw `agent:output*`, and each batch re-sends the full text of every
    // growing part, so sending it here only cost structured-clone work on both
    // sides (about 2 MB per 20 KB streamed answer).
    const rendererConsumes = channel !== 'agent:output' && channel !== 'agent:output-batch'
    if (rendererConsumes && this.mainWindow && !this.mainWindow.isDestroyed()) {
      this.mainWindow.webContents.send(channel, data)
    }
    // Also notify external listeners (mobile API WebSocket)
    for (const fn of this.externalListeners) {
      try { fn(channel, data) } catch { /* ignore */ }
    }

    // Notify paired phones on run transitions and user questions.
    if ((channel === 'agent:output' || channel === 'agent:output-batch') && data && typeof data === 'object') {
      const output = data as { taskId?: string; sessionId?: string; data?: QuestionPart; messages?: QuestionPart[] }
      const parts = output.messages ?? (output.data ? [output.data] : [])
      const newQuestions = output.sessionId ? parts.filter(part => this.pushEvents.questionStarted(output.sessionId!, part)) : []
      if (output.taskId && newQuestions.length > 0) {
        const task = this.db.getTask(output.taskId)
        const parentClosed = this.isParentClosed(task?.parent_task_id)
        if (task && !parentClosed && !task.id.startsWith('heartbeat-') && task.id !== 'mastermind-session') {
          const isWindowInactive = !this.mainWindow || this.mainWindow.isDestroyed() || !this.mainWindow.isFocused()
          if (isWindowInactive) {
            for (let i = 0; i < newQuestions.length; i++) {
              void sendMobilePush(this.db, 'question', task.id, task.title).catch(error => console.error('[MobilePush] Send failed:', error))
            }
          }
        }
      }
    }

    // Show OS notification when agent transitions from working to idle/waiting_approval
    // and the app window is not focused
    if (channel === 'agent:status' && data && typeof data === 'object') {
      const { sessionId, status, taskId, agentId } = data as { sessionId?: string; status?: string; taskId?: string; agentId?: string }
      if (sessionId && status) {
        const prevStatus = this.lastSentStatus.get(sessionId)
        this.lastSentStatus.set(sessionId, status)
        if (taskId) this.promptSuggestions.noteStatus(sessionId, taskId, status)

        // agent_run_intervals: open on entering 'working', close on leaving it.
        // Only reachable while the session is still in `this.sessions` — the
        // one destroy path that deletes before this broadcast (stopSession)
        // closes its interval explicitly instead of relying on this hook.
        if (agentId && taskId && isAgentSessionStatus(status) && (prevStatus === undefined || isAgentSessionStatus(prevStatus))) {
          const liveSession = this.sessions.get(sessionId)
          if (liveSession) {
            const ctx = this.buildAgentRunContext(sessionId, agentId, taskId, !!liveSession.isTriageSession)
            this.recordAgentRunTransition(ctx, prevStatus as AgentSessionStatus | undefined, status, Date.now())
          }
        }

        const pushEvent = this.pushEvents.statusChanged(sessionId, prevStatus, status)
        const isWindowInactive = !this.mainWindow || this.mainWindow.isDestroyed() || !this.mainWindow.isFocused()
        if (pushEvent && taskId && isWindowInactive) {
          const task = this.db.getTask(taskId)
          const parentClosed = this.isParentClosed(task?.parent_task_id)
          if (task && !parentClosed && !taskId.startsWith('heartbeat-') && taskId !== 'mastermind-session') {
            void sendMobilePush(this.db, pushEvent, taskId, task.title).catch(error => console.error('[MobilePush] Send failed:', error))
          }
        }

        // Check ALL conditions BEFORE doing any DB/notification work.
        // Previously the sync db.getTask() call ran inside the notification
        // block but BEFORE checking if the window was inactive, blocking the
        // event loop on every status transition even when no notification was
        // needed.
        const isNotifiableTransition = prevStatus === SessionStatus.WORKING && (status === SessionStatus.IDLE || status === SessionStatus.WAITING_APPROVAL)
        const questionPending = this.pushEvents.hasPendingQuestion(sessionId)

        if (isNotifiableTransition && isWindowInactive) {
          try {
            if (Notification.isSupported()) {
              // Only hit the database when we actually need the title for a notification
              const task = taskId ? this.db.getTask(taskId) : undefined
              const taskTitle = task?.title

              // Skip notifications for subtasks whose parent task is already closed
              // (completed / cancelled / expired).
              if (this.isParentClosed(task?.parent_task_id)) {
                return
              }

              let title: string
              let body: string
              if (questionPending) {
                // The agent stopped to ask the user something. Say so instead of "finished".
                title = 'Agent has a question'
                body = taskTitle ? `"${taskTitle}" is waiting for your answer` : 'An agent is waiting for your answer'
              } else if (status === SessionStatus.WAITING_APPROVAL) {
                title = 'Agent needs approval'
                body = taskTitle ? `"${taskTitle}" is waiting for your approval` : 'An agent is waiting for your approval'
              } else {
                title = 'Agent finished'
                body = taskTitle ? `"${taskTitle}" is ready for review` : 'A task is ready for review'
              }

              const notification = new Notification({ title, body })
              notification.on('click', () => {
                if (this.mainWindow && !this.mainWindow.isDestroyed()) {
                  this.mainWindow.show()
                  this.mainWindow.focus()
                }
              })
              notification.show()
            }
          } catch (err) {
            console.error('[AgentManager] Failed to show OS notification:', err)
          }
        }
      }
    }
  }
}
