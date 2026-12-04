import type { WorkfloTask, CreateTaskDTO, UpdateTaskDTO, FileAttachment, Agent, CreateAgentDTO, UpdateAgentDTO, McpServer, CreateMcpServerDTO, UpdateMcpServerDTO, Skill, CreateSkillDTO, UpdateSkillDTO, Secret, CreateSecretDTO, UpdateSecretDTO, MastermindMemory, CreateMemoryDTO, UpdateMemoryDTO, ListMemoriesFilterDTO, TaskSource, CreateTaskSourceDTO, UpdateTaskSourceDTO, SyncResult, PluginMeta, ConfigFieldSchema, ConfigFieldOption, PluginAction, ActionResult, SourceUser, ReassignResult, MarketplaceSource, InstalledPlugin, DiscoverablePlugin, MarketplaceCatalog, PluginResources } from '@/types'
import type { AgentOutputEvent, AgentOutputBatchEvent, AgentStatusEvent, AgentApprovalRequest, GhCliStatus, GlabCliStatus, GitHubRepo, GitHubCollaborator, WorktreeProgressEvent, WorkspaceCleanupProgressEvent, McpTestResult, SkillSyncResult, DepsStatus, AgentMessageAttachment, TranscriptChangedEvent, TranscriptSync } from '@/types/electron'
import type { ArtifactApi } from '@shared/artifacts'
import type { UsageLimitRecovery } from '@shared/usage-limit-recovery'
import type { CustomModelPrice, ProviderUsageLimits, TokenUsageRecord, UsageLimitsRefreshResult, UsageParallelismResponse, UsageSummary, UsageSummaryQuery } from '@shared/usage'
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
import type {
  HarnessKey,
  HarnessMaintenanceStatus,
  HarnessUpdateAllResult,
  HarnessUpdateResult
} from '@shared/harness-maintenance'
import type { DataCategory, DataExportResult, DataImportPreview, DataImportResult } from '@shared/data-transfer'
import type { AgentWorkspaceEvent } from '@shared/agent-workspace-events'
import type {
  MicrophonePermission,
  VoiceActionOutcome,
  VoiceModelState,
  VoiceRuntimeProgressEvent,
  VoiceRuntimeStatus,
  VoiceSnapshot,
  VoiceStateEvent,
  VoiceTurnMode,
  VoiceUiContext,
  VoiceViewName
} from '@shared/voice'
import type {
  VoiceSpeechChunkEvent,
  VoiceSpeechEndEvent,
  VoiceSpeechStartEvent,
  VoiceTtsEngineId,
  VoiceTtsModelState,
  VoiceTtsSnapshot
} from '@shared/voice-tts'

export const taskApi = {
  getAll: (): Promise<WorkfloTask[]> => {
    return window.electronAPI.db.getTasks()
  },

  /** Working set without completed history (see Database.getOpenTasks). */
  getOpen: (): Promise<WorkfloTask[]> => {
    return window.electronAPI.db.getOpenTasks()
  },

  getCompletedPage: (input: { offset?: number; limit?: number; query?: string }): Promise<{ tasks: WorkfloTask[]; total: number }> => {
    return window.electronAPI.db.getCompletedTasks(input)
  },

  getCompletedStats: (windowStartIso: string | null) => {
    return window.electronAPI.db.getCompletedTaskStats(windowStartIso)
  },

  getById: (id: string): Promise<WorkfloTask | undefined> => {
    return window.electronAPI.db.getTask(id)
  },

  create: (data: CreateTaskDTO): Promise<WorkfloTask> => {
    return window.electronAPI.db.createTask(data)
  },

  update: (id: string, data: UpdateTaskDTO): Promise<WorkfloTask | undefined> => {
    return window.electronAPI.db.updateTask(id, data)
  },

  delete: (id: string): Promise<boolean> => {
    return window.electronAPI.db.deleteTask(id)
  },

  getSubtasks: (parentId: string): Promise<WorkfloTask[]> => {
    return window.electronAPI.db.getSubtasks(parentId)
  },

  reorderSubtasks: (parentId: string, orderedIds: string[]): Promise<boolean> => {
    return window.electronAPI.db.reorderSubtasks(parentId, orderedIds)
  },

  markReviewSeen: (id: string): Promise<WorkfloTask | undefined> => {
    return window.electronAPI.db.markReviewSeen(id)
  },

  markReviewUnseen: (id: string): Promise<WorkfloTask | undefined> => {
    return window.electronAPI.db.markReviewUnseen(id)
  },

  markAllReviewSeen: (): Promise<WorkfloTask[]> => {
    return window.electronAPI.db.markAllReviewSeen()
  }
}

export const artifactApi: ArtifactApi = {
  scan: (taskId) => window.electronAPI.artifacts.scan(taskId),
  read: (taskId, relativePath) => window.electronAPI.artifacts.read(taskId, relativePath),
  saveScad: (taskId, relativePath, content, expectedContent) => window.electronAPI.artifacts.saveScad(taskId, relativePath, content, expectedContent),
  renderScad: (taskId, relativePath) => window.electronAPI.artifacts.renderScad(taskId, relativePath),
  copyFile: (taskId, relativePath) => window.electronAPI.artifacts.copyFile(taskId, relativePath),
  saveAs: (taskId, relativePath, suggestedName) => window.electronAPI.artifacts.saveAs(taskId, relativePath, suggestedName)
}

