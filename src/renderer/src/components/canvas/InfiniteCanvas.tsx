import { useCallback, useRef, useState, useEffect, useLayoutEffect, useMemo, type CSSProperties, type UIEvent } from 'react'
import {
  useCanvasStore,
  DEFAULT_PANEL_WIDTH,
  DEFAULT_PANEL_HEIGHT,
  panViewport,
  zoomViewportAtPoint,
  focusViewportFor,
} from '@/stores/canvas-store'
import type { CanvasPanelData, Viewport } from '@/stores/canvas-store'
import { getLiveViewport, setLiveViewport } from '@/stores/canvas-live-viewport'
import { useUIStore } from '@/stores/ui-store'
import { useTaskStore } from '@/stores/task-store'
import { useMarkReviewSeen } from '@/hooks/use-mark-review-seen'
import { useDrawingStore } from '@/stores/drawing-store'
import type { DrawingTool } from './drawing/types'
import { unionBox } from './drawing/figure-geometry'
import { DrawingLayer, pasteImageAt } from './drawing/DrawingLayer'
import { DrawingToolbar } from './drawing/DrawingToolbar'
import { DrawingProperties } from './drawing/DrawingProperties'
import { CanvasPanelsLayer } from './CanvasPanelsLayer'
import { CanvasConnections } from './CanvasConnections'
import { CanvasContextMenu } from './CanvasContextMenu'
import { flattenPanelScrollers, restorePanelScrollers, type FlattenedScroller } from './flatten-panel-scrollers'
import { CanvasMinimap } from './CanvasMinimap'
import { UnreadOverview } from './UnreadOverview'
import { OVERVIEW_ANIMATION_MS, easeOverview, interpolateViewport, prefersReducedMotion } from './unread-overview-layout'
import { ArrowDown, ArrowDownLeft, ArrowDownRight, ArrowLeft, ArrowRight, ArrowUp, ArrowUpLeft, ArrowUpRight, Move, ZoomIn, ZoomOut, RotateCcw, Maximize2, Plus } from 'lucide-react'
import { Button } from '@/components/ui/Button'
import { TaskStatus } from '@/types'
import { getCanvasTaskStatusStyle, shouldPulseCanvasTaskStatusTransition } from './canvas-status-style'

/**
 * Check if a panel is visible in the current viewport (with generous margin).
 * Off-viewport panels get "frozen" — their heavy content (iframes, terminals)
 * is hidden to save resources.
 */
function isPanelVisible(
  panel: CanvasPanelData,
  viewport: Viewport,
  containerWidth: number,
  containerHeight: number,
  wasVisible = false
): boolean {
  // Keep only lightweight shells mounted until the first measurement. Assuming
  // everything is visible here briefly mounted and hydrated every transcript
  // during startup, which is exactly the high-water memory spike we avoid.
  if (!containerWidth || !containerHeight) return false

  // Visible region in canvas coordinates
  // A panel that was already live gets a wider exit margin. Small zoom
  // reversals near an edge then cannot repeatedly unmount its task tree.
  const margin = wasVisible ? 400 : 200
  const visibleLeft = -viewport.x / viewport.zoom - margin
  const visibleTop = -viewport.y / viewport.zoom - margin
  const visibleRight = visibleLeft + containerWidth / viewport.zoom + margin * 2
  const visibleBottom = visibleTop + containerHeight / viewport.zoom + margin * 2

  const panelRight = panel.x + panel.width
  const panelBottom = panel.y + panel.height

  // AABB overlap test
  return (
    panel.x < visibleRight &&
    panelRight > visibleLeft &&
    panel.y < visibleBottom &&
    panelBottom > visibleTop
  )
}

// Grid dot spacing in canvas-space pixels
const GRID_SIZE = 40
/**
 * Wheel/trackpad gestures have no "end" event. Commit the viewport to the
 * store this long after the last wheel event.
 */
const WHEEL_IDLE_MS = 150
// Keep the compositor layer briefly after a wheel pause. Repeated promotion
// of a canvas full of task content can visibly flash on the next zoom event.
const LAYER_RELEASE_MS = 300

/** Drawing tool shortcuts (plain keypresses, guarded by isInputFocused). */
const TOOL_SHORTCUTS: Record<string, DrawingTool> = {
  KeyV: 'select',
  KeyR: 'rectangle',
  KeyO: 'ellipse',
  KeyL: 'line',
  KeyA: 'arrow',
  KeyT: 'text',
  KeyI: 'image',
}
const STATUS_HIGHLIGHT_MS = 5_000
const STATUS_POPUP_EDGE_PAD = 28
const STATUS_POPUP_TOP_SAFE = 70
const STATUS_POPUP_BOTTOM_SAFE = 150
const STATUS_POPUP_LEFT_SAFE = 170
const STATUS_POPUP_RIGHT_SAFE = 220

/**
 * Dot-grid background painted on the STATIC container instead of inside the
 * transformed layer: panning/zooming becomes two background-* property writes
 * (compositor work) instead of repositioning and re-rasterising a DOM node
 * that lives under the canvas transform.
 */
function gridBackgroundStyle(viewport: Viewport): {
  backgroundImage: string
  backgroundSize: string
  backgroundPosition: string
} {
  const size = GRID_SIZE * viewport.zoom
  // Screen-space dot radius. Matches the previous canvas-space formula
  // `max(1, min(2, 1.5 / zoom))` rendered under a `scale(zoom)` transform.
  const dot = Math.max(viewport.zoom, Math.min(2 * viewport.zoom, 1.5))
  return {
    backgroundImage: `radial-gradient(circle, var(--canvas-dot) ${dot}px, transparent ${dot}px)`,
    backgroundSize: `${size}px ${size}px`,
    backgroundPosition: `${viewport.x + size / 2}px ${viewport.y + size / 2}px`,
  }
}

function formatViewportCoords(viewport: Viewport): string {
  return `${Math.round(-viewport.x / viewport.zoom)}, ${Math.round(-viewport.y / viewport.zoom)}`
}

function viewportTransform(viewport: Viewport): string {
  return `translate(${viewport.x}px, ${viewport.y}px) scale(${viewport.zoom})`
}

/**
 * Whether the currently selected canvas panel is a task panel. While a task
 * is selected the canvas defers its own single-key shortcuts (V/R/O/L/A/T/I
 * tool switching) to the global task-view shortcuts (R run, I composer,
 * O/Y/V chords, …).
 */
function isTaskPanelSelected(): boolean {
  const { selectedPanelId, panels } = useCanvasStore.getState()
  if (!selectedPanelId) return false
  return panels.find((p) => p.id === selectedPanelId)?.type === 'task'
}

/**
 * The canvas root is `overflow: hidden` and never scrolls on purpose, but
 * focus() / scrollIntoView() on an element in a partly off-screen panel still
 * scrolls it. That shifts the panels, zoom controls and minimap out of view
 * with no way back, so undo any such scroll.
 */
function resetCanvasRootScroll(e: UIEvent<HTMLDivElement>): void {
  const el = e.currentTarget
  if (el.scrollTop !== 0 || el.scrollLeft !== 0) {
    el.scrollTop = 0
    el.scrollLeft = 0
  }
}

