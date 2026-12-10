import { create } from 'zustand'
import type { WorkfloTask, CreateTaskDTO, UpdateTaskDTO, OutputField, OutputFieldType } from '@/types'
import { taskApi, taskSourceApi, onTaskUpdated, onTaskCreated, onTaskDeleted, onTasksRefresh } from '@/lib/ipc-client'
import { captureAnalyticsEvent, getTaskAnalyticsProperties, getTaskMutationProperties } from '@/lib/analytics'
import { TaskStatus } from '@/types'
import { isTaskClosed } from '@shared/constants'
import { isReviewUnseen } from '@shared/review-seen'
import { useCanvasStore } from './canvas-store'

/** Completed top-level tasks fetched per "Show more" page. */
export const COMPLETED_PAGE_SIZE = 50

const VALID_OUTPUT_FIELD_TYPES = new Set<OutputFieldType>([
  'text',
  'number',
  'email',
  'textarea',
  'list',
  'date',
  'file',
  'boolean',
  'country',
  'currency',
  'url'
])

function normalizeOutputField(field: unknown, index: number): OutputField | null {
  if (!field || typeof field !== 'object') return null

  const raw = field as Partial<OutputField>
  const id = typeof raw.id === 'string' && raw.id.trim() ? raw.id : `output_field_${index + 1}`
  const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name : id.replace(/_/g, ' ')
  const rawType = typeof raw.type === 'string' ? raw.type : ''
  const type = VALID_OUTPUT_FIELD_TYPES.has(rawType as OutputFieldType) ? (rawType as OutputFieldType) : 'text'

  return {
    ...raw,
    id,
    name,
    type,
    options: Array.isArray(raw.options) ? raw.options.filter((option): option is string => typeof option === 'string') : undefined
  }
}

/** Ensure array fields on a task are always proper arrays (guards against undefined/null from external sources) */
function normalizeTask(task: WorkfloTask): WorkfloTask {
  return {
    ...task,
    labels: Array.isArray(task.labels) ? task.labels : [],
    repos: Array.isArray(task.repos) ? task.repos : [],
    attachments: Array.isArray(task.attachments) ? task.attachments : [],
    output_fields: Array.isArray(task.output_fields)
      ? task.output_fields
          .map((field, index) => normalizeOutputField(field, index))
          .filter((field): field is OutputField => field !== null)
      : [],
    skill_ids: task.skill_ids == null ? null : Array.isArray(task.skill_ids) ? task.skill_ids : []
  }
}

function sameValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false
  // Arrays/objects arrive as fresh copies over IPC; compare by content.
  return JSON.stringify(a) === JSON.stringify(b)
}

/** True when `next` (a superset of `previous`'s keys) has the same field values. */
function sameTaskValues(previous: WorkfloTask, next: WorkfloTask): boolean {
  const prev = previous as unknown as Record<string, unknown>
  const nxt = next as unknown as Record<string, unknown>
  for (const key of Object.keys(nxt)) {
    if (!sameValue(prev[key], nxt[key])) return false
  }
  return true
}

/**
 * Merge fetched tasks into the current list: fetched records replace stale
 * ones by id (keeping list position), new ones are appended.
 */
function mergeTasks(current: WorkfloTask[], incoming: WorkfloTask[]): WorkfloTask[] {
  if (incoming.length === 0) return current
  const byId = new Map(incoming.map((task) => [task.id, task]))
  let changed = false
  const merged = current.map((task) => {
    const next = byId.get(task.id)
    if (!next) return task
    byId.delete(task.id)
    if (sameTaskValues(task, next) && sameTaskValues(next, task)) return task
    changed = true
    return next
  })
  return byId.size > 0 ? [...merged, ...byId.values()] : changed ? merged : current
}

const pendingTaskLoads = new Map<string, Promise<WorkfloTask | null>>()
let pendingFetch: Promise<void> | null = null
let refreshTimer: ReturnType<typeof setTimeout> | null = null
let refreshAfterFetch = false
let changedDuringFetch: Set<string> | null = null

function markTaskChanged(id: string): void {
  changedDuringFetch?.add(id)
}

