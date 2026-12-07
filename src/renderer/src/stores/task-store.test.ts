import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import type { Mock } from 'vitest'
import { createElement, Fragment, useEffect } from 'react'
import { act, cleanup, render } from '@testing-library/react'
import { useTaskStore } from './task-store'
import { useCanvasStore } from './canvas-store'
import type { WorkfloTask, CreateTaskDTO, UpdateTaskDTO } from '@/types'

const mockElectronAPI = window.electronAPI

// Capture listener callbacks before any test clears mocks.
// The store registers these once at module init time.
let deletedCallback: ((event: { taskId: string }) => void) | null = null
let createdCallback: ((event: { task: WorkfloTask }) => void) | null = null
let refreshCallback: (() => void) | null = null
let updatedCallback: ((event: { taskId: string; updates: Partial<WorkfloTask> }) => void) | null = null
{
  const calls = (mockElectronAPI.onTaskDeleted as unknown as Mock).mock.calls
  if (calls.length > 0) deletedCallback = calls[0][0]
}
{
  const calls = (mockElectronAPI.onTaskCreated as unknown as Mock).mock.calls
  if (calls.length > 0) createdCallback = calls[0][0]
}
{
  const calls = (mockElectronAPI.onTasksRefresh as unknown as Mock).mock.calls
  if (calls.length > 0) refreshCallback = calls[0][0]
}
{
  const calls = (mockElectronAPI.onTaskUpdated as unknown as Mock).mock.calls
  if (calls.length > 0) updatedCallback = calls[0][0]
}

beforeEach(() => {
  useTaskStore.setState({
    tasks: [],
    selectedTaskId: null,
    isLoading: false,
    error: null,
    completedTotal: 0,
    completedLoaded: 0,
    completedLoading: false
  })
  useCanvasStore.setState({ panels: [] })
  vi.clearAllMocks()
})

afterEach(() => { cleanup(); vi.useRealTimers() })