export const mcpServerApi = {
  getAll: (): Promise<McpServer[]> => {
    return window.electronAPI.mcpServers.getAll()
  },

  getById: (id: string): Promise<McpServer | undefined> => {
    return window.electronAPI.mcpServers.get(id)
  },

  create: (data: CreateMcpServerDTO): Promise<McpServer> => {
    return window.electronAPI.mcpServers.create(data)
  },

  update: (id: string, data: UpdateMcpServerDTO): Promise<McpServer | undefined> => {
    return window.electronAPI.mcpServers.update(id, data)
  },

  delete: (id: string): Promise<boolean> => {
    return window.electronAPI.mcpServers.delete(id)
  },

  testConnection: (data: { id?: string; name: string; type?: 'local' | 'remote'; command?: string; args?: string[]; url?: string; headers?: Record<string, string>; environment?: Record<string, string> }): Promise<McpTestResult> => {
    return window.electronAPI.mcpServers.testConnection(data)
  },

  startOAuthFlow: (mcpServerId: string): Promise<{ needsManualClientId?: boolean }> => {
    return window.electronAPI.mcpServers.startOAuthFlow(mcpServerId)
  },

  getOAuthStatus: (mcpServerId: string): Promise<{ connected: boolean; expiresAt?: string }> => {
    return window.electronAPI.mcpServers.getOAuthStatus(mcpServerId)
  },

  revokeOAuthToken: (mcpServerId: string): Promise<void> => {
    return window.electronAPI.mcpServers.revokeOAuthToken(mcpServerId)
  },

  probeForAuth: (serverUrl: string): Promise<{ requiresAuth: boolean }> => {
    return window.electronAPI.mcpServers.probeForAuth(serverUrl)
  },

  submitManualClientId: (mcpServerId: string, clientId: string): Promise<{ needsManualClientId?: boolean }> => {
    return window.electronAPI.mcpServers.submitManualClientId(mcpServerId, clientId)
  }
}

export const harnessInstanceApi = {
  list: (): Promise<HarnessInstanceView[]> => {
    return window.electronAPI.harnessInstances.list()
  },

  create: (data: { harness_type: 'claude-code' | 'codex'; label: string; home_path: string }): Promise<HarnessInstanceView> => {
    return window.electronAPI.harnessInstances.create(data)
  },

  update: (id: string, data: { label?: string; home_path?: string }): Promise<HarnessInstanceView | undefined> => {
    return window.electronAPI.harnessInstances.update(id, data)
  },

  delete: (id: string): Promise<boolean> => {
    return window.electronAPI.harnessInstances.delete(id)
  }
}

export const acpRegistryApi = {
  search: (query: string): Promise<AcpRegistrySearchResult[]> => {
    return window.electronAPI.acpRegistry.search(query)
  }
}

export const acpInstanceApi = {
  list: (): Promise<AcpAgentInstanceView[]> => {
    return window.electronAPI.acpInstances.list()
  },

  create: (data: CreateAcpAgentInstanceDTO): Promise<AcpAgentInstanceView> => {
    return window.electronAPI.acpInstances.create(data)
  },

  update: (id: string, data: UpdateAcpAgentInstanceDTO): Promise<AcpAgentInstanceView | undefined> => {
    return window.electronAPI.acpInstances.update(id, data)
  },

  delete: (id: string): Promise<boolean> => {
    return window.electronAPI.acpInstances.delete(id)
  },

  install: (id: string): Promise<AcpInstallResult> => {
    return window.electronAPI.acpInstances.install(id)
  },

  validateLocalCommand: (executable: string): Promise<LocalCommandValidationResult> => {
    return window.electronAPI.acpInstances.validateLocalCommand(executable)
  }
}

export const harnessMaintenanceApi = {
  get: (): Promise<HarnessMaintenanceStatus[]> => {
    return window.electronAPI.harnessMaintenance.get()
  },

  refresh: (fresh?: boolean): Promise<HarnessMaintenanceStatus[]> => {
    return window.electronAPI.harnessMaintenance.refresh(fresh)
  },

  update: (harness: HarnessKey): Promise<HarnessUpdateResult> => {
    return window.electronAPI.harnessMaintenance.update(harness)
  },

  updateAll: (): Promise<HarnessUpdateAllResult> => {
    return window.electronAPI.harnessMaintenance.updateAll()
  },

  onUpdated: (callback: (statuses: HarnessMaintenanceStatus[]) => void): (() => void) => {
    return window.electronAPI.harnessMaintenance.onUpdated(callback)
  },

  onProgress: (callback: (data: { harness: HarnessKey; chunk: string }) => void): (() => void) => {
    return window.electronAPI.harnessMaintenance.onProgress(callback)
  }
}

export const cursorAuthApi = {
  status: (): Promise<CursorAuthStatus> => {
    return window.electronAPI.cursor.authStatus()
  },

  startBrowserLogin: (): Promise<CursorLoginUrlResult> => {
    return window.electronAPI.cursor.startBrowserLogin()
  },

  cancelBrowserLogin: (): Promise<void> => {
    return window.electronAPI.cursor.cancelBrowserLogin()
  },

  logout: (): Promise<void> => {
    return window.electronAPI.cursor.logout()
  },

  onLoginComplete: (callback: (event: CursorLoginCompleteEvent) => void): (() => void) => {
    return window.electronAPI.cursor.onLoginComplete(callback)
  }
}

export const agentApi = {
  getAll: (): Promise<Agent[]> => {
    return window.electronAPI.agents.getAll()
  },

  getById: (id: string): Promise<Agent | undefined> => {
    return window.electronAPI.agents.get(id)
  },

  create: (data: CreateAgentDTO): Promise<Agent> => {
    return window.electronAPI.agents.create(data)
  },

  update: (id: string, data: UpdateAgentDTO): Promise<Agent | undefined> => {
    return window.electronAPI.agents.update(id, data)
  },

  delete: (id: string): Promise<boolean> => {
    return window.electronAPI.agents.delete(id)
  }
}

