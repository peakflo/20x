import type { FreshSessionIntent } from '../shared/session-lifecycle'
import type { BrowserRecordingManifest } from '../shared/browser-recording'
import type { BrowserImportRequest, BrowserImportResult, BrowserImportSource } from '../shared/browser-session-import'
import { contextBridge, ipcRenderer, webUtils } from 'electron'
import type {
  ConnectProgress,
  MachineActionResult,
  MachinesResult,
  PreflightResult,
  StartConnectRequest,
  StartConnectResult,
  UninstallPlan
} from '../shared/enterprise-runners'
import { createBrandFlagCache } from './brand-cache'
import type { ArtifactContent, ArtifactCopyFileResult, ArtifactFileEntry, CanvasArtifactPanelRegistration, PullRequestDetails } from '../shared/artifacts'
import { UI_COMMAND_CHANNEL, UI_COMMAND_RESULT_CHANNEL, type UiCommandAck, type UiCommandEnvelope } from '../shared/ui-commands'
import type { TaskRunDuration } from '../shared/task-run-duration'
import {
  USAGE_LIMITS_UPDATED_CHANNEL,
  USAGE_MODEL_PRICES_UPDATED_CHANNEL,
  USAGE_RECORDED_CHANNEL,
  type CustomModelPrice,
  type ProviderUsageLimits,
  type TokenUsageRecord,
  type UsageLimitsRefreshResult,
  type UsageParallelismResponse,
  type UsageSummary,
  type UsageSummaryQuery
} from '../shared/usage'
import { PROMPT_SUGGESTION_CHANNEL, type PromptSuggestionEvent } from '../shared/prompt-suggestion'
import { USAGE_LIMIT_RECOVERY_UPDATED_CHANNEL, type UsageLimitRecovery } from '../shared/usage-limit-recovery'
import {
  HARNESS_MAINTENANCE_PROGRESS_CHANNEL,
  HARNESS_MAINTENANCE_UPDATED_CHANNEL,
  type HarnessKey,
  type HarnessMaintenanceStatus,
  type HarnessUpdateAllResult,
  type HarnessUpdateResult
} from '../shared/harness-maintenance'

const brandFlagCache = createBrandFlagCache(() => ipcRenderer.sendSync('app:brandSpacesEnabled'))
ipcRenderer.on('app:brandSpacesChanged', (_event, enabled: boolean) => brandFlagCache.update(enabled))
import type { DataCategory, DataExportResult, DataImportPreview, DataImportResult } from '../shared/data-transfer'