describe('useTaskStore', () => {
  describe('fetchTasks', () => {
    it('uses one database read for simultaneous panel refreshes', async () => {
      let release!: (tasks: WorkfloTask[]) => void
      const pending = new Promise<WorkfloTask[]>((resolve) => { release = resolve })
      ;(mockElectronAPI.db.getOpenTasks as unknown as Mock).mockReturnValue(pending)

      const first = useTaskStore.getState().fetchTasks()
      const second = useTaskStore.getState().fetchTasks()
      expect(mockElectronAPI.db.getOpenTasks).toHaveBeenCalledTimes(1)
      release([{ id: 't1', title: 'Task' } as WorkfloTask])
      await Promise.all([first, second])
    })

    it('keeps two mounted panels stable during an unchanged background refresh', async () => {
      const records = [{ id: 't1', title: 'First' }, { id: 't2', title: 'Second' }]
      ;(mockElectronAPI.db.getOpenTasks as unknown as Mock).mockResolvedValue(records)
      await useTaskStore.getState().fetchTasks()

      const renders: Record<string, number> = { t1: 0, t2: 0 }
      const mounts: Record<string, number> = { t1: 0, t2: 0 }
      function Panel({ taskId }: { taskId: string }) {
        const task = useTaskStore((state) => state.tasks.find((item) => item.id === taskId))
        renders[taskId]++
        useEffect(() => { mounts[taskId]++ }, [taskId])
        return createElement('div', null, task?.title)
      }
      render(createElement(Fragment, null,
        createElement(Panel, { taskId: 't1' }),
        createElement(Panel, { taskId: 't2' })
      ))
      const before = { ...renders }
      const tasksBefore = useTaskStore.getState().tasks
      await act(async () => { await useTaskStore.getState().fetchTasks() })

      console.log(`[task-refresh] unchanged fetch: renders ${renders.t1 - before.t1}/${renders.t2 - before.t2}, remounts ${mounts.t1 - 1}/${mounts.t2 - 1}`)
      expect(useTaskStore.getState().isLoading).toBe(false)
      expect(useTaskStore.getState().tasks).toBe(tasksBefore)
      expect(renders).toEqual(before)
      expect(mounts).toEqual({ t1: 1, t2: 1 })
    })

    it('keeps a canvas task mounted when the open-task query excludes it', async () => {
      vi.useFakeTimers()
      const reviewTask = { id: 't1', title: 'Review child', status: 'ready_for_review', parent_task_id: 'completed-parent' } as WorkfloTask
      useTaskStore.setState({ tasks: [reviewTask] })
      useCanvasStore.setState({ panels: [{
        id: 'panel-1', type: 'task', refId: 't1', title: reviewTask.title,
        x: 0, y: 0, width: 900, height: 600, zIndex: 1
      }] })
      ;(mockElectronAPI.db.getOpenTasks as unknown as Mock).mockResolvedValue([])
      let mounts = 0
      let renders = 0
      function Workspace({ title }: { title: string }) {
        useEffect(() => { mounts++ }, [])
        return createElement('div', null, title)
      }
      function Panel() {
        const task = useTaskStore((state) => state.tasks.find((item) => item.id === 't1'))
        renders++
        return task ? createElement(Workspace, { title: task.title }) : createElement('div', null, 'Task not found or deleted')
      }
      render(createElement(Panel))
      const beforeRenders = renders

      await act(async () => {
        refreshCallback?.()
        await vi.advanceTimersByTimeAsync(500)
      })

      expect(mockElectronAPI.db.getOpenTasks).toHaveBeenCalledTimes(1)
      expect(useTaskStore.getState().tasks[0]).toBe(reviewTask)
      expect(renders).toBe(beforeRenders)
      expect(mounts).toBe(1)

      act(() => { deletedCallback?.({ taskId: 't1' }) })
      expect(useTaskStore.getState().tasks).toEqual([])
    })

    it('updates only the panel whose task status changed', async () => {
      ;(mockElectronAPI.db.getOpenTasks as unknown as Mock).mockResolvedValue([
        { id: 't1', title: 'First', status: 'not_started' },
        { id: 't2', title: 'Second', status: 'not_started' }
      ])
      await useTaskStore.getState().fetchTasks()
      const renders: Record<string, number> = { t1: 0, t2: 0 }
      function Panel({ taskId }: { taskId: string }) {
        const task = useTaskStore((state) => state.tasks.find((item) => item.id === taskId))
        renders[taskId]++
        return createElement('div', null, task?.status)
      }
      render(createElement(Fragment, null,
        createElement(Panel, { taskId: 't1' }),
        createElement(Panel, { taskId: 't2' })
      ))
      const before = { ...renders }
      act(() => { updatedCallback?.({ taskId: 't1', updates: { status: 'ready_for_review' } as Partial<WorkfloTask> }) })
      expect(renders).toEqual({ t1: before.t1 + 1, t2: before.t2 })
    })

    it('combines panel status changes and tasks:refresh into one read after 500 ms', async () => {
      vi.useFakeTimers()
      useTaskStore.setState({ tasks: [{ id: 't1', title: 'Task' } as WorkfloTask] })
      ;(mockElectronAPI.db.getOpenTasks as unknown as Mock).mockResolvedValue([{ id: 't1', title: 'Task' }])

      useTaskStore.getState().requestTasksRefresh()
      useTaskStore.getState().requestTasksRefresh()
      refreshCallback?.()
      await vi.advanceTimersByTimeAsync(499)
      expect(mockElectronAPI.db.getOpenTasks).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      expect(mockElectronAPI.db.getOpenTasks).toHaveBeenCalledTimes(1)
    })

    it('keeps a newer task update when a database read returns an older snapshot', async () => {
      let release!: (tasks: WorkfloTask[]) => void
      ;(mockElectronAPI.db.getOpenTasks as unknown as Mock).mockReturnValue(new Promise<WorkfloTask[]>((resolve) => { release = resolve }))
      useTaskStore.setState({ tasks: [{ id: 't1', title: 'Before', status: 'not_started' } as WorkfloTask] })

      const pending = useTaskStore.getState().fetchTasks()
      updatedCallback?.({ taskId: 't1', updates: { title: 'Latest', status: 'ready_for_review' } as Partial<WorkfloTask> })
      release([{ id: 't1', title: 'Before', status: 'not_started' } as WorkfloTask])
      await pending
      expect(useTaskStore.getState().tasks[0]).toMatchObject({ title: 'Latest', status: 'ready_for_review' })
    })

    it('runs a later refresh when a signal arrives during a database read', async () => {
      vi.useFakeTimers()
      let release!: (tasks: WorkfloTask[]) => void
      const read = mockElectronAPI.db.getOpenTasks as unknown as Mock
      read.mockReturnValueOnce(new Promise<WorkfloTask[]>((resolve) => { release = resolve }))
      read.mockResolvedValueOnce([{ id: 't1', title: 'New status', status: 'ready_for_review' }])
      useTaskStore.setState({ tasks: [{ id: 't1', title: 'Old status', status: 'not_started' } as WorkfloTask] })

      const first = useTaskStore.getState().fetchTasks()
      refreshCallback?.()
      release([{ id: 't1', title: 'Old status', status: 'not_started' } as WorkfloTask])
      await first
      await vi.advanceTimersByTimeAsync(500)

      expect(read).toHaveBeenCalledTimes(2)
      expect(useTaskStore.getState().tasks[0].status).toBe('ready_for_review')
    })
    it('fetches and sets tasks', async () => {
      const mockTasks = [
        { id: 't1', title: 'Task 1' },
        { id: 't2', title: 'Task 2' }
      ]
      ;(mockElectronAPI.db.getOpenTasks as unknown as Mock).mockResolvedValue(mockTasks)

      await useTaskStore.getState().fetchTasks()

      expect(useTaskStore.getState().tasks).toMatchObject(mockTasks)
      expect(useTaskStore.getState().isLoading).toBe(false)
    })

    it('sets error on failure', async () => {
      // Both the open-set call and its full-load fallback fail.
      ;(mockElectronAPI.db.getOpenTasks as unknown as Mock).mockRejectedValueOnce(new Error('DB error'))
      ;(mockElectronAPI.db.getTasks as unknown as Mock).mockRejectedValueOnce(new Error('DB error'))

      await useTaskStore.getState().fetchTasks()

      expect(useTaskStore.getState().error).toBeTruthy()
      expect(useTaskStore.getState().isLoading).toBe(false)
    })
  })

  describe('createTask', () => {
    it('returns the created task from the backend', async () => {
      useTaskStore.setState({ tasks: [{ id: 't1', title: 'Existing' }] as unknown as WorkfloTask[] })
      const newTask = { id: 't2', title: 'New Task' }
      ;(mockElectronAPI.db.createTask as unknown as Mock).mockResolvedValue(newTask)

      const result = await useTaskStore.getState().createTask({ title: 'New Task' } as unknown as CreateTaskDTO)

      expect(result).toMatchObject(newTask)
      // The task is NOT added to the store directly — onTaskCreated event does that
      const tasks = useTaskStore.getState().tasks
      expect(tasks).toHaveLength(1)
    })

    it('prepends task to list when onTaskCreated event fires', () => {
      useTaskStore.setState({ tasks: [{ id: 't1', title: 'Existing' }] as unknown as WorkfloTask[] })
      const newTask = { id: 't2', title: 'New Task' } as unknown as WorkfloTask

      if (createdCallback) {
        createdCallback({ task: newTask })
      }

      const tasks = useTaskStore.getState().tasks
      expect(tasks).toHaveLength(2)
      expect(tasks[0].id).toBe('t2')
    })

    it('deduplicates when onTaskCreated fires for an already-present task', () => {
      useTaskStore.setState({ tasks: [{ id: 't1', title: 'Existing' }] as unknown as WorkfloTask[] })
      const eventTask = { id: 't1', title: 'Existing' } as unknown as WorkfloTask

      if (createdCallback) {
        createdCallback({ task: eventTask })
      }

      expect(useTaskStore.getState().tasks).toHaveLength(1)
    })

    it('throws and sets error on failure', async () => {
      ;(mockElectronAPI.db.createTask as unknown as Mock).mockRejectedValue(new Error('fail'))
      await expect(useTaskStore.getState().createTask({ title: 'X' } as unknown as CreateTaskDTO)).rejects.toThrow('fail')
      expect(useTaskStore.getState().error).toBe('fail')
    })
  })

  describe('updateTask', () => {
    it('updates task in-place', async () => {
      useTaskStore.setState({
        tasks: [
          { id: 't1', title: 'Old', source_id: null, external_id: null }
        ] as unknown as WorkfloTask[]
      })
      const updated = { id: 't1', title: 'Updated', source_id: null, external_id: null }
      ;(mockElectronAPI.db.updateTask as unknown as Mock).mockResolvedValue(updated)

      const result = await useTaskStore.getState().updateTask('t1', { title: 'Updated' } as unknown as UpdateTaskDTO)

      expect(result!.title).toBe('Updated')
      expect(useTaskStore.getState().tasks[0].title).toBe('Updated')
    })

    it('fires background export for sourced tasks', async () => {
      useTaskStore.setState({
        tasks: [{ id: 't1', source_id: 'src-1', external_id: 'ext-1' }] as unknown as WorkfloTask[]
      })
      const updated = { id: 't1', title: 'X', source_id: 'src-1', external_id: 'ext-1' }
      ;(mockElectronAPI.db.updateTask as unknown as Mock).mockResolvedValue(updated)

      await useTaskStore.getState().updateTask('t1', { title: 'X' } as unknown as UpdateTaskDTO)

      expect(mockElectronAPI.taskSources.exportUpdate).toHaveBeenCalledWith('t1', { title: 'X' })
    })
  })

  describe('deleteTask', () => {
    it('removes task from list', async () => {
      useTaskStore.setState({
        tasks: [{ id: 't1' }, { id: 't2' }] as unknown as WorkfloTask[],
        selectedTaskId: null
      })
      ;(mockElectronAPI.db.deleteTask as unknown as Mock).mockResolvedValue(true)

      const result = await useTaskStore.getState().deleteTask('t1')

      expect(result).toBe(true)
      expect(useTaskStore.getState().tasks).toHaveLength(1)
      expect(useTaskStore.getState().tasks[0].id).toBe('t2')
    })

    it('clears selection if deleted task was selected', async () => {
      useTaskStore.setState({
        tasks: [{ id: 't1' }] as unknown as WorkfloTask[],
        selectedTaskId: 't1'
      })
      ;(mockElectronAPI.db.deleteTask as unknown as Mock).mockResolvedValue(true)

      await useTaskStore.getState().deleteTask('t1')

      expect(useTaskStore.getState().selectedTaskId).toBeNull()
    })

    it('preserves selection if different task deleted', async () => {
      useTaskStore.setState({
        tasks: [{ id: 't1' }, { id: 't2' }] as unknown as WorkfloTask[],
        selectedTaskId: 't2'
      })
      ;(mockElectronAPI.db.deleteTask as unknown as Mock).mockResolvedValue(true)

      await useTaskStore.getState().deleteTask('t1')

      expect(useTaskStore.getState().selectedTaskId).toBe('t2')
    })
  })

  describe('onTaskDeleted', () => {
    it('removes task from list when event received', () => {
      useTaskStore.setState({
        tasks: [{ id: 't1' }, { id: 't2' }] as unknown as WorkfloTask[],
        selectedTaskId: 't1'
      })

      if (deletedCallback) {
        deletedCallback({ taskId: 't1' })
      }

      expect(useTaskStore.getState().tasks).toHaveLength(1)
      expect(useTaskStore.getState().tasks[0].id).toBe('t2')
      expect(useTaskStore.getState().selectedTaskId).toBeNull()
    })
  })

  describe('normalizeTask (via fetchTasks)', () => {
    it('normalizes missing array fields to empty arrays', async () => {
      const taskWithMissingFields = {
        id: 't1',
        title: 'Broken task',
        // labels, repos, attachments, output_fields are missing (undefined)
        // skill_ids is missing (undefined)
      }
      ;(mockElectronAPI.db.getOpenTasks as unknown as Mock).mockResolvedValue([taskWithMissingFields])

      await useTaskStore.getState().fetchTasks()

      const task = useTaskStore.getState().tasks[0]
      expect(Array.isArray(task.labels)).toBe(true)
      expect(task.labels).toEqual([])
      expect(Array.isArray(task.repos)).toBe(true)
      expect(task.repos).toEqual([])
      expect(Array.isArray(task.attachments)).toBe(true)
      expect(task.attachments).toEqual([])
      expect(Array.isArray(task.output_fields)).toBe(true)
      expect(task.output_fields).toEqual([])
      // skill_ids: undefined → null (intentional null semantics for "use agent defaults")
      expect(task.skill_ids).toBeNull()
    })

    it('preserves valid array fields as-is', async () => {
      const taskWithArrays = {
        id: 't2',
        title: 'Good task',
        labels: ['bug', 'urgent'],
        repos: ['org/repo'],
        attachments: [{ id: 'a1', filename: 'f.txt' }],
        output_fields: [{ id: 'o1', label: 'Action' }],
        skill_ids: ['s1', 's2']
      }
      ;(mockElectronAPI.db.getOpenTasks as unknown as Mock).mockResolvedValue([taskWithArrays])

      await useTaskStore.getState().fetchTasks()

      const task = useTaskStore.getState().tasks[0]
      expect(task.labels).toEqual(['bug', 'urgent'])
      expect(task.repos).toEqual(['org/repo'])
      expect(task.skill_ids).toEqual(['s1', 's2'])
    })

    it('sanitizes malformed output fields from external task updates', async () => {
      const taskWithMalformedOutputs = {
        id: 't3',
        title: 'Agent-updated task',
        output_fields: [
          { id: 'pr_url', value: 'https://example.com/pr/123' },
          { name: 'Approval', type: 'toggle', value: true, options: ['yes', 1, null] }
        ]
      }
      ;(mockElectronAPI.db.getOpenTasks as unknown as Mock).mockResolvedValue([taskWithMalformedOutputs])

      await useTaskStore.getState().fetchTasks()

      const [firstField, secondField] = useTaskStore.getState().tasks[0].output_fields
      expect(firstField).toMatchObject({
        id: 'pr_url',
        name: 'pr url',
        type: 'text',
        value: 'https://example.com/pr/123'
      })
      expect(secondField).toMatchObject({
        id: 'output_field_2',
        name: 'Approval',
        type: 'text',
        value: true,
        options: ['yes']
      })
    })

    it('preserves skill_ids null (agent defaults)', async () => {
      const taskWithNullSkills = { id: 't4', title: 'Task', skill_ids: null }
      ;(mockElectronAPI.db.getOpenTasks as unknown as Mock).mockResolvedValue([taskWithNullSkills])

      await useTaskStore.getState().fetchTasks()

      expect(useTaskStore.getState().tasks[0].skill_ids).toBeNull()
    })
  })

  describe('selectTask', () => {
    it('sets selectedTaskId', () => {
      useTaskStore.getState().selectTask('t1')
      expect(useTaskStore.getState().selectedTaskId).toBe('t1')
    })

    it('clears selection with null', () => {
      useTaskStore.getState().selectTask('t1')
      useTaskStore.getState().selectTask(null)
      expect(useTaskStore.getState().selectedTaskId).toBeNull()
    })
  })

  describe('completed history paging', () => {
    const completed = (id: string, extra: Record<string, unknown> = {}) =>
      ({ id, title: id, status: 'completed', ...extra }) as unknown as WorkfloTask

    it('loads completed pages, advances the offset, and keeps them across fetchTasks', async () => {
      const getPage = mockElectronAPI.db.getCompletedTasks as unknown as Mock
      getPage.mockResolvedValueOnce({ tasks: [completed('c1'), completed('c2'), completed('c1-sub', { parent_task_id: 'c1' })], total: 120 })
      await useTaskStore.getState().loadMoreCompleted()
      expect(getPage).toHaveBeenCalledWith({ offset: 0, limit: 50 })
      expect(useTaskStore.getState().completedLoaded).toBe(2)
      expect(useTaskStore.getState().completedTotal).toBe(120)

      ;(mockElectronAPI.db.getOpenTasks as unknown as Mock).mockResolvedValueOnce([{ id: 'o1', title: 'open', status: 'not_started' }])
      getPage.mockResolvedValueOnce({ tasks: [], total: 120 })
      await useTaskStore.getState().fetchTasks()
      expect(useTaskStore.getState().tasks.map((t) => t.id)).toEqual(['o1', 'c1', 'c2', 'c1-sub'])

      getPage.mockResolvedValueOnce({ tasks: [completed('c2'), completed('c3')], total: 120 })
      await useTaskStore.getState().loadMoreCompleted()
      expect(getPage).toHaveBeenLastCalledWith({ offset: 2, limit: 50 })
      // Duplicates are merged by id, not appended twice.
      expect(useTaskStore.getState().tasks.filter((t) => t.id === 'c2')).toHaveLength(1)
    })

    it('ensureTask loads a task that is not in the working set once', async () => {
      const getTask = mockElectronAPI.db.getTask as unknown as Mock
      getTask.mockResolvedValueOnce(completed('old'))
      const [a, b] = await Promise.all([
        useTaskStore.getState().ensureTask('old'),
        useTaskStore.getState().ensureTask('old')
      ])
      expect(a?.id).toBe('old')
      expect(b?.id).toBe('old')
      expect(getTask).toHaveBeenCalledTimes(1)
      expect(useTaskStore.getState().tasks.map((t) => t.id)).toEqual(['old'])
    })

    it('selectTask loads an unknown task', async () => {
      const getTask = mockElectronAPI.db.getTask as unknown as Mock
      getTask.mockResolvedValueOnce(completed('picked'))
      useTaskStore.getState().selectTask('picked')
      await vi.waitFor(() => expect(useTaskStore.getState().tasks.some((t) => t.id === 'picked')).toBe(true))
      expect(useTaskStore.getState().selectedTaskId).toBe('picked')
    })
  })

  it('falls back to loading all tasks when the open-set API is unavailable', async () => {
    ;(mockElectronAPI.db.getOpenTasks as unknown as Mock).mockRejectedValueOnce(new Error("No handler registered for 'db:getOpenTasks'"))
    ;(mockElectronAPI.db.getTasks as unknown as Mock).mockResolvedValueOnce([{ id: 'a', title: 'A', status: 'completed' }, { id: 'b', title: 'B', status: 'ready_for_review' }])
    await useTaskStore.getState().fetchTasks()
    expect(useTaskStore.getState().tasks.map((t) => t.id)).toEqual(['a', 'b'])
    expect(useTaskStore.getState().error).toBeNull()
  })
})
