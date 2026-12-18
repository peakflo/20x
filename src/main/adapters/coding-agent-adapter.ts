/**
 * Adapter interface for coding agent backends.
 * Defines common operations that all coding agent implementations must support.
 */

import type { ReasoningEffort } from '../../shared/reasoning-effort'
import type { SpeedMode } from '../../shared/ultrafast'
import type { ProviderUsageLimits, ProviderUsageLimitsUpdate, UsageProvider } from '../../shared/usage'
import type { UsageBucket } from '../usage/usage-normalize'
import type { DiscreteUsageItem } from '../usage/usage-store'

export enum SessionStatusType {
  IDLE = 'idle',
  BUSY = 'busy',
  RETRY = 'retry',
  ERROR = 'error',
  WAITING_APPROVAL = 'waiting_approval'
}

export enum MessageRole {
  USER = 'user',
  ASSISTANT = 'assistant',
  SYSTEM = 'system'
}

export enum MessagePartType {
  TEXT = 'text',
  REASONING = 'reasoning',
  TOOL = 'tool',
  QUESTION = 'question',
  IMAGE = 'image',
  ERROR = 'error',
  /** Recoverable provider error: the backend is retrying the request itself. */
  RETRY = 'retry',
  TASK_PROGRESS = 'task_progress'
}

export interface McpServerConfig {
  name?: string
  type: 'stdio' | 'http' | 'sse'
  command?: string
  args?: string[]
  env?: Record<string, string>
  url?: string
  headers?: Record<string, string>
}

export interface SessionConfig {
  agentId: string
  taskId: string
  workspaceDir: string
  serverUrl?: string
  model?: string
  reasoningEffort?: ReasoningEffort
  speedMode?: SpeedMode
  systemPrompt?: string
  tools?: Record<string, boolean>
  promptAbort?: AbortController
  mcpServers?: Record<string, McpServerConfig>
  /** Claude Code auth method: 'subscription' (OAuth/Pro/Max) or 'api_key' (pay-per-use). Defaults to 'subscription'. */
  authMethod?: 'subscription' | 'api_key'
  /**
   * Home directory of the harness instance the session runs under: CODEX_HOME
   * for Codex, CLAUDE_CONFIG_DIR for Claude Code. Unset means the harness default.
   */
  harnessHome?: string
  permissionMode?: 'ask' | 'allow'
  sandboxMode?: 'read-only' | 'workspace-write' | 'danger-full-access'
  apiKeys?: {
    openai?: string
    anthropic?: string
    cursor?: string
  }
  /** Port of the local secret broker HTTP server */
  secretBrokerPort?: number
  /** Per-session token for authenticating with the secret broker */
  secretSessionToken?: string
  /** Absolute path to the secret-shell.sh wrapper script */
  secretShellPath?: string
  /** Decrypted secret env vars to inject directly into the agent process env.
   *  Used when the agent runtime doesn't respect $SHELL (e.g. Claude Code). */
  secretEnvVars?: Record<string, string>
  /** Whether the OpenCode tillDone runtime plugin should enforce todo completion for this session. */
  tillDone?: boolean
  /**
   * Labs "Suggest next prompt": ask the harness to predict the user's next
   * message after a turn. Only set for attended sessions (never for background
   * work). Read when the harness session starts.
   */
  suggestNextPrompt?: boolean
}

/**
 * Set on an ERROR status when the turn stopped because a subscription usage
 * limit was hit. `resetAt` is the ISO time the blocking window(s) reset, or
 * null when the provider did not report it (manual resume only).
 */
export interface UsageLimitStop {
  resetAt: string | null
}

export interface SessionStatus {
  type: SessionStatusType
  message?: string
  usageLimit?: UsageLimitStop
}

export interface SessionMessage {
  id: string
  role: MessageRole
  parts: MessagePart[]
}

export interface MessagePart {
  id?: string
  type: MessagePartType
  text?: string
  content?: string
  role?: 'user' | 'assistant' | 'system' // Message role
  tool?: {
    name: string
    status?: string
    title?: string
    description?: string
    input?: unknown
    output?: unknown
    error?: string
    requestId?: string
    questions?: unknown
    todos?: unknown
  }
  state?: {
    status?: string
    title?: string
    input?: unknown
    output?: unknown
    error?: string
  }
  update?: boolean // Mark as update to existing message
  realSessionId?: string // Real session ID from backend (for updating database)
  receivedAt?: number // Unix ms when this event was originally received (for replay timestamp preservation)
  taskProgress?: {
    taskId: string
    status: 'started' | 'running' | 'completed' | 'failed' | 'stopped'
    description: string
    lastToolName?: string
    summary?: string
    usage?: { total_tokens: number; tool_uses: number; duration_ms: number }
  }
}

