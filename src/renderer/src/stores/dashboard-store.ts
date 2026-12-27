import { create } from 'zustand'
import { enterpriseApi } from '@/lib/ipc-client'
import type { CompletedTaskStats } from '@/types/electron'
import { useEnterpriseStore } from '@/stores/enterprise-store'
import { isSnoozed } from '@/lib/utils'
import type { WorkfloTask } from '@/types'
import { TaskStatus } from '@/types'

// ── Auth error detection ────────────────────────────────────
// When the main process clears stored tokens (e.g. expired refresh token),
// the renderer still thinks the user is authenticated.  Detecting auth-
// related error messages and re-loading the session ensures the UI shows
// the login prompt instead of a stale error.

const AUTH_ERROR_PATTERNS = ['sign in again', 'refresh token', 'session expired']

function isAuthError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message.toLowerCase() : String(err).toLowerCase()
  return AUTH_ERROR_PATTERNS.some((p) => msg.includes(p))
}

function handleAuthError(): void {
  useEnterpriseStore.getState().loadSession()
}

// ── Types ───────────────────────────────────────────────────

export interface ApplicationItem {
  workflowId: string
  tenantId: string
  name: string
  description: string | null
  status: string
  lastRun: string | null
  runCount: number
  updatedAt: string
  version: number
}

export interface PresetupTemplate {
  slug: string
  name: string
  description: string
  category: string
  icon: string
  isProvisioned: boolean
  provisionedAt: string | null
  provisionStatus: string | null
}

export interface DashboardStats {
  totalTasks: number
  tasksByStatus: Record<string, number>
  tasksCreatedInWindow: number
  tasksCompletedInWindow: number
  avgTaskCompletionTimeHours: number | null
  p50CompletionTimeHours: number | null
  p90CompletionTimeHours: number | null
  totalAgentRuns: number
  agentSuccessRate: number | null
  autonomousTasksCompleted: number
  humanReviewedTasksCompleted: number
  aiAutonomyRate: number | null
  activeUsers: number
  totalUsers: number
  adoptionRate: number | null
}

export type TimeWindow = '24h' | '7d' | '30d' | 'all'

// ── Local stats computation ─────────────────────────────────

let localStatsRequest = 0

/** Upper bound on how stale the completed-history aggregate may get (window edges move with time). */
const COMPLETED_STATS_MAX_AGE_MS = 60_000
let completedStatsCache: { key: string; fetchedAt: number; result: Promise<CompletedTaskStats> } | null = null

/**
 * What the completed-history aggregate (`db.getCompletedTaskStats`) can depend
 * on among the loaded tasks: the completed ones and the fields the query
 * filters/counts on, plus the database's completed total (reopened or
 * deleted history that is not loaded) and the time window.
 */
function completedStatsKey(tasks: WorkfloTask[], timeWindow: TimeWindow, completedTotal?: number): string {
  let key = `${timeWindow}|${completedTotal ?? ''}`
  for (const t of tasks) {
    if (t.status !== TaskStatus.Completed) continue
    key += `|${t.id},${t.updated_at},${t.created_at},${t.agent_id ?? ''},${t.parent_task_id ?? ''},${t.snoozed_until ?? ''},${t.is_recurring ? 1 : 0},${t.recurrence_parent_id ?? ''}`
  }
  return key
}

/** Test hook: forget the cached completed-history aggregate. */
export function __resetCompletedStatsCacheForTest(): void {
  completedStatsCache = null
}

function getWindowStart(timeWindow: TimeWindow): Date | null {
  if (timeWindow === 'all') return null
  const now = new Date()
  switch (timeWindow) {
    case '24h':
      return new Date(now.getTime() - 24 * 60 * 60 * 1000)
    case '7d':
      return new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000)
    case '30d':
      return new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000)
  }
}