/** False when the element, or an ancestor, is `visibility: hidden` (the canvas is hidden in other views). */
function isElementVisible(el: HTMLElement | null): boolean {
  return !!el && window.getComputedStyle(el).visibility !== 'hidden'
}

interface StatusHighlight {
  id: string
  taskId: string
  panelId: string
  title: string
  rgb: string
  x: number
  y: number
  width: number
  height: number
}

function getPanelScreenRect(panel: StatusHighlight, viewport: Viewport) {
  return {
    left: panel.x * viewport.zoom + viewport.x,
    top: panel.y * viewport.zoom + viewport.y,
    width: panel.width * viewport.zoom,
    height: panel.height * viewport.zoom,
  }
}

type StatusPopupDirection = 'left' | 'right' | 'top' | 'bottom' | 'top-left' | 'top-right' | 'bottom-left' | 'bottom-right'

function getVectorDirection(deltaX: number, deltaY: number): StatusPopupDirection {
  const deadZone = 0.35
  const absX = Math.abs(deltaX)
  const absY = Math.abs(deltaY)

  if (absX > absY * deadZone && absY > absX * deadZone) {
    if (deltaX < 0 && deltaY < 0) return 'top-left'
    if (deltaX > 0 && deltaY < 0) return 'top-right'
    if (deltaX < 0 && deltaY > 0) return 'bottom-left'
    return 'bottom-right'
  }
  if (absX >= absY) return deltaX < 0 ? 'left' : 'right'
  return deltaY < 0 ? 'top' : 'bottom'
}

function getOffscreenBeacon(
  highlight: StatusHighlight,
  viewport: Viewport,
  containerWidth: number,
  containerHeight: number
): { style: CSSProperties; direction: StatusPopupDirection } | null {
  if (!containerWidth || !containerHeight) return null

  const rect = getPanelScreenRect(highlight, viewport)
  const centerX = rect.left + rect.width / 2
  const centerY = rect.top + rect.height / 2
  const isVisible =
    rect.left < containerWidth &&
    rect.left + rect.width > 0 &&
    rect.top < containerHeight &&
    rect.top + rect.height > 0

  if (isVisible) return null

  const safeMinX = Math.min(containerWidth - STATUS_POPUP_EDGE_PAD, Math.max(STATUS_POPUP_EDGE_PAD, STATUS_POPUP_LEFT_SAFE))
  const safeMaxX = Math.max(STATUS_POPUP_EDGE_PAD, containerWidth - STATUS_POPUP_RIGHT_SAFE)
  const safeMinY = Math.min(containerHeight - STATUS_POPUP_EDGE_PAD, Math.max(STATUS_POPUP_EDGE_PAD, STATUS_POPUP_TOP_SAFE))
  const safeMaxY = Math.max(STATUS_POPUP_EDGE_PAD, containerHeight - STATUS_POPUP_BOTTOM_SAFE)
  const leftDistance = Math.abs(centerX)
  const rightDistance = Math.abs(centerX - containerWidth)
  const topDistance = Math.abs(centerY)
  const bottomDistance = Math.abs(centerY - containerHeight)
  const nearest = Math.min(leftDistance, rightDistance, topDistance, bottomDistance)
  const side =
    nearest === leftDistance ? 'left'
      : nearest === rightDistance ? 'right'
        : nearest === topDistance ? 'top'
          : 'bottom'
  const x = side === 'left'
    ? STATUS_POPUP_EDGE_PAD
    : side === 'right'
      ? containerWidth - STATUS_POPUP_EDGE_PAD
      : Math.min(safeMaxX, Math.max(safeMinX, centerX))
  const y = side === 'top'
    ? STATUS_POPUP_EDGE_PAD
    : side === 'bottom'
      ? containerHeight - STATUS_POPUP_EDGE_PAD
      : Math.min(safeMaxY, Math.max(safeMinY, centerY))
  const direction = getVectorDirection(centerX - containerWidth / 2, centerY - containerHeight / 2)
  return {
    direction,
    style: {
      left: x,
      top: y,
      transform: 'translate(-50%, -50%)',
      '--canvas-status-rgb': highlight.rgb,
    } as CSSProperties,
  }
}

interface InfiniteCanvasProps {
  /**
   * False while another view is shown. The canvas stays mounted (under
   * `visibility: hidden`) so browser and terminal panels survive navigation,
   * but plans and mounts no panel content until it is shown again.
   */
  active?: boolean
}

/**
 * InfiniteCanvas — the main canvas screen.
 *
 * Supports:
 * - Mouse-wheel zoom (with Ctrl/Meta for pinch-to-zoom on trackpads)
 * - Click-drag panning
 * - Trackpad two-finger pan (wheel events without ctrl)
 * - Pinch-to-zoom on trackpad (wheel events with ctrlKey)
 * - Keyboard shortcuts (space+drag for pan, +/- for zoom, Delete to remove selected)
 * - Panel rendering at canvas coordinates via CSS transforms
 * - Right-click context menu to add panels
 * - Panel connections (visual edges)
 * - Snap guides during drag
 */