contextBridge.exposeInMainWorld('electronAPI', {
  db: {
    getTasks: (): Promise<unknown[]> => ipcRenderer.invoke('db:getTasks'),
    getTask: (id: string): Promise<unknown> => ipcRenderer.invoke('db:getTask', id),
    getOpenTasks: (): Promise<unknown[]> => ipcRenderer.invoke('db:getOpenTasks'),
    getCompletedTasks: (input: { offset?: number; limit?: number; query?: string }): Promise<unknown> =>
      ipcRenderer.invoke('db:getCompletedTasks', input),
    getCompletedTaskStats: (windowStartIso: string | null): Promise<unknown> =>
      ipcRenderer.invoke('db:getCompletedTaskStats', windowStartIso),
    createTask: (data: Record<string, unknown>): Promise<unknown> =>
      ipcRenderer.invoke('db:createTask', data),
    updateTask: (id: string, data: Record<string, unknown>): Promise<unknown> =>
      ipcRenderer.invoke('db:updateTask', id, data),
    deleteTask: (id: string): Promise<boolean> => ipcRenderer.invoke('db:deleteTask', id),
    getSubtasks: (parentId: string): Promise<unknown[]> => ipcRenderer.invoke('db:getSubtasks', parentId),
    reorderSubtasks: (parentId: string, orderedIds: string[]): Promise<boolean> => ipcRenderer.invoke('db:reorderSubtasks', parentId, orderedIds),
    markReviewSeen: (id: string): Promise<unknown> => ipcRenderer.invoke('db:markReviewSeen', id),
    markReviewUnseen: (id: string): Promise<unknown> => ipcRenderer.invoke('db:markReviewUnseen', id),
    markAllReviewSeen: (): Promise<unknown[]> => ipcRenderer.invoke('db:markAllReviewSeen')
  },
  tasks: {
    getWorkspaceDir: (taskId: string): Promise<string> =>
      ipcRenderer.invoke('tasks:getWorkspaceDir', taskId),
    getRunDurations: (taskIds: string[]): Promise<Record<string, TaskRunDuration>> =>
      ipcRenderer.invoke('tasks:getRunDurations', taskIds)
  },
  artifacts: {
    scan: (taskId: string): Promise<ArtifactFileEntry[]> =>
      ipcRenderer.invoke('artifacts:scan', taskId),
    read: (taskId: string, relativePath: string): Promise<ArtifactContent | null> =>
      ipcRenderer.invoke('artifacts:read', taskId, relativePath),
    saveScad: (taskId: string, relativePath: string, content: string, expectedContent: string): Promise<void> =>
      ipcRenderer.invoke('artifacts:saveScad', taskId, relativePath, content, expectedContent),
    renderScad: (taskId: string, relativePath: string): Promise<string> =>
      ipcRenderer.invoke('artifacts:renderScad', taskId, relativePath),
    mcpCall: (input: import('../shared/artifact-mcp').ArtifactMcpCall): Promise<unknown> =>
      ipcRenderer.invoke('artifact:mcp-call', input),
    copyFile: (taskId: string, relativePath: string): Promise<ArtifactCopyFileResult> =>
      ipcRenderer.invoke('artifacts:copyFile', taskId, relativePath),
    saveAs: (taskId: string, relativePath: string, suggestedName: string): Promise<boolean> =>
      ipcRenderer.invoke('artifacts:saveAs', taskId, relativePath, suggestedName)
  },
  attachments: {
    readScad: (taskId: string, attachmentId: string): Promise<string> => ipcRenderer.invoke('attachments:readScad', taskId, attachmentId),
    saveScad: (taskId: string, attachmentId: string, content: string, expectedContent: string): Promise<void> => ipcRenderer.invoke('attachments:saveScad', taskId, attachmentId, content, expectedContent),
    renderScad: (taskId: string, attachmentId: string): Promise<string> => ipcRenderer.invoke('attachments:renderScad', taskId, attachmentId),
    pick: (): Promise<string[]> => ipcRenderer.invoke('attachments:pick'),
    stageClipboardFile: (filename: string, data: Uint8Array): Promise<string> =>
      ipcRenderer.invoke('attachments:stageClipboardFile', filename, data),
    save: (taskId: string, filePath: string): Promise<unknown> =>
      ipcRenderer.invoke('attachments:save', taskId, filePath),
    remove: (taskId: string, attachmentId: string): Promise<void> =>
      ipcRenderer.invoke('attachments:remove', taskId, attachmentId),
    open: (taskId: string, attachmentId: string): Promise<void> =>
      ipcRenderer.invoke('attachments:open', taskId, attachmentId),
    download: (taskId: string, attachmentId: string): Promise<void> =>
      ipcRenderer.invoke('attachments:download', taskId, attachmentId)
  },
  shell: {
    openPath: (filePath: string): Promise<void> =>
      ipcRenderer.invoke('shell:openPath', filePath),
    showItemInFolder: (filePath: string): Promise<void> =>
      ipcRenderer.invoke('shell:showItemInFolder', filePath),
    readTextFile: (filePath: string): Promise<{ content: string; size: number } | null> =>
      ipcRenderer.invoke('shell:readTextFile', filePath),
    openExternal: (url: string): Promise<void> =>
      ipcRenderer.invoke('shell:openExternal', url)
  },
  oauth: {
    startFlow: (provider: string, config: Record<string, unknown>): Promise<string> =>
      ipcRenderer.invoke('oauth:startFlow', provider, config),
    exchangeCode: (provider: string, code: string, state: string, sourceId: string): Promise<void> =>
      ipcRenderer.invoke('oauth:exchangeCode', provider, code, state, sourceId),
    startLocalhostFlow: (provider: string, config: Record<string, unknown>, sourceId: string): Promise<void> =>
      ipcRenderer.invoke('oauth:startLocalhostFlow', provider, config, sourceId),
    getValidToken: (sourceId: string): Promise<string | null> =>
      ipcRenderer.invoke('oauth:getValidToken', sourceId),
    revokeToken: (sourceId: string): Promise<void> =>
      ipcRenderer.invoke('oauth:revokeToken', sourceId)
  },
  onOAuthCallback: (callback: (event: { code: string; state: string }) => void): (() => void) => {
    const handler = (_: unknown, data: { code: string; state: string }): void => callback(data)
    ipcRenderer.on('oauth:callback', handler)
    return () => ipcRenderer.removeListener('oauth:callback', handler)
  },
  notifications: {
    show: (title: string, body: string): Promise<void> =>
      ipcRenderer.invoke('notifications:show', title, body)
  },
  agents: {
    getAll: (): Promise<unknown[]> => ipcRenderer.invoke('agent:getAll'),
    get: (id: string): Promise<unknown> => ipcRenderer.invoke('agent:get', id),
    create: (data: Record<string, unknown>): Promise<unknown> =>
      ipcRenderer.invoke('agent:create', data),
    update: (id: string, data: Record<string, unknown>): Promise<unknown> =>
      ipcRenderer.invoke('agent:update', id, data),
    delete: (id: string): Promise<boolean> => ipcRenderer.invoke('agent:delete', id)
  },
  harnessInstances: {
    list: (): Promise<unknown[]> => ipcRenderer.invoke('harnessInstance:list'),
    create: (data: Record<string, unknown>): Promise<unknown> => ipcRenderer.invoke('harnessInstance:create', data),
    update: (id: string, data: Record<string, unknown>): Promise<unknown> => ipcRenderer.invoke('harnessInstance:update', id, data),
    delete: (id: string): Promise<boolean> => ipcRenderer.invoke('harnessInstance:delete', id)
  },
  acpRegistry: {
    search: (query: string): Promise<unknown[]> => ipcRenderer.invoke('acpRegistry:search', query)
  },
  acpInstances: {
    list: (): Promise<unknown[]> => ipcRenderer.invoke('acpInstance:list'),
    create: (data: Record<string, unknown>): Promise<unknown> => ipcRenderer.invoke('acpInstance:create', data),
    update: (id: string, data: Record<string, unknown>): Promise<unknown> => ipcRenderer.invoke('acpInstance:update', id, data),
    delete: (id: string): Promise<boolean> => ipcRenderer.invoke('acpInstance:delete', id),
    install: (id: string): Promise<unknown> => ipcRenderer.invoke('acpInstance:install', id),
    validateLocalCommand: (executable: string): Promise<unknown> =>
      ipcRenderer.invoke('acpInstance:validateLocalCommand', executable)
  },
  cursor: {
    authStatus: (): Promise<unknown> => ipcRenderer.invoke('cursor:authStatus'),
    startBrowserLogin: (): Promise<unknown> => ipcRenderer.invoke('cursor:startBrowserLogin'),
    cancelBrowserLogin: (): Promise<void> => ipcRenderer.invoke('cursor:cancelBrowserLogin'),
    logout: (): Promise<void> => ipcRenderer.invoke('cursor:logout'),
    onLoginComplete: (callback: (event: unknown) => void): (() => void) => {
      const handler = (_: unknown, data: unknown): void => callback(data)
      ipcRenderer.on('cursor:loginComplete', handler)
      return () => ipcRenderer.removeListener('cursor:loginComplete', handler)
    }
  },
  mcpServers: {
    getAll: (): Promise<unknown[]> => ipcRenderer.invoke('mcp:getAll'),
    get: (id: string): Promise<unknown> => ipcRenderer.invoke('mcp:get', id),
    create: (data: Record<string, unknown>): Promise<unknown> =>
      ipcRenderer.invoke('mcp:create', data),
    update: (id: string, data: Record<string, unknown>): Promise<unknown> =>
      ipcRenderer.invoke('mcp:update', id, data),
    delete: (id: string): Promise<boolean> => ipcRenderer.invoke('mcp:delete', id),
    testConnection: (data: { id?: string; name: string; type?: string; command?: string; args?: string[]; url?: string; headers?: Record<string, string>; environment?: Record<string, string> }): Promise<{ status: string; error?: string; toolCount?: number; tools?: { name: string; description: string }[] }> =>
      ipcRenderer.invoke('mcp:testConnection', data),
    startOAuthFlow: (mcpServerId: string): Promise<{ needsManualClientId?: boolean }> =>
      ipcRenderer.invoke('mcp:startOAuthFlow', mcpServerId),
    getOAuthStatus: (mcpServerId: string): Promise<{ connected: boolean; expiresAt?: string }> =>
      ipcRenderer.invoke('mcp:getOAuthStatus', mcpServerId),
    revokeOAuthToken: (mcpServerId: string): Promise<void> =>
      ipcRenderer.invoke('mcp:revokeOAuthToken', mcpServerId),
    probeForAuth: (serverUrl: string): Promise<{ requiresAuth: boolean }> =>
      ipcRenderer.invoke('mcp:probeForAuth', serverUrl),
    submitManualClientId: (mcpServerId: string, clientId: string): Promise<{ needsManualClientId?: boolean }> =>
      ipcRenderer.invoke('mcp:submitManualClientId', mcpServerId, clientId)
  },
  agentSession: {
    start: (agentId: string, taskId: string, workspaceDir?: string, skipInitialPrompt?: boolean, fresh?: FreshSessionIntent): Promise<{ sessionId: string }> =>
      ipcRenderer.invoke('agentSession:start', agentId, taskId, workspaceDir, skipInitialPrompt, fresh),
    resume: (agentId: string, taskId: string, ocSessionId: string): Promise<{ sessionId: string; ended?: boolean; reason?: string }> =>
      ipcRenderer.invoke('agentSession:resume', agentId, taskId, ocSessionId),
    abort: (sessionId: string): Promise<{ success: boolean }> =>
      ipcRenderer.invoke('agentSession:abort', sessionId),
    stop: (sessionId: string): Promise<{ success: boolean }> =>
      ipcRenderer.invoke('agentSession:stop', sessionId),
    stopByTaskId: (taskId: string): Promise<{ success: boolean; sessionId: string | null }> =>
      ipcRenderer.invoke('agentSession:stopByTaskId', taskId),
    send: (sessionId: string, message: string, taskId?: string, agentId?: string, attachments?: Array<{ id: string; filename: string; size: number; mime_type: string }>): Promise<{ success: boolean; newSessionId?: string }> =>
      ipcRenderer.invoke('agentSession:send', sessionId, message, taskId, agentId, attachments),
    sendByTaskId: (taskId: string, message: string, attachments?: Array<{ id: string; filename: string; size: number; mime_type: string }>): Promise<{ success: boolean; sessionId: string | null; newSessionId?: string }> =>
      ipcRenderer.invoke('agentSession:sendByTaskId', taskId, message, attachments),
    approve: (sessionId: string, approved: boolean, message?: string, responseType?: 'permission' | 'question', requestId?: string): Promise<{ success: boolean }> =>
      requestId
        ? ipcRenderer.invoke('agentSession:approve', sessionId, approved, message, responseType, requestId)
        : responseType
          ? ipcRenderer.invoke('agentSession:approve', sessionId, approved, message, responseType)
          : ipcRenderer.invoke('agentSession:approve', sessionId, approved, message),
    syncSkills: (sessionId: string): Promise<{ created: string[]; updated: string[]; unchanged: string[] }> =>
      ipcRenderer.invoke('agentSession:syncSkills', sessionId),
    syncSkillsForTask: (taskId: string): Promise<{ created: string[]; updated: string[]; unchanged: string[] }> =>
      ipcRenderer.invoke('agentSession:syncSkillsForTask', taskId),
    learnFromSession: (sessionId: string, message: string): Promise<{ created: string[]; updated: string[]; unchanged: string[] }> =>
      ipcRenderer.invoke('agentSession:learnFromSession', sessionId, message),
    getRawTranscript: (taskId: string): Promise<Array<{ role: string; parts: Array<{ type: string; content?: string; tool?: { name: string; status?: string; input?: string; output?: string; error?: string } }> }>> =>
      ipcRenderer.invoke('agentSession:getRawTranscript', taskId),
    getTranscriptSync: (taskId: string, sinceRev?: number): Promise<unknown> =>
      ipcRenderer.invoke('agentSession:getTranscriptSync', taskId, sinceRev)
  },
  agentConfig: {
    getProviders: (serverUrl?: string, backendType?: string): Promise<{ providers: { id: string; name: string; models: unknown }[]; default: Record<string, string> } | null> =>
      ipcRenderer.invoke('agentConfig:getProviders', serverUrl, backendType),
    testConnection: (serverUrl?: string, backendType?: string): Promise<
      | { success: true; providers: { id: string; name: string; models: unknown }[]; default: Record<string, string> }
      | { success: false; error: string }
    > =>
      ipcRenderer.invoke('agentConfig:testConnection', serverUrl, backendType)
  },
  onOverdueCheck: (callback: () => void): (() => void) => {
    const handler = (): void => callback()
    ipcRenderer.on('overdue:check', handler)
    return () => ipcRenderer.removeListener('overdue:check', handler)
  },
  onTasksRefresh: (callback: () => void): (() => void) => {
    const handler = (): void => callback()
    ipcRenderer.on('tasks:refresh', handler)
    return () => ipcRenderer.removeListener('tasks:refresh', handler)
  },
  onAgentOutput: (callback: (event: unknown) => void): (() => void) => {
    const handler = (_: unknown, data: unknown): void => callback(data)
    ipcRenderer.on('agent:output', handler)
    return () => ipcRenderer.removeListener('agent:output', handler)
  },
  onAgentOutputBatch: (callback: (event: unknown) => void): (() => void) => {
    const handler = (_: unknown, data: unknown): void => callback(data)
    ipcRenderer.on('agent:output-batch', handler)
    return () => ipcRenderer.removeListener('agent:output-batch', handler)
  },
  onArtifactUpdated: (callback: (event: unknown) => void): (() => void) => {
    const handler = (_: unknown, data: unknown): void => callback(data)
    ipcRenderer.on('artifact:updated', handler)
    return () => ipcRenderer.removeListener('artifact:updated', handler)
  },
  onTranscriptChanged: (callback: (event: unknown) => void): (() => void) => {
    const handler = (_: unknown, data: unknown): void => callback(data)
    ipcRenderer.on('transcript:changed', handler)
    return () => ipcRenderer.removeListener('transcript:changed', handler)
  },
  onAgentWorkspaceEvent: (callback: (event: unknown) => void): (() => void) => {
    const handler = (_: unknown, data: unknown): void => callback(data)
    ipcRenderer.on('agent:workspace-event', handler)
    return () => ipcRenderer.removeListener('agent:workspace-event', handler)
  },
  onAgentStatus: (callback: (event: unknown) => void): (() => void) => {
    const handler = (_: unknown, data: unknown): void => callback(data)
    ipcRenderer.on('agent:status', handler)
    return () => ipcRenderer.removeListener('agent:status', handler)
  },
  onAgentApproval: (callback: (event: unknown) => void): (() => void) => {
    const handler = (_: unknown, data: unknown): void => callback(data)
    ipcRenderer.on('agent:approval', handler)
    return () => ipcRenderer.removeListener('agent:approval', handler)
  },
  promptSuggestion: {
    get: (taskId: string): Promise<PromptSuggestionEvent | null> => ipcRenderer.invoke('promptSuggestion:get', taskId)
  },
  onPromptSuggestion: (callback: (event: PromptSuggestionEvent) => void): (() => void) => {
    const handler = (_: unknown, data: PromptSuggestionEvent): void => callback(data)
    ipcRenderer.on(PROMPT_SUGGESTION_CHANNEL, handler)
    return () => ipcRenderer.removeListener(PROMPT_SUGGESTION_CHANNEL, handler)
  },
  usage: {
    getLimits: (): Promise<ProviderUsageLimits[]> => ipcRenderer.invoke('usage:getLimits'),
    refreshLimits: (options?: { force?: boolean }): Promise<UsageLimitsRefreshResult> =>
      ipcRenderer.invoke('usage:refreshLimits', options),
    getSummary: (query?: UsageSummaryQuery): Promise<UsageSummary | null> =>
      ipcRenderer.invoke('usage:getSummary', query),
    setCursorKeychainAccess: (enabled: boolean): Promise<UsageLimitsRefreshResult> =>
      ipcRenderer.invoke('usage:setCursorKeychainAccess', enabled),
    getLimitRecovery: (taskId: string): Promise<UsageLimitRecovery | null> =>
      ipcRenderer.invoke('usage:getLimitRecovery', taskId),
    setLimitRecoveryAutoResume: (taskId: string, autoResume: boolean): Promise<UsageLimitRecovery | null> =>
      ipcRenderer.invoke('usage:setLimitRecoveryAutoResume', taskId, autoResume),
    refreshRates: (options?: { force?: boolean }): Promise<{ refreshed: boolean; fetchedAt: number }> =>
      ipcRenderer.invoke('usage:refreshRates', options),
    listModelPrices: (): Promise<CustomModelPrice[]> => ipcRenderer.invoke('usage:listModelPrices'),
    setModelPrice: (price: CustomModelPrice): Promise<CustomModelPrice[]> =>
      ipcRenderer.invoke('usage:setModelPrice', price),
    resetModelPrice: (model: string): Promise<CustomModelPrice[]> =>
      ipcRenderer.invoke('usage:resetModelPrice', model),
    getParallelismSummary: (query: { days: number; utcOffsetMinutes?: number }): Promise<UsageParallelismResponse> =>
      ipcRenderer.invoke('usage:getParallelismSummary', query),
    copyImageToClipboard: (pngBytes: ArrayBuffer): Promise<{ success: boolean }> =>
      ipcRenderer.invoke('usage:copyImageToClipboard', pngBytes),
    saveImage: (pngBytes: ArrayBuffer, defaultFileName: string): Promise<{ saved: boolean; filePath?: string }> =>
      ipcRenderer.invoke('usage:saveImage', pngBytes, defaultFileName)
  },
  onUsageLimitRecoveryUpdated: (callback: (recovery: UsageLimitRecovery) => void): (() => void) => {
    const handler = (_: unknown, data: UsageLimitRecovery): void => callback(data)
    ipcRenderer.on(USAGE_LIMIT_RECOVERY_UPDATED_CHANNEL, handler)
    return () => ipcRenderer.removeListener(USAGE_LIMIT_RECOVERY_UPDATED_CHANNEL, handler)
  },
  onUsageModelPricesUpdated: (callback: (prices: CustomModelPrice[]) => void): (() => void) => {
    const handler = (_: unknown, data: CustomModelPrice[]): void => callback(data)
    ipcRenderer.on(USAGE_MODEL_PRICES_UPDATED_CHANNEL, handler)
    return () => ipcRenderer.removeListener(USAGE_MODEL_PRICES_UPDATED_CHANNEL, handler)
  },
  onUsageLimitsUpdated: (callback: (limits: ProviderUsageLimits) => void): (() => void) => {
    const handler = (_: unknown, data: ProviderUsageLimits): void => callback(data)
    ipcRenderer.on(USAGE_LIMITS_UPDATED_CHANNEL, handler)
    return () => ipcRenderer.removeListener(USAGE_LIMITS_UPDATED_CHANNEL, handler)
  },
  onUsageRecorded: (callback: (records: TokenUsageRecord[]) => void): (() => void) => {
    const handler = (_: unknown, data: TokenUsageRecord[]): void => callback(data)
    ipcRenderer.on(USAGE_RECORDED_CHANNEL, handler)
    return () => ipcRenderer.removeListener(USAGE_RECORDED_CHANNEL, handler)
  },
  onAgentIncompatibleSession: (callback: (event: unknown) => void): (() => void) => {
    const handler = (_: unknown, data: unknown): void => callback(data)
    ipcRenderer.on('agent:incompatible-session', handler)
    return () => ipcRenderer.removeListener('agent:incompatible-session', handler)
  },
  onTaskUpdated: (callback: (event: unknown) => void): (() => void) => {
    const handler = (_: unknown, data: unknown): void => callback(data)
    ipcRenderer.on('task:updated', handler)
    return () => ipcRenderer.removeListener('task:updated', handler)
  },
  onTaskSourceActionFailed: (callback: (event: unknown) => void): (() => void) => {
    const handler = (_: unknown, data: unknown): void => callback(data)
    ipcRenderer.on('task:source-action-failed', handler)
    return () => ipcRenderer.removeListener('task:source-action-failed', handler)
  },
  onTaskCreated: (callback: (event: unknown) => void): (() => void) => {
    const handler = (_: unknown, data: unknown): void => callback(data)
    ipcRenderer.on('task:created', handler)
    return () => ipcRenderer.removeListener('task:created', handler)
  },
  onTaskDeleted: (callback: (event: unknown) => void): (() => void) => {
    const handler = (_: unknown, data: unknown): void => callback(data)
    ipcRenderer.on('task:deleted', handler)
    return () => ipcRenderer.removeListener('task:deleted', handler)
  },
  settings: {
    get: (key: string): Promise<string | null> => ipcRenderer.invoke('settings:get', key),
    set: (key: string, value: string): Promise<void> => ipcRenderer.invoke('settings:set', key, value),
    getAll: (): Promise<Record<string, string>> => ipcRenderer.invoke('settings:getAll')
  },
  pushTest: (): Promise<{ success: boolean; sent: number }> => ipcRenderer.invoke('mobile:pushTest'),
  dataTransfer: {
    exportData: (categories: DataCategory[]): Promise<DataExportResult> =>
      ipcRenderer.invoke('data:export', categories),
    pickImport: (): Promise<DataImportPreview | null> => ipcRenderer.invoke('data:pickImport'),
    cancelImport: (): Promise<void> => ipcRenderer.invoke('data:cancelImport'),
    importData: (categories: DataCategory[]): Promise<DataImportResult> =>
      ipcRenderer.invoke('data:import', categories)
  },
  env: {
    get: (key: string): Promise<string | null> => ipcRenderer.invoke('env:get', key)
  },
  github: {
    checkCli: (): Promise<{ installed: boolean; authenticated: boolean; username?: string }> =>
      ipcRenderer.invoke('github:checkCli'),
    startAuth: (): Promise<void> => ipcRenderer.invoke('github:startAuth'),
    fetchOrgs: (): Promise<string[]> => ipcRenderer.invoke('github:fetchOrgs'),
    fetchOrgRepos: (org: string): Promise<unknown[]> =>
      ipcRenderer.invoke('github:fetchOrgRepos', org),
    fetchUserRepos: (): Promise<unknown[]> =>
      ipcRenderer.invoke('github:fetchUserRepos'),
    fetchCollaborators: (owner: string, repo: string): Promise<unknown[]> =>
      ipcRenderer.invoke('github:fetchCollaborators', owner, repo),
    fetchPullRequestDetails: (url: string): Promise<PullRequestDetails> =>
      ipcRenderer.invoke('github:fetchPullRequestDetails', url)
  },
  gitlab: {
    checkCli: (): Promise<{ installed: boolean; authenticated: boolean; username?: string }> =>
      ipcRenderer.invoke('gitlab:checkCli'),
    startAuth: (): Promise<void> => ipcRenderer.invoke('gitlab:startAuth'),
    fetchOrgs: (): Promise<string[]> => ipcRenderer.invoke('gitlab:fetchOrgs'),
    fetchOrgRepos: (org: string): Promise<unknown[]> =>
      ipcRenderer.invoke('gitlab:fetchOrgRepos', org),
    fetchUserRepos: (): Promise<unknown[]> =>
      ipcRenderer.invoke('gitlab:fetchUserRepos')
  },
  worktree: {
    setup: (taskId: string, repos: { fullName: string; defaultBranch: string }[], org: string, provider: 'github' | 'gitlab'): Promise<string> =>
      ipcRenderer.invoke('worktree:setup', taskId, repos, org, provider),
    cleanup: (taskId: string, repos: { fullName: string }[], org: string, removeTaskDir?: boolean): Promise<void> =>
      ipcRenderer.invoke('worktree:cleanup', taskId, repos, org, removeTaskDir),
    changes: (taskId: string, repos: { fullName: string }[]): Promise<Array<{ repo: string; diff: string; allFiles?: string[]; workspace?: boolean; error?: string; noWorktree?: boolean; path?: string; branch?: string; pushed?: boolean; prNumber?: number; prUrl?: string; prState?: string; prTitle?: string; ciStatus?: 'passing' | 'failing' | 'pending' | 'none' }>> =>
      ipcRenderer.invoke('worktree:changes', taskId, repos),
    files: (taskId: string, repos: { fullName: string }[]): Promise<Array<{ repo: string; allFiles: string[]; workspace?: boolean; error?: string; noWorktree?: boolean; path?: string }>> =>
      ipcRenderer.invoke('worktree:files', taskId, repos),
    readFile: (taskId: string, repoFullName: string | null, filePath: string): Promise<{ content: string; size: number; binary: boolean; truncated: boolean } | null> =>
      ipcRenderer.invoke('worktree:readFile', taskId, repoFullName, filePath),
    runCleanupNow: (): Promise<{ cleaned: number; retiredWorkspaces: number; errors: string[]; nodeModulesCleaned: number; nextCachesCleaned: number; turboFilesCleaned: number; turboBytesCleaned: number }> =>
      ipcRenderer.invoke('workspace:runCleanupNow')
  },
  taskSources: {
    getAll: (): Promise<unknown[]> => ipcRenderer.invoke('taskSource:getAll'),
    get: (id: string): Promise<unknown> => ipcRenderer.invoke('taskSource:get', id),
    create: (data: Record<string, unknown>): Promise<unknown> =>
      ipcRenderer.invoke('taskSource:create', data),
    update: (id: string, data: Record<string, unknown>): Promise<unknown> =>
      ipcRenderer.invoke('taskSource:update', id, data),
    delete: (id: string): Promise<boolean> => ipcRenderer.invoke('taskSource:delete', id),
    sync: (sourceId: string): Promise<unknown> => ipcRenderer.invoke('taskSource:sync', sourceId),
    upload: (taskId: string, autonomous?: boolean): Promise<{ queued: boolean }> => ipcRenderer.invoke('taskSource:upload', taskId, autonomous),
    exportUpdate: (taskId: string, fields: Record<string, unknown>): Promise<void> =>
      ipcRenderer.invoke('taskSource:exportUpdate', taskId, fields),
    getUsers: (sourceId: string): Promise<unknown[]> =>
      ipcRenderer.invoke('taskSource:getUsers', sourceId),
    reassign: (taskId: string, userIds: string[], assigneeDisplay: string): Promise<unknown> =>
      ipcRenderer.invoke('taskSource:reassign', taskId, userIds, assigneeDisplay)
  },
  skills: {
    getAll: (): Promise<unknown[]> => ipcRenderer.invoke('skills:getAll'),
    get: (id: string): Promise<unknown> => ipcRenderer.invoke('skills:get', id),
    create: (data: Record<string, unknown>): Promise<unknown> =>
      ipcRenderer.invoke('skills:create', data),
    update: (id: string, data: Record<string, unknown>): Promise<unknown> =>
      ipcRenderer.invoke('skills:update', id, data),
    delete: (id: string): Promise<boolean> => ipcRenderer.invoke('skills:delete', id)
  },
  secrets: {
    getAll: (): Promise<unknown[]> => ipcRenderer.invoke('secrets:getAll'),
    get: (id: string): Promise<unknown> => ipcRenderer.invoke('secrets:get', id),
    create: (data: Record<string, unknown>): Promise<unknown> =>
      ipcRenderer.invoke('secrets:create', data),
    update: (id: string, data: Record<string, unknown>): Promise<unknown> =>
      ipcRenderer.invoke('secrets:update', id, data),
    delete: (id: string): Promise<boolean> => ipcRenderer.invoke('secrets:delete', id)
  },
  deps: {
    check: (): Promise<Record<string, { installed: boolean; version: string | null }>> =>
      ipcRenderer.invoke('deps:check'),
    setOpencodePath: (dirPath: string): Promise<{ success: boolean; error?: string }> =>
      ipcRenderer.invoke('deps:setOpencodePath', dirPath)
  },
  plugins: {
    list: (): Promise<unknown[]> => ipcRenderer.invoke('plugin:list'),
    getConfigSchema: (pluginId: string): Promise<unknown[]> =>
      ipcRenderer.invoke('plugin:getConfigSchema', pluginId),
    getDocumentation: (pluginId: string): Promise<string | null> =>
      ipcRenderer.invoke('plugin:getDocumentation', pluginId),
    resolveOptions: (pluginId: string, resolverKey: string, config: Record<string, unknown>, mcpServerId?: string, sourceId?: string): Promise<unknown[]> =>
      ipcRenderer.invoke('plugin:resolveOptions', pluginId, resolverKey, config, mcpServerId, sourceId),
    getActions: (pluginId: string, config: Record<string, unknown>): Promise<unknown[]> =>
      ipcRenderer.invoke('plugin:getActions', pluginId, config),
    executeAction: (actionId: string, taskId: string, sourceId: string, input?: string): Promise<unknown> =>
      ipcRenderer.invoke('plugin:executeAction', actionId, taskId, sourceId, input)
  },
  claudePlugins: {
    getMarketplaceSources: (): Promise<unknown[]> =>
      ipcRenderer.invoke('claudePlugin:getMarketplaceSources'),
    addMarketplaceSource: (data: { name: string; source_type?: string; source_url: string; auto_update?: boolean }): Promise<unknown> =>
      ipcRenderer.invoke('claudePlugin:addMarketplaceSource', data),
    removeMarketplaceSource: (id: string): Promise<boolean> =>
      ipcRenderer.invoke('claudePlugin:removeMarketplaceSource', id),
    fetchCatalog: (sourceId: string): Promise<unknown> =>
      ipcRenderer.invoke('claudePlugin:fetchCatalog', sourceId),
    discoverPlugins: (searchQuery?: string): Promise<unknown[]> =>
      ipcRenderer.invoke('claudePlugin:discoverPlugins', searchQuery),
    getInstalledPlugins: (): Promise<unknown[]> =>
      ipcRenderer.invoke('claudePlugin:getInstalledPlugins'),
    installPlugin: (pluginName: string, marketplaceId: string, scope?: string): Promise<unknown> =>
      ipcRenderer.invoke('claudePlugin:installPlugin', pluginName, marketplaceId, scope),
    uninstallPlugin: (pluginId: string): Promise<boolean> =>
      ipcRenderer.invoke('claudePlugin:uninstallPlugin', pluginId),
    enablePlugin: (pluginId: string): Promise<unknown> =>
      ipcRenderer.invoke('claudePlugin:enablePlugin', pluginId),
    disablePlugin: (pluginId: string): Promise<unknown> =>
      ipcRenderer.invoke('claudePlugin:disablePlugin', pluginId),
    getPluginResources: (pluginId: string): Promise<unknown> =>
      ipcRenderer.invoke('claudePlugin:getPluginResources', pluginId)
  },
  heartbeat: {
    enable: (taskId: string, intervalMinutes?: number): Promise<unknown> =>
      ipcRenderer.invoke('heartbeat:enable', taskId, intervalMinutes),
    disable: (taskId: string): Promise<unknown> =>
      ipcRenderer.invoke('heartbeat:disable', taskId),
    runNow: (taskId: string): Promise<unknown> =>
      ipcRenderer.invoke('heartbeat:runNow', taskId),
    getLogs: (taskId: string, limit?: number): Promise<unknown[]> =>
      ipcRenderer.invoke('heartbeat:getLogs', taskId, limit),
    getStatus: (taskId: string): Promise<unknown> =>
      ipcRenderer.invoke('heartbeat:getStatus', taskId),
    updateInterval: (taskId: string, intervalMinutes: number): Promise<unknown> =>
      ipcRenderer.invoke('heartbeat:updateInterval', taskId, intervalMinutes),
    readFile: (taskId: string): Promise<string | null> =>
      ipcRenderer.invoke('heartbeat:readFile', taskId),
    writeFile: (taskId: string, content: string): Promise<boolean> =>
      ipcRenderer.invoke('heartbeat:writeFile', taskId, content)
  },
  onHeartbeatAlert: (callback: (event: unknown) => void): (() => void) => {
    const handler = (_: unknown, data: unknown): void => callback(data)
    ipcRenderer.on('heartbeat:alert', handler)
    return () => ipcRenderer.removeListener('heartbeat:alert', handler)
  },
  onHeartbeatDisabled: (callback: (event: unknown) => void): (() => void) => {
    const handler = (_: unknown, data: unknown): void => callback(data)
    ipcRenderer.on('heartbeat:disabled', handler)
    return () => ipcRenderer.removeListener('heartbeat:disabled', handler)
  },
  onWorktreeProgress: (callback: (event: unknown) => void): (() => void) => {
    const handler = (_: unknown, data: unknown): void => callback(data)
    ipcRenderer.on('worktree:progress', handler)
    return () => ipcRenderer.removeListener('worktree:progress', handler)
  },
  onWorkspaceCleanupProgress: (callback: (event: { phase: string; current: number; total: number; message?: string; cleaned?: number; retiredWorkspaces?: number; nodeModulesCleaned?: number; nextCachesCleaned?: number; turboFilesCleaned?: number; turboBytesCleaned?: number; errors?: string[] }) => void): (() => void) => {
    const handler = (_: unknown, data: { phase: string; current: number; total: number; message?: string; cleaned?: number; retiredWorkspaces?: number; nodeModulesCleaned?: number; nextCachesCleaned?: number; turboFilesCleaned?: number; turboBytesCleaned?: number; errors?: string[] }): void => callback(data)
    ipcRenderer.on('workspace:cleanup-progress', handler)
    return () => ipcRenderer.removeListener('workspace:cleanup-progress', handler)
  },
  onGithubDeviceCode: (callback: (code: string) => void): (() => void) => {
    const handler = (_: unknown, code: string): void => callback(code)
    ipcRenderer.on('github:deviceCode', handler)
    return () => ipcRenderer.removeListener('github:deviceCode', handler)
  },
  onGitlabDeviceCode: (callback: (code: string) => void): (() => void) => {
    const handler = (_: unknown, code: string): void => callback(code)
    ipcRenderer.on('gitlab:deviceCode', handler)
    return () => ipcRenderer.removeListener('gitlab:deviceCode', handler)
  },
  app: {
    brandSpacesEnabled: brandFlagCache.get,
    getVersion: (): Promise<string> =>
      ipcRenderer.invoke('app:getVersion'),
    setDesktopBackdrop: (enabled: boolean, themeMode: 'light' | 'dark' | 'system'): Promise<{ active: boolean; fullScreen: boolean }> =>
      ipcRenderer.invoke('app:setDesktopBackdrop', enabled, themeMode),
    onFullScreenChanged: (callback: (fullScreen: boolean) => void): (() => void) => {
      const handler = (_: unknown, fullScreen: boolean): void => callback(fullScreen)
      ipcRenderer.on('app:fullscreen-changed', handler)
      return () => ipcRenderer.removeListener('app:fullscreen-changed', handler)
    },
    getLoginItemSettings: (): Promise<{ openAtLogin: boolean; openAsHidden: boolean }> =>
      ipcRenderer.invoke('app:getLoginItemSettings'),
    setLoginItemSettings: (openAtLogin: boolean): Promise<{ openAtLogin: boolean; openAsHidden: boolean }> =>
      ipcRenderer.invoke('app:setLoginItemSettings', openAtLogin),
    getNotificationPermission: (): Promise<'granted' | 'denied'> =>
      ipcRenderer.invoke('app:getNotificationPermission'),
    requestNotificationPermission: (): Promise<'granted' | 'denied'> =>
      ipcRenderer.invoke('app:requestNotificationPermission'),
    getMinimizeToTray: (): Promise<boolean> =>
      ipcRenderer.invoke('app:getMinimizeToTray'),
    setMinimizeToTray: (enabled: boolean): Promise<boolean> =>
      ipcRenderer.invoke('app:setMinimizeToTray', enabled)
  },
  mobile: {
    getInfo: (): Promise<{
      url: string
      port: number
      lanUrl: string
      tunnelUrl: string | null
      tunnelActive: boolean
      remoteMode: 'quick' | 'custom'
      customUrl: string | null
    }> => ipcRenderer.invoke('mobile:getInfo'),
    startTunnel: (): Promise<{ tunnelUrl: string }> =>
      ipcRenderer.invoke('mobile:startTunnel'),
    stopTunnel: (): Promise<{ success: boolean }> =>
      ipcRenderer.invoke('mobile:stopTunnel'),
    setCustomUrl: (url: string): Promise<{ url: string }> =>
      ipcRenderer.invoke('mobile:setCustomUrl', url),
    clearCustomUrl: (): Promise<{ success: boolean }> =>
      ipcRenderer.invoke('mobile:clearCustomUrl'),
    getPendingPin: (): Promise<{ pin: string; pairCodeId: string; expiresAt: number } | null> =>
      ipcRenderer.invoke('mobile:getPendingPin'),
    getSessions: (): Promise<{ id: string; device_name: string; paired_at: number; last_seen: number }[]> =>
      ipcRenderer.invoke('mobile:getSessions'),
    revokeSession: (sessionId: string): Promise<{ success: boolean }> =>
      ipcRenderer.invoke('mobile:revokeSession', sessionId),
    revokeAllSessions: (): Promise<{ success: boolean }> =>
      ipcRenderer.invoke('mobile:revokeAllSessions'),
    onPairingInitiated: (fn: (data: { pin: string; pairCodeId: string; expiresAt: number }) => void) =>
      ipcRenderer.on('mobile:pairing-initiated', (_, data) => fn(data)),
    onDeviceConnected: (fn: (data: { sessionId: string; deviceName: string }) => void) =>
      ipcRenderer.on('mobile:device-connected', (_, data) => fn(data))
  },
  enterprise: {
    signupInBrowser: (mode: 'register' | 'login'): Promise<{
      userId: string
      email: string
      companies: { id: string; name: string; isPrimary: boolean }[]
    }> => ipcRenderer.invoke('enterprise:signupInBrowser', mode),
    login: (email: string, password: string): Promise<{
      userId: string
      email: string
      companies: { id: string; name: string; isPrimary: boolean }[]
    }> => ipcRenderer.invoke('enterprise:login', email, password),
    listCompanies: (): Promise<{ id: string; name: string; isPrimary: boolean }[]> =>
      ipcRenderer.invoke('enterprise:listCompanies'),
    selectTenant: (tenantId: string): Promise<{
      token: string
      tenant: { id: string; name: string }
      warnings?: string[]
    }> => ipcRenderer.invoke('enterprise:selectTenant', tenantId),
    logout: (): Promise<void> =>
      ipcRenderer.invoke('enterprise:logout'),
    getSession: (): Promise<{
      isAuthenticated: boolean
      userEmail: string | null
      userId: string | null
      currentTenant: { id: string; name: string } | null
    }> => ipcRenderer.invoke('enterprise:getSession'),
    refreshToken: (): Promise<{ token: string }> =>
      ipcRenderer.invoke('enterprise:refreshToken'),
    syncResources: (): Promise<{ agents: { created: number; updated: number }; skills: { created: number; updated: number; pushed: number }; mcpServers: { created: number; updated: number }; taskSources: { created: number; updated: number }; errors: string[] } | null> =>
      ipcRenderer.invoke('enterprise:syncResources'),
    apiRequest: (method: string, path: string, body?: unknown): Promise<unknown> =>
      ipcRenderer.invoke('enterprise:apiRequest', method, path, body),
    getApiUrl: (): Promise<string> =>
      ipcRenderer.invoke('enterprise:getApiUrl'),
    getJwt: (): Promise<string> =>
      ipcRenderer.invoke('enterprise:getJwt'),
    getAuthTokens: (): Promise<{ accessToken: string; refreshToken: string; tenantId: string | null }> =>
      ipcRenderer.invoke('enterprise:getAuthTokens'),
    enableIframeAuth: (): Promise<{ apiUrl: string }> =>
      ipcRenderer.invoke('enterprise:enableIframeAuth'),
    disableIframeAuth: (): Promise<void> =>
      ipcRenderer.invoke('enterprise:disableIframeAuth'),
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
    }> => ipcRenderer.invoke('enterprise:getAiGatewayStatus'),
    onSyncComplete: (callback: (data: { success: boolean; syncMs?: number; error?: string; syncStats?: { agents: { created: number; updated: number }; skills: { created: number; updated: number; pushed: number }; mcpServers: { created: number; updated: number }; taskSources: { created: number; updated: number }; errors: string[] } }) => void): (() => void) => {
      const handler = (_: unknown, data: { success: boolean; syncMs?: number; error?: string; syncStats?: { agents: { created: number; updated: number }; skills: { created: number; updated: number; pushed: number }; mcpServers: { created: number; updated: number }; taskSources: { created: number; updated: number }; errors: string[] } }): void => callback(data)
      ipcRenderer.on('enterprise:syncComplete', handler)
      return () => ipcRenderer.removeListener('enterprise:syncComplete', handler)
    }
  },
  enterpriseRunners: {
    // Running tasks on runners
    listRunners: () => ipcRenderer.invoke('enterprise-runners:runners'),
    getAgentInfo: (agentId: string) => ipcRenderer.invoke('enterprise-runners:agent-info', agentId),
    getTaskRunOn: (taskId: string) => ipcRenderer.invoke('enterprise-runners:get-run-on', taskId),
    setTaskRunOn: (taskId: string, choice: unknown) => ipcRenderer.invoke('enterprise-runners:set-run-on', taskId, choice),
    getTaskState: (taskId: string) => ipcRenderer.invoke('enterprise-runners:task-state', taskId),
    reassign: (taskId: string, runnerId: string) => ipcRenderer.invoke('enterprise-runners:reassign', taskId, runnerId),
    openLocally: (taskId: string, opts?: { clone?: boolean }) => ipcRenderer.invoke('enterprise-runners:open-locally', taskId, opts),
    listSpacesArtifacts: (taskId: string, opts?: { refresh?: boolean }) => ipcRenderer.invoke('enterprise-runners:list-artifacts', taskId, opts),
    readSpacesArtifact: (taskId: string, id: string) => ipcRenderer.invoke('enterprise-runners:read-artifact', taskId, id),
    onTaskState: (callback: (event: unknown) => void): (() => void) => {
      const handler = (_: unknown, data: unknown): void => callback(data)
      ipcRenderer.on('enterprise-runners:task-state', handler)
      return () => ipcRenderer.removeListener('enterprise-runners:task-state', handler)
    },
    list: (): Promise<MachinesResult> => ipcRenderer.invoke('enterprise-runners:list'),
    rename: (runnerId: string, name: string): Promise<MachineActionResult> =>
      ipcRenderer.invoke('enterprise-runners:rename', runnerId, name),
    remove: (runnerId: string): Promise<MachineActionResult & { uninstall?: UninstallPlan }> =>
      ipcRenderer.invoke('enterprise-runners:remove', runnerId),
    update: (runnerId: string): Promise<MachineActionResult> => ipcRenderer.invoke('enterprise-runners:update', runnerId),
    preflight: (): Promise<PreflightResult> => ipcRenderer.invoke('enterprise-runners:preflight'),
    connectStart: (request: StartConnectRequest): Promise<StartConnectResult> =>
      ipcRenderer.invoke('enterprise-runners:connect-start', request),
    connectCancel: (runId?: string): Promise<void> => ipcRenderer.invoke('enterprise-runners:connect-cancel', runId),
    connectProgress: (runId?: string): Promise<ConnectProgress | null> =>
      ipcRenderer.invoke('enterprise-runners:connect-progress', runId),
    openApproval: (runId: string): Promise<boolean> => ipcRenderer.invoke('enterprise-runners:open-approval', runId),
    onConnectProgress: (callback: (progress: ConnectProgress) => void): (() => void) => {
      const handler = (_: unknown, progress: ConnectProgress): void => callback(progress)
      ipcRenderer.on('enterprise-runners:connect-progress', handler)
      return () => ipcRenderer.removeListener('enterprise-runners:connect-progress', handler)
    },
    onMachinesChanged: (callback: () => void): (() => void) => {
      const handler = (): void => callback()
      ipcRenderer.on('enterprise-runners:machines-changed', handler)
      return () => ipcRenderer.removeListener('enterprise-runners:machines-changed', handler)
    }
  },
  updater: {
    check: (): Promise<{ success: boolean; version?: string; error?: string }> =>
      ipcRenderer.invoke('updater:check'),
    download: (): Promise<{ success: boolean; error?: string }> =>
      ipcRenderer.invoke('updater:download'),
    install: (): Promise<void> =>
      ipcRenderer.invoke('updater:install'),
    onStatus: (callback: (data: { status: string; version?: string; percent?: number; error?: string; releaseNotes?: string; releaseDate?: string; currentVersion?: string }) => void): (() => void) => {
      const handler = (_: unknown, data: { status: string; version?: string; percent?: number; error?: string; releaseNotes?: string; releaseDate?: string; currentVersion?: string }): void => callback(data)
      ipcRenderer.on('updater:status', handler)
      return () => ipcRenderer.removeListener('updater:status', handler)
    },
    getVersion: (): Promise<string> =>
      ipcRenderer.invoke('updater:getVersion'),
    onMenuCheckForUpdates: (callback: () => void): (() => void) => {
      const handler = (): void => callback()
      ipcRenderer.on('menu:check-for-updates', handler)
      return () => ipcRenderer.removeListener('menu:check-for-updates', handler)
    }
  },
  agentInstaller: {
    detect: (): Promise<Record<string, { installed: boolean; version: string | null }>> =>
      ipcRenderer.invoke('agent-installer:detect'),
    install: (agentName: string): Promise<{ success: boolean; error: string | null; newStatus: Record<string, { installed: boolean; version: string | null }> }> =>
      ipcRenderer.invoke('agent-installer:install', { agentName }),
    getCommand: (agentName: string): Promise<string> =>
      ipcRenderer.invoke('agent-installer:get-install-command', { agentName }),
    onProgress: (callback: (data: { agentName: string; stage: string; output: string; percent: number }) => void): (() => void) => {
      const handler = (_: unknown, data: { agentName: string; stage: string; output: string; percent: number }): void => callback(data)
      ipcRenderer.on('agent-installer:progress', handler)
      return () => ipcRenderer.removeListener('agent-installer:progress', handler)
    }
  },
  harnessMaintenance: {
    get: (): Promise<HarnessMaintenanceStatus[]> => ipcRenderer.invoke('harness-maintenance:get'),
    refresh: (fresh?: boolean): Promise<HarnessMaintenanceStatus[]> => ipcRenderer.invoke('harness-maintenance:refresh', { fresh }),
    update: (harness: HarnessKey): Promise<HarnessUpdateResult> => ipcRenderer.invoke('harness-maintenance:update', { harness }),
    updateAll: (): Promise<HarnessUpdateAllResult> => ipcRenderer.invoke('harness-maintenance:update-all'),
    onUpdated: (callback: (statuses: HarnessMaintenanceStatus[]) => void): (() => void) => {
      const handler = (_: unknown, data: HarnessMaintenanceStatus[]): void => callback(data)
      ipcRenderer.on(HARNESS_MAINTENANCE_UPDATED_CHANNEL, handler)
      return () => ipcRenderer.removeListener(HARNESS_MAINTENANCE_UPDATED_CHANNEL, handler)
    },
    onProgress: (callback: (data: { harness: HarnessKey; chunk: string }) => void): (() => void) => {
      const handler = (_: unknown, data: { harness: HarnessKey; chunk: string }): void => callback(data)
      ipcRenderer.on(HARNESS_MAINTENANCE_PROGRESS_CHANNEL, handler)
      return () => ipcRenderer.removeListener(HARNESS_MAINTENANCE_PROGRESS_CHANNEL, handler)
    }
  },
  webUtils: {
    getPathForFile: (file: File): string => webUtils.getPathForFile(file)
  },
  terminal: {
    create: (id: string, cols: number, rows: number, cwd?: string): Promise<{ pid: number }> =>
      ipcRenderer.invoke('terminal:create', { id, cols, rows, cwd }),
    write: (id: string, data: string): Promise<void> =>
      ipcRenderer.invoke('terminal:write', { id, data }),
    resize: (id: string, cols: number, rows: number): Promise<void> =>
      ipcRenderer.invoke('terminal:resize', { id, cols, rows }),
    kill: (id: string, expectedPid?: number): Promise<void> =>
      ipcRenderer.invoke('terminal:kill', { id, expectedPid }),
    getCwd: (id: string, expectedPid?: number): Promise<{ cwd: string | null }> =>
      ipcRenderer.invoke('terminal:getCwd', { id, expectedPid }),
    getBuffer: (id: string, lines?: number): Promise<{ lines: string[] }> =>
      ipcRenderer.invoke('terminal:getBuffer', { id, lines }),
    onData: (callback: (data: { id: string; data: string }) => void): (() => void) => {
      const handler = (_: unknown, d: { id: string; data: string }): void => callback(d)
      ipcRenderer.on('terminal:data', handler)
      return () => ipcRenderer.removeListener('terminal:data', handler)
    },
    onExit: (callback: (data: { id: string }) => void): (() => void) => {
      const handler = (_: unknown, d: { id: string }): void => callback(d)
      ipcRenderer.on('terminal:exit', handler)
      return () => ipcRenderer.removeListener('terminal:exit', handler)
    }
  },
  ui: {
    publishState: (state: Record<string, unknown>): Promise<void> =>
      ipcRenderer.invoke('ui:publishState', state),
    onCommand: (callback: (envelope: UiCommandEnvelope) => void): (() => void) => {
      const handler = (_: unknown, envelope: UiCommandEnvelope): void => callback(envelope)
      ipcRenderer.on(UI_COMMAND_CHANNEL, handler)
      return () => ipcRenderer.removeListener(UI_COMMAND_CHANNEL, handler)
    },
    sendCommandResult: (ack: UiCommandAck): Promise<void> =>
      ipcRenderer.invoke(UI_COMMAND_RESULT_CHANNEL, ack)
  },
  voice: {
    getSnapshot: (): Promise<unknown> => ipcRenderer.invoke('voice:getSnapshot'),
    setEnabled: (enabled: boolean): Promise<unknown> => ipcRenderer.invoke('voice:setEnabled', { enabled }),
    getPermission: (): Promise<{ status: string }> => ipcRenderer.invoke('voice:getPermission'),
    requestPermission: (): Promise<{ status: string }> => ipcRenderer.invoke('voice:requestPermission'),
    startTurn: (mode: string, context: Record<string, unknown>): Promise<unknown> =>
      ipcRenderer.invoke('voice:startTurn', { mode, context }),
    // Raw 16-bit PCM, batched by the renderer. Never base64.
    pushAudio: (turnId: string, chunk: Uint8Array): Promise<void> =>
      ipcRenderer.invoke('voice:pushAudio', { turnId, chunk }),
    endTurn: (turnId: string): Promise<void> => ipcRenderer.invoke('voice:endTurn', { turnId }),
    cancelTurn: (turnId?: string): Promise<void> => ipcRenderer.invoke('voice:cancelTurn', { turnId }),
    confirm: (turnId: string, choice?: { taskId?: string; agentName?: string }): Promise<unknown> =>
      ipcRenderer.invoke('voice:confirm', { turnId, choice }),
    dismiss: (turnId: string): Promise<void> => ipcRenderer.invoke('voice:dismiss', { turnId }),
    getRuntime: (): Promise<unknown> => ipcRenderer.invoke('voice:getRuntime'),
    installRuntime: (): Promise<unknown> => ipcRenderer.invoke('voice:installRuntime'),
    removeRuntime: (): Promise<unknown> => ipcRenderer.invoke('voice:removeRuntime'),
    listModels: (): Promise<unknown[]> => ipcRenderer.invoke('voice:listModels'),
    installModel: (id: string): Promise<unknown> => ipcRenderer.invoke('voice:installModel', { id }),
    removeModel: (id: string): Promise<unknown> => ipcRenderer.invoke('voice:removeModel', { id }),
    selectModel: (id: string): Promise<unknown> => ipcRenderer.invoke('voice:selectModel', { id }),
    removeAllModels: (): Promise<unknown> => ipcRenderer.invoke('voice:removeAllModels'),
    setCustomModelDir: (dir: string): Promise<unknown> =>
      ipcRenderer.invoke('voice:setCustomModelDir', { dir }),
    pickModelDir: (): Promise<{ dir: string | null }> => ipcRenderer.invoke('voice:pickModelDir'),
    setEndpointSilence: (seconds: number): Promise<unknown> =>
      ipcRenderer.invoke('voice:setEndpointSilence', { seconds }),
    setShortcut: (accelerator: string): Promise<unknown> =>
      ipcRenderer.invoke('voice:setShortcut', { accelerator }),
    expectAnswer: (turnId: string, taskId?: string): Promise<void> =>
      ipcRenderer.invoke('voice:expectAnswer', { turnId, taskId }),
    answerNotExpected: (taskId?: string): Promise<void> =>
      ipcRenderer.invoke('voice:answerNotExpected', { taskId }),
    onState: (callback: (data: unknown) => void): (() => void) => {
      const handler = (_: unknown, d: unknown): void => callback(d)
      ipcRenderer.on('voice:state', handler)
      return () => ipcRenderer.removeListener('voice:state', handler)
    },
    onPartial: (callback: (data: { turnId: string; text: string }) => void): (() => void) => {
      const handler = (_: unknown, d: { turnId: string; text: string }): void => callback(d)
      ipcRenderer.on('voice:partial', handler)
      return () => ipcRenderer.removeListener('voice:partial', handler)
    },
    onFinal: (callback: (data: { turnId: string; text: string }) => void): (() => void) => {
      const handler = (_: unknown, d: { turnId: string; text: string }): void => callback(d)
      ipcRenderer.on('voice:final', handler)
      return () => ipcRenderer.removeListener('voice:final', handler)
    },
    onSegment: (callback: (data: { turnId: string; text: string; index: number }) => void): (() => void) => {
      const handler = (_: unknown, d: { turnId: string; text: string; index: number }): void => callback(d)
      ipcRenderer.on('voice:segment', handler)
      return () => ipcRenderer.removeListener('voice:segment', handler)
    },
    onOutcome: (callback: (data: unknown) => void): (() => void) => {
      const handler = (_: unknown, d: unknown): void => callback(d)
      ipcRenderer.on('voice:outcome', handler)
      return () => ipcRenderer.removeListener('voice:outcome', handler)
    },
    onStatus: (callback: (data: unknown) => void): (() => void) => {
      const handler = (_: unknown, d: unknown): void => callback(d)
      ipcRenderer.on('voice:status', handler)
      return () => ipcRenderer.removeListener('voice:status', handler)
    },
    onError: (callback: (data: { message: string; code?: string }) => void): (() => void) => {
      const handler = (_: unknown, d: { message: string; code?: string }): void => callback(d)
      ipcRenderer.on('voice:error', handler)
      return () => ipcRenderer.removeListener('voice:error', handler)
    },
    onNavigate: (callback: (data: { destination: string; taskId: string | null }) => void): (() => void) => {
      const handler = (_: unknown, d: { destination: string; taskId: string | null }): void => callback(d)
      ipcRenderer.on('voice:navigate', handler)
      return () => ipcRenderer.removeListener('voice:navigate', handler)
    },
    onDictate: (callback: (data: { turnId: string; text: string }) => void): (() => void) => {
      const handler = (_: unknown, d: { turnId: string; text: string }): void => callback(d)
      ipcRenderer.on('voice:dictate', handler)
      return () => ipcRenderer.removeListener('voice:dictate', handler)
    },
    onRuntimeProgress: (
      callback: (data: { stage: string; output: string; percent: number }) => void
    ): (() => void) => {
      const handler = (_: unknown, d: { stage: string; output: string; percent: number }): void => callback(d)
      ipcRenderer.on('voice:runtimeProgress', handler)
      return () => ipcRenderer.removeListener('voice:runtimeProgress', handler)
    },
    onHotkey: (callback: (data: { action: string }) => void): (() => void) => {
      const handler = (_: unknown, d: { action: string }): void => callback(d)
      ipcRenderer.on('voice:hotkey', handler)
      return () => ipcRenderer.removeListener('voice:hotkey', handler)
    },

    // ── Spoken answers ──────────────────────────────────────
    // Main decides what may be spoken and produces the samples. The renderer
    // owns nothing here except playback.
    tts: {
      getSnapshot: (): Promise<unknown> => ipcRenderer.invoke('voice:tts:getSnapshot'),
      setEnabled: (enabled: boolean): Promise<unknown> =>
        ipcRenderer.invoke('voice:tts:setEnabled', { enabled }),
      setEngine: (engine: string): Promise<unknown> =>
        ipcRenderer.invoke('voice:tts:setEngine', { engine }),
      setVoice: (voiceId: string): Promise<unknown> =>
        ipcRenderer.invoke('voice:tts:setVoice', { voiceId }),
      setSpeed: (speed: number): Promise<unknown> => ipcRenderer.invoke('voice:tts:setSpeed', { speed }),
      setMaxChars: (maxChars: number): Promise<unknown> =>
        ipcRenderer.invoke('voice:tts:setMaxChars', { maxChars }),
      setSpeakActionResults: (on: boolean): Promise<unknown> =>
        ipcRenderer.invoke('voice:tts:setSpeakActionResults', { on }),
      setOnlyVoiceTurns: (on: boolean): Promise<unknown> =>
        ipcRenderer.invoke('voice:tts:setOnlyVoiceTurns', { on }),
      installModel: (id: string): Promise<unknown> => ipcRenderer.invoke('voice:tts:installModel', { id }),
      selectModel: (id: string): Promise<unknown> => ipcRenderer.invoke('voice:tts:selectModel', { id }),
      removeModel: (id: string): Promise<unknown> => ipcRenderer.invoke('voice:tts:removeModel', { id }),
      preview: (voiceId: string): Promise<{ spoken: boolean }> =>
        ipcRenderer.invoke('voice:tts:preview', { voiceId }),
      speak: (text: string, taskId?: string): Promise<{ spoken: boolean }> =>
        ipcRenderer.invoke('voice:tts:speak', { text, taskId }),
      stop: (): Promise<void> => ipcRenderer.invoke('voice:tts:stop'),
      onSpeechStart: (callback: (data: unknown) => void): (() => void) => {
        const handler = (_: unknown, d: unknown): void => callback(d)
        ipcRenderer.on('voice:speech:start', handler)
        return () => ipcRenderer.removeListener('voice:speech:start', handler)
      },
      // The samples cross as a byte array, never as base64: a structured clone
      // is both smaller and quicker than a string of the same audio.
      onSpeechChunk: (callback: (data: unknown) => void): (() => void) => {
        const handler = (_: unknown, d: unknown): void => callback(d)
        ipcRenderer.on('voice:speech:chunk', handler)
        return () => ipcRenderer.removeListener('voice:speech:chunk', handler)
      },
      onSpeechEnd: (callback: (data: unknown) => void): (() => void) => {
        const handler = (_: unknown, d: unknown): void => callback(d)
        ipcRenderer.on('voice:speech:end', handler)
        return () => ipcRenderer.removeListener('voice:speech:end', handler)
      },
      onStatus: (callback: (data: unknown) => void): (() => void) => {
        const handler = (_: unknown, d: unknown): void => callback(d)
        ipcRenderer.on('voice:tts:status', handler)
        return () => ipcRenderer.removeListener('voice:tts:status', handler)
      },
      onModelProgress: (callback: (data: unknown) => void): (() => void) => {
        const handler = (_: unknown, d: unknown): void => callback(d)
        ipcRenderer.on('voice:tts:modelProgress', handler)
        return () => ipcRenderer.removeListener('voice:tts:modelProgress', handler)
      }
    }
  },
  canvasArtifacts: {
    registerPanel: (payload: CanvasArtifactPanelRegistration): Promise<{ success: boolean }> =>
      ipcRenderer.invoke('canvasArtifact:registerPanel', payload),
    unregisterPanel: (panelId: string): Promise<{ success: boolean }> =>
      ipcRenderer.invoke('canvasArtifact:unregisterPanel', panelId)
  },
  browser: {
    listImportSources: (): Promise<BrowserImportSource[]> => ipcRenderer.invoke('browser:listImportSources'),
    importSessions: (input: BrowserImportRequest): Promise<BrowserImportResult> => ipcRenderer.invoke('browser:importSessions', input),
    clearImportedSessions: (): Promise<number> => ipcRenderer.invoke('browser:clearImportedSessions'),
    startRecording: (panelId: string, title?: string): Promise<{ ok: true; recording: BrowserRecordingManifest } | { error: string }> =>
      ipcRenderer.invoke('browser:startRecording', panelId, title),
    stopRecording: (panelId: string): Promise<{ ok: true; recording: BrowserRecordingManifest } | { error: string }> =>
      ipcRenderer.invoke('browser:stopRecording', panelId),
    recordingStatus: (panelId: string): Promise<{ recording: BrowserRecordingManifest | null }> =>
      ipcRenderer.invoke('browser:recordingStatus', panelId),
    registerBrokerPanel: (payload: { panelId: string; webContentsId: number; taskIds: string[] }): Promise<{ success: boolean }> =>
      ipcRenderer.invoke('browser:registerBrokerPanel', payload),
    unregisterBrokerPanel: (panelId: string): Promise<{ success: boolean }> =>
      ipcRenderer.invoke('browser:unregisterBrokerPanel', panelId),
    openExternalAuth: (loginUrl: string): Promise<{ success: boolean; finalUrl: string; cookieCount: number }> =>
      ipcRenderer.invoke('browser:openExternalAuth', loginUrl)
  }
})
