import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { Profiler } from 'react'
import { render, screen, cleanup, fireEvent, waitFor, act } from '@testing-library/react'
import { InfiniteCanvas } from './InfiniteCanvas'
import { useCanvasStore } from '@/stores/canvas-store'
import { useDrawingStore } from '@/stores/drawing-store'
import { DEFAULT_TOOL_OPTIONS } from './drawing/types'
import { TaskStatus } from '@/types'
import type { WorkfloTask } from '@/types'
import { autoTypeIntoComposer } from '@/lib/keyboard-shortcuts'
import { REVIEW_SEEN_DWELL_MS } from '@shared/review-seen'
import { clearSnapshotStore } from './canvas-snapshot-store'

// Mock only the clipboard paste (no real clipboard in happy-dom) — the
// DrawingLayer component itself stays real.
vi.mock('./drawing/DrawingLayer', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./drawing/DrawingLayer')>()
  return { ...actual, pasteImageAt: vi.fn().mockResolvedValue(null) }
})

const taskStoreState = vi.hoisted(() => ({
  tasks: [] as WorkfloTask[],
  selectedTaskId: null as string | null,
  isLoading: false,
  error: null as string | null,
  ensureTask: async () => null,
  markReviewSeen: vi.fn(async () => {}),
}))

const makeTask = (overrides: Partial<WorkfloTask> = {}): WorkfloTask => ({
  id: 'task-123',
  title: 'Task',
  description: '',
  type: 'coding',
  priority: 'medium',
  status: TaskStatus.NotStarted,
  assignee: '',
  due_date: null,
  labels: [],
  attachments: [],
  repos: [],
  output_fields: [],
  agent_id: null,
  session_id: null,
  external_id: null,
  source_id: null,
  source: 'manual',
  skill_ids: null,
  snoozed_until: null,
  resolution: null,
  feedback_rating: null,
  feedback_comment: null,
  is_recurring: false,
  recurrence_pattern: null,
  recurrence_parent_id: null,
  last_occurrence_at: null,
  next_occurrence_at: null,
  auto_start_agent: false,
  auto_complete_without_review: false,
  complete_at_source: null,
  parent_task_id: null,
  sort_order: 0,
  created_at: '2026-01-01T00:00:00.000Z',
  updated_at: '2026-01-01T00:00:00.000Z',
  ...overrides,
})

// Mock the child components that depend on external stores
vi.mock('@/stores/task-store', () => ({
  useTaskStore: Object.assign(vi.fn((selector) => {
    return selector ? selector(taskStoreState) : taskStoreState
  }), { getState: () => taskStoreState }),
}))

vi.mock('@/stores/agent-store', () => ({
  useAgentStore: Object.assign(
    vi.fn((selector) => {
      const state = { agents: [], sessions: new Map(), isLoading: false, error: null }
      return selector ? selector(state) : state
    }),
    { getState: () => ({ agents: [], sessions: new Map() }), subscribe: () => () => {} }
  ),
  SessionStatus: { IDLE: 'idle', WORKING: 'working', ERROR: 'error', WAITING_APPROVAL: 'waiting_approval' },
}))

vi.mock('@/stores/ui-store', () => ({
  useUIStore: vi.fn((selector) => {
    const state = {
      canvasPendingTaskId: null,
      clearCanvasPendingTask: vi.fn(),
      canvasPendingApp: null,
      clearCanvasPendingApp: vi.fn(),
      sidebarView: 'canvas',
    }
    return selector ? selector(state) : state
  }),
}))