export function InfiniteCanvas({ active = true }: InfiniteCanvasProps = {}) {
  const containerRef = useRef<HTMLDivElement>(null)
  const previousTaskStatusRef = useRef(new Map<string, TaskStatus>())
  const viewport = useCanvasStore((s) => s.viewport)
  const panels = useCanvasStore((s) => s.panels)
  const isLoaded = useCanvasStore((s) => s.isLoaded)
  const zoomTo = useCanvasStore((s) => s.zoomTo)
  const resetViewport = useCanvasStore((s) => s.resetViewport)
  const fitToContent = useCanvasStore((s) => s.fitToContent)
  const focusPanel = useCanvasStore((s) => s.focusPanel)
  const addPanel = useCanvasStore((s) => s.addPanel)
  const loadCanvas = useCanvasStore((s) => s.loadCanvas)
  const loadDrawings = useDrawingStore((s) => s.loadDrawings)

  // Drawing HUD visibility: hidden by default, appears when the user engages
  // with drawing — a tool is active, a figure is selected, or a text figure
  // is being edited.
  const drawingTool = useDrawingStore((s) => s.activeTool)
  const drawingSelectedCount = useDrawingStore((s) => s.selectedIds.length)
  const drawingEditingTextId = useDrawingStore((s) => s.editingTextId)
  const drawingUiVisible =
    drawingTool !== 'select' || drawingSelectedCount > 0 || drawingEditingTextId !== null

  // ── Load persisted canvas state on mount ────────────────
  useEffect(() => {
    if (!isLoaded) {
      // Figures load in parallel with the canvas (same settings table).
      void loadDrawings()
      loadCanvas().then(() => {
        // After loading, fit the viewport to show all panels
        const container = containerRef.current
        if (container) {
          const rect = container.getBoundingClientRect()
          const { panels: loadedPanels } = useCanvasStore.getState()
          if (loadedPanels.length > 0) {
            fitToContent(rect.width, rect.height)
          }
        }
      })
    }
  }, [isLoaded, loadCanvas, fitToContent, loadDrawings])

  // Panning state
  const [isPanning, setIsPanning] = useState(false)
  const panStartRef = useRef({ x: 0, y: 0 })
  const [spaceHeld, setSpaceHeld] = useState(false)

  // Context menu state
  const [contextMenu, setContextMenu] = useState<{
    clientX: number
    clientY: number
    canvasX: number
    canvasY: number
  } | null>(null)
  const [statusHighlights, setStatusHighlights] = useState<StatusHighlight[]>([])

  // Connection drawing state
  const connectingFromId = useCanvasStore((s) => s.connectingFromId)
  const setConnectingFromId = useCanvasStore((s) => s.setConnectingFromId)
  const [mouseCanvasPos, setMouseCanvasPos] = useState<{ x: number; y: number } | null>(null)

  // Track container size for viewport visibility culling
  const [containerSize, setContainerSize] = useState({ width: 0, height: 0 })
  const visiblePanelIdsRef = useRef(new Set<string>())
  // Measure before child passive effects run. This prevents the initial
  // zero-size fallback from hydrating every canvas transcript for one frame
  // before off-screen culling becomes active.
  useLayoutEffect(() => {
    const el = containerRef.current
    if (!el) return
    const observer = new ResizeObserver((entries) => {
      const entry = entries[0]
      if (!entry) return
      const { width, height } = entry.contentRect
      // Bail out when unchanged so dependent memos keep their identity.
      setContainerSize((prev) => (prev.width === width && prev.height === height ? prev : { width, height }))
    })
    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  // Compute which panels are visible in the current viewport
  const visiblePanelIds = useMemo(() => {
    const set = new Set<string>()
    for (const p of panels) {
      if (isPanelVisible(p, viewport, containerSize.width, containerSize.height, visiblePanelIdsRef.current.has(p.id))) {
        set.add(p.id)
      }
    }
    return set
  }, [panels, viewport, containerSize])
  useLayoutEffect(() => {
    visiblePanelIdsRef.current = visiblePanelIds
  }, [visiblePanelIds])

  // The selected task panel is never frozen: its TaskWorkspace must stay
  // mounted (though possibly off-screen) so the global task shortcuts keep
  // reaching it, exactly like the always-mounted workspace in the tasks view.
  const selectedPanelId = useCanvasStore((s) => s.selectedPanelId)

  // ── Mark seen on selection ────────────────────────────────
  // On the canvas a task in review is marked seen only when its panel is the
  // selected one (click, J/K, opened from the list or the unread overview)
  // for REVIEW_SEEN_DWELL_MS with the window focused, never because it is
  // merely visible. Moving the selection on (or clearing it) before the dwell
  // ends cancels it. The check is against the canvas root, so a selected panel
  // the canvas is still flying to counts, but a canvas hidden behind another
  // view does not.
  const canvasRootRef = useRef<HTMLDivElement>(null)
  const selectedTaskId = useMemo(() => {
    const panel = selectedPanelId ? panels.find((p) => p.id === selectedPanelId) : undefined
    return panel?.type === 'task' ? panel.refId : undefined
  }, [panels, selectedPanelId])
  const selectedTask = useTaskStore((s) => (selectedTaskId ? s.tasks.find((t) => t.id === selectedTaskId) : undefined))
  useMarkReviewSeen(selectedTask, canvasRootRef)

  // ── Consume pending task from "Open in Canvas" button ────
  const canvasPendingTaskId = useUIStore((s) => s.canvasPendingTaskId)
  const clearCanvasPendingTask = useUIStore((s) => s.clearCanvasPendingTask)
  const canvasPendingApp = useUIStore((s) => s.canvasPendingApp)
  const clearCanvasPendingApp = useUIStore((s) => s.clearCanvasPendingApp)
  const allTasks = useTaskStore((s) => s.tasks)

  useEffect(() => {
    const previousStatuses = previousTaskStatusRef.current
    const taskPanels = new Map<string, CanvasPanelData>()
    for (const panel of panels) {
      if (panel.type === 'task' && panel.refId) taskPanels.set(panel.refId, panel)
    }

    for (const task of allTasks) {
      const previous = previousStatuses.get(task.id)
      previousStatuses.set(task.id, task.status)

      if (!shouldPulseCanvasTaskStatusTransition(previous, task.status)) {
        continue
      }

      const panel = taskPanels.get(task.id)
      if (!panel) continue
      const statusStyle = getCanvasTaskStatusStyle(task.status)

      const highlight: StatusHighlight = {
        id: `${task.id}-${Date.now()}`,
        taskId: task.id,
        panelId: panel.id,
        title: task.title,
        rgb: statusStyle?.rgb ?? '59,130,246',
        x: panel.x,
        y: panel.y,
        width: panel.width,
        height: panel.height,
      }
      setStatusHighlights((current) => [...current.filter((item) => item.taskId !== task.id), highlight])
      window.setTimeout(() => {
        setStatusHighlights((current) => current.filter((item) => item.id !== highlight.id))
      }, STATUS_HIGHLIGHT_MS)
    }
  }, [allTasks, panels])

  useEffect(() => {
    if (!canvasPendingTaskId) return
    // Clear immediately to prevent double-fire on re-render
    clearCanvasPendingTask()

    const task = allTasks.find((t) => t.id === canvasPendingTaskId)
    if (!task) return

    // Read panels from store directly to avoid stale closure
    const currentPanels = useCanvasStore.getState().panels
    const existingPanel = currentPanels.find(
      (p) => p.type === 'task' && p.refId === canvasPendingTaskId
    )
    if (existingPanel) {
      // The task already has a panel (e.g. “G C” with the task selected on
      // the canvas): bring it into view and make it the selected panel so
      // the keyboard shortcuts target it.
      const containerRect = containerRef.current?.getBoundingClientRect()
      if (containerRect && containerRect.width > 10 && containerRect.height > 10) {
        useCanvasStore.getState().focusPanel(existingPanel.id, containerRect.width, containerRect.height)
      }
      useCanvasStore.getState().setSelectedPanelId(existingPanel.id)
      return
    }

    // Place at center of viewport
    const container = containerRef.current
    const rect = container?.getBoundingClientRect()
    const vp = useCanvasStore.getState().viewport
    const centerX = rect
      ? (rect.width / 2 - vp.x) / vp.zoom - DEFAULT_PANEL_WIDTH / 2
      : 0
    const centerY = rect
      ? (rect.height / 2 - vp.y) / vp.zoom - DEFAULT_PANEL_HEIGHT / 2
      : 0
    const offset = (currentPanels.length % 5) * 30
    const panelId = addPanel({
      type: 'task',
      title: task.title,
      refId: task.id,
      x: centerX + offset,
      y: centerY + offset,
      width: DEFAULT_PANEL_WIDTH,
      height: DEFAULT_PANEL_HEIGHT,
    })
    // Select it so the keyboard shortcuts act on the task just opened.
    useCanvasStore.getState().setSelectedPanelId(panelId)
  }, [canvasPendingTaskId])

  // ── Consume a viewport command asked for from outside ─────
  // `fitToContent` and `focusPanel` need the container size, which only this
  // component knows. A caller without an element (an agent tool, a voice
  // command) leaves the intent in the store and it is carried out here.
  const pendingViewCommand = useCanvasStore((s) => s.pendingViewCommand)

  // ── Consume pending app from "Open in Canvas" button ────
  useEffect(() => {
    if (!canvasPendingApp) return
    const { workflowId, name } = canvasPendingApp
    clearCanvasPendingApp()

    const currentPanels = useCanvasStore.getState().panels
    const alreadyExists = currentPanels.some(
      (p) => p.type === 'app' && p.refId === workflowId
    )
    if (alreadyExists) return

    const container = containerRef.current
    const rect = container?.getBoundingClientRect()
    const vp = useCanvasStore.getState().viewport
    const centerX = rect
      ? (rect.width / 2 - vp.x) / vp.zoom - DEFAULT_PANEL_WIDTH / 2
      : 0
    const centerY = rect
      ? (rect.height / 2 - vp.y) / vp.zoom - DEFAULT_PANEL_HEIGHT / 2
      : 0
    const offset = (currentPanels.length % 5) * 30
    addPanel({
      type: 'app',
      title: name,
      refId: workflowId,
      x: centerX + offset,
      y: centerY + offset,
      width: DEFAULT_PANEL_WIDTH,
      height: DEFAULT_PANEL_HEIGHT,
    })
  }, [canvasPendingApp])

  // ── Imperative gesture transforms ─────────────────────────
  // During a pan/zoom gesture React does ZERO work: the accumulated deltas are
  // applied straight to the transformed layer's `style.transform` (and to the
  // grid background) inside a single rAF, and the resulting viewport is
  // committed to the zustand store exactly once, when the gesture ends.
  //
  // Writing the viewport to the store per frame (as before) re-committed the
  // whole canvas subtree — grid, connection curves, minimap and every panel
  // wrapper — 60–120 times a second. Now that cost is paid once per gesture
  // and the frames themselves are compositor-bound.
  const transformLayerRef = useRef<HTMLDivElement>(null)
  const gridRef = useRef<HTMLDivElement>(null)
  const zoomLabelRef = useRef<HTMLSpanElement>(null)
  const coordsLabelRef = useRef<HTMLSpanElement>(null)

  /** Authoritative viewport while a gesture is in flight. */
  const liveViewportRef = useRef<Viewport>(viewport)
  const gestureActiveRef = useRef(false)
  const viewportDirtyRef = useRef(false)
  const wheelIdleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const layerReleaseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  // Panel scrollers made non-composited for the current gesture (see flattenPanelScrollers).
  const flattenedScrollersRef = useRef<FlattenedScroller[] | null>(null)

  const pendingPanRef = useRef({ dx: 0, dy: 0 })
  const pendingZoomRef = useRef<{ deltaY: number; clientX: number; clientY: number; rect: DOMRect } | null>(null)
  const viewportRafRef = useRef<number | null>(null)

  const applyViewportToDom = useCallback((vp: Viewport) => {
    const layer = transformLayerRef.current
    if (layer) layer.style.transform = viewportTransform(vp)

    const grid = gridRef.current
    if (grid) {
      const bg = gridBackgroundStyle(vp)
      grid.style.backgroundImage = bg.backgroundImage
      grid.style.backgroundSize = bg.backgroundSize
      grid.style.backgroundPosition = bg.backgroundPosition
    }

    // HUD readouts stay live during the gesture without a React render.
    const zoomLabel = zoomLabelRef.current
    if (zoomLabel) zoomLabel.textContent = `${Math.round(vp.zoom * 100)}%`
    const coordsLabel = coordsLabelRef.current
    if (coordsLabel) coordsLabel.textContent = formatViewportCoords(vp)

    // Notify imperative subscribers (minimap viewport rectangle).
    setLiveViewport(vp)
  }, [])

  // Store → live viewport sync. Runs for every *programmatic* viewport change
  // (keyboard zoom, Ctrl+0, focusPanel, minimap navigation, fitToContent) and
  // for the single commit at the end of a gesture — a no-op re-apply there.
  // Single sync point, so the ref can never drift from the store.
  useEffect(() => {
    liveViewportRef.current = viewport
    applyViewportToDom(viewport)
  }, [viewport, applyViewportToDom])

  // A re-render triggered mid-gesture by something else (a panel updated, a
  // task status streamed in) repaints the transform from the *store* viewport
  // via JSX and would snap the canvas back a frame. Re-assert the live value
  // after every commit while a gesture is running.
  useLayoutEffect(() => {
    if (gestureActiveRef.current) applyViewportToDom(liveViewportRef.current)
  })

  const beginGesture = useCallback(() => {
    if (layerReleaseTimerRef.current != null) {
      clearTimeout(layerReleaseTimerRef.current)
      layerReleaseTimerRef.current = null
    }
    if (gestureActiveRef.current) return
    gestureActiveRef.current = true
    // Promote the layer for the duration of the gesture only — a permanent
    // will-change keeps a dedicated compositor layer (and its memory) alive.
    const layer = transformLayerRef.current
    if (layer) {
      layer.setAttribute('data-canvas-gesturing', '')
      layer.style.willChange = 'transform'
      // Still flattened if the previous gesture's release timer was pending.
      if (!flattenedScrollersRef.current) flattenedScrollersRef.current = flattenPanelScrollers(layer)
    }
  }, [])

  const flushViewportUpdate = useCallback(() => {
    viewportRafRef.current = null
    let next = liveViewportRef.current

    const pan = pendingPanRef.current
    if (pan.dx !== 0 || pan.dy !== 0) {
      pendingPanRef.current = { dx: 0, dy: 0 }
      next = panViewport(next, pan.dx, pan.dy)
    }
    const zoom = pendingZoomRef.current
    if (zoom) {
      pendingZoomRef.current = null
      next = zoomViewportAtPoint(next, zoom.deltaY, zoom.clientX, zoom.clientY, zoom.rect)
    }

    if (next === liveViewportRef.current) return
    liveViewportRef.current = next
    viewportDirtyRef.current = true
    applyViewportToDom(next)
  }, [applyViewportToDom])

  /** End the gesture and commit the live viewport to the store (once). */
  const commitViewport = useCallback(() => {
    const wasGestureActive = gestureActiveRef.current
    if (wheelIdleTimerRef.current != null) {
      clearTimeout(wheelIdleTimerRef.current)
      wheelIdleTimerRef.current = null
    }
    if (viewportRafRef.current != null) {
      cancelAnimationFrame(viewportRafRef.current)
      flushViewportUpdate()
    }
    gestureActiveRef.current = false
    if (wasGestureActive) {
      const layer = transformLayerRef.current
      if (layerReleaseTimerRef.current != null) clearTimeout(layerReleaseTimerRef.current)
      layerReleaseTimerRef.current = setTimeout(() => {
        if (layer) {
          layer.style.willChange = ''
          layer.removeAttribute('data-canvas-gesturing')
        }
        // Same moment as the layer release: one re-layerization, not two.
        if (flattenedScrollersRef.current) {
          restorePanelScrollers(flattenedScrollersRef.current)
          flattenedScrollersRef.current = null
        }
        layerReleaseTimerRef.current = null
      }, LAYER_RELEASE_MS)
    }

    if (!viewportDirtyRef.current) return
    viewportDirtyRef.current = false
    // Store remains the source of truth at rest (and scheduleSave persists it).
    useCanvasStore.getState().setViewport(liveViewportRef.current)
  }, [flushViewportUpdate])

  // ── Animated viewport flight (unread overview → picked task) ──
  // Runs through the same imperative path as a gesture: the transform is
  // written per frame, content follows the live viewport, and the store is
  // committed once at the end. Any wheel or drag takes over at once.
  const flightRafRef = useRef<number | null>(null)
  const containerSizeRef = useRef(containerSize)
  containerSizeRef.current = containerSize
  const cancelViewportFlight = useCallback(() => {
    if (flightRafRef.current == null) return
    cancelAnimationFrame(flightRafRef.current)
    flightRafRef.current = null
  }, [])

  const flyViewportTo = useCallback((target: Viewport) => {
    cancelViewportFlight()
    commitViewport()
    const { width, height } = containerSizeRef.current
    if (prefersReducedMotion() || width < 10 || height < 10) {
      useCanvasStore.getState().setViewport(target)
      return
    }
    const from = liveViewportRef.current
    beginGesture()
    let start: number | null = null
    const step = (now: number) => {
      if (start == null) start = now
      const t = Math.min(1, (now - start) / OVERVIEW_ANIMATION_MS)
      const next = t >= 1 ? target : interpolateViewport(from, target, easeOverview(t), width, height)
      liveViewportRef.current = next
      viewportDirtyRef.current = true
      applyViewportToDom(next)
      if (t < 1) {
        flightRafRef.current = requestAnimationFrame(step)
      } else {
        flightRafRef.current = null
        commitViewport()
      }
    }
    flightRafRef.current = requestAnimationFrame(step)
  }, [applyViewportToDom, beginGesture, cancelViewportFlight, commitViewport])

  useEffect(() => cancelViewportFlight, [cancelViewportFlight])

  /** The unread overview picked a task: select its panel and fly to it. */
  const focusTaskFromOverview = useCallback((taskId: string): Viewport | null => {
    const state = useCanvasStore.getState()
    const panel = state.panels.find((p) => p.type === 'task' && p.refId === taskId)
    if (!panel) {
      // Not on the canvas yet: open it in the middle of the current view.
      useUIStore.getState().openTaskOnCanvas(taskId)
      return null
    }
    state.setSelectedPanelId(panel.id)
    state.bringToFront(panel.id)
    const { width, height } = containerSizeRef.current
    const target = focusViewportFor(panel, width, height)
    if (target) flyViewportTo(target)
    return target
  }, [flyViewportTo])

  useEffect(() => {
    if (!pendingViewCommand) return
    cancelViewportFlight()
    commitViewport()

    // The outcome settles the requester's promise, so an agent tool call is
    // told when the canvas could not do it rather than "success".
    const applied = ((): boolean => {
      const rect = containerRef.current?.getBoundingClientRect()
      if (!rect) return false
      // fitToContent / focusPanel ignore a container that is not laid out.
      const laidOut = rect.width >= 10 && rect.height >= 10
      switch (pendingViewCommand.kind) {
        case 'fit_all':
          if (!laidOut || useCanvasStore.getState().panels.length === 0) return false
          fitToContent(rect.width, rect.height)
          return true
        case 'reset':
          resetViewport()
          return true
        case 'zoom':
          zoomTo(pendingViewCommand.zoom, rect.width / 2, rect.height / 2)
          return true
        case 'focus_task': {
          const target = useCanvasStore
            .getState()
            .panels.find((p) => p.type === 'task' && p.refId === pendingViewCommand.taskId)
          if (!target || !laidOut) return false
          focusPanel(target.id, rect.width, rect.height)
          return true
        }
      }
      return false
    })()
    useCanvasStore.getState().clearViewCommand(applied)
  }, [pendingViewCommand, fitToContent, resetViewport, zoomTo, focusPanel, commitViewport, cancelViewportFlight])

  const scheduleViewportUpdate = useCallback(() => {
    if (viewportRafRef.current != null) return
    viewportRafRef.current = requestAnimationFrame(flushViewportUpdate)
  }, [flushViewportUpdate])

  /**
   * Step-zoom in/out by `factor` around the center of the visible canvas area.
   * Used by the HUD zoom buttons and the Ctrl/Cmd = / − shortcuts: zooming
   * without an anchor point keeps the top-left corner fixed, which makes the
   * content the user is looking at jump across the screen instead of zooming
   * in place.
   */
  const zoomStep = useCallback(
    (factor: number) => {
      // Flush any in-flight wheel gesture so we zoom from what's on screen.
      commitViewport()
      const zoom = liveViewportRef.current.zoom * factor
      const { width, height } = containerSize
      if (width > 0 && height > 0) {
        zoomTo(zoom, width / 2, height / 2)
      } else {
        zoomTo(zoom)
      }
    },
    [commitViewport, containerSize, zoomTo]
  )

  const fitCanvas = useCallback(() => {
    commitViewport()
    const box = unionBox(useDrawingStore.getState().objects)
    const figureBounds = box
      ? { minX: box.x, minY: box.y, maxX: box.x + box.width, maxY: box.y + box.height }
      : undefined
    fitToContent(containerSize.width, containerSize.height, figureBounds)
  }, [commitViewport, containerSize, fitToContent])

  const queuePan = useCallback(
    (dx: number, dy: number) => {
      pendingPanRef.current.dx += dx
      pendingPanRef.current.dy += dy
      scheduleViewportUpdate()
    },
    [scheduleViewportUpdate]
  )

  const queueZoom = useCallback(
    (deltaY: number, clientX: number, clientY: number, rect: DOMRect) => {
      const pending = pendingZoomRef.current
      pendingZoomRef.current = { deltaY: (pending?.deltaY ?? 0) + deltaY, clientX, clientY, rect }
      scheduleViewportUpdate()
    },
    [scheduleViewportUpdate]
  )

  useEffect(() => {
    return () => {
      if (viewportRafRef.current != null) cancelAnimationFrame(viewportRafRef.current)
      if (wheelIdleTimerRef.current != null) clearTimeout(wheelIdleTimerRef.current)
      if (layerReleaseTimerRef.current != null) clearTimeout(layerReleaseTimerRef.current)
      if (flattenedScrollersRef.current) {
        restorePanelScrollers(flattenedScrollersRef.current)
        flattenedScrollersRef.current = null
      }
    }
  }, [])

  // ── Wheel handler (zoom + trackpad pan) ──────────────────
  const handleWheel = useCallback(
    (e: WheelEvent) => {
      const container = containerRef.current
      if (!container) return
      cancelViewportFlight()

      // Check if the wheel event is inside a scrollable panel element.
      // If so, let the panel scroll naturally instead of panning the canvas.
      // Exception: Ctrl/Meta+wheel is always zoom regardless of target.
      if (!(e.ctrlKey || e.metaKey)) {
        let el = e.target as HTMLElement | null
        while (el && el !== container) {
          // Check for data attribute marking panel content areas
          if (el.dataset?.canvasPanel === 'true') break // reached panel boundary, stop
          const style = window.getComputedStyle(el)
          const overflowY = style.overflowY
          const overflowX = style.overflowX
          const isScrollableY =
            (overflowY === 'auto' || overflowY === 'scroll') &&
            el.scrollHeight > el.clientHeight
          const isScrollableX =
            (overflowX === 'auto' || overflowX === 'scroll') &&
            el.scrollWidth > el.clientWidth

          if (isScrollableY || isScrollableX) {
            // Check if the element can still scroll in the direction of the wheel
            const canScrollDown = isScrollableY && e.deltaY > 0 && el.scrollTop < el.scrollHeight - el.clientHeight - 1
            const canScrollUp = isScrollableY && e.deltaY < 0 && el.scrollTop > 0
            const canScrollRight = isScrollableX && e.deltaX > 0 && el.scrollLeft < el.scrollWidth - el.clientWidth - 1
            const canScrollLeft = isScrollableX && e.deltaX < 0 && el.scrollLeft > 0

            if (canScrollDown || canScrollUp || canScrollRight || canScrollLeft) {
              // Let the nested element handle scroll naturally
              return
            }
          }
          el = el.parentElement
        }
      }

      e.preventDefault()
      beginGesture()

      if (e.ctrlKey || e.metaKey) {
        const rect = container.getBoundingClientRect()
        queueZoom(e.deltaY, e.clientX, e.clientY, rect)
      } else {
        queuePan(-e.deltaX, -e.deltaY)
      }

      // No "wheel end" event exists — commit once the stream goes quiet.
      if (wheelIdleTimerRef.current != null) clearTimeout(wheelIdleTimerRef.current)
      wheelIdleTimerRef.current = setTimeout(commitViewport, WHEEL_IDLE_MS)
    },
    [queuePan, queueZoom, beginGesture, commitViewport, cancelViewportFlight]
  )

  useEffect(() => {
    const el = containerRef.current
    if (!el) return
    el.addEventListener('wheel', handleWheel, { passive: false })
    return () => el.removeEventListener('wheel', handleWheel)
  }, [handleWheel])

  // ── Mouse-drag panning ───────────────────────────────────
  const handleMouseDown = useCallback(
    (e: React.MouseEvent) => {
      // Flush a still-pending wheel gesture so anything reading the store
      // viewport below (and on the next interaction) sees the current value.
      cancelViewportFlight()
      commitViewport()

      // Close context menu on any click
      if (contextMenu) {
        setContextMenu(null)
        return
      }

      // Cancel connection drawing on background click
      const { connectingFromId: cid } = useCanvasStore.getState()
      if (cid && e.button === 0) {
        const target = e.target as HTMLElement
        const isBackground = target === containerRef.current || target.dataset?.canvasBg === 'true'
        if (isBackground) {
          setConnectingFromId(null)
          setMouseCanvasPos(null)
          return
        }
      }

      // A drawing tool is active: background mousedowns belong to the drawing
      // layer (figure creation), not to panning. Space+drag and middle-button
      // pan still take precedence. (Imperative read — same pattern as the
      // connectingFromId check above.)
      const { activeTool } = useDrawingStore.getState()
      if (e.button === 0 && !spaceHeld && activeTool !== 'select') return

      const isMiddle = e.button === 1
      const isLeftOnCanvas =
        e.button === 0 &&
        (e.target === containerRef.current ||
          (e.target as HTMLElement).dataset?.canvasBg === 'true')
      const isSpacePan = e.button === 0 && spaceHeld

      // Clicking empty canvas with the select tool drops the figure selection.
      if (isLeftOnCanvas) {
        const drawing = useDrawingStore.getState()
        if (drawing.selectedIds.length > 0) drawing.clearSelection()
        // …and drops the panel selection — a click on the background is not
        // a click on any panel.
        if (useCanvasStore.getState().selectedPanelId) {
          useCanvasStore.getState().setSelectedPanelId(null)
        }
      }

      if (isMiddle || isLeftOnCanvas || isSpacePan) {
        e.preventDefault()
        setIsPanning(true)
        beginGesture()
        panStartRef.current = { x: e.clientX, y: e.clientY }
      }
    },
    [spaceHeld, contextMenu, commitViewport, beginGesture, cancelViewportFlight]
  )

  const handleMouseMove = useCallback(
    (e: React.MouseEvent) => {
      // Track mouse position in canvas space for connection line rendering
      if (connectingFromId) {
        const container = containerRef.current
        if (container) {
          const rect = container.getBoundingClientRect()
          const vp = getLiveViewport()
          setMouseCanvasPos({
            x: (e.clientX - rect.left - vp.x) / vp.zoom,
            y: (e.clientY - rect.top - vp.y) / vp.zoom,
          })
        }
      }

      if (!isPanning) return
      const dx = e.clientX - panStartRef.current.x
      const dy = e.clientY - panStartRef.current.y
      panStartRef.current = { x: e.clientX, y: e.clientY }
      queuePan(dx, dy)
    },
    // connectingFromId must be a dependency: without it the handler keeps the
    // value from before connect mode started and the pending line never draws.
    [connectingFromId, isPanning, queuePan]
  )

  const handleMouseUp = useCallback(() => {
    setIsPanning(false)
    // Gesture end — this is the single store write for the whole pan.
    commitViewport()
  }, [commitViewport])

  // ── Context menu ─────────────────────────────────────────
  const handleContextMenu = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault()
      const container = containerRef.current
      if (!container) return
      commitViewport()
      const rect = container.getBoundingClientRect()
      const vp = getLiveViewport()
      const canvasX = (e.clientX - rect.left - vp.x) / vp.zoom
      const canvasY = (e.clientY - rect.top - vp.y) / vp.zoom
      setContextMenu({
        clientX: e.clientX,
        clientY: e.clientY,
        canvasX,
        canvasY,
      })
    },
    [commitViewport]
  )

  // ── Focused panel tracking (for Tab cycling) ─────────────
  const [focusedPanelIndex, setFocusedPanelIndex] = useState(-1)

  // ── Keyboard shortcuts ───────────────────────────────────
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      // Ignore shortcuts when typing in an input/textarea or xterm terminal
      const target = e.target as Element | null
      const tag = (target as HTMLElement | null)?.tagName?.toLowerCase()
      const isXtermFocused = !!target?.closest?.('.xterm')
      const isInputFocused = tag === 'input' || tag === 'textarea' || (target as HTMLElement | null)?.isContentEditable || isXtermFocused

      if (e.code === 'Space' && !e.repeat && !isInputFocused) {
        setSpaceHeld(true)
      }
      // Keyboard/programmatic viewport changes keep going through the store —
      // it stays the source of truth at rest. Commit any in-flight gesture
      // first so we zoom from the value the user is actually looking at.
      if (e.code === 'Equal' && (e.ctrlKey || e.metaKey) && !isInputFocused) {
        e.preventDefault()
        zoomStep(1.2)
      }
      if (e.code === 'Minus' && (e.ctrlKey || e.metaKey) && !isInputFocused) {
        e.preventDefault()
        zoomStep(1 / 1.2)
      }
      if (e.code === 'Digit0' && (e.ctrlKey || e.metaKey) && e.shiftKey && !isInputFocused) {
        e.preventDefault()
        fitCanvas()
      } else if (e.code === 'Digit0' && (e.ctrlKey || e.metaKey) && !isInputFocused) {
        e.preventDefault()
        commitViewport()
        resetViewport()
      }

      // Tab / Shift+Tab: cycle through panels
      if (e.code === 'Tab' && !isInputFocused && (e.ctrlKey || e.metaKey)) {
        e.preventDefault()
        const currentPanels = useCanvasStore.getState().panels
        if (currentPanels.length === 0) return

        const next = e.shiftKey
          ? (focusedPanelIndex <= 0 ? currentPanels.length - 1 : focusedPanelIndex - 1)
          : (focusedPanelIndex >= currentPanels.length - 1 ? 0 : focusedPanelIndex + 1)

        setFocusedPanelIndex(next)
        const container = containerRef.current
        if (container) {
          commitViewport()
          const rect = container.getBoundingClientRect()
          useCanvasStore.getState().focusPanel(currentPanels[next].id, rect.width, rect.height)
        }
      }

      // Escape: cancel connecting, cancel figure creation, drop figure
      // selection, close the context menu and deselect the panel. (Text
      // editing handles its own Escape while the contentEditable div is
      // focused — isInputFocused; the panel selection also survives Escape
      // while typing inside a panel.)
      if (e.code === 'Escape') {
        const { connectingFromId: cid } = useCanvasStore.getState()
        if (cid) {
          setConnectingFromId(null)
          setMouseCanvasPos(null)
        }
        const drawing = useDrawingStore.getState()
        if (drawing.liveObject) drawing.setLiveObject(null)
        if (drawing.selectedIds.length > 0) drawing.clearSelection()
        if (!isInputFocused && useCanvasStore.getState().selectedPanelId) {
          useCanvasStore.getState().setSelectedPanelId(null)
        }
        setContextMenu(null)
      }

      // Delete/Backspace: remove selected figures.
      if ((e.code === 'Delete' || e.code === 'Backspace') && !isInputFocused) {
        const drawing = useDrawingStore.getState()
        if (drawing.selectedIds.length > 0) {
          e.preventDefault()
          drawing.removeObjects(drawing.selectedIds)
        }
      }

      // Ctrl/Cmd+V: paste an image from the clipboard at the viewport center
      // (suppressed while typing or editing a text figure).
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.code === 'KeyV' && !isInputFocused) {
        const drawing = useDrawingStore.getState()
        if (drawing.editingTextId) return
        e.preventDefault()
        const container = containerRef.current
        if (container) {
          commitViewport()
          const rect = container.getBoundingClientRect()
          const vp = getLiveViewport()
          const cx = (rect.width / 2 - vp.x) / vp.zoom
          const cy = (rect.height / 2 - vp.y) / vp.zoom
          void pasteImageAt(cx, cy)
        }
      }

      // Drawing tool shortcuts: V/R/O/L/A/T/I. Suppressed while a task panel
      // is selected — its keys belong to the global task-view shortcuts then
      // (R run, I composer, O/Y/V chords), same as in the tasks view.
      // The canvas stays mounted (hidden) while another view is shown. Its tool
      // keys must not fire there: they would claim O/R/I from the task-view
      // shortcuts and cancel them with preventDefault().
      if (!isInputFocused && !e.ctrlKey && !e.metaKey && !e.altKey && !e.repeat && !e.defaultPrevented) {
        const tool = TOOL_SHORTCUTS[e.code]
        if (tool && !isTaskPanelSelected() && isElementVisible(containerRef.current)) {
          e.preventDefault()
          useDrawingStore.getState().setTool(tool)
        }
      }
    }
    const handleKeyUp = (e: KeyboardEvent) => {
      if (e.code === 'Space') {
        setSpaceHeld(false)
      }
    }
    // Also clear on window blur (Ctrl+Tab to another window)
    const handleBlur = () => {
      setSpaceHeld(false)
    }
    window.addEventListener('keydown', handleKeyDown)
    window.addEventListener('keyup', handleKeyUp)
    window.addEventListener('blur', handleBlur)
    return () => {
      window.removeEventListener('keydown', handleKeyDown)
      window.removeEventListener('keyup', handleKeyUp)
      window.removeEventListener('blur', handleBlur)
    }
  }, [zoomStep, fitCanvas, resetViewport, focusedPanelIndex, commitViewport, setConnectingFromId])

  const zoomPercent = Math.round(viewport.zoom * 100)

  const cursorStyle = isPanning || spaceHeld
      ? 'grabbing'
      : 'default'

  return (
    <div ref={canvasRootRef} data-canvas-root="true" className="overflow-hidden bg-[var(--canvas-bg)]" style={{ position: 'relative', width: '100%', height: '100%' }} onScroll={resetCanvasRootScroll}>
      {/* Canvas container */}
      <div
        ref={containerRef}
        className="absolute inset-0"
        style={{ cursor: cursorStyle }}
        onMouseDown={handleMouseDown}
        onMouseMove={handleMouseMove}
        onMouseUp={handleMouseUp}
        onMouseLeave={handleMouseUp}
        onContextMenu={handleContextMenu}
      >
        {/* Background grid dots — painted on the static container so panning
            and zooming only move a background image (no DOM under the canvas
            transform, no React work per frame). */}
        <div
          ref={gridRef}
          aria-hidden="true"
          className="absolute inset-0"
          style={{ ...gridBackgroundStyle(viewport), pointerEvents: 'none' }}
        />

        {/* Transformed layer */}
        <div
          ref={transformLayerRef}
          data-canvas-transform-layer="true"
          style={{
            transform: viewportTransform(viewport),
            transformOrigin: '0 0',
            position: 'absolute',
            top: 0,
            left: 0,
            width: 0,
            height: 0,
          }}
        >
          {/* Snap guides */}
          <SnapGuides />

          {/* Connection lines */}
          <CanvasConnections mouseCanvasPos={mouseCanvasPos} />

          {/* Drawing layer — figures above edges, below panels */}
          <DrawingLayer />

          {/* Render panels — content follows the live viewport (see CanvasPanelsLayer) */}
          <CanvasPanelsLayer
            panels={panels}
            viewport={viewport}
            visiblePanelIds={visiblePanelIds}
            selectedPanelId={selectedPanelId}
            containerWidth={containerSize.width}
            containerHeight={containerSize.height}
            commitViewport={commitViewport}
            active={active}
          />
        </div>

        {/* Click target for background */}
        <div data-canvas-bg="true" className="absolute inset-0" style={{ zIndex: -1 }} />
      </div>

      {statusHighlights.map((highlight) => {
        const beacon = getOffscreenBeacon(highlight, viewport, containerSize.width, containerSize.height)
        if (!beacon) return null
        const DirectionIcon = beacon.direction === 'left'
          ? ArrowLeft
          : beacon.direction === 'right'
            ? ArrowRight
            : beacon.direction === 'top'
              ? ArrowUp
              : beacon.direction === 'top-left'
                ? ArrowUpLeft
                : beacon.direction === 'top-right'
                  ? ArrowUpRight
                  : beacon.direction === 'bottom-left'
                    ? ArrowDownLeft
                    : beacon.direction === 'bottom-right'
                      ? ArrowDownRight
                      : ArrowDown
        return (
          <div
            key={`${highlight.id}-beacon`}
            data-canvas-status-edge-highlight="true"
            data-direction={beacon.direction}
            className="absolute z-10"
            style={beacon.style}
            title={highlight.title}
          >
            <button
              type="button"
              className="canvas-status-jump-popup flex h-9 w-9 items-center justify-center rounded-full border border-white/20 text-white shadow-lg backdrop-blur-sm"
              onClick={(e) => {
                e.stopPropagation()
                commitViewport()
                focusPanel(highlight.panelId, containerSize.width, containerSize.height)
                setStatusHighlights((current) => current.filter((item) => item.id !== highlight.id))
              }}
              title={`Jump to ${highlight.title}`}
            >
              <DirectionIcon className="h-4 w-4" />
            </button>
          </div>
        )
      })}

      {/* ── HUD: zoom controls ── */}
      <div className="glass-panel absolute bottom-4 left-4 z-10 flex items-center gap-1 rounded-full border p-1">
        <Button
          variant="ghost"
          size="sm"
          className="h-7 w-7 p-0"
          onClick={() => zoomStep(1 / 1.2)}
          title="Zoom out"
        >
          <ZoomOut className="h-3.5 w-3.5" />
        </Button>
        <span ref={zoomLabelRef} className="text-xs text-muted-foreground w-10 text-center tabular-nums">
          {zoomPercent}%
        </span>
        <Button
          variant="ghost"
          size="sm"
          className="h-7 w-7 p-0"
          onClick={() => zoomStep(1.2)}
          title="Zoom in"
        >
          <ZoomIn className="h-3.5 w-3.5" />
        </Button>
        <div className="w-px h-4 bg-border/30 mx-0.5" />
        <Button
          variant="ghost"
          size="sm"
          className="h-7 w-7 p-0"
          onClick={() => {
            commitViewport()
            resetViewport()
          }}
          title="Reset view (Ctrl+0)"
        >
          <RotateCcw className="h-3.5 w-3.5" />
        </Button>
        <Button
          variant="ghost"
          size="sm"
          className="h-7 w-7 p-0"
          onClick={fitCanvas}
          title="Fit all content (Ctrl+Shift+0)"
        >
          <Maximize2 className="h-3.5 w-3.5" />
        </Button>
      </div>

      {/* ── HUD: Add button (top-left, primary CTA) ── */}
      <div className="absolute top-3 left-3 z-10">
        <Button
          size="sm"
          className="h-8 px-3 rounded-xl bg-primary text-primary-foreground hover:bg-primary/90 shadow-sm text-xs gap-1.5"
          onClick={(e) => {
            const btn = e.currentTarget.getBoundingClientRect()
            const rect = containerRef.current?.getBoundingClientRect()
            if (!rect) return
            commitViewport()
            const vp = getLiveViewport()
            setContextMenu({
              clientX: btn.left,
              clientY: btn.bottom + 4,
              canvasX: (btn.left - rect.left - vp.x) / vp.zoom,
              canvasY: (btn.bottom + 4 - rect.top - vp.y) / vp.zoom,
            })
          }}
          title="Add to canvas"
        >
          <Plus className="h-3.5 w-3.5" />
          <span>Add</span>
        </Button>
      </div>

      {/* ── HUD: Viewport info (top-right) ── */}
      <div className="absolute top-3 right-3 flex items-center gap-2 text-[10px] text-muted-foreground/40 z-10 select-none">
        <Move className="h-3 w-3" />
        <span ref={coordsLabelRef} className="tabular-nums">
          {formatViewportCoords(viewport)}
        </span>
      </div>

      {/* ── Minimap (bottom-right) ── */}
      <CanvasMinimap
        containerWidth={containerSize.width}
        containerHeight={containerSize.height}
        commitPendingViewport={commitViewport}
      />

      {/* ── Unread overview (G U) ── */}
      <UnreadOverview
        containerWidth={containerSize.width}
        containerHeight={containerSize.height}
        onFocusTask={focusTaskFromOverview}
      />

      {/* ── Drawing: toolbar (bottom-center) + selection properties (top-center) ──
          Hidden until the user engages with drawing (tool active, figure
          selected, or a text figure being edited). */}
      {drawingUiVisible && <DrawingToolbar />}
      {drawingSelectedCount > 0 && <DrawingProperties />}

      {/* ── Empty state ── */}
      {panels.length === 0 && (
        <div className="absolute inset-0 flex items-center justify-center pointer-events-none z-0">
          <div className="text-center">
            <div className="text-muted-foreground/30 text-sm font-medium mb-1">
              Infinite Canvas
            </div>
            <div className="text-muted-foreground/20 text-xs">
              Scroll to pan &middot; Pinch or Ctrl+scroll to zoom &middot;
              Right-click to add tasks &amp; apps
            </div>
          </div>
        </div>
      )}

      {/* ── Context menu ── */}
      {contextMenu && (
        <CanvasContextMenu
          position={contextMenu}
          onClose={() => setContextMenu(null)}
        />
      )}
    </div>
  )
}