interface TaskState {
  /**
   * Working set: all open tasks (see Database.getOpenTasks) plus the completed
   * tasks loaded so far. Completed history is NOT loaded up front — it is
   * paged in by loadMoreCompleted(), found by searchCompleted(), or fetched
   * individually by ensureTask().
   */
  tasks: WorkfloTask[]
  selectedTaskId: string | null
  isLoading: boolean
  error: string | null
  /** Number of completed top-level tasks in the database. */
  completedTotal: number
  /** Completed top-level tasks fetched through paging (the next page offset). */
  completedLoaded: number
  completedLoading: boolean

  fetchTasks: () => Promise<void>
  /** Combine refresh signals from all open panels and main-process events. */
  requestTasksRefresh: () => void
  loadMoreCompleted: () => Promise<void>
  searchCompleted: (query: string) => Promise<void>
  refreshCompletedTotal: () => Promise<void>
  /** Load a task (e.g. a completed one referenced by a canvas panel) if it is not in the working set. */
  ensureTask: (id: string) => Promise<WorkfloTask | null>
  createTask: (data: CreateTaskDTO) => Promise<WorkfloTask | null>
  updateTask: (id: string, data: UpdateTaskDTO) => Promise<WorkfloTask | null>
  deleteTask: (id: string) => Promise<boolean>
  selectTask: (id: string | null) => void
  /** Review seen state (see @shared/review-seen). Optimistic; main is the source of truth. */
  markReviewSeen: (id: string) => Promise<void>
  markReviewUnseen: (id: string) => Promise<void>
  markAllReviewSeen: () => Promise<void>
}

type ReviewSeenPatch = Pick<WorkfloTask, 'review_entered_at' | 'review_seen_at'>

function applyReviewSeenPatch(tasks: WorkfloTask[], patches: Map<string, Partial<ReviewSeenPatch>>): WorkfloTask[] {
  if (patches.size === 0) return tasks
  return tasks.map((task) => {
    const patch = patches.get(task.id)
    return patch ? { ...task, ...patch } : task
  })
}

function reviewSeenPatchFrom(task: WorkfloTask | undefined | null): Partial<ReviewSeenPatch> | null {
  if (!task) return null
  return { review_entered_at: task.review_entered_at ?? null, review_seen_at: task.review_seen_at ?? null }
}