describe('InfiniteCanvas', () => {
  beforeEach(() => {
    const api = window.electronAPI as typeof window.electronAPI & {
      onHeartbeatAlert?: typeof window.electronAPI.onHeartbeatAlert
      onHeartbeatDisabled?: typeof window.electronAPI.onHeartbeatDisabled
    }
    if (!api.onHeartbeatAlert) api.onHeartbeatAlert = vi.fn(() => vi.fn())
    if (!api.onHeartbeatDisabled) api.onHeartbeatDisabled = vi.fn(() => vi.fn())

    useCanvasStore.setState({
      viewport: { x: 0, y: 0, zoom: 1 },
      panels: [],
      edges: [],
      nextZIndex: 1,
      draggingPanelId: null,
      snapGuides: [],
      connectingFromId: null,
      selectedPanelId: null,
      proximityEdge: null,
      liveDrag: null,
      isLoaded: true, // Skip async load in tests
    })
    taskStoreState.tasks = []
    taskStoreState.selectedTaskId = null
    taskStoreState.isLoading = false
    taskStoreState.error = null

    useDrawingStore.setState({
      objects: [],
      nextZIndex: 1,
      isLoaded: true,
      activeTool: 'select',
      toolOptions: { ...DEFAULT_TOOL_OPTIONS },
      selectedIds: [],
      editingTextId: null,
      liveObject: null,
    })
  })

  afterEach(cleanup)

  it('should render with empty state message', () => {
    render(<InfiniteCanvas />)
    expect(screen.getByText('Infinite Canvas')).toBeTruthy()
    expect(screen.getByText(/Scroll to pan/)).toBeTruthy()
  })

  it('should show zoom controls', () => {
    render(<InfiniteCanvas />)
    expect(screen.getByText('100%')).toBeTruthy()
    expect(screen.getByTitle('Zoom in')).toBeTruthy()
    expect(screen.getByTitle('Zoom out')).toBeTruthy()
    expect(screen.getByTitle('Reset view (Ctrl+0)')).toBeTruthy()
    expect(screen.getByTitle('Fit all content (Ctrl+Shift+0)')).toBeTruthy()
  })

  it('can bring distant panels back with Fit all or its shortcut', async () => {
    const originalResizeObserver = globalThis.ResizeObserver
    globalThis.ResizeObserver = class {
      private callback: ResizeObserverCallback
      constructor(callback: ResizeObserverCallback) {
        this.callback = callback
      }
      observe() {
        this.callback([{ contentRect: { width: 800, height: 600 } } as ResizeObserverEntry], this as ResizeObserver)
      }
      unobserve() {}
      disconnect() {}
    }

    try {
      const id = useCanvasStore.getState().addPanel({
        type: 'task', title: 'Distant Task', x: 5000, y: 3000, width: 400, height: 300,
      })
      render(<InfiniteCanvas />)
      const panel = useCanvasStore.getState().panels.find((p) => p.id === id)!
      const isPanelOnScreen = () => {
        const vp = useCanvasStore.getState().viewport
        return panel.x * vp.zoom + vp.x >= 0 && (panel.x + panel.width) * vp.zoom + vp.x <= 800
      }

      fireEvent.click(screen.getByTitle('Fit all content (Ctrl+Shift+0)'))
      expect(isPanelOnScreen()).toBe(true)

      await act(async () => useCanvasStore.getState().resetViewport())
      expect(isPanelOnScreen()).toBe(false)
      fireEvent.keyDown(window, { code: 'Digit0', ctrlKey: true, shiftKey: true })
      expect(isPanelOnScreen()).toBe(true)
    } finally {
      globalThis.ResizeObserver = originalResizeObserver
    }
  })

  describe('panel snapshots (Labs)', () => {
    const originalResizeObserver = globalThis.ResizeObserver
    const snapshotFor = (taskId: string, panelWidth: number, panelHeight: number) => ({
      taskId, version: 'u1#0', url: `canvas-snapshot://img/${taskId}.webp`, width: 400, height: 300, captureZoom: 1,
      panelWidth, panelHeight, file: `${taskId}.webp`, bytes: 1, capturedAt: 1,
    })
    beforeEach(() => {
      globalThis.ResizeObserver = class {
        private callback: ResizeObserverCallback
        constructor(callback: ResizeObserverCallback) { this.callback = callback }
        observe() { this.callback([{ contentRect: { width: 800, height: 600 } } as ResizeObserverEntry], this as ResizeObserver) }
        unobserve() {}
        disconnect() {}
      }
      clearSnapshotStore()
      taskStoreState.markReviewSeen.mockClear()
      taskStoreState.tasks = [
        makeTask({ id: 'task-centre', title: 'Centre', updated_at: 'u1' } as Partial<WorkfloTask>),
        makeTask({ id: 'task-edge', title: 'Edge', status: TaskStatus.ReadyForReview, updated_at: 'u1', review_entered_at: '2026-12-01T00:00:00.000Z', review_seen_at: null } as Partial<WorkfloTask>),
      ]
      ;(window.electronAPI as unknown as Record<string, unknown>).canvasSnapshot = {
        list: vi.fn(async (entries: Array<{ taskId: string; updatedAt?: string | null }>) => Object.fromEntries(entries.map((e) => [
          e.taskId,
          { version: `${e.updatedAt}#0`, snapshot: e.taskId === 'task-edge' ? snapshotFor('task-edge', 200, 150) : null },
        ]))),
        capture: vi.fn(async () => null),
        put: vi.fn(async () => null),
        clear: vi.fn(async () => {}),
      }
    })
    afterEach(() => {
      globalThis.ResizeObserver = originalResizeObserver
      delete (window.electronAPI as unknown as Record<string, unknown>).canvasSnapshot
      clearSnapshotStore()
    })

    const contentOf = (container: HTMLElement, title: string) => {
      const panel = [...container.querySelectorAll('[data-canvas-panel="true"]')].find((p) => p.textContent?.includes(title)) as HTMLElement
      return panel.querySelector('[data-canvas-content-mounted]') as HTMLElement
    }

    it('shows the snapshot for an on-screen panel away from the centre, keeps the centre live, and goes live on selection', async () => {
      useCanvasStore.getState().addPanel({ type: 'task', title: 'Centre', refId: 'task-centre', x: 250, y: 200, width: 300, height: 200 })
      const edgeId = useCanvasStore.getState().addPanel({ type: 'task', title: 'Edge', refId: 'task-edge', x: 10, y: 10, width: 200, height: 150 })
      const { container } = render(<InfiniteCanvas />)

      await waitFor(() => expect(contentOf(container, 'Edge').querySelector('[data-canvas-snapshot] img')?.getAttribute('src')).toBe('canvas-snapshot://img/task-edge.webp'))
      expect(contentOf(container, 'Edge').dataset.canvasContentState).not.toBe('live')
      expect(contentOf(container, 'Edge').querySelector('[data-canvas-full-view]')).toBeNull()
      await waitFor(() => expect(contentOf(container, 'Centre').dataset.canvasContentState).toBe('live'))

      // Visible (as an image) but not selected: never marked seen.
      await act(async () => { await new Promise((r) => setTimeout(r, REVIEW_SEEN_DWELL_MS + 100)) })
      expect(taskStoreState.markReviewSeen).not.toHaveBeenCalled()

      act(() => useCanvasStore.getState().setSelectedPanelId(edgeId))
      await waitFor(() => expect(contentOf(container, 'Edge').dataset.canvasContentState).toBe('live'))
      expect(contentOf(container, 'Edge').querySelector('[data-canvas-full-view]')).toBeTruthy()
    })

    it('without a snapshot the on-screen panel runs live (so it can be captured)', async () => {
      useCanvasStore.getState().addPanel({ type: 'task', title: 'Centre', refId: 'task-centre', x: 10, y: 10, width: 200, height: 150 })
      const { container } = render(<InfiniteCanvas />)
      await waitFor(() => expect(contentOf(container, 'Centre').dataset.canvasContentState).toBe('live'))
      expect(contentOf(container, 'Centre').querySelector('[data-canvas-snapshot]')).toBeNull()
    })
  })

  describe('mark seen on selection', () => {
    const reviewTask = () => makeTask({
      id: 'task-review', title: 'Review Task', status: TaskStatus.ReadyForReview,
      review_entered_at: '2026-12-01T00:00:00.000Z', review_seen_at: null,
    } as Partial<WorkfloTask>)
    let panelId = ''
    const originalResizeObserver = globalThis.ResizeObserver
    beforeEach(() => {
      // A laid-out 800x600 canvas, so the task panel's full view (with its
      // TaskWorkspace) is mounted and on screen.
      globalThis.ResizeObserver = class {
        private callback: ResizeObserverCallback
        constructor(callback: ResizeObserverCallback) { this.callback = callback }
        observe() { this.callback([{ contentRect: { width: 800, height: 600 } } as ResizeObserverEntry], this as ResizeObserver) }
        unobserve() {}
        disconnect() {}
      }
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      vi.spyOn(document, 'hasFocus').mockReturnValue(true)
      taskStoreState.markReviewSeen.mockClear()
      taskStoreState.tasks = [reviewTask()]
      panelId = useCanvasStore.getState().addPanel({
        type: 'task', title: 'Review Task', refId: 'task-review', x: 0, y: 0, width: 400, height: 300,
      })
    })
    afterEach(() => {
      globalThis.ResizeObserver = originalResizeObserver
      vi.useRealTimers()
      vi.restoreAllMocks()
    })

    it('never marks a visible but unselected task panel seen', () => {
      const { container } = render(<InfiniteCanvas />)
      // The full task view is mounted and shown: only selection is missing.
      expect(container.querySelector('[data-canvas-content-state="live"]')).toBeTruthy()
      act(() => { vi.advanceTimersByTime(REVIEW_SEEN_DWELL_MS * 5) })
      expect(taskStoreState.markReviewSeen).not.toHaveBeenCalled()
    })

    it('marks the selected task seen after the dwell with the window focused', () => {
      render(<InfiniteCanvas />)
      act(() => useCanvasStore.getState().setSelectedPanelId(panelId))
      act(() => { vi.advanceTimersByTime(REVIEW_SEEN_DWELL_MS - 100) })
      expect(taskStoreState.markReviewSeen).not.toHaveBeenCalled()
      act(() => { vi.advanceTimersByTime(200) })
      expect(taskStoreState.markReviewSeen).toHaveBeenCalledWith('task-review')
    })

    it('does not mark it when the selection moves away before the dwell ends', () => {
      render(<InfiniteCanvas />)
      act(() => useCanvasStore.getState().setSelectedPanelId(panelId))
      act(() => { vi.advanceTimersByTime(REVIEW_SEEN_DWELL_MS / 2) })
      act(() => useCanvasStore.getState().setSelectedPanelId(null))
      act(() => { vi.advanceTimersByTime(REVIEW_SEEN_DWELL_MS * 3) })
      expect(taskStoreState.markReviewSeen).not.toHaveBeenCalled()
    })

    it('does not mark it while the window is not focused', () => {
      vi.mocked(document.hasFocus).mockReturnValue(false)
      render(<InfiniteCanvas />)
      act(() => useCanvasStore.getState().setSelectedPanelId(panelId))
      act(() => { vi.advanceTimersByTime(REVIEW_SEEN_DWELL_MS * 3) })
      expect(taskStoreState.markReviewSeen).not.toHaveBeenCalled()
    })

    it('counts a selected panel that is off screen (the canvas flies to it)', () => {
      useCanvasStore.getState().updatePanel(panelId, { x: 50000, y: 40000 })
      render(<InfiniteCanvas />)
      act(() => useCanvasStore.getState().setSelectedPanelId(panelId))
      act(() => { vi.advanceTimersByTime(REVIEW_SEEN_DWELL_MS + 10) })
      expect(taskStoreState.markReviewSeen).toHaveBeenCalledWith('task-review')
    })
  })

  it('should render panels when they exist', () => {
    useCanvasStore.getState().addPanel({
      type: 'task',
      title: 'My Task Panel',
      refId: 'task-123',
      x: 100,
      y: 100,
      width: 400,
      height: 300,
    })
    render(<InfiniteCanvas />)
    expect(screen.getByText('My Task Panel')).toBeTruthy()
    expect(screen.getByText('Task')).toBeTruthy()
  })

  it('unmounts off-screen task content while keeping the lightweight panel shell', async () => {
    const originalResizeObserver = globalThis.ResizeObserver
    globalThis.ResizeObserver = class {
      private callback: ResizeObserverCallback
      constructor(callback: ResizeObserverCallback) {
        this.callback = callback
      }
      observe() {
        this.callback([{ contentRect: { width: 800, height: 600 } } as ResizeObserverEntry], this as ResizeObserver)
      }
      unobserve() {}
      disconnect() {}
    }

    try {
      useCanvasStore.getState().addPanel({
        type: 'task',
        title: 'Far Away Task',
        refId: 'task-123',
        x: 5000,
        y: 5000,
        width: 400,
        height: 300,
      })

      const { container } = render(<InfiniteCanvas />)
      expect(screen.getByText('Far Away Task')).toBeTruthy()
      await waitFor(() => {
        expect(container.querySelector('[data-canvas-content-mounted="false"]')).toBeTruthy()
      })
      expect(screen.queryByText('Task not found or deleted')).toBeNull()
    } finally {
      globalThis.ResizeObserver = originalResizeObserver
    }
  })

  it('keeps a task mounted across zoom changes at the viewport edge and only hides it off screen', async () => {
    const originalResizeObserver = globalThis.ResizeObserver
    globalThis.ResizeObserver = class {
      private callback: ResizeObserverCallback
      constructor(callback: ResizeObserverCallback) {
        this.callback = callback
      }
      observe() {
        this.callback([{ contentRect: { width: 800, height: 600 } } as ResizeObserverEntry], this as ResizeObserver)
      }
      unobserve() {}
      disconnect() {}
    }

    try {
      useCanvasStore.getState().addPanel({
        type: 'task',
        title: 'Edge Task',
        refId: 'task-123',
        x: 980,
        y: 100,
        width: 400,
        height: 300,
      })
      const { container } = render(<InfiniteCanvas />)
      const content = container.querySelector('[data-canvas-content-mounted]') as HTMLElement
      await waitFor(() => expect(content.dataset.canvasContentMounted).toBe('true'))

      await act(async () => useCanvasStore.getState().setViewport({ zoom: 1.1 }))
      expect(content.dataset.canvasContentMounted).toBe('true')

      await act(async () => useCanvasStore.getState().setViewport({ zoom: 1 }))
      expect(content.dataset.canvasContentMounted).toBe('true')

      // Just past the right edge: mounted ahead of time, but hidden until it
      // scrolls into view (so it cannot be marked seen off screen).
      expect(content.dataset.canvasContentState).toBe('warm')
      // Hidden by CSS (globals.css) from the attribute, not by a React render.
      const fullView = content.querySelector('[data-canvas-full-view]')
      expect(fullView).toBeTruthy()

      // Far off screen: the full view stays mounted (kept alive) and hidden.
      await act(async () => useCanvasStore.getState().setViewport({ zoom: 2.5 }))
      expect(content.dataset.canvasContentMounted).toBe('true')
      expect(content.dataset.canvasContentState).toBe('warm')

      // Back on screen: shown at once, no remount.
      await act(async () => useCanvasStore.getState().setViewport({ x: -600, y: 0, zoom: 1 }))
      expect(content.dataset.canvasContentState).toBe('live')
      expect(content.querySelector('[data-canvas-full-view]')).toBe(fullView)
    } finally {
      globalThis.ResizeObserver = originalResizeObserver
    }
  })

  it('uses task status color coding for task panels and minimap rectangles', () => {
    taskStoreState.tasks = [
      makeTask({ id: 'task-123', title: 'Working Task', status: TaskStatus.AgentWorking }),
    ]
    useCanvasStore.getState().addPanel({
      type: 'task',
      title: 'Working Task',
      refId: 'task-123',
      x: 100,
      y: 100,
      width: 400,
      height: 300,
    })

    const { container } = render(<InfiniteCanvas />)

    const statusBadge = container.querySelector('[data-canvas-title-bar="true"] span') as HTMLElement
    expect(statusBadge.textContent).toBe('Working')
    expect(statusBadge.className).toContain('text-amber-300')
    const taskBorder = container.querySelector('[data-canvas-panel-border="true"]')
    expect(taskBorder?.className).toContain('border-amber-500/55')
    expect(taskBorder?.className).toContain('pointer-events-none')
    expect(container.querySelector('svg rect[fill="rgba(245,158,11,0.86)"]')).toBeTruthy()
  })

  it('shows an off-screen jump popup when a transitioned task is outside the viewport', async () => {
    const originalResizeObserver = globalThis.ResizeObserver
    globalThis.ResizeObserver = class {
      private callback: ResizeObserverCallback
      constructor(callback: ResizeObserverCallback) {
        this.callback = callback
      }
      observe() {
        this.callback([{ contentRect: { width: 800, height: 600 } } as ResizeObserverEntry], this as ResizeObserver)
      }
      unobserve() {}
      disconnect() {}
    }

    taskStoreState.tasks = [
      makeTask({ id: 'task-123', title: 'Reviewing Task', status: TaskStatus.AgentWorking }),
    ]
    useCanvasStore.getState().addPanel({
      type: 'task',
      title: 'Reviewing Task',
      refId: 'task-123',
      x: -1000,
      y: 900,
      width: 400,
      height: 300,
    })

    const { container, rerender } = render(<InfiniteCanvas />)
    expect(container.querySelector('[data-canvas-status-edge-highlight="true"]')).toBeNull()

    taskStoreState.tasks = [
      makeTask({ id: 'task-123', title: 'Reviewing Task', status: TaskStatus.ReadyForReview }),
    ]
    rerender(<InfiniteCanvas />)

    await waitFor(() => {
      expect(container.querySelector('[data-canvas-status-edge-highlight="true"]')).toBeTruthy()
    })
    const popup = container.querySelector('[data-canvas-status-edge-highlight="true"]') as HTMLElement
    expect(popup.dataset.direction).toBe('bottom-left')
    expect(parseFloat(popup.style.left)).toBeGreaterThanOrEqual(170)
    expect(popup.querySelector('.lucide-arrow-down-left')).toBeTruthy()

    fireEvent.click(screen.getByTitle('Jump to Reviewing Task'))
    expect(useCanvasStore.getState().viewport.x).not.toBe(0)

    globalThis.ResizeObserver = originalResizeObserver
  })

  it('keeps browser and terminal colors distinct from task status colors', () => {
    useCanvasStore.getState().addPanel({
      type: 'browser',
      title: 'Browser',
      x: 0,
      y: 0,
      width: 400,
      height: 300,
    })
    useCanvasStore.getState().addPanel({
      type: 'terminal',
      title: 'Terminal',
      x: 460,
      y: 0,
      width: 400,
      height: 300,
    })

    render(<InfiniteCanvas />)

    expect(screen.getAllByText('Browser')[0].className).toContain('text-orange-300')
    expect(screen.getAllByText('Terminal')[0].className).toContain('text-violet-300')
  })

  it('should hide empty state when panels exist', () => {
    useCanvasStore.getState().addPanel({
      type: 'task',
      title: 'Test',
      x: 0,
      y: 0,
      width: 400,
      height: 300,
    })
    render(<InfiniteCanvas />)
    expect(screen.queryByText('Infinite Canvas')).toBeNull()
  })

  it('should update zoom display when zoom changes', () => {
    render(<InfiniteCanvas />)
    fireEvent.click(screen.getByTitle('Zoom in'))
    const { viewport } = useCanvasStore.getState()
    expect(viewport.zoom).toBeGreaterThan(1)
    expect(screen.getByText(`${Math.round(viewport.zoom * 100)}%`)).toBeTruthy()
  })

  it('should reset viewport when reset button is clicked', () => {
    useCanvasStore.getState().panBy(200, 300)
    useCanvasStore.getState().zoomTo(2)
    render(<InfiniteCanvas />)
    fireEvent.click(screen.getByTitle('Reset view (Ctrl+0)'))
    const { viewport } = useCanvasStore.getState()
    expect(viewport).toEqual({ x: 0, y: 0, zoom: 1 })
  })

  /** ResizeObserver mock that reports an 800×600 canvas container. */
  const mockMeasuredContainer = () => {
    const originalResizeObserver = globalThis.ResizeObserver
    globalThis.ResizeObserver = class {
      private callback: ResizeObserverCallback
      constructor(callback: ResizeObserverCallback) {
        this.callback = callback
      }
      observe() {
        this.callback([{ contentRect: { width: 800, height: 600 } } as ResizeObserverEntry], this as ResizeObserver)
      }
      unobserve() {}
      disconnect() {}
    }
    return () => {
      globalThis.ResizeObserver = originalResizeObserver
    }
  }

  /** Canvas-space point displayed at the container center for a viewport. */
  const canvasPointAtCenter = (vp: { x: number; y: number; zoom: number }) => ({
    x: (400 - vp.x) / vp.zoom,
    y: (300 - vp.y) / vp.zoom,
  })

  it('zoom buttons keep the screen center fixed instead of anchoring the top-left corner', () => {
    const restore = mockMeasuredContainer()
    try {
      // Pan so the canvas origin is nowhere near the screen center.
      useCanvasStore.getState().setViewport({ x: 120, y: 90, zoom: 1 })
      render(<InfiniteCanvas />)

      const before = useCanvasStore.getState().viewport
      const point = canvasPointAtCenter(before)
      expect(point).toEqual({ x: 280, y: 210 })

      fireEvent.click(screen.getByTitle('Zoom in'))
      const afterIn = useCanvasStore.getState().viewport
      expect(afterIn.zoom).toBeCloseTo(1.2)
      // The canvas point under the screen center must not move.
      expect(canvasPointAtCenter(afterIn).x).toBeCloseTo(point.x)
      expect(canvasPointAtCenter(afterIn).y).toBeCloseTo(point.y)

      fireEvent.click(screen.getByTitle('Zoom out'))
      const afterOut = useCanvasStore.getState().viewport
      expect(afterOut.zoom).toBeCloseTo(1)
      expect(canvasPointAtCenter(afterOut).x).toBeCloseTo(point.x)
      expect(canvasPointAtCenter(afterOut).y).toBeCloseTo(point.y)
    } finally {
      restore()
    }
  })

  it('Ctrl+= / Ctrl+- zoom around the screen center', () => {
    const restore = mockMeasuredContainer()
    try {
      useCanvasStore.getState().setViewport({ x: 120, y: 90, zoom: 1 })
      render(<InfiniteCanvas />)

      fireEvent.keyDown(window, { code: 'Equal', ctrlKey: true })
      const afterIn = useCanvasStore.getState().viewport
      expect(afterIn.zoom).toBeCloseTo(1.2)
      expect(canvasPointAtCenter(afterIn).x).toBeCloseTo(280)
      expect(canvasPointAtCenter(afterIn).y).toBeCloseTo(210)

      fireEvent.keyDown(window, { code: 'Minus', ctrlKey: true })
      const afterOut = useCanvasStore.getState().viewport
      expect(afterOut.zoom).toBeCloseTo(1)
      expect(canvasPointAtCenter(afterOut).x).toBeCloseTo(280)
      expect(canvasPointAtCenter(afterOut).y).toBeCloseTo(210)
    } finally {
      restore()
    }
  })

  it('should render panels with close buttons', () => {
    useCanvasStore.getState().addPanel({
      type: 'task',
      title: 'Closable Panel',
      x: 0,
      y: 0,
      width: 400,
      height: 300,
    })
    render(<InfiniteCanvas />)
    const closeBtn = screen.getByTitle('Close panel')
    expect(closeBtn).toBeTruthy()
  })

  it('should remove panel when close button is clicked', () => {
    useCanvasStore.getState().addPanel({
      type: 'task',
      title: 'To Remove',
      x: 0,
      y: 0,
      width: 400,
      height: 300,
    })
    render(<InfiniteCanvas />)
    fireEvent.click(screen.getByTitle('Close panel'))
    expect(useCanvasStore.getState().panels).toHaveLength(0)
  })

  it('should render transcript panel type', () => {
    useCanvasStore.getState().addPanel({
      type: 'transcript',
      title: 'Agent Chat',
      refId: 'task-abc',
      x: 0,
      y: 0,
      width: 400,
      height: 300,
    })
    render(<InfiniteCanvas />)
    expect(screen.getByText('Agent Chat')).toBeTruthy()
    expect(screen.getByText('Transcript')).toBeTruthy()
  })

  it('should render app panel type', () => {
    useCanvasStore.getState().addPanel({
      type: 'app',
      title: 'My App',
      x: 0,
      y: 0,
      width: 400,
      height: 300,
    })
    render(<InfiniteCanvas />)
    expect(screen.getAllByText('My App').length).toBeGreaterThanOrEqual(1)
    expect(screen.getAllByText('App').length).toBeGreaterThanOrEqual(1)
  })

  it('should show focus/collapse/close actions on panel', () => {
    useCanvasStore.getState().addPanel({
      type: 'task',
      title: 'Interactive Panel',
      x: 0,
      y: 0,
      width: 400,
      height: 300,
    })
    render(<InfiniteCanvas />)
    expect(screen.getByTitle('Focus panel (zoom to fit)')).toBeTruthy()
    expect(screen.getByTitle('Collapse')).toBeTruthy()
    expect(screen.getByTitle('Close panel')).toBeTruthy()
  })

  // ── Imperative gesture transforms ────────────────────────
  // During a pan/zoom/drag gesture the canvas must do ZERO React work: the
  // DOM is transformed directly and the store is written exactly once, when
  // the gesture ends.

  describe('imperative gesture transforms', () => {
    // These tests assert exact timing boundaries around WHEEL_IDLE_MS (150ms)
    // and LAYER_RELEASE_MS (300ms) — e.g. "the store is NOT written until the
    // wheel goes idle". With real timers that's a race: anything that delays
    // the event loop (CI contention, GC) can let the real idle timer fire
    // before the test's own real-time wait finishes, making the assertion
    // flaky in exactly the direction seen in CI (store already committed
    // where the test expected it to still be pending). Fake timers make the
    // virtual clock the only clock, so the ordering is deterministic.
    beforeEach(() => {
      vi.useFakeTimers()
    })

    afterEach(() => {
      vi.useRealTimers()
    })

    const flushFrames = async () => {
      // One rAF tick + the queued microtasks React uses to commit.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(16)
      })
    }

    const advanceTime = async (ms: number) => {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(ms)
      })
    }

    it('pans the layer imperatively and commits the viewport once the wheel goes idle', async () => {
      const { container } = render(<InfiniteCanvas />)
      const layer = container.querySelector('[data-canvas-transform-layer="true"]') as HTMLElement
      const canvas = layer.parentElement as HTMLElement

      fireEvent.wheel(canvas, { deltaX: 30, deltaY: 40 })
      await flushFrames()

      // DOM moved…
      expect(layer.style.transform).toBe('translate(-30px, -40px) scale(1)')
      expect(layer.style.willChange).toBe('transform')
      expect(layer.hasAttribute('data-canvas-gesturing')).toBe(true)
      // …but the store was NOT written during the gesture.
      expect(useCanvasStore.getState().viewport).toEqual({ x: 0, y: 0, zoom: 1 })

      // Wheel idle → single commit.
      await advanceTime(200)
      expect(useCanvasStore.getState().viewport).toEqual({ x: -30, y: -40, zoom: 1 })
      expect(layer.style.willChange).toBe('transform')
      expect(layer.hasAttribute('data-canvas-gesturing')).toBe(true)
      // A second wheel event inside the release window keeps the same layer.
      fireEvent.wheel(canvas, { deltaY: 10 })
      await flushFrames()
      await advanceTime(250)
      expect(layer.style.willChange).toBe('transform')
      expect(layer.hasAttribute('data-canvas-gesturing')).toBe(true)
      expect(useCanvasStore.getState().viewport).toEqual({ x: -30, y: -50, zoom: 1 })
      await advanceTime(250)
      expect(layer.style.willChange).toBe('')
      expect(layer.hasAttribute('data-canvas-gesturing')).toBe(false)
    })

    it('makes panel scrollers non-composited for the gesture and restores them with the layer', async () => {
      useCanvasStore.setState({
        panels: [{ id: 'p-1', type: 'app' as const, title: 'App', x: 0, y: 0, width: 600, height: 400, zIndex: 1 }],
      })
      const { container } = render(<InfiniteCanvas />)
      await flushFrames()
      const layer = container.querySelector('[data-canvas-transform-layer="true"]') as HTMLElement
      const canvas = layer.parentElement as HTMLElement
      const panel = container.querySelector('[data-canvas-panel="true"]') as HTMLElement

      // A transcript-like scroller with overflowing content, scrolled down…
      const transcript = document.createElement('div')
      transcript.className = 'h-full overflow-y-auto'
      Object.defineProperty(transcript, 'scrollHeight', { value: 5000, configurable: true })
      Object.defineProperty(transcript, 'clientHeight', { value: 400, configurable: true })
      transcript.scrollTop = 1234
      // …and one that does not overflow (never composited, left alone).
      const idle = document.createElement('div')
      idle.className = 'overflow-auto'
      panel.append(transcript, idle)

      fireEvent.wheel(canvas, { deltaY: -4, ctrlKey: true, clientX: 100, clientY: 100 })
      await flushFrames()
      expect(transcript.style.overflow).toBe('hidden')
      expect(transcript.scrollTop).toBe(1234)
      expect(idle.style.overflow).toBe('')

      // Committed, but still inside the layer release window.
      await advanceTime(200)
      expect(transcript.style.overflow).toBe('hidden')
      await advanceTime(350)
      expect(layer.style.willChange).toBe('')
      expect(layer.hasAttribute('data-canvas-gesturing')).toBe(false)
      expect(transcript.style.overflow).toBe('')
      expect(transcript.scrollTop).toBe(1234)
    })

    it('does zero React commits per wheel frame, however many panels are open', async () => {
      useCanvasStore.setState({
        panels: Array.from({ length: 30 }, (_, i) => ({
          id: `p-${i}`,
          type: 'app' as const,
          title: `App ${i}`,
          x: (i % 6) * 700,
          y: Math.floor(i / 6) * 500,
          width: 600,
          height: 400,
          zIndex: i + 1,
        })),
      })
      let commits = 0
      const { container } = render(
        <Profiler id="canvas" onRender={() => { commits++ }}>
          <InfiniteCanvas />
        </Profiler>
      )
      await flushFrames()
      const layer = container.querySelector('[data-canvas-transform-layer="true"]') as HTMLElement
      const canvas = layer.parentElement as HTMLElement

      commits = 0
      // 30 frames of mixed pinch-zoom and trackpad pan, all inside one gesture.
      for (let i = 0; i < 30; i++) {
        if (i % 2 === 0) fireEvent.wheel(canvas, { deltaY: -4, ctrlKey: true, clientX: 400, clientY: 300 })
        else fireEvent.wheel(canvas, { deltaX: 3, deltaY: 2 })
        await flushFrames()
      }
      expect(layer.style.transform).not.toBe('translate(0px, 0px) scale(1)')
      expect(useCanvasStore.getState().viewport).toEqual({ x: 0, y: 0, zoom: 1 })
      expect(commits).toBe(0)

      // Wheel idle → the single store commit re-renders the canvas once.
      await advanceTime(200)
      expect(useCanvasStore.getState().viewport).not.toEqual({ x: 0, y: 0, zoom: 1 })
      expect(commits).toBeGreaterThan(0)
      expect(commits).toBeLessThanOrEqual(2)
    })

    it('commits the viewport on mouseup after a drag-pan', async () => {
      const { container } = render(<InfiniteCanvas />)
      const layer = container.querySelector('[data-canvas-transform-layer="true"]') as HTMLElement
      const canvas = layer.parentElement as HTMLElement

      fireEvent.mouseDown(canvas, { button: 1, clientX: 100, clientY: 100 })
      fireEvent.mouseMove(canvas, { clientX: 150, clientY: 130 })
      await flushFrames()

      expect(layer.style.transform).toBe('translate(50px, 30px) scale(1)')
      expect(useCanvasStore.getState().viewport).toEqual({ x: 0, y: 0, zoom: 1 })

      fireEvent.mouseUp(canvas)
      expect(useCanvasStore.getState().viewport).toEqual({ x: 50, y: 30, zoom: 1 })
    })

    it('keeps the DOM transform in sync with programmatic viewport changes', async () => {
      const { container } = render(<InfiniteCanvas />)
      const layer = container.querySelector('[data-canvas-transform-layer="true"]') as HTMLElement

      await act(async () => {
        useCanvasStore.getState().setViewport({ x: 12, y: 34, zoom: 2 })
      })

      expect(layer.style.transform).toBe('translate(12px, 34px) scale(2)')
    })

    it('keeps Reset view in force after a pending wheel gesture', async () => {
      useCanvasStore.getState().setViewport({ x: 100, y: 80, zoom: 1 })
      const { container } = render(<InfiniteCanvas />)
      const layer = container.querySelector('[data-canvas-transform-layer="true"]') as HTMLElement
      const canvas = layer.parentElement as HTMLElement

      fireEvent.wheel(canvas, { deltaX: 30, deltaY: 40 })
      expect(useCanvasStore.getState().viewport).toEqual({ x: 100, y: 80, zoom: 1 })

      fireEvent.click(screen.getByTitle('Reset view (Ctrl+0)'))
      await flushFrames()
      expect(useCanvasStore.getState().viewport).toEqual({ x: 0, y: 0, zoom: 1 })
      await advanceTime(200)
      expect(useCanvasStore.getState().viewport).toEqual({ x: 0, y: 0, zoom: 1 })
      expect(layer.style.transform).toBe('translate(0px, 0px) scale(1)')
    })

    it('keeps minimap navigation in force after a pending wheel gesture', async () => {
      useCanvasStore.getState().addPanel({
        type: 'task',
        title: 'Map Task',
        x: 0,
        y: 0,
        width: 400,
        height: 300,
      })
      const { container } = render(<InfiniteCanvas />)
      const canvas = container.querySelector('[data-canvas-transform-layer="true"]')?.parentElement as HTMLElement
      const map = container.querySelector('svg.cursor-crosshair') as SVGSVGElement

      fireEvent.wheel(canvas, { deltaX: 30, deltaY: 40 })
      fireEvent.mouseDown(map, { clientX: 90, clientY: 60 })
      const requestedViewport = useCanvasStore.getState().viewport

      await flushFrames()
      await advanceTime(200)
      expect(useCanvasStore.getState().viewport).toEqual(requestedViewport)
    })

    it('keeps a requested reset in force after a pending wheel gesture', async () => {
      const { container } = render(<InfiniteCanvas />)
      const canvas = container.querySelector('[data-canvas-transform-layer="true"]')?.parentElement as HTMLElement

      fireEvent.wheel(canvas, { deltaX: 30, deltaY: 40 })
      await act(async () => useCanvasStore.getState().requestViewCommand({ kind: 'reset' }))
      await flushFrames()
      await advanceTime(200)
      expect(useCanvasStore.getState().viewport).toEqual({ x: 0, y: 0, zoom: 1 })
    })

    it('moves a dragged panel with a transform and writes x/y only on mouseup', async () => {
      useCanvasStore.getState().addPanel({
        type: 'task',
        title: 'Draggable',
        x: 100,
        y: 100,
        width: 400,
        height: 300,
      })
      const { container } = render(<InfiniteCanvas />)
      const panelEl = container.querySelector('[data-canvas-panel="true"]') as HTMLElement
      const titleBar = panelEl.querySelector('.cursor-grab') as HTMLElement

      fireEvent.mouseDown(titleBar, { button: 0, clientX: 200, clientY: 200 })
      fireEvent.mouseMove(window, { clientX: 260, clientY: 250 })
      await flushFrames()

      // Moved on the compositor, store untouched (left/top still the origin).
      expect(panelEl.style.transform).toBe('translate(60px, 50px)')
      expect(panelEl.style.willChange).toBe('transform')
      expect(panelEl.dataset.canvasMoving).toBe('true')
      expect(useCanvasStore.getState().panels[0]).toMatchObject({ x: 100, y: 100 })

      await act(async () => {
        fireEvent.mouseUp(window)
      })

      expect(useCanvasStore.getState().panels[0]).toMatchObject({ x: 160, y: 150 })
      expect(panelEl.style.transform).toBe('')
      expect(panelEl.style.willChange).toBe('')
      expect(panelEl.hasAttribute('data-canvas-moving')).toBe(false)
    })
  })

  it('keeps canvas content selectable inside panels', () => {
    useCanvasStore.getState().addPanel({
      type: 'task',
      title: 'Selectable Panel',
      x: 0,
      y: 0,
      width: 400,
      height: 300,
    })

    const { container } = render(<InfiniteCanvas />)
    const panel = container.querySelector('[data-canvas-panel="true"]')

    expect(panel).toBeTruthy()
    expect(panel?.className).not.toContain('select-none')
  })

  describe('drawing integration', () => {
    it('hides the drawing toolbar by default', () => {
      const { container } = render(<InfiniteCanvas />)
      expect(container.querySelector('[data-drawing-toolbar="true"]')).toBeNull()
    })

    it('shows the drawing toolbar when a figure is selected', () => {
      const id = useDrawingStore
        .getState()
        .addObject({
          type: 'rectangle',
          x: 0,
          y: 0,
          width: 100,
          height: 50,
          stroke: '#1e1e1e',
          strokeWidth: 2,
          fill: null,
          opacity: 1,
        })
      useDrawingStore.getState().select([id])
      const { container } = render(<InfiniteCanvas />)
      expect(container.querySelector('[data-drawing-toolbar="true"]')).toBeTruthy()
    })

    it('shows the drawing toolbar when a drawing tool is active', () => {
      useDrawingStore.getState().setTool('rectangle')
      const { container } = render(<InfiniteCanvas />)
      expect(container.querySelector('[data-drawing-toolbar="true"]')).toBeTruthy()
    })

    it('switches drawing tools with the V/R/O/L/A/T/I shortcuts', () => {
      render(<InfiniteCanvas />)
      fireEvent.keyDown(window, { code: 'KeyR' })
      expect(useDrawingStore.getState().activeTool).toBe('rectangle')
      fireEvent.keyDown(window, { code: 'KeyT' })
      expect(useDrawingStore.getState().activeTool).toBe('text')
      fireEvent.keyDown(window, { code: 'KeyV' })
      expect(useDrawingStore.getState().activeTool).toBe('select')
    })

    it('does not claim tool keys while the canvas is hidden behind another view', () => {
      // The canvas stays mounted in every view. Its tool keys (O, R, I, …) used to
      // fire there and preventDefault() the key, which cancelled the O/R task
      // shortcuts in the tasks view.
      render(<div style={{ visibility: 'hidden' }}><InfiniteCanvas /></div>)
      const notPrevented = fireEvent.keyDown(window, { code: 'KeyR', key: 'r' })
      expect(notPrevented).toBe(true)
      fireEvent.keyDown(window, { code: 'KeyO', key: 'o' })
      expect(useDrawingStore.getState().activeTool).toBe('select')
    })

    it('ignores tool shortcuts while typing in an input', () => {
      render(<InfiniteCanvas />)
      const input = document.createElement('input')
      document.body.appendChild(input)
      input.focus()
      fireEvent.keyDown(input, { code: 'KeyR' })
      expect(useDrawingStore.getState().activeTool).toBe('select')
      input.remove()
    })

    it('removes selected figures with Delete', () => {
      const id = useDrawingStore
        .getState()
        .addObject({
          type: 'rectangle',
          x: 0,
          y: 0,
          width: 100,
          height: 50,
          stroke: '#1e1e1e',
          strokeWidth: 2,
          fill: null,
          opacity: 1,
        })
      useDrawingStore.getState().select([id])
      render(<InfiniteCanvas />)
      fireEvent.keyDown(window, { code: 'Delete' })
      expect(useDrawingStore.getState().objects).toHaveLength(0)
    })

    it('cancels an in-progress figure creation with Escape', () => {
      useDrawingStore.getState().setLiveObject({
        type: 'rectangle',
        x: 0,
        y: 0,
        width: 10,
        height: 10,
        stroke: '#1e1e1e',
        strokeWidth: 2,
        fill: null,
        opacity: 1,
        id: 'live-preview',
        zIndex: 0,
      })
      render(<InfiniteCanvas />)
      fireEvent.keyDown(window, { code: 'Escape' })
      expect(useDrawingStore.getState().liveObject).toBeNull()
    })

    it('pastes a clipboard image at the viewport center on Ctrl+V', async () => {
      render(<InfiniteCanvas />)
      fireEvent.keyDown(window, { code: 'KeyV', ctrlKey: true })
      await act(async () => {})
      const { pasteImageAt } = await import('./drawing/DrawingLayer')
      expect(vi.mocked(pasteImageAt)).toHaveBeenCalledTimes(1)
    })
  })

  describe('task panel selection', () => {
    const addTaskPanel = () =>
      useCanvasStore.getState().addPanel({
        type: 'task',
        title: 'Selected Task Panel',
        refId: 'task-123',
        x: 100,
        y: 100,
        width: 400,
        height: 300,
      })

    it('does not focus a panel on Ctrl/Cmd+number (no index-based switching)', () => {
      addTaskPanel()
      useCanvasStore.getState().addPanel({
        type: 'task',
        title: 'Second Task Panel',
        refId: 'task-456',
        x: 600,
        y: 100,
        width: 400,
        height: 300,
      })
      render(<InfiniteCanvas />)
      const viewportBefore = useCanvasStore.getState().viewport
      fireEvent.keyDown(window, { code: 'Digit2', ctrlKey: true })
      fireEvent.keyDown(window, { code: 'Digit1', metaKey: true })
      expect(useCanvasStore.getState().viewport).toEqual(viewportBefore)
      expect(useCanvasStore.getState().selectedPanelId).toBeNull()
    })

    it('selects a panel on mousedown and renders a thicker outer border', () => {
      const id = addTaskPanel()
      const { container } = render(<InfiniteCanvas />)
      const panel = container.querySelector('[data-canvas-panel="true"]') as HTMLElement
      expect(panel).toBeTruthy()
      expect(panel.getAttribute('data-canvas-panel-selected')).toBe('false')
      expect(panel.className).not.toContain('outline-2')
      // The border width itself stays untouched — the selection outline is
      // drawn outside it, so the content inside is never resized.
      expect(panel.className).not.toContain('border-2')
      fireEvent.mouseDown(panel)
      expect(useCanvasStore.getState().selectedPanelId).toBe(id)
      expect(panel.getAttribute('data-canvas-panel-selected')).toBe('true')
      expect(panel.className).toContain('outline-2')
      expect(panel.className).toContain('outline-blue-500/40')
      expect(panel.className).not.toContain('border-2')
    })

    it('deselects the panel when clicking the canvas background', () => {
      addTaskPanel()
      const { container } = render(<InfiniteCanvas />)
      const panel = container.querySelector('[data-canvas-panel="true"]') as HTMLElement
      fireEvent.mouseDown(panel)
      expect(useCanvasStore.getState().selectedPanelId).toBeTruthy()
      const background = container.querySelector('[data-canvas-bg="true"]') as HTMLElement
      expect(background).toBeTruthy()
      fireEvent.mouseDown(background)
      expect(useCanvasStore.getState().selectedPanelId).toBeNull()
    })

    it('deselects the panel with Escape', () => {
      addTaskPanel()
      const { container } = render(<InfiniteCanvas />)
      const panel = container.querySelector('[data-canvas-panel="true"]') as HTMLElement
      fireEvent.mouseDown(panel)
      expect(useCanvasStore.getState().selectedPanelId).toBeTruthy()
      fireEvent.keyDown(window, { code: 'Escape' })
      expect(useCanvasStore.getState().selectedPanelId).toBeNull()
    })

    it('suppresses drawing tool shortcuts while a task panel is selected', () => {
      addTaskPanel()
      const { container } = render(<InfiniteCanvas />)
      const panel = container.querySelector('[data-canvas-panel="true"]') as HTMLElement
      fireEvent.mouseDown(panel)
      fireEvent.keyDown(window, { code: 'KeyR' })
      // R now belongs to the task shortcuts (run) — the canvas tool must not change
      expect(useDrawingStore.getState().activeTool).toBe('select')
      // Once the panel is deselected the canvas tools respond again
      fireEvent.keyDown(window, { code: 'Escape' })
      fireEvent.keyDown(window, { code: 'KeyR' })
      expect(useDrawingStore.getState().activeTool).toBe('rectangle')
    })

    it('keeps the canvas, HUD and panels in place when "t" types into the selected task composer', () => {
      addTaskPanel()
      const { container } = render(<InfiniteCanvas />)
      const panel = container.querySelector('[data-canvas-panel="true"]') as HTMLElement
      fireEvent.mouseDown(panel)
      const root = container.querySelector('[data-canvas-root="true"]') as HTMLElement

      // The selected task panel's composer (TaskWorkspace is not rendered here).
      const composer = document.createElement('div')
      composer.setAttribute('data-testid', 'transcript-composer')
      const textarea = document.createElement('textarea')
      composer.appendChild(textarea)
      panel.appendChild(composer)
      Object.defineProperty(textarea, 'offsetParent', { get: () => composer, configurable: true })

      // Emulate Chromium: focus() scrolls even an overflow:hidden ancestor to
      // reveal an off-screen element, unless preventScroll is set.
      const nativeFocus = HTMLElement.prototype.focus
      const focusSpy = vi.spyOn(textarea, 'focus').mockImplementation(function (this: HTMLTextAreaElement, options?: FocusOptions) {
        nativeFocus.call(this, options)
        if (!options?.preventScroll) {
          root.scrollTop = 600
          root.scrollLeft = 200
          fireEvent.scroll(root)
        }
      })

      // The global "just start typing" route AppLayout takes for "t".
      const onKeyDown = (e: KeyboardEvent) => { autoTypeIntoComposer(e) }
      window.addEventListener('keydown', onKeyDown)
      try {
        fireEvent.keyDown(window, { key: 't', code: 'KeyT' })
      } finally {
        window.removeEventListener('keydown', onKeyDown)
      }

      // "t" did its intended action…
      expect(textarea.value).toBe('t')
      expect(document.activeElement).toBe(textarea)
      expect(focusSpy).toHaveBeenCalledWith({ preventScroll: true })
      // …without shifting the canvas out of view.
      expect(root.scrollTop).toBe(0)
      expect(root.scrollLeft).toBe(0)
      expect(screen.getByTitle('Zoom in')).toBeTruthy()
      expect(screen.getByTitle('Zoom out')).toBeTruthy()
      expect(container.querySelector('svg.cursor-crosshair')).toBeTruthy()
      expect(container.querySelector('[data-canvas-panel="true"]')).toBe(panel)
      expect(useCanvasStore.getState().viewport).toEqual({ x: 0, y: 0, zoom: 1 })
      expect(useDrawingStore.getState().activeTool).toBe('select')
    })

    it('undoes any stray scroll of the overflow-hidden canvas root', () => {
      addTaskPanel()
      const { container } = render(<InfiniteCanvas />)
      const root = container.querySelector('[data-canvas-root="true"]') as HTMLElement
      root.scrollTop = 600
      root.scrollLeft = 200
      fireEvent.scroll(root)
      expect(root.scrollTop).toBe(0)
      expect(root.scrollLeft).toBe(0)
    })

    it('keeps drawing tool shortcuts for non-task selections', () => {
      useCanvasStore.getState().addPanel({
        type: 'transcript',
        title: 'Transcript panel',
        x: 100,
        y: 100,
        width: 300,
        height: 200,
      })
      const { container } = render(<InfiniteCanvas />)
      const panel = container.querySelector('[data-canvas-panel="true"]') as HTMLElement
      fireEvent.mouseDown(panel)
      expect(useCanvasStore.getState().selectedPanelId).toBeTruthy()
      fireEvent.keyDown(window, { code: 'KeyR' })
      expect(useDrawingStore.getState().activeTool).toBe('rectangle')
    })
  })
})