// ── Snap guide lines ───────────────────────────────────────

/** Canvas-space half-length of a guide line — long enough to always span the
 *  viewport at any zoom, so the guides don't depend on the viewport at all. */
const GUIDE_EXTENT = 50_000

/**
 * Subscribes to `snapGuides` itself rather than taking them as a prop: guides
 * appear/disappear mid-drag, and a prop would force InfiniteCanvas (and with
 * it every panel) to re-render. The store bails out on structurally equal
 * guide arrays, so a drag that stays snapped writes nothing at all.
 */
function SnapGuides() {
  const guides = useCanvasStore((s) => s.snapGuides)
  if (guides.length === 0) return null

  return (
    <>
      {guides.map((guide, i) => (
        <div
          key={`${guide.axis}-${guide.position}-${i}`}
          className="absolute pointer-events-none"
          style={
            guide.axis === 'x'
              ? {
                  left: guide.position,
                  top: -GUIDE_EXTENT,
                  width: 1,
                  height: GUIDE_EXTENT * 2,
                  background: 'rgba(30,150,235,0.25)',
                }
              : {
                  left: -GUIDE_EXTENT,
                  top: guide.position,
                  width: GUIDE_EXTENT * 2,
                  height: 1,
                  background: 'rgba(30,150,235,0.25)',
                }
          }
        />
      ))}
    </>
  )
}