/** Compute dashboard stats from local tasks (no cloud required). */
/**
 * Local dashboard stats. The task store holds only open tasks plus whatever
 * completed history was paged in, so when `completedStats` (database
 * aggregates) is given, completed tasks are counted from it instead of from
 * `tasks`. Without it, everything is counted from `tasks`.
 */
export function computeLocalStats(tasks: WorkfloTask[], timeWindow: TimeWindow, completedStats?: CompletedTaskStats): DashboardStats {
  // Filter to top-level, non-snoozed, non-template tasks only (consistent with TaskBoard)
  const topLevelAll = tasks.filter((t) => !t.parent_task_id && !isSnoozed(t.snoozed_until) && !(t.is_recurring && !t.recurrence_parent_id))
  const topLevel = completedStats ? topLevelAll.filter((t) => t.status !== TaskStatus.Completed) : topLevelAll
  const windowStart = getWindowStart(timeWindow)

  const tasksByStatus: Record<string, number> = {}
  for (const t of topLevel) {
    const s = t.status || TaskStatus.NotStarted
    tasksByStatus[s] = (tasksByStatus[s] || 0) + 1
  }
  if (completedStats && completedStats.total > 0) tasksByStatus[TaskStatus.Completed] = completedStats.total

  const tasksCreatedInWindow = (windowStart
    ? topLevel.filter((t) => new Date(t.created_at) >= windowStart).length
    : topLevel.length) + (completedStats?.createdInWindow ?? 0)

  const completedTasks = topLevel.filter((t) => t.status === TaskStatus.Completed)
  const completedCount = completedStats ? completedStats.total : completedTasks.length
  const tasksCompletedInWindow = completedStats
    ? completedStats.completedInWindow
    : windowStart
      ? completedTasks.filter((t) => new Date(t.updated_at) >= windowStart).length
      : completedTasks.length

  // Agent-related tasks (tasks that have/had an agent assigned)
  const openAgentTasks = topLevel.filter((t) => t.agent_id)
  const agentCompletedCount = completedStats
    ? completedStats.withAgent
    : openAgentTasks.filter((t) => t.status === TaskStatus.Completed).length
  const agentTaskCount = openAgentTasks.length + (completedStats?.withAgent ?? 0)

  return {
    totalTasks: topLevel.length + (completedStats?.total ?? 0),
    tasksByStatus,
    tasksCreatedInWindow,
    tasksCompletedInWindow,
    // Completion time can't be computed locally (no completed_at timestamp)
    avgTaskCompletionTimeHours: null,
    p50CompletionTimeHours: null,
    p90CompletionTimeHours: null,
    totalAgentRuns: agentTaskCount,
    agentSuccessRate: agentTaskCount > 0
      ? (agentCompletedCount / agentTaskCount) * 100
      : null,
    autonomousTasksCompleted: agentCompletedCount,
    humanReviewedTasksCompleted: completedCount - agentCompletedCount,
    aiAutonomyRate: completedCount > 0
      ? (agentCompletedCount / completedCount) * 100
      : null,
    activeUsers: 1, // Local is always single-user
    totalUsers: 1,
    adoptionRate: null
  }
}

/** Per-tab state for an opened application */
export interface ApplicationTab {
  workflowId: string
  url: string | null
  executing: boolean
  polling: boolean
  error: string | null
  executionStatus: string | null
}

/** How often to background-refresh dashboard data (ms). */
const REFRESH_INTERVAL_MS = 60_000 // 1 minute

interface DashboardState {
  // Data
  applications: ApplicationItem[]
  presetupTemplates: PresetupTemplate[]
  stats: DashboardStats | null
  localStats: DashboardStats | null
  timeWindow: TimeWindow

  // Multi-tab application state
  openTabs: ApplicationTab[]       // all opened tabs (iframes kept alive)
  activeTabId: string | null       // currently visible tab workflowId
  expandedView: boolean            // true = showing tabs+iframe, false = showing cards

  // Loading states — only true on *initial* load (no cached data yet)
  applicationsLoading: boolean
  presetupLoading: boolean
  presetupProvisioning: string | null  // slug being provisioned
  statsLoading: boolean

