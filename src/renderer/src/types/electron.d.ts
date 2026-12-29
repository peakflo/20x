import type { FreshSessionIntent } from '../../../shared/session-lifecycle'
import type { BrowserRecordingManifest } from '@shared/browser-recording'
import type { BrowserImportRequest, BrowserImportResult, BrowserImportSource } from '@shared/browser-session-import'
import type { UiCommandAck, UiCommandEnvelope } from '@shared/ui-commands'
import type { TaskRunDuration } from '@shared/task-run-duration'
import type { DataCategory, DataExportResult, DataImportPreview, DataImportResult } from '@shared/data-transfer'
import type { TranscriptDeltaEvent, TranscriptSyncResult } from '@shared/transcript-stream'
import type { AgentWorkspaceEvent } from '@shared/agent-workspace-events'
import type {
  WorkfloTask,
  CreateTaskDTO,
  UpdateTaskDTO,
  FileAttachment,
  Agent,
  CreateAgentDTO,
  UpdateAgentDTO,
  McpServer,
  CreateMcpServerDTO,
  UpdateMcpServerDTO,
  Skill,
  CreateSkillDTO,
  UpdateSkillDTO,
  Secret,
  CreateSecretDTO,
  UpdateSecretDTO,
  TaskSource,
  CreateTaskSourceDTO,
  UpdateTaskSourceDTO,
  SyncResult,
  PluginMeta,
  ConfigFieldSchema,
  ConfigFieldOption,
  PluginAction,
  ActionResult,
  SourceUser,
  ReassignResult,
  MarketplaceSource,
  InstalledPlugin,
  DiscoverablePlugin,
  MarketplaceCatalog,
  PluginResources,
  HeartbeatLog
} from './index'
import type { CanvasArtifactPanelRegistration, PullRequestDetails } from '@shared/artifacts'
import type { HarnessInstanceView } from '@shared/harness-instances'
import type {
  AcpAgentInstanceView,
  AcpInstallResult,
  AcpRegistrySearchResult,
  CreateAcpAgentInstanceDTO,
  LocalCommandValidationResult,
  UpdateAcpAgentInstanceDTO
} from '@shared/acp-registry'
import type { CursorAuthStatus, CursorLoginCompleteEvent, CursorLoginUrlResult } from '@shared/cursor-auth'
import type { ArtifactApi } from '@shared/artifacts'
import type {
  HarnessKey,
  HarnessMaintenanceStatus,
  HarnessUpdateAllResult,
  HarnessUpdateResult
} from '@shared/harness-maintenance'
import type {
  VoiceActionOutcome,
  VoiceModelState,
  VoiceRuntimeProgressEvent,
  VoiceRuntimeStatus,
  VoiceSnapshot,
  VoiceStateEvent,
  VoiceTurnMode,
  VoiceUiContext,
  VoiceViewName,
  MicrophonePermission
} from '@shared/voice'
import type {
  VoiceSpeechChunkEvent,
  VoiceSpeechEndEvent,
  VoiceSpeechStartEvent,
  VoiceTtsEngineId,
  VoiceTtsModelState,
  VoiceTtsSnapshot
} from '@shared/voice-tts'

/** Aggregates over completed top-level tasks (see Database.getCompletedTaskStats). */
export interface CompletedTaskStats {
  total: number
  createdInWindow: number
  completedInWindow: number
  withAgent: number
}

export interface AgentSessionStartResult {
  sessionId: string
}

export interface AgentSessionSuccessResult {
  success: boolean
}

export interface AgentMessageAttachment {
  id: string
  filename: string
  size: number
  mime_type: string
}

export interface AgentOutputEvent {
  sessionId: string
  taskId?: string
  type: 'message' | 'error' | 'status'
  data: unknown
}

export interface AgentOutputBatchEvent {
  sessionId: string
  taskId: string
  messages: Array<{ id: string; role: string; content: string; partType?: string; tool?: unknown; update?: boolean; taskProgress?: unknown }>
}

export interface AgentStatusEvent {
  /** Original triage ID, before the adapter confirmed the final sessionId. */
  completedTriageId?: string
  sessionId: string
  agentId: string
  taskId: string
  status: import('@/stores/agent-store').SessionStatus
  systemStatus?: string | null
  pendingSend?: boolean
}

export interface AgentApprovalRequest {
  sessionId: string
  action: string
  description: string
}

/** A durable transcript projection part (the single source of truth for rendering). */
export interface TranscriptPartRecord {
  taskId: string
  partId: string
  seq: number
  role: string
  content: string
  partType?: string
  tool?: unknown
  payload?: unknown
  createdAt: number
  updatedAt: number
  rev: number
}

/** Payload of the transcript:changed delta push (see shared/transcript-stream). */
export type TranscriptChangedEvent = TranscriptDeltaEvent<TranscriptPartRecord>

/** Resync answer for the transcript:changed stream. */
export type TranscriptSync = TranscriptSyncResult<TranscriptPartRecord>