/**
 * Cumulative token usage observed on a provider session (Claude Code, Codex).
 * Adapters report the provider's running totals as-is; the usage tracker turns
 * them into per-turn deltas against the last persisted totals for the session.
 */
export interface AdapterCumulativeUsageReport {
  kind?: 'cumulative'
  provider: UsageProvider
  /** Provider session / thread id the totals belong to. */
  providerSessionId: string
  taskId?: string
  agentId?: string
  /** Harness instance that produced the usage. Set by agent-manager. */
  instanceId?: string
  /**
   * True when this app created the provider session, so every token in its
   * running totals was consumed here. False for resumed sessions: if no
   * baseline was persisted for them yet (e.g. they predate usage tracking),
   * the first reading only establishes the baseline instead of attributing
   * the session's whole history to the current turn.
   */
  newSession: boolean
  buckets: UsageBucket[]
}

/**
 * Discrete usage items (OpenCode / Pi assistant messages, Cursor turns). Each
 * item carries a stable `sourceKey`; the tracker stores each key once, so
 * adapters may safely re-report items (repeated events, history replays).
 */
export interface AdapterDiscreteUsageReport {
  kind: 'discrete'
  provider: UsageProvider
  providerSessionId?: string
  taskId?: string
  agentId?: string
  /** Harness instance that produced the usage. Set by agent-manager. */
  instanceId?: string
  items: DiscreteUsageItem[]
}

export type AdapterUsageReport = AdapterCumulativeUsageReport | AdapterDiscreteUsageReport

/** A predicted next user message produced by a harness after a finished turn. */
export interface AdapterPromptSuggestion {
  sessionId: string
  text: string
}

/** Subscription plan-limit signal from a provider runtime. */
export type AdapterUsageLimitsEvent =
  | { kind: 'update'; provider: UsageProvider; instanceId?: string; update: ProviderUsageLimitsUpdate }
  | { kind: 'snapshot'; instanceId?: string; limits: ProviderUsageLimits }

export interface MessagePayload {
  content: string
  partType: string
  tool?: {
    name: string
    status?: string
    title?: string
    description?: string
    input?: unknown
    output?: unknown
    error?: string
  }
}

/**
 * Common interface for all coding agent backends (OpenCode, Claude Code, etc.)
 */
export interface CodingAgentAdapter {
  /**
   * Initialize the adapter (e.g., load SDK, validate config)
   */
  initialize(): Promise<void>

  /**
   * Create a new coding session
   * @returns OpenCode/Claude session ID
   */
  createSession(config: SessionConfig): Promise<string>

  /**
   * Resume an existing session from a persisted session ID
   * @returns Session messages for replay
   */
  resumeSession(sessionId: string, config: SessionConfig): Promise<SessionMessage[]>

  /**
   * Send a prompt/message to the session
   */
  sendPrompt(
    sessionId: string,
    parts: MessagePart[],
    config: SessionConfig
  ): Promise<void>

  /**
   * Get current session status
   */
  getStatus(sessionId: string, config: SessionConfig): Promise<SessionStatus>

  /**
   * Get new messages since last poll
   * @param seenMessageIds Set of message IDs already processed
   * @param seenPartIds Set of part IDs already processed
   * @returns New message parts
   */
  pollMessages(
    sessionId: string,
    seenMessageIds: Set<string>,
    seenPartIds: Set<string>,
    partContentLengths: Map<string, string>,
    config: SessionConfig
  ): Promise<MessagePart[]>

  /**
   * Get all session messages in a standardized format
   * Used for extracting output fields and other post-processing
   * @returns All messages from the session
   */
  getAllMessages?(sessionId: string, config: SessionConfig): Promise<SessionMessage[]>

  /**
   * Read the session's PERSISTED history from durable storage (e.g. the CLI's
   * on-disk session file) WITHOUT requiring a live/in-memory session or spawning
   * the agent. Used to backfill the durable transcript projection once for
   * sessions that predate write-through. Parts should carry `receivedAt` (real
   * event time) so the projection stores true timestamps.
   * @returns Persisted messages, or [] when unavailable.
   */
  getPersistedMessages?(sessionId: string, config: SessionConfig): Promise<SessionMessage[]>

  /**
   * Abort ongoing prompt
   */
  abortPrompt(sessionId: string, config: SessionConfig): Promise<void>