export const agentSessionApi = {
  start: (agentId: string, taskId: string, workspaceDir?: string, skipInitialPrompt?: boolean): Promise<{ sessionId: string }> => {
    return window.electronAPI.agentSession.start(agentId, taskId, workspaceDir, skipInitialPrompt)
  },

  resume: (agentId: string, taskId: string, ocSessionId: string): Promise<{ sessionId: string; ended?: boolean }> => {
    return window.electronAPI.agentSession.resume(agentId, taskId, ocSessionId)
  },

  abort: (sessionId: string): Promise<{ success: boolean }> => {
    return window.electronAPI.agentSession.abort(sessionId)
  },

  stop: (sessionId: string): Promise<{ success: boolean }> => {
    return window.electronAPI.agentSession.stop(sessionId)
  },

  stopByTaskId: (taskId: string): Promise<{ success: boolean; sessionId: string | null }> => {
    return window.electronAPI.agentSession.stopByTaskId(taskId)
  },

  /** Ends Mastermind's conversation and drops its resume anchor (never touches saved memories). */
  clearMastermind: (): Promise<{ success: boolean }> => {
    return window.electronAPI.agentSession.clearMastermind()
  },

  send: (sessionId: string, message: string, taskId?: string, agentId?: string, attachments?: AgentMessageAttachment[]): Promise<{ success: boolean; newSessionId?: string }> => {
    return window.electronAPI.agentSession.send(sessionId, message, taskId, agentId, attachments)
  },

  sendByTaskId: (taskId: string, message: string, attachments?: AgentMessageAttachment[]): Promise<{ success: boolean; sessionId: string | null; newSessionId?: string }> => {
    return window.electronAPI.agentSession.sendByTaskId(taskId, message, attachments)
  },

  approve: (sessionId: string, approved: boolean, message?: string, responseType?: 'permission' | 'question', requestId?: string): Promise<{ success: boolean }> => {
    if (requestId) return window.electronAPI.agentSession.approve(sessionId, approved, message, responseType, requestId)
    if (responseType) return window.electronAPI.agentSession.approve(sessionId, approved, message, responseType)
    return window.electronAPI.agentSession.approve(sessionId, approved, message)
  },

  syncSkills: (sessionId: string): Promise<SkillSyncResult> => {
    return window.electronAPI.agentSession.syncSkills(sessionId)
  },

  syncSkillsForTask: (taskId: string): Promise<SkillSyncResult> => {
    return window.electronAPI.agentSession.syncSkillsForTask(taskId)
  },

  learnFromSession: (sessionId: string, message: string): Promise<SkillSyncResult> => {
    return window.electronAPI.agentSession.learnFromSession(sessionId, message)
  },

  getRawTranscript: (taskId: string): Promise<Array<{ role: string; parts: Array<{ type: string; content?: string; tool?: { name: string; status?: string; input?: string; output?: string; error?: string } }> }>> => {
    return window.electronAPI.agentSession.getRawTranscript(taskId)
  },

  /** Resync for the transcript:changed stream (whole transcript when sinceRev is omitted). */
  getTranscriptSync: (taskId: string, sinceRev?: number): Promise<TranscriptSync> => {
    return window.electronAPI.agentSession.getTranscriptSync(taskId, sinceRev)
  }
}

export const agentConfigApi = {
  getProviders: (serverUrl?: string, backendType?: string): Promise<{ providers: { id: string; name: string; models: unknown }[]; default: Record<string, string> } | null> => {
    return window.electronAPI.agentConfig.getProviders(serverUrl, backendType)
  },
  testConnection: (serverUrl?: string, backendType?: string): Promise<
    | { success: true; providers: { id: string; name: string; models: unknown }[]; default: Record<string, string> }
    | { success: false; error: string }
  > => {
    return window.electronAPI.agentConfig.testConnection(serverUrl, backendType)
  }
}

export const shellApi = {
  openPath: (filePath: string): Promise<void> => {
    return window.electronAPI.shell.openPath(filePath)
  },
  showItemInFolder: (filePath: string): Promise<void> => {
    return window.electronAPI.shell.showItemInFolder(filePath)
  },
  readTextFile: (filePath: string): Promise<{ content: string; size: number } | null> => {
    return window.electronAPI.shell.readTextFile(filePath)
  }
}

export const notificationApi = {
  show: (title: string, body: string): Promise<void> => {
    return window.electronAPI.notifications.show(title, body)
  }
}

export const onOverdueCheck = (callback: () => void): (() => void) => {
  return window.electronAPI.onOverdueCheck(callback)
}

export const onTasksRefresh = (callback: () => void): (() => void) => {
  return window.electronAPI.onTasksRefresh(callback)
}

export const attachmentApi = {
  readScad: (taskId: string, attachmentId: string): Promise<string> => window.electronAPI.attachments.readScad(taskId, attachmentId),
  saveScad: (taskId: string, attachmentId: string, content: string, expectedContent: string): Promise<void> => window.electronAPI.attachments.saveScad(taskId, attachmentId, content, expectedContent),
  renderScad: (taskId: string, attachmentId: string): Promise<string> => window.electronAPI.attachments.renderScad(taskId, attachmentId),
  pick: (): Promise<string[]> => {
    return window.electronAPI.attachments.pick()
  },

  save: (taskId: string, filePath: string): Promise<FileAttachment> => {
    return window.electronAPI.attachments.save(taskId, filePath)
  },

  stageClipboardFile: (filename: string, data: Uint8Array): Promise<string> => {
    return window.electronAPI.attachments.stageClipboardFile(filename, data)
  },

  remove: (taskId: string, attachmentId: string): Promise<void> => {
    return window.electronAPI.attachments.remove(taskId, attachmentId)
  },

  open: (taskId: string, attachmentId: string): Promise<void> => {
    return window.electronAPI.attachments.open(taskId, attachmentId)
  },

  download: (taskId: string, attachmentId: string): Promise<void> => {
    return window.electronAPI.attachments.download(taskId, attachmentId)
  }
}

export const onAgentOutput = (callback: (event: AgentOutputEvent) => void): (() => void) => {
  return window.electronAPI.onAgentOutput(callback)
}

export const onAgentOutputBatch = (callback: (event: AgentOutputBatchEvent) => void): (() => void) => {
  return window.electronAPI.onAgentOutputBatch(callback)
}

export const onArtifactUpdated = (callback: (event: { taskId: string; artifact: import('@shared/artifacts').Artifact }) => void): (() => void) => {
  return window.electronAPI.onArtifactUpdated(callback)
}

export const onTranscriptChanged = (callback: (event: TranscriptChangedEvent) => void): (() => void) => {
  return window.electronAPI.onTranscriptChanged(callback)
}

export const onAgentWorkspaceEvent = (callback: (event: AgentWorkspaceEvent) => void): (() => void) => {
  return window.electronAPI.onAgentWorkspaceEvent(callback)
}

export const onAgentStatus = (callback: (event: AgentStatusEvent) => void): (() => void) => {
  return window.electronAPI.onAgentStatus(callback)
}

export const onAgentApproval = (callback: (event: AgentApprovalRequest) => void): (() => void) => {
  return window.electronAPI.onAgentApproval(callback)
}