export interface SkillSyncResult {
  created: string[]
  updated: string[]
  unchanged: string[]
}

export interface McpTestResult {
  status: 'connected' | 'failed'
  error?: string
  errorDetail?: string
  toolCount?: number
  tools?: { name: string; description: string }[]
}

export interface GhCliStatus {
  installed: boolean
  authenticated: boolean
  username?: string
}

export interface GitHubRepo {
  name: string
  fullName: string
  defaultBranch: string
  cloneUrl: string
  description: string
  isPrivate: boolean
}

export interface GitHubCollaborator {
  login: string
  avatar_url: string
  type: string
}

export interface HeartbeatStatusResult {
  enabled: boolean
  intervalMinutes: number | null
  lastCheckAt: string | null
  nextCheckAt: string | null
  hasHeartbeatFile: boolean
}

export interface HeartbeatAlertEvent {
  taskId: string
  title: string
  summary: string
}

export interface WorktreeProgressEvent {
  taskId: string
  repo: string
  step: string
  done: boolean
  error?: string
}

export interface WorkspaceCleanupProgressEvent {
  phase: 'starting' | 'scanning' | 'cleaning' | 'pruning' | 'retiring' | 'turbo' | 'done'
  current: number
  total: number
  message?: string
  cleaned?: number
  retiredWorkspaces?: number
  nodeModulesCleaned?: number
  nextCachesCleaned?: number
  turboFilesCleaned?: number
  turboBytesCleaned?: number
  errors?: string[]
}

export interface ToolStatus {
  installed: boolean
  version: string | null
  supported?: boolean
  reason?: string | null
  /** Resolved executable path, when known. */
  path?: string
  /** Set when the executable exists but `--version` failed (stderr snippet). */
  error?: string
  /** Node binary used to run an `env node` script when PATH's node failed. */
  via?: string
}

export interface DepsStatus {
  nodejs: ToolStatus
  npm: ToolStatus
  pnpm: ToolStatus
  git: ToolStatus
  gh: ToolStatus
  glab: ToolStatus
  claudeCode: ToolStatus
  opencode: ToolStatus
  codex: ToolStatus
  cursor: ToolStatus
  gemini?: ToolStatus
  amp?: ToolStatus
  pi: ToolStatus
}

export interface GlabCliStatus {
  installed: boolean
  authenticated: boolean
  username?: string
}