export const useTaskStore = create<TaskState>((set, get) => ({
  tasks: [],
  selectedTaskId: null,
  isLoading: false,
  error: null,
  completedTotal: 0,
  completedLoaded: 0,
  completedLoading: false,

  fetchTasks: async () => {
    if (pendingFetch) return pendingFetch
    if (refreshTimer) {
      clearTimeout(refreshTimer)
      refreshTimer = null
    }
    changedDuringFetch = new Set()
    // A background read must not put the task list back into its loading state.
    if (get().tasks.length === 0) set({ isLoading: true, error: null })
    else if (get().error) set({ error: null })
    void get().refreshCompletedTotal()
    pendingFetch = (async () => {
      try {
        let openRaw: WorkfloTask[]
        try {
          openRaw = await taskApi.getOpen()
        } catch (err) {
          // An older main process can lack the open-set handler during dev reload.
          console.warn('[task-store] getOpenTasks unavailable, loading all tasks:', err)
          openRaw = await taskApi.getAll()
        }
        const open = openRaw.map(normalizeTask)
        const changedIds = changedDuringFetch!
        // The open-task query can omit a review subtask of a completed parent.
        // A canvas panel can still show that task. Dropping it here makes the
        // panel show its missing state, then remount after ensureTask loads it.
        const canvasTaskIds = new Set(useCanvasStore.getState().panels
          .filter((panel) => panel.type === 'task' && panel.refId)
          .map((panel) => panel.refId))
        set((state) => {
          const currentById = new Map(state.tasks.map((task) => [task.id, task]))
          const openIds = new Set(open.map((task) => task.id))
          // IPC updates made while the read was in flight take precedence over
          // an older snapshot, including deletions.
          const next = open.flatMap((task) => {
            const current = currentById.get(task.id)
            if (changedIds.has(task.id)) return current ? [current] : []
            return [current && sameTaskValues(current, task) && sameTaskValues(task, current) ? current : task]
          })
          // Keep completed history and tasks still shown in a task view. A
          // deletion event removes a task from the store even when its panel
          // remains open.
          next.push(...state.tasks.filter((task) => !openIds.has(task.id) && (
            isTaskClosed(task.status) || changedIds.has(task.id) ||
            canvasTaskIds.has(task.id) || task.id === state.selectedTaskId
          )))
          const sameList = next.length === state.tasks.length && next.every((task, index) => task === state.tasks[index])
          if (sameList && !state.isLoading && !state.error) return state
          return { tasks: sameList ? state.tasks : next, isLoading: false, error: null }
        })
      } catch (err) {
        set({ error: String(err), isLoading: false })
      }
    })().finally(() => {
      pendingFetch = null
      changedDuringFetch = null
      if (refreshAfterFetch) {
        refreshAfterFetch = false
        get().requestTasksRefresh()
      }
    })
    return pendingFetch
  },

  requestTasksRefresh: () => {
    if (pendingFetch) {
      refreshAfterFetch = true
      return
    }
    if (refreshTimer) return
    refreshTimer = setTimeout(() => {
      refreshTimer = null
      void get().fetchTasks()
    }, 500)
  },

  loadMoreCompleted: async () => {
    if (get().completedLoading) return
    set({ completedLoading: true })
    try {
      const { tasks, total } = await taskApi.getCompletedPage({ offset: get().completedLoaded, limit: COMPLETED_PAGE_SIZE })
      const page = tasks.map(normalizeTask)
      const topLevel = page.filter((task) => !task.parent_task_id).length
      set((state) => ({
        tasks: mergeTasks(state.tasks, page),
        completedTotal: total,
        completedLoaded: state.completedLoaded + topLevel,
        completedLoading: false
      }))
    } catch (err) {
      console.error('[task-store] loadMoreCompleted failed:', err)
      set({ completedLoading: false })
    }
  },

  searchCompleted: async (query) => {
    const q = query.trim()
    if (!q) return
    try {
      const { tasks } = await taskApi.getCompletedPage({ offset: 0, limit: COMPLETED_PAGE_SIZE, query: q })
      if (tasks.length > 0) set((state) => {
        const merged = mergeTasks(state.tasks, tasks.map(normalizeTask))
        return merged === state.tasks ? state : { tasks: merged }
      })
    } catch (err) {
      console.error('[task-store] searchCompleted failed:', err)
    }
  },

  refreshCompletedTotal: async () => {
    try {
      const { total } = await taskApi.getCompletedPage({ offset: 0, limit: 0 })
      if (typeof total === 'number' && total !== get().completedTotal) set({ completedTotal: total })
    } catch {
      // Count is informational; keep the previous value.
    }
  },

  ensureTask: async (id) => {
    if (!id) return null
    const existing = get().tasks.find((task) => task.id === id)
    if (existing) return existing
    let pending = pendingTaskLoads.get(id)
    if (!pending) {
      pending = taskApi.getById(id)
        .then((raw) => {
          if (!raw) return null
          const task = normalizeTask(raw)
          set((state) => {
            const merged = mergeTasks(state.tasks, [task])
            return merged === state.tasks ? state : { tasks: merged }
          })
          return task
        })
        .catch(() => null)
        .finally(() => { pendingTaskLoads.delete(id) })
      pendingTaskLoads.set(id, pending)
    }
    return pending
  },

  createTask: async (data) => {
    try {
      const task = normalizeTask(await taskApi.create(data))
      captureAnalyticsEvent('task_created', {
        ...getTaskAnalyticsProperties(task),
        ...getTaskMutationProperties(data as unknown as Record<string, unknown>)
      })
      return task
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      set({ error: message })
      throw err
    }
  },

  updateTask: async (id, data) => {
    try {
      const raw = await taskApi.update(id, data)
      const updated = raw ? normalizeTask(raw) : null
      if (updated) {
        markTaskChanged(id)
        set((state) => {
          const tasks = state.tasks.map((task) => task.id === id
            ? sameTaskValues(task, updated) && sameTaskValues(updated, task) ? task : updated
            : task)
          return { tasks: tasks.every((task, index) => task === state.tasks[index]) ? state.tasks : tasks, error: null }
        })
        if ('status' in (data as Record<string, unknown>)) void get().refreshCompletedTotal()
        captureAnalyticsEvent('task_updated', {
          ...getTaskAnalyticsProperties(updated),
          ...getTaskMutationProperties(data as Record<string, unknown>)
        })
        // Fire background export if task has a source
        if (updated.source_id && updated.external_id) {
          taskSourceApi.exportUpdate(id, data as Record<string, unknown>).catch(console.error)
        }
      }
      return updated || null
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      set({ error: message })
      throw err
    }
  },

  deleteTask: async (id) => {
    try {
      const success = await taskApi.delete(id)
      if (success) {
        markTaskChanged(id)
        const deletedTask = useTaskStore.getState().tasks.find((t) => t.id === id)
        set((state) => ({
          tasks: state.tasks.filter((t) => t.id !== id),
          selectedTaskId: state.selectedTaskId === id ? null : state.selectedTaskId,
          error: null
        }))
        captureAnalyticsEvent('task_deleted', deletedTask
          ? getTaskAnalyticsProperties(deletedTask)
          : { task_id: id }
        )
      }
      return success
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      set({ error: message })
      throw err
    }
  },

  selectTask: (id) => {
    set({ selectedTaskId: id })
    // Selecting a task that is not in the working set (e.g. a completed task
    // opened from search, a notification or the command palette) loads it.
    if (id && !get().tasks.some((task) => task.id === id)) void get().ensureTask(id)
  },

  markReviewSeen: async (id) => {
    const previous = get().tasks.find((task) => task.id === id)
    if (!previous || !isReviewUnseen(previous)) return
    set((state) => ({ tasks: applyReviewSeenPatch(state.tasks, new Map([[id, { review_seen_at: new Date().toISOString() }]])) }))
    try {
      const patch = reviewSeenPatchFrom(await taskApi.markReviewSeen(id))
      if (patch) set((state) => ({ tasks: applyReviewSeenPatch(state.tasks, new Map([[id, patch]])) }))
    } catch (err) {
      console.error('[task-store] markReviewSeen failed:', err)
      const patch = reviewSeenPatchFrom(previous)
      if (patch) set((state) => ({ tasks: applyReviewSeenPatch(state.tasks, new Map([[id, patch]])) }))
    }
  },

  markReviewUnseen: async (id) => {
    const previous = get().tasks.find((task) => task.id === id)
    if (!previous || previous.status !== TaskStatus.ReadyForReview) return
    set((state) => ({ tasks: applyReviewSeenPatch(state.tasks, new Map([[id, { review_seen_at: null }]])) }))
    try {
      const patch = reviewSeenPatchFrom(await taskApi.markReviewUnseen(id))
      if (patch) set((state) => ({ tasks: applyReviewSeenPatch(state.tasks, new Map([[id, patch]])) }))
    } catch (err) {
      console.error('[task-store] markReviewUnseen failed:', err)
      const patch = reviewSeenPatchFrom(previous)
      if (patch) set((state) => ({ tasks: applyReviewSeenPatch(state.tasks, new Map([[id, patch]])) }))
    }
  },

  markAllReviewSeen: async () => {
    const now = new Date().toISOString()
    const previous = new Map<string, Partial<ReviewSeenPatch>>()
    for (const task of get().tasks) {
      if (isReviewUnseen(task)) previous.set(task.id, reviewSeenPatchFrom(task)!)
    }
    if (previous.size === 0) return
    const optimistic = new Map<string, Partial<ReviewSeenPatch>>([...previous.keys()].map((id) => [id, { review_seen_at: now }]))
    set((state) => ({ tasks: applyReviewSeenPatch(state.tasks, optimistic) }))
    try {
      const changed = await taskApi.markAllReviewSeen()
      const patches = new Map<string, Partial<ReviewSeenPatch>>()
      for (const task of changed ?? []) {
        const patch = reviewSeenPatchFrom(task)
        if (patch) patches.set(task.id, patch)
      }
      set((state) => ({ tasks: applyReviewSeenPatch(state.tasks, patches) }))
    } catch (err) {
      console.error('[task-store] markAllReviewSeen failed:', err)
      set((state) => ({ tasks: applyReviewSeenPatch(state.tasks, previous) }))
    }
  }
}))