export const usageApi = {
  getLimits(): Promise<ProviderUsageLimits[]> {
    return window.electronAPI.usage.getLimits()
  },
  refreshLimits(options?: { force?: boolean }): Promise<UsageLimitsRefreshResult> {
    return window.electronAPI.usage.refreshLimits(options)
  },
  getSummary(query?: UsageSummaryQuery): Promise<UsageSummary | null> {
    return window.electronAPI.usage.getSummary(query)
  },
  setCursorKeychainAccess(enabled: boolean): Promise<UsageLimitsRefreshResult> {
    return window.electronAPI.usage.setCursorKeychainAccess(enabled)
  },
  getLimitRecovery(taskId: string): Promise<UsageLimitRecovery | null> {
    return window.electronAPI.usage.getLimitRecovery(taskId)
  },
  setLimitRecoveryAutoResume(taskId: string, autoResume: boolean): Promise<UsageLimitRecovery | null> {
    return window.electronAPI.usage.setLimitRecoveryAutoResume(taskId, autoResume)
  },
  refreshRates(options?: { force?: boolean }): Promise<{ refreshed: boolean; fetchedAt: number }> {
    return window.electronAPI.usage.refreshRates(options)
  },
  listModelPrices(): Promise<CustomModelPrice[]> {
    return window.electronAPI.usage.listModelPrices()
  },
  setModelPrice(price: CustomModelPrice): Promise<CustomModelPrice[]> {
    return window.electronAPI.usage.setModelPrice(price)
  },
  resetModelPrice(model: string): Promise<CustomModelPrice[]> {
    return window.electronAPI.usage.resetModelPrice(model)
  },
  getParallelismSummary(query: { days: number; utcOffsetMinutes?: number }): Promise<UsageParallelismResponse> {
    return window.electronAPI.usage.getParallelismSummary(query)
  },
  copyImageToClipboard(pngBytes: ArrayBuffer): Promise<{ success: boolean }> {
    return window.electronAPI.usage.copyImageToClipboard(pngBytes)
  },
  saveImage(pngBytes: ArrayBuffer, defaultFileName: string): Promise<{ saved: boolean; filePath?: string }> {
    return window.electronAPI.usage.saveImage(pngBytes, defaultFileName)
  }
}

export const onUsageLimitRecoveryUpdated = (callback: (recovery: UsageLimitRecovery) => void): (() => void) => {
  return window.electronAPI.onUsageLimitRecoveryUpdated(callback)
}

export const onUsageModelPricesUpdated = (callback: (prices: CustomModelPrice[]) => void): (() => void) => {
  return window.electronAPI.onUsageModelPricesUpdated(callback)
}

export const onUsageLimitsUpdated = (callback: (limits: ProviderUsageLimits) => void): (() => void) => {
  return window.electronAPI.onUsageLimitsUpdated(callback)
}

export const onUsageRecorded = (callback: (records: TokenUsageRecord[]) => void): (() => void) => {
  return window.electronAPI.onUsageRecorded(callback)
}

export const onAgentIncompatibleSession = (callback: (event: { taskId: string; agentId: string; error: string }) => void): (() => void) => {
  return window.electronAPI.onAgentIncompatibleSession(callback)
}

export const onTaskUpdated = (callback: (event: { taskId: string; updates: Partial<WorkfloTask> }) => void): (() => void) => {
  return window.electronAPI.onTaskUpdated(callback)
}

/** Fires when the main process could not push a completion to the task's source. */
export const onTaskSourceActionFailed = (
  callback: (event: { taskId: string; taskTitle: string; error: string }) => void
): (() => void) => {
  return window.electronAPI.onTaskSourceActionFailed(callback)
}

export const onTaskCreated = (callback: (event: { task: WorkfloTask }) => void): (() => void) => {
  return window.electronAPI.onTaskCreated(callback)
}

export const onTaskDeleted = (callback: (event: { taskId: string }) => void): (() => void) => {
  return window.electronAPI.onTaskDeleted(callback)
}

export const settingsApi = {
  get: (key: string): Promise<string | null> => {
    return window.electronAPI.settings.get(key)
  },
  set: (key: string, value: string): Promise<void> => {
    return window.electronAPI.settings.set(key, value)
  },
  getAll: (): Promise<Record<string, string>> => {
    return window.electronAPI.settings.getAll()
  }
}

export const pushTest = (): Promise<{ success: boolean; sent: number }> => window.electronAPI.pushTest()
export const dataTransferApi = {
  exportData: (categories: DataCategory[]): Promise<DataExportResult> => {
    return window.electronAPI.dataTransfer.exportData(categories)
  },
  pickImport: (): Promise<DataImportPreview | null> => {
    return window.electronAPI.dataTransfer.pickImport()
  },
  cancelImport: (): Promise<void> => {
    return window.electronAPI.dataTransfer.cancelImport()
  },
  importData: (categories: DataCategory[]): Promise<DataImportResult> => {
    return window.electronAPI.dataTransfer.importData(categories)
  }
}

export const updaterApi = {
  check: (): Promise<{ success: boolean; version?: string; error?: string }> => {
    return window.electronAPI?.updater?.check() ?? Promise.resolve({ success: false, error: 'Not available' })
  },
  download: (): Promise<{ success: boolean; error?: string }> => {
    return window.electronAPI?.updater?.download() ?? Promise.resolve({ success: false, error: 'Not available' })
  },
  install: (): Promise<void> => {
    return window.electronAPI?.updater?.install() ?? Promise.resolve()
  },
  getVersion: (): Promise<string> => {
    return window.electronAPI?.updater?.getVersion() ?? Promise.resolve('?.?.?')
  },
  onStatus: (callback: (data: { status: string; version?: string; percent?: number; error?: string; releaseNotes?: string; releaseDate?: string; currentVersion?: string }) => void): (() => void) => {
    return window.electronAPI?.updater?.onStatus(callback) ?? (() => {})
  },
  onMenuCheckForUpdates: (callback: () => void): (() => void) => {
    return window.electronAPI?.updater?.onMenuCheckForUpdates(callback) ?? (() => {})
  }
}