interface ElectronAPI {
  db: {
    getTasks: () => Promise<WorkfloTask[]>
    getTask: (id: string) => Promise<WorkfloTask | undefined>
    getOpenTasks: () => Promise<WorkfloTask[]>
    getCompletedTasks: (input: { offset?: number; limit?: number; query?: string }) => Promise<{ tasks: WorkfloTask[]; total: number }>
    getCompletedTaskStats: (windowStartIso: string | null) => Promise<CompletedTaskStats>
    createTask: (data: CreateTaskDTO) => Promise<WorkfloTask>
    updateTask: (id: string, data: UpdateTaskDTO) => Promise<WorkfloTask | undefined>
    deleteTask: (id: string) => Promise<boolean>
    getSubtasks: (parentId: string) => Promise<WorkfloTask[]>
    reorderSubtasks: (parentId: string, orderedIds: string[]) => Promise<boolean>
    markReviewSeen: (id: string) => Promise<WorkfloTask | undefined>
    markReviewUnseen: (id: string) => Promise<WorkfloTask | undefined>
    markAllReviewSeen: () => Promise<WorkfloTask[]>
  }
  tasks: {
    getWorkspaceDir: (taskId: string) => Promise<string>
    getRunDurations: (taskIds: string[]) => Promise<Record<string, TaskRunDuration>>
  }
  /** The preload bridge always exposes every artifact capability, including
   * the desktop-only file clipboard action. */
  artifacts: Required<ArtifactApi>
  mcpServers: {
    getAll: () => Promise<McpServer[]>
    get: (id: string) => Promise<McpServer | undefined>
    create: (data: CreateMcpServerDTO) => Promise<McpServer>
    update: (id: string, data: UpdateMcpServerDTO) => Promise<McpServer | undefined>
    delete: (id: string) => Promise<boolean>
    testConnection: (data: { id?: string; name: string; type?: 'local' | 'remote'; command?: string; args?: string[]; url?: string; headers?: Record<string, string>; environment?: Record<string, string> }) => Promise<McpTestResult>
    startOAuthFlow: (mcpServerId: string) => Promise<{ needsManualClientId?: boolean }>
    getOAuthStatus: (mcpServerId: string) => Promise<{ connected: boolean; expiresAt?: string }>
    revokeOAuthToken: (mcpServerId: string) => Promise<void>
    probeForAuth: (serverUrl: string) => Promise<{ requiresAuth: boolean }>
    submitManualClientId: (mcpServerId: string, clientId: string) => Promise<{ needsManualClientId?: boolean }>
  }
  agents: {
    getAll: () => Promise<Agent[]>
    get: (id: string) => Promise<Agent | undefined>
    create: (data: CreateAgentDTO) => Promise<Agent>
    update: (id: string, data: UpdateAgentDTO) => Promise<Agent | undefined>
    delete: (id: string) => Promise<boolean>
  }
  harnessInstances: {
    list: () => Promise<HarnessInstanceView[]>
    create: (data: { harness_type: 'claude-code' | 'codex'; label: string; home_path: string }) => Promise<HarnessInstanceView>
    update: (id: string, data: { label?: string; home_path?: string }) => Promise<HarnessInstanceView | undefined>
    delete: (id: string) => Promise<boolean>
  }
  acpRegistry: {
    search: (query: string) => Promise<AcpRegistrySearchResult[]>
  }
  acpInstances: {
    list: () => Promise<AcpAgentInstanceView[]>
    create: (data: CreateAcpAgentInstanceDTO) => Promise<AcpAgentInstanceView>
    update: (id: string, data: UpdateAcpAgentInstanceDTO) => Promise<AcpAgentInstanceView | undefined>
    delete: (id: string) => Promise<boolean>
    install: (id: string) => Promise<AcpInstallResult>
    validateLocalCommand: (executable: string) => Promise<LocalCommandValidationResult>
  }
  cursor: {
    authStatus: () => Promise<CursorAuthStatus>
    startBrowserLogin: () => Promise<CursorLoginUrlResult>
    cancelBrowserLogin: () => Promise<void>
    logout: () => Promise<void>
    onLoginComplete: (callback: (event: CursorLoginCompleteEvent) => void) => () => void
  }
  agentSession: {
    start: (agentId: string, taskId: string, workspaceDir?: string, skipInitialPrompt?: boolean, fresh?: FreshSessionIntent) => Promise<AgentSessionStartResult>
    resume: (agentId: string, taskId: string, ocSessionId: string) => Promise<AgentSessionStartResult & { ended?: boolean; reason?: string }>
    abort: (sessionId: string) => Promise<AgentSessionSuccessResult>
    stop: (sessionId: string) => Promise<AgentSessionSuccessResult>
    stopByTaskId: (taskId: string) => Promise<AgentSessionSuccessResult & { sessionId: string | null }>
    send: (sessionId: string, message: string, taskId?: string, agentId?: string, attachments?: AgentMessageAttachment[]) => Promise<AgentSessionSuccessResult & { newSessionId?: string }>
    sendByTaskId: (taskId: string, message: string, attachments?: AgentMessageAttachment[]) => Promise<AgentSessionSuccessResult & { sessionId: string | null; newSessionId?: string }>
    approve: (sessionId: string, approved: boolean, message?: string, responseType?: 'permission' | 'question', requestId?: string) => Promise<AgentSessionSuccessResult>
    syncSkills: (sessionId: string) => Promise<SkillSyncResult>
    syncSkillsForTask: (taskId: string) => Promise<SkillSyncResult>
    learnFromSession: (sessionId: string, message: string) => Promise<SkillSyncResult>
    getRawTranscript: (taskId: string) => Promise<Array<{ role: string; parts: Array<{ type: string; content?: string; tool?: { name: string; status?: string; input?: string; output?: string; error?: string } }> }>>
    getTranscriptSync: (taskId: string, sinceRev?: number) => Promise<TranscriptSync>
    /** Last `limit` text lines per task, newest first (canvas previews). */
    getTranscriptPreview: (taskIds: string[], limit?: number) => Promise<Record<string, Array<{ role: string; content: string }>>>
  }
  /** Canvas panel snapshots (Labs). See src/main/canvas-snapshot-ipc.ts. */
  canvasSnapshot: {
    capture: (rect: { x: number; y: number; width: number; height: number }, out?: { width: number; height: number } | null) => Promise<CanvasSnapshotCapture | null>
    put: (info: CanvasSnapshotPutInfo, webp: Uint8Array) => Promise<CanvasSnapshotRecord | null>
    list: (entries: Array<{ taskId: string; updatedAt?: string | null }>) => Promise<Record<string, { version: string; snapshot: CanvasSnapshotRecord | null }>>
    clear: () => Promise<void>
  }
  agentConfig: {
    getProviders: (serverUrl?: string, backendType?: string) => Promise<{ providers: { id: string; name: string; models: unknown }[]; default: Record<string, string> } | null>
    testConnection: (serverUrl?: string, backendType?: string) => Promise<
      | { success: true; providers: { id: string; name: string; models: unknown }[]; default: Record<string, string> }
      | { success: false; error: string }
    >
  }
  attachments: {
    readScad: (taskId: string, attachmentId: string) => Promise<string>
    saveScad: (taskId: string, attachmentId: string, content: string, expectedContent: string) => Promise<void>
    renderScad: (taskId: string, attachmentId: string) => Promise<string>
    pick: () => Promise<string[]>
    /** Write pasted clipboard bytes (no on-disk path) to a temp file; returns its path. */
    stageClipboardFile: (filename: string, data: Uint8Array) => Promise<string>
    save: (taskId: string, filePath: string) => Promise<FileAttachment>
    remove: (taskId: string, attachmentId: string) => Promise<void>
    open: (taskId: string, attachmentId: string) => Promise<void>
    download: (taskId: string, attachmentId: string) => Promise<void>
  }
  shell: {
    openPath: (filePath: string) => Promise<void>
    showItemInFolder: (filePath: string) => Promise<void>
    readTextFile: (filePath: string) => Promise<{ content: string; size: number } | null>
    openExternal: (url: string) => Promise<void>
  }
  oauth: {
    startFlow: (provider: string, config: Record<string, unknown>) => Promise<string>
    exchangeCode: (provider: string, code: string, state: string, sourceId: string) => Promise<void>
    startLocalhostFlow: (provider: string, config: Record<string, unknown>, sourceId: string) => Promise<void>
    getValidToken: (sourceId: string) => Promise<string | null>
    revokeToken: (sourceId: string) => Promise<void>
  }
  notifications: {
    show: (title: string, body: string) => Promise<void>
  }
  settings: {
    get: (key: string) => Promise<string | null>
    set: (key: string, value: string) => Promise<void>
    getAll: () => Promise<Record<string, string>>
  }
  pushTest: () => Promise<{ success: boolean; sent: number }>
  dataTransfer: {
    exportData: (categories: DataCategory[]) => Promise<DataExportResult>
    pickImport: () => Promise<DataImportPreview | null>
    cancelImport: () => Promise<void>
    importData: (categories: DataCategory[]) => Promise<DataImportResult>
  }
  env: {
    get: (key: string) => Promise<string | null>
  }
  github: {
    checkCli: () => Promise<GhCliStatus>
    startAuth: () => Promise<void>
    fetchOrgs: () => Promise<string[]>
    fetchOrgRepos: (org: string) => Promise<GitHubRepo[]>
    fetchUserRepos: () => Promise<GitHubRepo[]>
    fetchCollaborators: (owner: string, repo: string) => Promise<GitHubCollaborator[]>
    fetchPullRequestDetails: (url: string) => Promise<PullRequestDetails>
  }
  gitlab: {
    checkCli: () => Promise<GlabCliStatus>
    startAuth: () => Promise<void>
    fetchOrgs: () => Promise<string[]>
    fetchOrgRepos: (org: string) => Promise<GitHubRepo[]>
    fetchUserRepos: () => Promise<GitHubRepo[]>
  }
  worktree: {
    setup: (taskId: string, repos: { fullName: string; defaultBranch: string }[], org: string, provider: 'github' | 'gitlab') => Promise<string>
    cleanup: (taskId: string, repos: { fullName: string }[], org: string, removeTaskDir?: boolean) => Promise<void>
    changes: (taskId: string, repos: { fullName: string }[]) => Promise<Array<{ repo: string; diff: string; allFiles?: string[]; workspace?: boolean; error?: string; noWorktree?: boolean; path?: string; branch?: string; pushed?: boolean; prNumber?: number; prUrl?: string; prState?: string; prTitle?: string; ciStatus?: 'passing' | 'failing' | 'pending' | 'none' }>>
    files: (taskId: string, repos: { fullName: string }[]) => Promise<Array<{ repo: string; allFiles: string[]; workspace?: boolean; error?: string; noWorktree?: boolean; path?: string }>>
    readFile: (taskId: string, repoFullName: string | null, filePath: string) => Promise<{ content: string; size: number; binary: boolean; truncated: boolean } | null>
    runCleanupNow: () => Promise<{ cleaned: number; retiredWorkspaces: number; errors: string[]; nodeModulesCleaned: number; nextCachesCleaned: number; turboFilesCleaned: number; turboBytesCleaned: number }>
  }
  taskSources: {
    getAll: () => Promise<TaskSource[]>
    get: (id: string) => Promise<TaskSource | undefined>
    create: (data: CreateTaskSourceDTO) => Promise<TaskSource>
    update: (id: string, data: UpdateTaskSourceDTO) => Promise<TaskSource | undefined>
    delete: (id: string) => Promise<boolean>
    sync: (sourceId: string) => Promise<SyncResult>
    upload: (taskId: string, autonomous?: boolean) => Promise<{ queued: boolean }>
    exportUpdate: (taskId: string, fields: Record<string, unknown>) => Promise<void>
    getUsers: (sourceId: string) => Promise<SourceUser[]>
    reassign: (taskId: string, userIds: string[], assigneeDisplay: string) => Promise<ReassignResult>
  }
  skills: {
    getAll: () => Promise<Skill[]>
    get: (id: string) => Promise<Skill | undefined>
    create: (data: CreateSkillDTO) => Promise<Skill>
    update: (id: string, data: UpdateSkillDTO) => Promise<Skill | undefined>
    delete: (id: string) => Promise<boolean>
  }
  secrets: {
    getAll: () => Promise<Secret[]>
    get: (id: string) => Promise<Secret | undefined>
    create: (data: CreateSecretDTO) => Promise<Secret>
    update: (id: string, data: UpdateSecretDTO) => Promise<Secret | undefined>
    delete: (id: string) => Promise<boolean>
  }
  deps: {
    check: () => Promise<DepsStatus>
    setOpencodePath: (dirPath: string) => Promise<{ success: boolean; error?: string }>
  }
  plugins: {
    list: () => Promise<PluginMeta[]>
    getConfigSchema: (pluginId: string) => Promise<ConfigFieldSchema[]>
    getDocumentation: (pluginId: string) => Promise<string | null>
    resolveOptions: (pluginId: string, resolverKey: string, config: Record<string, unknown>, mcpServerId?: string, sourceId?: string) => Promise<ConfigFieldOption[]>
    getActions: (pluginId: string, config: Record<string, unknown>) => Promise<PluginAction[]>
    executeAction: (actionId: string, taskId: string, sourceId: string, input?: string) => Promise<ActionResult>
  }
  claudePlugins: {
    getMarketplaceSources: () => Promise<MarketplaceSource[]>
    addMarketplaceSource: (data: { name: string; source_type?: string; source_url: string; auto_update?: boolean }) => Promise<MarketplaceSource>
    removeMarketplaceSource: (id: string) => Promise<boolean>
    fetchCatalog: (sourceId: string) => Promise<MarketplaceCatalog | null>
    discoverPlugins: (searchQuery?: string) => Promise<DiscoverablePlugin[]>
    getInstalledPlugins: () => Promise<InstalledPlugin[]>
    installPlugin: (pluginName: string, marketplaceId: string, scope?: string) => Promise<InstalledPlugin>
    uninstallPlugin: (pluginId: string) => Promise<boolean>
    enablePlugin: (pluginId: string) => Promise<InstalledPlugin | undefined>
    disablePlugin: (pluginId: string) => Promise<InstalledPlugin | undefined>
    getPluginResources: (pluginId: string) => Promise<PluginResources>
  }
  heartbeat: {
    enable: (taskId: string, intervalMinutes?: number) => Promise<WorkfloTask | undefined>
    disable: (taskId: string) => Promise<WorkfloTask | undefined>
    runNow: (taskId: string) => Promise<'sent' | 'inactive' | 'no_file' | 'no_agent' | 'in_progress' | 'error'>
    getLogs: (taskId: string, limit?: number) => Promise<HeartbeatLog[]>
    getStatus: (taskId: string) => Promise<HeartbeatStatusResult | null>
    updateInterval: (taskId: string, intervalMinutes: number) => Promise<WorkfloTask | undefined>
    readFile: (taskId: string) => Promise<string | null>
    writeFile: (taskId: string, content: string) => Promise<boolean>
  }
  app: {
    brandSpacesEnabled: () => boolean
    getVersion: () => Promise<string>
    setDesktopBackdrop: (enabled: boolean, themeMode: 'light' | 'dark' | 'system') => Promise<{ active: boolean; fullScreen: boolean }>
    onFullScreenChanged: (callback: (fullScreen: boolean) => void) => () => void
    getLoginItemSettings: () => Promise<{ openAtLogin: boolean; openAsHidden: boolean }>
    setLoginItemSettings: (openAtLogin: boolean) => Promise<{ openAtLogin: boolean; openAsHidden: boolean }>
    getNotificationPermission: () => Promise<'granted' | 'denied'>
    requestNotificationPermission: () => Promise<'granted' | 'denied'>
    getMinimizeToTray: () => Promise<boolean>
    setMinimizeToTray: (enabled: boolean) => Promise<boolean>
  }
  mobile: {
    getInfo: () => Promise<{
      url: string
      port: number
      lanUrl: string
      tunnelUrl: string | null
      tunnelActive: boolean
      remoteMode: 'quick' | 'custom'
      customUrl: string | null
    }>
    startTunnel: () => Promise<{ tunnelUrl: string }>
    stopTunnel: () => Promise<{ success: boolean }>
    setCustomUrl: (url: string) => Promise<{ url: string }>
    clearCustomUrl: () => Promise<{ success: boolean }>
    getPendingPin: () => Promise<{ pin: string; pairCodeId: string; expiresAt: number } | null>
    getSessions: () => Promise<{ id: string; device_name: string; paired_at: number; last_seen: number }[]>
    revokeSession: (sessionId: string) => Promise<{ success: boolean }>
    revokeAllSessions: () => Promise<{ success: boolean }>
    onPairingInitiated: (fn: (data: { pin: string; pairCodeId: string; expiresAt: number }) => void) => void
    onDeviceConnected: (fn: (data: { sessionId: string; deviceName: string }) => void) => void
  }
  enterprise: {
    signupInBrowser: (mode: 'register' | 'login') => Promise<{
      userId: string
      email: string
      companies: { id: string; name: string; isPrimary: boolean }[]
    }>
    login: (email: string, password: string) => Promise<{
      userId: string
      email: string
      companies: { id: string; name: string; isPrimary: boolean }[]
    }>
    listCompanies: () => Promise<{ id: string; name: string; isPrimary: boolean }[]>
    selectTenant: (tenantId: string) => Promise<{
      token: string
      tenant: { id: string; name: string }
      warnings?: string[]
    }>
    logout: () => Promise<void>
    getSession: () => Promise<{
      isAuthenticated: boolean
      userEmail: string | null
      userId: string | null
      currentTenant: { id: string; name: string } | null
    }>
    refreshToken: () => Promise<{ token: string }>
    syncResources: () => Promise<{ agents: { created: number; updated: number }; skills: { created: number; updated: number; pushed: number }; mcpServers: { created: number; updated: number }; taskSources: { created: number; updated: number }; errors: string[] } | null>
    apiRequest: (method: string, path: string, body?: unknown) => Promise<unknown>
    getApiUrl: () => Promise<string>
    getJwt: () => Promise<string>
    getAuthTokens: () => Promise<{ accessToken: string; refreshToken: string; tenantId: string | null }>
    enableIframeAuth: () => Promise<{ apiUrl: string }>
    disableIframeAuth: () => Promise<void>
    getAiGatewayStatus: () => Promise<{
      configured: boolean
      modelCount: number
      keyName: string | null
      expiresAt: string | null
      subscription: {
        planName: string
        status: string
        planId: string
        currentPeriodEnd: string | null
      } | null
    }>
    onSyncComplete: (callback: (data: { success: boolean; syncMs?: number; error?: string; syncStats?: { agents: { created: number; updated: number }; skills: { created: number; updated: number; pushed: number }; mcpServers: { created: number; updated: number }; taskSources: { created: number; updated: number }; errors: string[] } }) => void) => () => void
  }
  updater: {
    check: () => Promise<{ success: boolean; version?: string; error?: string }>
    download: () => Promise<{ success: boolean; error?: string }>
    install: () => Promise<void>
    getVersion: () => Promise<string>
    onStatus: (callback: (data: { status: string; version?: string; percent?: number; error?: string; releaseNotes?: string; releaseDate?: string; currentVersion?: string }) => void) => () => void
    onMenuCheckForUpdates: (callback: () => void) => () => void
  }
  agentInstaller: {
    detect: () => Promise<Record<string, { installed: boolean; version: string | null }>>
    install: (agentName: string) => Promise<{ success: boolean; error: string | null; newStatus: Record<string, { installed: boolean; version: string | null }> }>
    getCommand: (agentName: string) => Promise<string>
    onProgress: (callback: (data: { agentName: string; stage: string; output: string; percent: number }) => void) => () => void
  }
  harnessMaintenance: {
    get: () => Promise<HarnessMaintenanceStatus[]>
    refresh: (fresh?: boolean) => Promise<HarnessMaintenanceStatus[]>
    update: (harness: HarnessKey) => Promise<HarnessUpdateResult>
    updateAll: () => Promise<HarnessUpdateAllResult>
    onUpdated: (callback: (statuses: HarnessMaintenanceStatus[]) => void) => () => void
    onProgress: (callback: (data: { harness: HarnessKey; chunk: string }) => void) => () => void
  }
  webUtils: {
    getPathForFile: (file: File) => string
  }
  terminal: {
    create: (id: string, cols: number, rows: number, cwd?: string) => Promise<{ pid: number }>
    write: (id: string, data: string) => Promise<void>
    resize: (id: string, cols: number, rows: number) => Promise<void>
    kill: (id: string, expectedPid?: number) => Promise<void>
    getCwd: (id: string, expectedPid?: number) => Promise<{ cwd: string | null }>
    getBuffer: (id: string, lines?: number) => Promise<{ lines: string[] }>
    onData: (callback: (data: { id: string; data: string }) => void) => () => void
    onExit: (callback: (data: { id: string }) => void) => () => void
  }
  onOverdueCheck: (callback: () => void) => () => void
  onTasksRefresh: (callback: () => void) => () => void
  onAgentOutput: (callback: (event: AgentOutputEvent) => void) => () => void
  onAgentOutputBatch: (callback: (event: AgentOutputBatchEvent) => void) => () => void
  onArtifactUpdated: (callback: (event: { taskId: string; artifact: import('@shared/artifacts').Artifact }) => void) => () => void
  onTranscriptChanged: (callback: (event: TranscriptChangedEvent) => void) => () => void
  onAgentWorkspaceEvent: (callback: (event: AgentWorkspaceEvent) => void) => () => void
  onAgentStatus: (callback: (event: AgentStatusEvent) => void) => () => void
  onAgentApproval: (callback: (event: AgentApprovalRequest) => void) => () => void
  usage: {
    getLimits: () => Promise<import('@shared/usage').ProviderUsageLimits[]>
    refreshLimits: (options?: { force?: boolean }) => Promise<import('@shared/usage').UsageLimitsRefreshResult>
    getSummary: (query?: import('@shared/usage').UsageSummaryQuery) => Promise<import('@shared/usage').UsageSummary | null>
    setCursorKeychainAccess: (enabled: boolean) => Promise<import('@shared/usage').UsageLimitsRefreshResult>
    getLimitRecovery: (taskId: string) => Promise<import('@shared/usage-limit-recovery').UsageLimitRecovery | null>
    setLimitRecoveryAutoResume: (taskId: string, autoResume: boolean) => Promise<import('@shared/usage-limit-recovery').UsageLimitRecovery | null>
    refreshRates: (options?: { force?: boolean }) => Promise<{ refreshed: boolean; fetchedAt: number }>
    listModelPrices: () => Promise<import('@shared/usage').CustomModelPrice[]>
    setModelPrice: (price: import('@shared/usage').CustomModelPrice) => Promise<import('@shared/usage').CustomModelPrice[]>
    resetModelPrice: (model: string) => Promise<import('@shared/usage').CustomModelPrice[]>
    getParallelismSummary: (query: { days: number; utcOffsetMinutes?: number }) => Promise<import('@shared/usage').UsageParallelismResponse>
    copyImageToClipboard: (pngBytes: ArrayBuffer) => Promise<{ success: boolean }>
    saveImage: (pngBytes: ArrayBuffer, defaultFileName: string) => Promise<{ saved: boolean; filePath?: string }>
  }
  promptSuggestion: {
    get: (taskId: string) => Promise<import('@shared/prompt-suggestion').PromptSuggestionEvent | null>
  }
  onPromptSuggestion: (callback: (event: import('@shared/prompt-suggestion').PromptSuggestionEvent) => void) => () => void
  onUsageLimitRecoveryUpdated: (callback: (recovery: import('@shared/usage-limit-recovery').UsageLimitRecovery) => void) => () => void
  onUsageModelPricesUpdated: (callback: (prices: import('@shared/usage').CustomModelPrice[]) => void) => () => void
  onUsageLimitsUpdated: (callback: (limits: import('@shared/usage').ProviderUsageLimits) => void) => () => void
  onUsageRecorded: (callback: (records: import('@shared/usage').TokenUsageRecord[]) => void) => () => void
  onAgentIncompatibleSession: (callback: (event: { taskId: string; agentId: string; error: string }) => void) => () => void
  onTaskUpdated: (callback: (event: { taskId: string; updates: Partial<WorkfloTask> }) => void) => () => void
  onTaskSourceActionFailed: (callback: (event: { taskId: string; taskTitle: string; error: string }) => void) => () => void
  onTaskCreated: (callback: (event: { task: WorkfloTask }) => void) => () => void
  onTaskDeleted: (callback: (event: { taskId: string }) => void) => () => void
  onHeartbeatAlert: (callback: (event: HeartbeatAlertEvent) => void) => () => void
  onHeartbeatDisabled: (callback: (event: { taskId: string; reason: string }) => void) => () => void
  onWorktreeProgress: (callback: (event: WorktreeProgressEvent) => void) => () => void
  onWorkspaceCleanupProgress: (callback: (event: WorkspaceCleanupProgressEvent) => void) => () => void
  onGithubDeviceCode: (callback: (code: string) => void) => () => void
  canvasArtifacts: {
    registerPanel: (payload: CanvasArtifactPanelRegistration) => Promise<{ success: boolean }>
    unregisterPanel: (panelId: string) => Promise<{ success: boolean }>
  }
  browser: {
    listImportSources: () => Promise<BrowserImportSource[]>
    importSessions: (input: BrowserImportRequest) => Promise<BrowserImportResult>
    clearImportedSessions: () => Promise<number>
    startRecording: (panelId: string, title?: string) => Promise<{ ok: true; recording: BrowserRecordingManifest } | { error: string }>
    stopRecording: (panelId: string) => Promise<{ ok: true; recording: BrowserRecordingManifest } | { error: string }>
    recordingStatus: (panelId: string) => Promise<{ recording: BrowserRecordingManifest | null }>
    registerBrokerPanel: (payload: { panelId: string; webContentsId: number; taskIds: string[] }) => Promise<{ success: boolean }>
    unregisterBrokerPanel: (panelId: string) => Promise<{ success: boolean }>
    openExternalAuth: (loginUrl: string) => Promise<{ success: boolean; finalUrl: string; cookieCount: number }>
  }
  ui: {
    publishState: (state: Record<string, unknown>) => Promise<void>
    onCommand: (callback: (envelope: UiCommandEnvelope) => void) => () => void
    sendCommandResult: (ack: UiCommandAck) => Promise<void>
  }
  voice: {
    getSnapshot: () => Promise<VoiceSnapshot>
    setEnabled: (enabled: boolean) => Promise<VoiceSnapshot>
    getPermission: () => Promise<{ status: MicrophonePermission }>
    requestPermission: () => Promise<{ status: MicrophonePermission }>
    startTurn: (
      mode: VoiceTurnMode,
      context: VoiceUiContext
    ) => Promise<{ turnId: string } | { error: string }>
    pushAudio: (turnId: string, chunk: Uint8Array) => Promise<void>
    endTurn: (turnId: string) => Promise<void>
    cancelTurn: (turnId?: string) => Promise<void>
    confirm: (turnId: string, choice?: { taskId?: string; agentName?: string }) => Promise<{ success: boolean }>
    dismiss: (turnId: string) => Promise<void>
    getRuntime: () => Promise<VoiceRuntimeStatus>
    installRuntime: () => Promise<VoiceRuntimeStatus>
    removeRuntime: () => Promise<VoiceRuntimeStatus>
    listModels: () => Promise<VoiceModelState[]>
    installModel: (id: string) => Promise<VoiceModelState>
    removeModel: (id: string) => Promise<VoiceModelState[]>
    selectModel: (id: string) => Promise<VoiceModelState[]>
    removeAllModels: () => Promise<{ success: boolean }>
    setCustomModelDir: (dir: string) => Promise<VoiceSnapshot>
    pickModelDir: () => Promise<{ dir: string | null }>
    setEndpointSilence: (seconds: number) => Promise<{ success: boolean }>
    setShortcut: (accelerator: string) => Promise<VoiceSnapshot>
    expectAnswer: (turnId: string, taskId?: string) => Promise<void>
    answerNotExpected: (taskId?: string) => Promise<void>
    onState: (callback: (event: VoiceStateEvent) => void) => () => void
    onPartial: (callback: (event: { turnId: string; text: string }) => void) => () => void
    onFinal: (callback: (event: { turnId: string; text: string }) => void) => () => void
    onSegment: (callback: (event: { turnId: string; text: string; index: number }) => void) => () => void
    onOutcome: (callback: (event: VoiceActionOutcome) => void) => () => void
    onStatus: (callback: (event: Partial<VoiceSnapshot> & { model?: VoiceModelState }) => void) => () => void
    onError: (callback: (event: { message: string; code?: string }) => void) => () => void
    onNavigate: (callback: (event: { destination: VoiceViewName; taskId: string | null }) => void) => () => void
    onDictate: (callback: (event: { turnId: string; text: string }) => void) => () => void
    onRuntimeProgress: (callback: (event: VoiceRuntimeProgressEvent) => void) => () => void
    onHotkey: (callback: (event: { action: string }) => void) => () => void
    /** Spoken answers. Main produces the audio; the renderer only plays it. */
    tts: {
      getSnapshot: () => Promise<VoiceTtsSnapshot>
      setEnabled: (enabled: boolean) => Promise<VoiceTtsSnapshot>
      setEngine: (engine: VoiceTtsEngineId) => Promise<VoiceTtsSnapshot>
      setVoice: (voiceId: string) => Promise<VoiceTtsSnapshot>
      setSpeed: (speed: number) => Promise<VoiceTtsSnapshot>
      setMaxChars: (maxChars: number) => Promise<VoiceTtsSnapshot>
      setSpeakActionResults: (on: boolean) => Promise<VoiceTtsSnapshot>
      setOnlyVoiceTurns: (on: boolean) => Promise<VoiceTtsSnapshot>
      installModel: (id: string) => Promise<VoiceTtsSnapshot>
      selectModel: (id: string) => Promise<VoiceTtsSnapshot>
      removeModel: (id: string) => Promise<VoiceTtsSnapshot>
      preview: (voiceId: string) => Promise<{ spoken: boolean }>
      speak: (text: string, taskId?: string) => Promise<{ spoken: boolean }>
      stop: () => Promise<void>
      onSpeechStart: (callback: (event: VoiceSpeechStartEvent) => void) => () => void
      onSpeechChunk: (callback: (event: VoiceSpeechChunkEvent) => void) => () => void
      onSpeechEnd: (callback: (event: VoiceSpeechEndEvent) => void) => () => void
      onStatus: (callback: (event: VoiceTtsSnapshot) => void) => () => void
      onModelProgress: (callback: (event: { model: VoiceTtsModelState }) => void) => () => void
    }
  }
  onGitlabDeviceCode: (callback: (code: string) => void) => () => void
  onOAuthCallback: (callback: (event: { code: string; state: string }) => void) => () => void
}

declare global {
  interface Window {
    electronAPI: ElectronAPI
  }
}

export interface CanvasSnapshotCapture {
  width: number
  height: number
  pixelFormat: 'bgra'
  bitmap: Uint8Array
  captureMs: number
}

export interface CanvasSnapshotPutInfo {
  taskId: string
  updatedAt: string | null
  width: number
  height: number
  captureZoom: number
  panelWidth: number
  panelHeight: number
}

export interface CanvasSnapshotRecord {
  taskId: string
  version: string
  width: number
  height: number
  captureZoom: number
  panelWidth: number
  panelHeight: number
  file: string
  bytes: number
  capturedAt: number
  url: string
}
