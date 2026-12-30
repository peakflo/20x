import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { render, cleanup, fireEvent, act, screen } from '@testing-library/react'
import { UnreadOverview } from './UnreadOverview'
import { useCanvasStore } from '@/stores/canvas-store'
import { useTaskStore } from '@/stores/task-store'
import { TaskStatus, type WorkfloTask } from '@/types'

const makeTask = (id: string, over: Partial<WorkfloTask> = {}): WorkfloTask => ({
  id,
  title: `Task ${id}`,
  description: '',
  status: TaskStatus.ReadyForReview,
  review_entered_at: '2026-12-01T10:00:00Z',
  review_seen_at: null,
  ...over,
} as WorkfloTask)

const panelFor = (taskId: string, x = 0) =>
  ({ id: `p-${taskId}`, type: 'task' as const, refId: taskId, title: `Task ${taskId}`, x, y: 0, width: 1020, height: 780, zIndex: 1 })

function setPanels(taskIds: string[]) {
  useCanvasStore.setState({ panels: taskIds.map((id, i) => panelFor(id, i * 1100)) })
}

function setTasks(tasks: WorkfloTask[]) {
  useTaskStore.setState({ tasks })
}

function renderOverview(onFocusTask = vi.fn(() => null)) {
  render(<UnreadOverview containerWidth={1200} containerHeight={800} onFocusTask={onFocusTask} />)
  return onFocusTask
}

function open() {
  act(() => useCanvasStore.getState().setUnreadOverviewOpen(true))
}

function key(k: string, init: KeyboardEventInit = {}) {
  act(() => {
    fireEvent.keyDown(document.activeElement ?? document.body, { key: k, ...init })
  })
}

const options = () => screen.queryAllByRole('option')
const activeTitle = () => options().find((o) => o.getAttribute('aria-selected') === 'true')?.getAttribute('aria-label')

describe('UnreadOverview', () => {
  beforeEach(() => {
    useCanvasStore.setState({ unreadOverviewOpen: false, panels: [], viewport: { x: 0, y: 0, zoom: 1 } })
    setPanels(['old', 'new', 'seen', 'working'])
    setTasks([
      makeTask('old', { review_entered_at: '2026-12-01T09:00:00Z' }),
      makeTask('new', { review_entered_at: '2026-12-02T09:00:00Z' }),
      makeTask('seen', { review_seen_at: '2026-12-03T00:00:00Z' }),
      makeTask('working', { status: TaskStatus.AgentWorking }),
    ])
  })

  afterEach(cleanup)

  it('renders nothing while closed', () => {
    renderOverview()
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('opens with every unread task on the canvas, newest review first, the first one active', () => {
    renderOverview()
    open()
    expect(screen.getByRole('dialog', { name: 'Unread tasks' })).toBeTruthy()
    expect(options().map((o) => o.getAttribute('aria-label'))).toEqual(['Task new', 'Task old'])
    expect(activeTitle()).toBe('Task new')
  })

  it('shows only unread tasks that have a panel on the canvas', () => {
    setPanels(['on-canvas', 'read-on-canvas'])
    setTasks([
      makeTask('on-canvas'),
      makeTask('off-canvas', { review_entered_at: '2026-12-05T00:00:00Z' }),
      makeTask('read-on-canvas', { review_seen_at: '2026-12-03T00:00:00Z' }),
    ])
    renderOverview()
    open()
    // Unread with a panel: shown. Unread without a panel, or read with one: not shown.
    expect(options().map((o) => o.getAttribute('aria-label'))).toEqual(['Task on-canvas'])
    expect(screen.getByRole('dialog').textContent).not.toContain('not on canvas')
  })

  it('shows the empty state when the only unread tasks are off the canvas', () => {
    setPanels(['seen'])
    renderOverview()
    open()
    expect(options()).toHaveLength(0)
    expect(screen.getByText('No unread tasks on the canvas')).toBeTruthy()
  })

  it('shows the empty state when nothing is unread', () => {
    setTasks([makeTask('seen', { review_seen_at: '2026-12-03T00:00:00Z' })])
    renderOverview()
    open()
    expect(screen.getByText('No unread tasks on the canvas')).toBeTruthy()
    expect(options()).toHaveLength(0)
  })

  it('updates the list when a panel is added to or removed from the canvas', () => {
    setPanels(['new'])
    renderOverview()
    open()
    expect(options().map((o) => o.getAttribute('aria-label'))).toEqual(['Task new'])
    act(() => setPanels(['new', 'old']))
    expect(options().map((o) => o.getAttribute('aria-label'))).toEqual(['Task new', 'Task old'])
    act(() => setPanels(['old']))
    expect(options().map((o) => o.getAttribute('aria-label'))).toEqual(['Task old'])
  })

  it('closes on Escape', () => {
    renderOverview()
    open()
    key('Escape')
    expect(useCanvasStore.getState().unreadOverviewOpen).toBe(false)
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('toggles closed with the same shortcut, G then U', () => {
    renderOverview()
    open()
    key('g')
    key('u')
    expect(useCanvasStore.getState().unreadOverviewOpen).toBe(false)
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('toggles open and closed from the store (the global G U chord)', () => {
    renderOverview()
    act(() => useCanvasStore.getState().toggleUnreadOverview())
    expect(screen.getByRole('dialog')).toBeTruthy()
    act(() => useCanvasStore.getState().toggleUnreadOverview())
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('closes on a click on the backdrop', () => {
    renderOverview()
    open()
    fireEvent.click(screen.getByTestId('unread-overview-backdrop'))
    expect(useCanvasStore.getState().unreadOverviewOpen).toBe(false)
  })

  it('moves with the arrow keys and focuses the task on Enter', () => {
    const onFocusTask = renderOverview()
    open()
    key('ArrowRight')
    expect(activeTitle()).toBe('Task old')
    key('ArrowRight')
    expect(activeTitle()).toBe('Task new')
    key('ArrowLeft')
    expect(activeTitle()).toBe('Task old')
    key('Enter')
    expect(onFocusTask).toHaveBeenCalledWith('old')
    expect(useCanvasStore.getState().unreadOverviewOpen).toBe(false)
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('focuses a task on click', () => {
    const onFocusTask = renderOverview()
    open()
    fireEvent.click(options()[1])
    expect(onFocusTask).toHaveBeenCalledWith('old')
    expect(useCanvasStore.getState().unreadOverviewOpen).toBe(false)
  })

  it('keeps keys away from the canvas and the global shortcuts while open', () => {
    const behind = vi.fn()
    window.addEventListener('keydown', behind)
    try {
      renderOverview()
      open()
      key('j')
      key('ArrowDown')
      expect(behind).not.toHaveBeenCalled()
      // Command palette and view switching still work.
      key('k', { metaKey: true })
      expect(behind).toHaveBeenCalledTimes(1)
    } finally {
      window.removeEventListener('keydown', behind)
    }
  })

  it('stops listening once closed', () => {
    const behind = vi.fn()
    window.addEventListener('keydown', behind)
    try {
      renderOverview()
      open()
      key('Escape')
      key('j')
      expect(behind).toHaveBeenCalledTimes(1)
    } finally {
      window.removeEventListener('keydown', behind)
    }
  })
})