// Listen for task updates from the backend (e.g., when agent changes task status)
onTaskUpdated((event) => {
  const previousTask = useTaskStore.getState().tasks.find((t) => t.id === event.taskId)
  const nextStatus = (event.updates as { status?: string }).status
  if (!previousTask) {
    // Not in the working set (completed history that was never paged in):
    // load it when it is reopened so it shows up in the open lists.
    if (nextStatus && !isTaskClosed(nextStatus)) {
      void useTaskStore.getState().ensureTask(event.taskId)
      void useTaskStore.getState().refreshCompletedTotal()
    }
    return
  }
  const nextTask = normalizeTask({ ...previousTask, ...event.updates })
  // Main often re-sends values the renderer already has (whole DB records,
  // repeated status pushes). Keep the array identity then, so nothing that
  // subscribes to `tasks` re-renders or re-sorts.
  if (sameTaskValues(previousTask, nextTask)) return
  markTaskChanged(event.taskId)
  useTaskStore.setState((state) => ({
    tasks: state.tasks.map((t) =>
      t.id === event.taskId ? normalizeTask({ ...t, ...event.updates }) : t
    )
  }))
  if (nextStatus && previousTask.status !== nextStatus
    && (isTaskClosed(nextStatus) || isTaskClosed(previousTask.status))) {
    void useTaskStore.getState().refreshCompletedTotal()
  }
  if (nextStatus && previousTask?.status !== nextStatus) {
    captureAnalyticsEvent('task_status_changed', {
      task_id: event.taskId,
      previous_status: previousTask?.status,
      next_status: nextStatus,
      source: 'backend'
    })
  }
})