export const mobileApi = {
  getInfo: (): Promise<{
    url: string
    port: number
    lanUrl: string
    tunnelUrl: string | null
    tunnelActive: boolean
    remoteMode: 'quick' | 'custom'
    customUrl: string | null
  }> => {
    return (
      window.electronAPI?.mobile?.getInfo() ??
      Promise.resolve({ url: '', port: 0, lanUrl: '', tunnelUrl: null, tunnelActive: false, remoteMode: 'quick', customUrl: null })
    )
  },
  startTunnel: (): Promise<{ tunnelUrl: string }> => {
    return window.electronAPI?.mobile?.startTunnel() ?? Promise.resolve({ tunnelUrl: '' })
  },
  stopTunnel: (): Promise<{ success: boolean }> => {
    return window.electronAPI?.mobile?.stopTunnel() ?? Promise.resolve({ success: false })
  },
  setCustomUrl: (url: string): Promise<{ url: string }> => {
    return window.electronAPI?.mobile?.setCustomUrl(url) ?? Promise.resolve({ url: '' })
  },
  clearCustomUrl: (): Promise<{ success: boolean }> => {
    return window.electronAPI?.mobile?.clearCustomUrl() ?? Promise.resolve({ success: false })
  },
  getPendingPin: (): Promise<{ pin: string; pairCodeId: string; expiresAt: number } | null> => {
    return window.electronAPI?.mobile?.getPendingPin() ?? Promise.resolve(null)
  },
  getSessions: (): Promise<{ id: string; device_name: string; paired_at: number; last_seen: number }[]> => {
    return window.electronAPI?.mobile?.getSessions() ?? Promise.resolve([])
  },
  revokeSession: (sessionId: string): Promise<{ success: boolean }> => {
    return window.electronAPI?.mobile?.revokeSession(sessionId) ?? Promise.resolve({ success: false })
  },
  revokeAllSessions: (): Promise<{ success: boolean }> => {
    return window.electronAPI?.mobile?.revokeAllSessions() ?? Promise.resolve({ success: false })
  },
  onPairingInitiated: (fn: (data: { pin: string; pairCodeId: string; expiresAt: number }) => void): void => {
    window.electronAPI?.mobile?.onPairingInitiated(fn)
  },
  onDeviceConnected: (fn: (data: { sessionId: string; deviceName: string }) => void): void => {
    window.electronAPI?.mobile?.onDeviceConnected(fn)
  }
}

export const githubApi = {
  checkCli: (): Promise<GhCliStatus> => {
    return window.electronAPI.github.checkCli()
  },
  startAuth: (): Promise<void> => {
    return window.electronAPI.github.startAuth()
  },
  fetchOrgs: (): Promise<string[]> => {
    return window.electronAPI.github.fetchOrgs()
  },
  fetchOrgRepos: (org: string): Promise<GitHubRepo[]> => {
    return window.electronAPI.github.fetchOrgRepos(org)
  },
  fetchUserRepos: (): Promise<GitHubRepo[]> => {
    return window.electronAPI.github.fetchUserRepos()
  },
  fetchCollaborators: (owner: string, repo: string): Promise<GitHubCollaborator[]> => {
    return window.electronAPI.github.fetchCollaborators(owner, repo)
  }
}

export const gitlabApi = {
  checkCli: (): Promise<GlabCliStatus> => {
    return window.electronAPI.gitlab.checkCli()
  },
  startAuth: (): Promise<void> => {
    return window.electronAPI.gitlab.startAuth()
  },
  fetchOrgs: (): Promise<string[]> => {
    return window.electronAPI.gitlab.fetchOrgs()
  },
  fetchOrgRepos: (org: string): Promise<GitHubRepo[]> => {
    return window.electronAPI.gitlab.fetchOrgRepos(org)
  },
  fetchUserRepos: (): Promise<GitHubRepo[]> => {
    return window.electronAPI.gitlab.fetchUserRepos()
  }
}

export const taskSourceApi = {
  getAll: (): Promise<TaskSource[]> => {
    return window.electronAPI.taskSources.getAll()
  },

  getById: (id: string): Promise<TaskSource | undefined> => {
    return window.electronAPI.taskSources.get(id)
  },

  create: (data: CreateTaskSourceDTO): Promise<TaskSource> => {
    return window.electronAPI.taskSources.create(data)
  },

  update: (id: string, data: UpdateTaskSourceDTO): Promise<TaskSource | undefined> => {
    return window.electronAPI.taskSources.update(id, data)
  },

  delete: (id: string): Promise<boolean> => {
    return window.electronAPI.taskSources.delete(id)
  },

  sync: (sourceId: string): Promise<SyncResult> => {
    return window.electronAPI.taskSources.sync(sourceId)
  },

  exportUpdate: (taskId: string, fields: Record<string, unknown>): Promise<void> => {
    return window.electronAPI.taskSources.exportUpdate(taskId, fields)
  },

  getUsers: (sourceId: string): Promise<SourceUser[]> => {
    return window.electronAPI.taskSources.getUsers(sourceId)
  },

  reassign: (taskId: string, userIds: string[], assigneeDisplay: string): Promise<ReassignResult> => {
    return window.electronAPI.taskSources.reassign(taskId, userIds, assigneeDisplay)
  }
}

export const skillApi = {
  getAll: (): Promise<Skill[]> => {
    return window.electronAPI.skills.getAll()
  },

  getById: (id: string): Promise<Skill | undefined> => {
    return window.electronAPI.skills.get(id)
  },

  create: (data: CreateSkillDTO): Promise<Skill> => {
    return window.electronAPI.skills.create(data)
  },

  update: (id: string, data: UpdateSkillDTO): Promise<Skill | undefined> => {
    return window.electronAPI.skills.update(id, data)
  },

  delete: (id: string): Promise<boolean> => {
    return window.electronAPI.skills.delete(id)
  }
}

export const secretApi = {
  getAll: (): Promise<Secret[]> => {
    return window.electronAPI.secrets.getAll()
  },

  getById: (id: string): Promise<Secret | undefined> => {
    return window.electronAPI.secrets.get(id)
  },

  create: (data: CreateSecretDTO): Promise<Secret> => {
    return window.electronAPI.secrets.create(data)
  },

  update: (id: string, data: UpdateSecretDTO): Promise<Secret | undefined> => {
    return window.electronAPI.secrets.update(id, data)
  },

  delete: (id: string): Promise<boolean> => {
    return window.electronAPI.secrets.delete(id)
  }
}