  // Whether we have fetched at least once (prevents reload on tab switch)
  hasFetchedOnce: boolean

  // True while a manual refresh is in-flight (for animating the refresh button)
  isRefreshing: boolean

  // Error states
  applicationsError: string | null
  statsError: string | null

  // Periodic refresh — stored as Zustand state for idempotent start/stop only.
  // Moved to module-level variable below to avoid triggering re-renders.
  /** @deprecated Use module-level _refreshTimerRef instead */
  _refreshTimer: ReturnType<typeof setInterval> | null

  // Actions
  setTimeWindow: (window: TimeWindow) => void
  fetchApplications: () => Promise<void>
  fetchPresetups: () => Promise<void>
  provisionPresetup: (slug: string) => Promise<void>
  fetchStats: () => Promise<void>
  fetchAll: () => Promise<void>
  /** Fetch all if not fetched yet; otherwise no-op. */
  fetchAllIfNeeded: () => Promise<void>
  /** Start periodic background refresh (idempotent). */
  startPeriodicRefresh: () => void
  /** Stop periodic background refresh. */
  stopPeriodicRefresh: () => void
  /** `completedTotal` (task store) lets changes to unloaded completed history invalidate the cached aggregate. */
  updateLocalStats: (tasks: WorkfloTask[], completedTotal?: number) => void
  openApplication: (workflowId: string) => Promise<void>
  switchTab: (workflowId: string) => void
  closeTab: (workflowId: string) => void
  minimizeToCards: () => void
}

// ── Application URL extraction ─────────────────────────────

interface ExecutionStep {
  id: string
  stepName: string
  nodeId: string
  status: string
  stepOutput: Record<string, unknown> | null
  metadata?: Record<string, unknown>
}

interface ExecutionData {
  id: string
  status: string
  steps: ExecutionStep[]
}

function findApplicationUrl(steps: ExecutionStep[]): string | null {
  const isApplicationStep = (step: ExecutionStep): boolean =>
    step.metadata?.nodeType === 'APPLICATION' ||
    step.metadata?.nodeType === 'application' ||
    step.stepName?.toLowerCase().includes('application') ||
    step.nodeId?.toLowerCase().includes('application')

  // Prioritise sandbox/daytona URLs (the actual renderable preview) over the
  // generic 'url' field which may contain a UI deep-link that isn't servable.
  const urlFields = ['sandboxUrl', 'daytonaUrl', 'previewUrl', 'iframeUrl', 'applicationUrl', 'url']

  for (const step of steps) {
    if (!isApplicationStep(step) || !step.stepOutput) continue
    for (const field of urlFields) {
      const value = step.stepOutput[field]
      if (typeof value === 'string' && value.startsWith('http')) return value
    }
    // Check nested sandbox.url
    const sandbox = step.stepOutput.sandbox
    if (
      sandbox &&
      typeof sandbox === 'object' &&
      'url' in sandbox &&
      typeof (sandbox as Record<string, unknown>).url === 'string'
    ) {
      return (sandbox as Record<string, unknown>).url as string
    }
  }
  return null
}

// Helper to update a single tab within openTabs
function updateTab(
  tabs: ApplicationTab[],
  workflowId: string,
  patch: Partial<ApplicationTab>
): ApplicationTab[] {
  return tabs.map((t) => (t.workflowId === workflowId ? { ...t, ...patch } : t))
}

// Module-level refresh timer — stored outside Zustand state to avoid triggering
// subscriber re-renders when the timer handle value changes.
let _refreshTimerRef: ReturnType<typeof setInterval> | null = null