// Listen for tasks created externally (e.g., via task-management MCP server)
onTaskCreated((event) => {
  markTaskChanged(event.task.id)
  useTaskStore.setState((state) => {
    // Avoid duplicates
    if (state.tasks.some((t) => t.id === event.task.id)) return state
    captureAnalyticsEvent('task_created', {
      ...getTaskAnalyticsProperties(event.task),
      source: 'backend'
    })
    return { tasks: [normalizeTask(event.task), ...state.tasks] }
  })
})

// Listen for task deletions from backend (UI-initiated or external MCP)
onTaskDeleted((event) => {
  const taskId = event.taskId
  markTaskChanged(taskId)
  const deletedTask = useTaskStore.getState().tasks.find((t) => t.id === taskId)
  const wasCompletedTopLevel = deletedTask?.status === TaskStatus.Completed && !deletedTask.parent_task_id
  useTaskStore.setState((state) => ({
    tasks: state.tasks.filter((t) => t.id !== taskId),
    selectedTaskId: state.selectedTaskId === taskId ? null : state.selectedTaskId,
    // Keep the paging offset aligned with the database after a removal.
    completedLoaded: wasCompletedTopLevel ? Math.max(0, state.completedLoaded - 1) : state.completedLoaded
  }))
  if (wasCompletedTopLevel) void useTaskStore.getState().refreshCompletedTotal()
  captureAnalyticsEvent('task_deleted', deletedTask
    ? { ...getTaskAnalyticsProperties(deletedTask), source: 'backend' }
    : { task_id: taskId, source: 'backend' }
  )

  // Automatically remove from canvas if it was added.
  // Dynamic import avoids circular dependency and ensures canvas store is only loaded if needed.
  import('./canvas-store').then(({ useCanvasStore }) => {
    useCanvasStore.getState().removePanelsByRefId(taskId)
  })
})

// Listen for tasks:refresh from main process (recurrence scheduler, heartbeat, etc.)
onTasksRefresh(() => {
  useTaskStore.getState().requestTasksRefresh()
})