export const memoryApi = {
  list: (filter?: ListMemoriesFilterDTO): Promise<MastermindMemory[]> => {
    return window.electronAPI.memories.list(filter)
  },

  getById: (id: string): Promise<MastermindMemory | undefined> => {
    return window.electronAPI.memories.get(id)
  },

  create: (data: CreateMemoryDTO): Promise<MastermindMemory> => {
    return window.electronAPI.memories.create(data)
  },

  update: (id: string, data: UpdateMemoryDTO): Promise<MastermindMemory | undefined> => {
    return window.electronAPI.memories.update(id, data)
  },

  delete: (id: string): Promise<boolean> => {
    return window.electronAPI.memories.delete(id)
  },

  clearAll: (scope?: string): Promise<number> => {
    return window.electronAPI.memories.clearAll(scope)
  },

  exportToFile: (): Promise<{ saved: boolean; filePath?: string }> => {
    return window.electronAPI.memories.exportToFile()
  },

  importFromFile: (): Promise<{ imported: number; skipped: number; duplicates: number; warning?: string } | { canceled: true } | { error: string }> => {
    return window.electronAPI.memories.importFromFile()
  }
}

export const onMastermindMemoryContext = (
  callback: (event: { count: number; ids: string[] }) => void
): (() => void) => {
  return window.electronAPI.onMastermindMemoryContext(callback)
}

export const onMastermindMemorySaved = (
  callback: (event: { memory: MastermindMemory; deduped: boolean; updated: boolean; previous?: MastermindMemory }) => void
): (() => void) => {
  return window.electronAPI.onMastermindMemorySaved(callback)
}

export const onMastermindMemoryDeleted = (callback: (event: { id: string }) => void): (() => void) => {
  return window.electronAPI.onMastermindMemoryDeleted(callback)
}

export const depsApi = {
  check: (): Promise<DepsStatus> => window.electronAPI.deps.check(),
  setOpencodePath: (dirPath: string): Promise<{ success: boolean; error?: string }> =>
    window.electronAPI.deps.setOpencodePath(dirPath)
}

export const pluginApi = {
  list: (): Promise<PluginMeta[]> => {
    return window.electronAPI.plugins.list()
  },

  getConfigSchema: (pluginId: string): Promise<ConfigFieldSchema[]> => {
    return window.electronAPI.plugins.getConfigSchema(pluginId)
  },

  getDocumentation: (pluginId: string): Promise<string | null> => {
    return window.electronAPI.plugins.getDocumentation(pluginId)
  },

  resolveOptions: (pluginId: string, resolverKey: string, config: Record<string, unknown>, mcpServerId?: string, sourceId?: string): Promise<ConfigFieldOption[]> => {
    return window.electronAPI.plugins.resolveOptions(pluginId, resolverKey, config, mcpServerId, sourceId)
  },

  getActions: (pluginId: string, config: Record<string, unknown>): Promise<PluginAction[]> => {
    return window.electronAPI.plugins.getActions(pluginId, config)
  },

  executeAction: (actionId: string, taskId: string, sourceId: string, input?: string): Promise<ActionResult> => {
    return window.electronAPI.plugins.executeAction(actionId, taskId, sourceId, input)
  }
}

export const claudePluginApi = {
  getMarketplaceSources: (): Promise<MarketplaceSource[]> => {
    return window.electronAPI.claudePlugins.getMarketplaceSources()
  },

  addMarketplaceSource: (data: { name: string; source_type?: string; source_url: string; auto_update?: boolean }): Promise<MarketplaceSource> => {
    return window.electronAPI.claudePlugins.addMarketplaceSource(data)
  },

  removeMarketplaceSource: (id: string): Promise<boolean> => {
    return window.electronAPI.claudePlugins.removeMarketplaceSource(id)
  },

  fetchCatalog: (sourceId: string): Promise<MarketplaceCatalog | null> => {
    return window.electronAPI.claudePlugins.fetchCatalog(sourceId)
  },

  discoverPlugins: (searchQuery?: string): Promise<DiscoverablePlugin[]> => {
    return window.electronAPI.claudePlugins.discoverPlugins(searchQuery)
  },

  getInstalledPlugins: (): Promise<InstalledPlugin[]> => {
    return window.electronAPI.claudePlugins.getInstalledPlugins()
  },

  installPlugin: (pluginName: string, marketplaceId: string, scope?: string): Promise<InstalledPlugin> => {
    return window.electronAPI.claudePlugins.installPlugin(pluginName, marketplaceId, scope)
  },

  uninstallPlugin: (pluginId: string): Promise<boolean> => {
    return window.electronAPI.claudePlugins.uninstallPlugin(pluginId)
  },

  enablePlugin: (pluginId: string): Promise<InstalledPlugin | undefined> => {
    return window.electronAPI.claudePlugins.enablePlugin(pluginId)
  },

  disablePlugin: (pluginId: string): Promise<InstalledPlugin | undefined> => {
    return window.electronAPI.claudePlugins.disablePlugin(pluginId)
  },

  getPluginResources: (pluginId: string): Promise<PluginResources> => {
    return window.electronAPI.claudePlugins.getPluginResources(pluginId)
  }
}

export const worktreeApi = {
  setup: (taskId: string, repos: { fullName: string; defaultBranch: string }[], org: string, provider: 'github' | 'gitlab'): Promise<string> => {
    return window.electronAPI.worktree.setup(taskId, repos, org, provider)
  },
  cleanup: (taskId: string, repos: { fullName: string }[], org: string, removeTaskDir?: boolean): Promise<void> => {
    return window.electronAPI.worktree.cleanup(taskId, repos, org, removeTaskDir)
  },
  changes: (taskId: string, repos: { fullName: string }[]): Promise<Array<{ repo: string; diff: string; allFiles?: string[]; workspace?: boolean; error?: string; noWorktree?: boolean; path?: string; branch?: string; pushed?: boolean; prNumber?: number; prUrl?: string; prState?: string; prTitle?: string; ciStatus?: 'passing' | 'failing' | 'pending' | 'none' }>> => {
    return window.electronAPI.worktree.changes(taskId, repos)
  },
  files: (taskId: string, repos: { fullName: string }[]): Promise<Array<{ repo: string; allFiles: string[]; workspace?: boolean; error?: string; noWorktree?: boolean; path?: string }>> => {
    return window.electronAPI.worktree.files(taskId, repos)
  },
  readFile: (taskId: string, repoFullName: string | null, filePath: string): Promise<{ content: string; size: number; binary: boolean; truncated: boolean } | null> => {
    const readFile = window.electronAPI.worktree.readFile
    if (typeof readFile !== 'function') {
      return Promise.reject(new Error('Restart 20x to enable workspace file previews.'))
    }
    return readFile(taskId, repoFullName, filePath)
  },
  runCleanupNow: (): Promise<{ cleaned: number; retiredWorkspaces: number; errors: string[]; nodeModulesCleaned: number; nextCachesCleaned: number; turboFilesCleaned: number; turboBytesCleaned: number }> => {
    return window.electronAPI.worktree.runCleanupNow()
  }
}