  /**
   * Get tools currently in "running" state.
   * Used by the stuck-tool detector to abort tools that hang without producing
   * data (e.g. cross-workspace file reads that the server silently blocks).
   * Optional — returns empty array if the adapter doesn't support it.
   */
  getRunningTools?(sessionId: string, config: SessionConfig): Promise<Array<{
    partId: string
    toolName: string
    startTime?: number // Unix ms when the tool started
    lastActivityTime?: number // Unix ms when the tool most recently produced output
    lastActivityMonotonicTime?: number // Monotonic ms when output was last observed
    input?: Record<string, unknown> // Tool input (e.g. { filePath: "..." })
  }>>

  /**
   * Destroy/cleanup session
   */
  destroySession(sessionId: string, config: SessionConfig): Promise<void>

  /**
   * Explicitly end the session on its backend (user Stop / Reassign). Optional:
   * `destroySession` only detaches, so quitting never ends remote work.
   */
  endSession?(sessionId: string, config: SessionConfig): Promise<void>

  /**
   * Register an MCP server with the adapter
   */
  registerMcpServer(
    serverName: string,
    mcpConfig: {
      type: 'local' | 'remote'
      command?: string[]
      args?: string[]
      url?: string
      headers?: Record<string, string>
      environment?: Record<string, string>
    },
    workspaceDir?: string
  ): Promise<void>

  /**
   * Respond to a pending question (AskUserQuestion tool call).
   * Agent-manager passes structured answers; each adapter delivers them
   * in whatever format its backend expects.
   *
   * @param answers Map of question header/label → selected answer text
   */
  respondToQuestion?(
    sessionId: string,
    answers: Record<string, string>,
    config: SessionConfig,
    requestId?: string
  ): Promise<boolean | void | { handled: boolean; resolutionPart?: MessagePart }>

  /**
   * List available providers and their models from the backend.
   * Returns null if the backend doesn't support provider listing.
   */
  getProviders?(
    serverUrl?: string,
    directory?: string
  ): Promise<{
    providers: { id: string; name: string; models: unknown; [key: string]: unknown }[]
    default: Record<string, string>
  } | null>

  /**
   * Like getProviders, but rejects with a descriptive error instead of
   * resolving to null, so connection checks can show the real failure reason.
   */
  getProvidersOrThrow?(
    serverUrl?: string,
    directory?: string
  ): Promise<{
    providers: { id: string; name: string; models: unknown; [key: string]: unknown }[]
    default: Record<string, string>
  }>

  /**
   * Notify the adapter that provider/auth config has changed (e.g. user edited
   * agent settings, AI gateway key was rotated).  Adapters that manage a shared
   * backend server (like OpenCode) should push the updated config.
   *
   * Only call this on actual config changes — NOT on every session creation,
   * as some backends (OpenCode) tear down all running sessions on config update.
   */
  notifyConfigChanged?(): Promise<void>

  /**
   * Check if this adapter's backend is available and healthy
   */
  checkHealth(): Promise<{ available: boolean; reason?: string }>

  /**
   * Optional callback invoked by the adapter when new data is buffered and
   * ready for consumption.  The polling coordinator uses this to trigger an
   * immediate poll cycle instead of waiting for the next 2-second heartbeat,
   * which dramatically reduces perceived latency during active streaming.
   *
   * Set by agent-manager when the session is registered for polling.
   *
   * Lifecycle contract: an IDLE status ends only the current turn. It must not
   * close the adapter session or disable this callback. Push transports and
   * subscriptions must stay open until destroySession() or an explicit abort
   * closes them. This lets late harness events wake an idle session without a
   * continuous polling loop.
   */
  onDataAvailable?: (sessionId: string) => void

  /**
   * Optional callback set by agent-manager. Adapters whose provider reports
   * token usage call it with cumulative totals (typically once per turn).
   */
  onUsage?: (report: AdapterUsageReport) => void

  /**
   * Optional callback set by agent-manager. Adapters whose provider reports
   * subscription plan limits call it with full snapshots or sparse updates.
   */
  onUsageLimits?: (event: AdapterUsageLimitsEvent) => void

  /**
   * Optional callback set by agent-manager. Adapters call it with a predicted
   * next user message after a finished turn. The manager decides whether to
   * keep it (latest run, attended task, no attachment repeat).
   */
  onPromptSuggestion?: (suggestion: AdapterPromptSuggestion) => void

  /**
   * Read the provider's current subscription plan limits on demand.
   * Returns null when the adapter cannot read limits at all.
   */
  probeUsageLimits?(): Promise<ProviderUsageLimits | null>
}