export const useDashboardStore = create<DashboardState>((set, get) => ({
  applications: [],
  presetupTemplates: [],
  stats: null,
  localStats: null,
  timeWindow: '7d',

  openTabs: [],
  activeTabId: null,
  expandedView: false,

  applicationsLoading: false,
  presetupLoading: false,
  presetupProvisioning: null,
  statsLoading: false,

  hasFetchedOnce: false,
  isRefreshing: false,

  applicationsError: null,
  statsError: null,

  _refreshTimer: null,

  setTimeWindow: (timeWindow) => {
    set({ timeWindow })
    // Re-fetch stats with new window
    get().fetchStats()
  },

  updateLocalStats: (tasks: WorkfloTask[], completedTotal?: number) => {
    const { timeWindow } = get()
    // Completed history is not in the task store; aggregate it in the DB.
    const request = ++localStatsRequest
    const getStats = typeof window !== 'undefined' ? window.electronAPI?.db?.getCompletedTaskStats : undefined
    if (typeof getStats !== 'function') {
      set({ localStats: computeLocalStats(tasks, timeWindow) })
      return
    }
    // Most task updates (agent status, titles, review marks) do not touch
    // completed history, so reuse the last aggregate unless something it
    // depends on changed or it is older than COMPLETED_STATS_MAX_AGE_MS.
    const key = completedStatsKey(tasks, timeWindow, completedTotal)
    const now = Date.now()
    if (!completedStatsCache || completedStatsCache.key !== key || now - completedStatsCache.fetchedAt > COMPLETED_STATS_MAX_AGE_MS) {
      const windowStart = getWindowStart(timeWindow)
      completedStatsCache = { key, fetchedAt: now, result: getStats(windowStart ? windowStart.toISOString() : null) }
    }
    const cached = completedStatsCache
    void cached.result
      .then((completedStats) => {
        if (request !== localStatsRequest) return
        set({ localStats: computeLocalStats(tasks, timeWindow, completedStats) })
      })
      .catch(() => {
        if (completedStatsCache === cached) completedStatsCache = null
        if (request !== localStatsRequest) return
        set({ localStats: computeLocalStats(tasks, timeWindow) })
      })
  },

  fetchApplications: async () => {
    const hasData = get().applications.length > 0
    // Only show loading skeleton on initial fetch (no cached data)
    if (!hasData) set({ applicationsLoading: true })
    set({ applicationsError: null })
    try {
      // Must use lowercase 'application_trigger' to match the NodeType enum value in workflow-builder
      const result = await enterpriseApi.apiRequest('GET', '/api/workflows?triggerType=application_trigger') as {
        workflows: Array<{
          workflowId?: string
          id?: string
          tenantId?: string
          name: string
          description: string | null
          status: string
          lastRun: string | null
          runCount: number
          updatedAt: string
          version: number
        }>
      }
      const fallbackTenantId = useEnterpriseStore.getState().currentTenant?.id || ''
      const applications: ApplicationItem[] = (result.workflows || []).map((w) => ({
        workflowId: (w.workflowId || w.id || '').trim(),
        tenantId: (w.tenantId || fallbackTenantId).trim(),
        name: w.name,
        description: w.description,
        status: w.status || 'Draft',
        lastRun: w.lastRun,
        runCount: w.runCount || 0,
        updatedAt: w.updatedAt,
        version: w.version
      })).filter((w) => !!w.workflowId)
      set({ applications, applicationsLoading: false })
    } catch (err) {
      if (isAuthError(err)) handleAuthError()
      set({
        applicationsLoading: false,
        applicationsError: err instanceof Error ? err.message : 'Failed to fetch applications'
      })
    }
  },

  fetchPresetups: async () => {
    const hasData = get().presetupTemplates.length > 0
    // Only show loading skeleton on initial fetch (no cached data)
    if (!hasData) set({ presetupLoading: true })
    try {
      const result = await enterpriseApi.apiRequest('GET', '/api/presetup/status') as {
        templates: PresetupTemplate[]
      }
      set({ presetupTemplates: result.templates || [], presetupLoading: false })
    } catch {
      // Silently fail — presetups are optional, don't block the dashboard
      if (!hasData) set({ presetupTemplates: [], presetupLoading: false })
    }
  },

  provisionPresetup: async (slug: string) => {
    set({ presetupProvisioning: slug })
    try {
      await enterpriseApi.apiRequest('POST', '/api/presetup/provision', {
        templateSlug: slug
      })
      // Refresh presetup status after provisioning
      await get().fetchPresetups()
    } catch (err) {
      console.error('Failed to provision presetup:', err)
    } finally {
      set({ presetupProvisioning: null })
    }
  },

  fetchStats: async () => {
    const hasData = get().stats !== null || get().localStats !== null
    // Only show loading skeleton on initial fetch (no cached data)
    if (!hasData) set({ statsLoading: true })
    set({ statsError: null })
    try {
      const { timeWindow } = get()
      const result = await enterpriseApi.apiRequest('GET', `/api/20x/sync/stats?window=${timeWindow}`) as {
        stats: DashboardStats | null
      }
      set({ stats: result.stats, statsLoading: false })
    } catch (err) {
      if (isAuthError(err)) handleAuthError()
      set({
        statsLoading: false,
        statsError: err instanceof Error ? err.message : 'Failed to fetch stats'
      })
    }
  },

  fetchAll: async () => {
    set({ isRefreshing: true })
    const state = get()
    await Promise.allSettled([
      state.fetchApplications(),
      state.fetchPresetups(),
      state.fetchStats()
    ])
    set({ hasFetchedOnce: true, isRefreshing: false })
  },

  fetchAllIfNeeded: async () => {
    if (get().hasFetchedOnce) return
    // Never trigger cloud calls while signed out or while a sign-in step is
    // pending (getSession reports unauthenticated during the step).
    if (!useEnterpriseStore.getState().isAuthenticated) return
    await get().fetchAll()
  },

  startPeriodicRefresh: () => {
    // Idempotent — don't start multiple timers
    if (_refreshTimerRef) return
    _refreshTimerRef = setInterval(() => {
      // Skip background refresh while the window is hidden/backgrounded — there's
      // no visible dashboard to update, and the next tick refetches once visible.
      if (typeof document !== 'undefined' && document.hidden) return
      // Only refresh if authenticated
      const isAuth = useEnterpriseStore.getState().isAuthenticated
      if (isAuth) {
        const state = get()
        // Background refresh — loading flags won't be set because data already exists
        Promise.allSettled([
          state.fetchApplications(),
          state.fetchPresetups(),
          state.fetchStats()
        ])
      }
    }, REFRESH_INTERVAL_MS)
  },

  stopPeriodicRefresh: () => {
    if (_refreshTimerRef) {
      clearInterval(_refreshTimerRef)
      _refreshTimerRef = null
    }
  },

  openApplication: async (workflowId: string) => {
    const normalizedWorkflowId = workflowId.trim()
    if (!normalizedWorkflowId) {
      console.error('[dashboard] Cannot open application: missing workflowId', {
        receivedWorkflowId: workflowId
      })
      return
    }

    const { openTabs } = get()

    // If already open, just switch to it
    const existing = openTabs.find((t) => t.workflowId === normalizedWorkflowId)
    if (existing) {
      set({ activeTabId: normalizedWorkflowId, expandedView: true })
      return
    }

    const app = get().applications.find((a) => a.workflowId === normalizedWorkflowId)
    const currentTenantId = useEnterpriseStore.getState().currentTenant?.id || ''
    const tenantId = app?.tenantId || currentTenantId || ''

    // Create new tab in executing state
    const newTab: ApplicationTab = {
      workflowId: normalizedWorkflowId,
      url: null,
      executing: true,
      polling: false,
      error: null,
      executionStatus: null
    }
    set({ openTabs: [...openTabs, newTab], activeTabId: normalizedWorkflowId, expandedView: true })

    try {
      if (!tenantId) {
        console.error('[dashboard] Cannot execute application: missing tenantId/workflowId', {
          workflowId: normalizedWorkflowId,
          tenantId,
          appWorkflowId: app?.workflowId ?? null,
          appTenantId: app?.tenantId ?? null,
          currentTenantId: currentTenantId || null
        })
        throw new Error('Tenant ID is required to execute this application. Please select an organization and try again.')
      }

      await enterpriseApi.enableIframeAuth()

      const result = await enterpriseApi.apiRequest('POST', '/api/workflows/execute/ui', {
        workflowId: normalizedWorkflowId,
        tenantId,
        input: {
          userId: 'current-user',
          metadata: 'application-execution',
          timestamp: new Date().toISOString()
        }
      }) as { executionId?: string }

      if (!result.executionId) {
        throw new Error('No execution ID returned from server')
      }

      set({ openTabs: updateTab(get().openTabs, normalizedWorkflowId, { executing: false, polling: true }) })

      // Poll execution until application URL is found
      const poll = async (execId: string) => {
        // Stop polling if tab was closed while we were waiting
        if (!get().openTabs.find((t) => t.workflowId === normalizedWorkflowId)) return

        try {
          const execution = await enterpriseApi.apiRequest(
            'GET',
            `/api/workflow-executions/${execId}`
          ) as ExecutionData

          set({ openTabs: updateTab(get().openTabs, normalizedWorkflowId, { executionStatus: execution.status }) })

          const url = findApplicationUrl(execution.steps)
          if (url) {
            set({ openTabs: updateTab(get().openTabs, normalizedWorkflowId, { url, polling: false }) })
            return
          }

          const status = execution.status.toLowerCase()
          if (status === 'running' || status === 'pending') {
            setTimeout(() => poll(execId), 2000)
          } else if (status === 'failed') {
            set({ openTabs: updateTab(get().openTabs, normalizedWorkflowId, { polling: false, error: 'Application execution failed' }) })
          } else {
            set({ openTabs: updateTab(get().openTabs, normalizedWorkflowId, { polling: false, error: 'No application URL found in execution output' }) })
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message.toLowerCase() : ''
          const isNotFound = msg.includes('404') || msg.includes('not found') || msg.includes('execution')
          if (isNotFound) {
            setTimeout(() => poll(execId), 3000)
            return
          }
          set({ openTabs: updateTab(get().openTabs, normalizedWorkflowId, { polling: false, error: 'Failed to check execution status' }) })
        }
      }

      poll(result.executionId)
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      if (message.toLowerCase().includes('tenantid and workflowid are required')) {
        console.error('[dashboard] Backend rejected execute/ui request: tenantId and workflowId are required', {
          workflowId: normalizedWorkflowId,
          tenantId,
          appWorkflowId: app?.workflowId ?? null,
          appTenantId: app?.tenantId ?? null,
          currentTenantId: currentTenantId || null
        })
      }
      console.error('Failed to open application:', err)
      set({
        openTabs: updateTab(get().openTabs, normalizedWorkflowId, {
          executing: false,
          polling: false,
          error: err instanceof Error ? err.message : 'Failed to execute application'
        })
      })
    }
  },

  switchTab: (workflowId: string) => {
    set({ activeTabId: workflowId })
  },

  closeTab: (workflowId: string) => {
    const { openTabs, activeTabId } = get()
    const remaining = openTabs.filter((t) => t.workflowId !== workflowId)
    const newActiveId = activeTabId === workflowId
      ? (remaining.length > 0 ? remaining[remaining.length - 1].workflowId : null)
      : activeTabId
    // Single set() call to avoid intermediate renders with inconsistent state
    if (remaining.length === 0) {
      set({ openTabs: remaining, activeTabId: newActiveId, expandedView: false })
      enterpriseApi.disableIframeAuth().catch(() => {})
    } else {
      set({ openTabs: remaining, activeTabId: newActiveId })
    }
  },

  minimizeToCards: () => {
    set({ expandedView: false })
  }
}))