export const onWorktreeProgress = (callback: (event: WorktreeProgressEvent) => void): (() => void) => {
  return window.electronAPI.onWorktreeProgress(callback)
}

export const onWorkspaceCleanupProgress = (callback: (event: WorkspaceCleanupProgressEvent) => void): (() => void) => {
  return window.electronAPI.onWorkspaceCleanupProgress(callback)
}

export const enterpriseApi = {
  signupInBrowser: (mode: 'register' | 'login' = 'register'): Promise<{
    userId: string
    email: string
    companies: { id: string; name: string; isPrimary: boolean }[]
  }> => {
    return window.electronAPI.enterprise.signupInBrowser(mode)
  },

  login: (email: string, password: string): Promise<{
    userId: string
    email: string
    companies: { id: string; name: string; isPrimary: boolean }[]
  }> => {
    return window.electronAPI.enterprise.login(email, password)
  },

  listCompanies: (): Promise<{ id: string; name: string; isPrimary: boolean }[]> => {
    return window.electronAPI.enterprise.listCompanies()
  },

  selectTenant: (tenantId: string): Promise<{
    token: string
    tenant: { id: string; name: string }
    warnings?: string[]
  }> => {
    return window.electronAPI.enterprise.selectTenant(tenantId)
  },

  logout: (): Promise<void> => {
    return window.electronAPI.enterprise.logout()
  },

  getSession: (): Promise<{
    isAuthenticated: boolean
    userEmail: string | null
    userId: string | null
    currentTenant: { id: string; name: string } | null
  }> => {
    return window.electronAPI.enterprise.getSession()
  },

  refreshToken: (): Promise<{ token: string }> => {
    return window.electronAPI.enterprise.refreshToken()
  },

  syncResources: (): Promise<{ agents: { created: number; updated: number }; skills: { created: number; updated: number; pushed: number }; mcpServers: { created: number; updated: number }; taskSources: { created: number; updated: number }; errors: string[] } | null> => {
    return window.electronAPI.enterprise.syncResources()
  },

  apiRequest: (method: string, path: string, body?: unknown): Promise<unknown> => {
    return window.electronAPI.enterprise.apiRequest(method, path, body)
  },

  getApiUrl: (): Promise<string> => {
    return window.electronAPI.enterprise.getApiUrl()
  },

  getJwt: (): Promise<string> => {
    return window.electronAPI.enterprise.getJwt()
  },

  getAuthTokens: (): Promise<{ accessToken: string; refreshToken: string; tenantId: string | null }> => {
    return window.electronAPI.enterprise.getAuthTokens()
  },

  enableIframeAuth: (): Promise<{ apiUrl: string }> => {
    return window.electronAPI.enterprise.enableIframeAuth()
  },

  disableIframeAuth: (): Promise<void> => {
    return window.electronAPI.enterprise.disableIframeAuth()
  },

  getAiGatewayStatus: (): Promise<{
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
  }> => {
    return window.electronAPI.enterprise.getAiGatewayStatus()
  },

  onSyncComplete: (callback: (data: { success: boolean; syncMs?: number; error?: string; syncStats?: { agents: { created: number; updated: number }; skills: { created: number; updated: number; pushed: number }; mcpServers: { created: number; updated: number }; taskSources: { created: number; updated: number }; errors: string[] } }) => void): (() => void) => {
    return window.electronAPI.enterprise.onSyncComplete(callback)
  }
}

// ── Voice control ───────────────────────────────────────────
// A thin pass-through. The renderer never decides what a command does; it only
// captures audio and shows what the main process reports.

export const voiceApi = {
  getSnapshot: (): Promise<VoiceSnapshot> => window.electronAPI.voice.getSnapshot(),
  setEnabled: (enabled: boolean): Promise<VoiceSnapshot> => window.electronAPI.voice.setEnabled(enabled),
  getPermission: (): Promise<{ status: MicrophonePermission }> => window.electronAPI.voice.getPermission(),
  requestPermission: (): Promise<{ status: MicrophonePermission }> =>
    window.electronAPI.voice.requestPermission(),
  startTurn: (mode: VoiceTurnMode, context: VoiceUiContext): Promise<{ turnId: string } | { error: string }> =>
    window.electronAPI.voice.startTurn(mode, context),
  pushAudio: (turnId: string, chunk: Uint8Array): Promise<void> =>
    window.electronAPI.voice.pushAudio(turnId, chunk),
  endTurn: (turnId: string): Promise<void> => window.electronAPI.voice.endTurn(turnId),
  cancelTurn: (turnId?: string): Promise<void> => window.electronAPI.voice.cancelTurn(turnId),
  confirm: (turnId: string, choice?: { taskId?: string; agentName?: string }): Promise<{ success: boolean }> =>
    window.electronAPI.voice.confirm(turnId, choice),
  dismiss: (turnId: string): Promise<void> => window.electronAPI.voice.dismiss(turnId),
  getRuntime: (): Promise<VoiceRuntimeStatus> => window.electronAPI.voice.getRuntime(),
  installRuntime: (): Promise<VoiceRuntimeStatus> => window.electronAPI.voice.installRuntime(),
  removeRuntime: (): Promise<VoiceRuntimeStatus> => window.electronAPI.voice.removeRuntime(),
  listModels: (): Promise<VoiceModelState[]> => window.electronAPI.voice.listModels(),
  installModel: (id: string): Promise<VoiceModelState> => window.electronAPI.voice.installModel(id),
  removeModel: (id: string): Promise<VoiceModelState[]> => window.electronAPI.voice.removeModel(id),
  selectModel: (id: string): Promise<VoiceModelState[]> => window.electronAPI.voice.selectModel(id),
  removeAllModels: (): Promise<{ success: boolean }> => window.electronAPI.voice.removeAllModels(),
  setCustomModelDir: (dir: string): Promise<VoiceSnapshot> => window.electronAPI.voice.setCustomModelDir(dir),
  pickModelDir: (): Promise<{ dir: string | null }> => window.electronAPI.voice.pickModelDir(),
  setEndpointSilence: (seconds: number): Promise<{ success: boolean }> =>
    window.electronAPI.voice.setEndpointSilence(seconds),
  setShortcut: (accelerator: string): Promise<VoiceSnapshot> => window.electronAPI.voice.setShortcut(accelerator),
  expectAnswer: (turnId: string, taskId?: string): Promise<void> =>
    window.electronAPI.voice.expectAnswer(turnId, taskId),
  /** The user typed rather than spoke, so no answer is expected by voice. */
  answerNotExpected: (taskId?: string): Promise<void> =>
    window.electronAPI?.voice?.answerNotExpected?.(taskId) ?? Promise.resolve(),
  onState: (callback: (event: VoiceStateEvent) => void): (() => void) =>
    window.electronAPI.voice.onState(callback),
  onPartial: (callback: (event: { turnId: string; text: string }) => void): (() => void) =>
    window.electronAPI.voice.onPartial(callback),
  onFinal: (callback: (event: { turnId: string; text: string }) => void): (() => void) =>
    window.electronAPI.voice.onFinal(callback),
  onSegment: (
    callback: (event: { turnId: string; text: string; index: number }) => void
  ): (() => void) => window.electronAPI.voice.onSegment(callback),
  onOutcome: (callback: (event: VoiceActionOutcome) => void): (() => void) =>
    window.electronAPI.voice.onOutcome(callback),
  onStatus: (callback: (event: Partial<VoiceSnapshot> & { model?: VoiceModelState }) => void): (() => void) =>
    window.electronAPI.voice.onStatus(callback),
  onError: (callback: (event: { message: string; code?: string }) => void): (() => void) =>
    window.electronAPI.voice.onError(callback),
  onNavigate: (callback: (event: { destination: VoiceViewName; taskId: string | null }) => void): (() => void) =>
    window.electronAPI.voice.onNavigate(callback),
  onDictate: (callback: (event: { turnId: string; text: string }) => void): (() => void) =>
    window.electronAPI.voice.onDictate(callback),
  onRuntimeProgress: (callback: (event: VoiceRuntimeProgressEvent) => void): (() => void) =>
    window.electronAPI.voice.onRuntimeProgress(callback),
  onHotkey: (callback: (event: { action: string }) => void): (() => void) =>
    window.electronAPI.voice.onHotkey(callback)
}

/** Spoken answers. Main produces the audio; the renderer only plays it. */
export const voiceTtsApi = {
  getSnapshot: (): Promise<VoiceTtsSnapshot> => window.electronAPI.voice.tts.getSnapshot(),
  setEnabled: (enabled: boolean): Promise<VoiceTtsSnapshot> =>
    window.electronAPI.voice.tts.setEnabled(enabled),
  setEngine: (engine: VoiceTtsEngineId): Promise<VoiceTtsSnapshot> =>
    window.electronAPI.voice.tts.setEngine(engine),
  setVoice: (voiceId: string): Promise<VoiceTtsSnapshot> => window.electronAPI.voice.tts.setVoice(voiceId),
  setSpeed: (speed: number): Promise<VoiceTtsSnapshot> => window.electronAPI.voice.tts.setSpeed(speed),
  setMaxChars: (maxChars: number): Promise<VoiceTtsSnapshot> =>
    window.electronAPI.voice.tts.setMaxChars(maxChars),
  setSpeakActionResults: (on: boolean): Promise<VoiceTtsSnapshot> =>
    window.electronAPI.voice.tts.setSpeakActionResults(on),
  setOnlyVoiceTurns: (on: boolean): Promise<VoiceTtsSnapshot> =>
    window.electronAPI.voice.tts.setOnlyVoiceTurns(on),
  installModel: (id: string): Promise<VoiceTtsSnapshot> => window.electronAPI.voice.tts.installModel(id),
  selectModel: (id: string): Promise<VoiceTtsSnapshot> => window.electronAPI.voice.tts.selectModel(id),
  removeModel: (id: string): Promise<VoiceTtsSnapshot> => window.electronAPI.voice.tts.removeModel(id),
  preview: (voiceId: string): Promise<{ spoken: boolean }> => window.electronAPI.voice.tts.preview(voiceId),
  speak: (text: string, taskId?: string): Promise<{ spoken: boolean }> =>
    window.electronAPI.voice.tts.speak(text, taskId),
  stop: (): Promise<void> => window.electronAPI.voice.tts.stop(),
  onSpeechStart: (callback: (event: VoiceSpeechStartEvent) => void): (() => void) =>
    window.electronAPI.voice.tts.onSpeechStart(callback),
  onSpeechChunk: (callback: (event: VoiceSpeechChunkEvent) => void): (() => void) =>
    window.electronAPI.voice.tts.onSpeechChunk(callback),
  onSpeechEnd: (callback: (event: VoiceSpeechEndEvent) => void): (() => void) =>
    window.electronAPI.voice.tts.onSpeechEnd(callback),
  onStatus: (callback: (event: VoiceTtsSnapshot) => void): (() => void) =>
    window.electronAPI.voice.tts.onStatus(callback),
  onModelProgress: (callback: (event: { model: VoiceTtsModelState }) => void): (() => void) =>
    window.electronAPI.voice.tts.onModelProgress(callback)
}

export const browserRecordingApi = {
  start: (panelId: string, title?: string) => window.electronAPI?.browser?.startRecording
    ? window.electronAPI.browser.startRecording(panelId, title)
    : Promise.resolve({ error: 'Browser recording is unavailable.' } as const),
  stop: (panelId: string) => window.electronAPI?.browser?.stopRecording
    ? window.electronAPI.browser.stopRecording(panelId)
    : Promise.resolve({ error: 'Browser recording is unavailable.' } as const),
  status: (panelId: string) => window.electronAPI?.browser?.recordingStatus
    ? window.electronAPI.browser.recordingStatus(panelId)
    : Promise.resolve({ recording: null }),
}
