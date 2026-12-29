import { useCallback, useRef, useState, useEffect, useLayoutEffect, memo, useMemo, lazy, Suspense, startTransition, useSyncExternalStore, type CSSProperties } from 'react'
import {
  useCanvasStore,
  calculateSnap,
  detectProximityEdge,
  edgeTypeForPanelTypes,
  DEFAULT_PANEL_WIDTH,
  DEFAULT_PANEL_HEIGHT,
  type CanvasPanelData,
} from '@/stores/canvas-store'
import { getLiveViewport } from '@/stores/canvas-live-viewport'
import { X, Focus, Maximize2, Minimize2, PanelLeft, PanelRight, Columns2, Globe } from 'lucide-react'
import type { TaskWorkspaceLayout } from '@/components/tasks/TaskWorkspace'
import { useTaskStore } from '@/stores/task-store'
import { TaskStatus } from '@/types'
import { isReviewUnseen } from '@shared/review-seen'
import { UNSEEN_REVIEW_HALO_CLASS } from '@/components/tasks/TaskListItem'
import { TaskPanelContent } from './TaskPanelContent'
import { TranscriptPanelContent } from './TranscriptPanelContent'
import { AppPanelContent } from './AppPanelContent'
import { WebPagePanelContent } from './WebPagePanelContent'
import { BrowserPanelContent } from './BrowserPanelContent'
import { ArtifactPanelContent } from './ArtifactPanelContent'
import { TaskPanelPreview } from './TaskPanelPreview'
import type { ContentMode } from './canvas-content-plan'
import { canvasContentStore, writeContentState } from './canvas-content-store'
import { TaskPanelSnapshot } from './TaskPanelSnapshot'
import { usePanelSnapshotCapture } from './canvas-snapshot-capture'
import { getCanvasSnapshotsEnabled, subscribeCanvasSnapshotsEnabled } from './canvas-snapshot-settings'
import {
  getCanvasTaskStatusStyle,
  shouldPulseCanvasTaskStatusTransition,
  CANVAS_UNSEEN_REVIEW_TITLE_BG,
  CANVAS_SEEN_REVIEW_TITLE_TEXT,
} from './canvas-status-style'

/**
 * Off-viewport ("frozen") resource panel content.
 *
 * CSS containment stops a hidden panel's internal churn (streaming transcripts,
 * terminal output) from invalidating canvas-level layout and paint, which keeps
 * gesture rasterisation cheap no matter how many background panels are open.
 *
 * Deliberately only applied while frozen: containment makes the element a
 * containing block for fixed-position descendants, and visible task panels
 * render full-screen dialogs (TaskWorkspace) that must escape the panel.
 */
const FROZEN_CONTENT_STYLE: CSSProperties = { visibility: 'hidden', contain: 'layout paint' }

/**
 * A task/transcript view kept mounted but not shown ("warm"). Unlike
 * `visibility: hidden`, `content-visibility: hidden` skips style and layout of
 * the whole subtree, so hiding/showing a large transcript costs almost
 * nothing, and DOM, React state and scroll position are kept.
 */

interface CanvasPanelProps {
  panel: CanvasPanelData
  commitPendingViewport?: () => void
  /** When true, the panel is off-viewport — heavy content (iframes, terminals) is hidden */
  frozen?: boolean
  /**
   * Task/transcript panels on the canvas: whether the full view is mounted
   * and shown (see canvas-content-plan). Without it they follow `frozen`.
   */
  contentMode?: ContentMode
  /**
   * Content modes come from `canvasContentStore` (set by CanvasPanelsLayer):
   * shown/hidden is a DOM attribute and only mounting re-renders the panel.
   */
  contentManaged?: boolean
}

/**
 * A positioned, draggable, resizable floating panel on the infinite canvas.
 * Handles: drag to reposition, click-to-front z-index, close, resize, focus.
 *
 * Memoized so that only the panel whose data changed re-renders — prevents
 * iframes/terminals from being remounted when a *different* panel moves.
 */
export const CanvasPanel = memo(function CanvasPanel({ panel, commitPendingViewport, frozen = false, contentMode, contentManaged = false }: CanvasPanelProps) {
  const bringToFront = useCanvasStore((s) => s.bringToFront)
  const updatePanel = useCanvasStore((s) => s.updatePanel)
  const removePanel = useCanvasStore((s) => s.removePanel)
  const focusPanel = useCanvasStore((s) => s.focusPanel)
  const setDraggingPanelId = useCanvasStore((s) => s.setDraggingPanelId)
  const setSnapGuides = useCanvasStore((s) => s.setSnapGuides)
  const setLiveDrag = useCanvasStore((s) => s.setLiveDrag)
  // Read connectingFromId imperatively to avoid re-rendering ALL panels when it changes.
  // Only the connect button click handlers need it — not the render path.
  const setConnectingFromId = useCanvasStore((s) => s.setConnectingFromId)
  const addEdge = useCanvasStore((s) => s.addEdge)
  // Selection: the selected panel renders a thicker border and, when it is a
  // task panel, receives the global task-view keyboard shortcuts. Subscribed
  // as a boolean so only the two affected panels re-render on a change.
  const isSelected = useCanvasStore((s) => s.selectedPanelId === panel.id)
  const setSelectedPanelId = useCanvasStore((s) => s.setSelectedPanelId)

  const panelRef = useRef<HTMLDivElement>(null)
  const [isDragging, setIsDragging] = useState(false)
  const [isResizing, setIsResizing] = useState(false)
  const [isCollapsed, setIsCollapsed] = useState(false)
  const [taskLayout, setTaskLayout] = useState<TaskWorkspaceLayout>('both')
  const [statusPulse, setStatusPulse] = useState<{ status: TaskStatus; key: number } | null>(null)
  const dragStart = useRef({ x: 0, y: 0, panelX: 0, panelY: 0 })
  const resizeStart = useRef({ x: 0, y: 0, w: 0, h: 0 })
  // Latest imperative geometry, committed to the store on mouseup. Held in
  // Refs keep in-progress geometry across unrelated renders.
  const dragCommit = useRef({ x: 0, y: 0 })
  const resizeCommit = useRef({ w: 0, h: 0 })
  const previousTaskStatusRef = useRef<TaskStatus | undefined>(undefined)

  // ── Drag handling ─────────────────────────────────────────
  const handleDragStart = useCallback(
    (e: React.MouseEvent) => {
      if (e.button !== 0) return
      e.preventDefault()
      e.stopPropagation()
      bringToFront(panel.id)
      setSelectedPanelId(panel.id)
      setIsDragging(true)
      setDraggingPanelId(panel.id)
      dragStart.current = {
        x: e.clientX,
        y: e.clientY,
        panelX: panel.x,
        panelY: panel.y,
      }
      dragCommit.current = { x: panel.x, y: panel.y }
    },
    [bringToFront, panel.id, panel.x, panel.y, setDraggingPanelId, setSelectedPanelId]
  )

  useEffect(() => {
    if (!isDragging) return

    // Imperative drag: the panel is moved with a CSS transform inside a single
    // rAF and the position is committed to the store ONCE, on mouseup. Writing
    // x/y per frame (even rAF-coalesced) re-committed the entire canvas subtree
    // — every panel wrapper, the connections layer and the minimap — 60–120
    // times a second. Now a drag frame costs one style write.
    const el = panelRef.current
    const baseX = dragStart.current.panelX
    const baseY = dragStart.current.panelY

    if (el) el.style.willChange = 'transform'

    let rafId: number | null = null
    let lastEvent: MouseEvent | null = null
    let hadGuides = false

    const processMove = () => {
      rafId = null
      const e = lastEvent
      if (!e) return
      // Read the zoom from the live viewport — during a simultaneous pinch-zoom
      // the store value lags until the gesture commits.
      const liveZoom = getLiveViewport().zoom || 1
      const dx = (e.clientX - dragStart.current.x) / liveZoom
      const dy = (e.clientY - dragStart.current.y) / liveZoom
      const newX = dragStart.current.panelX + dx
      const newY = dragStart.current.panelY + dy

      // Read panels imperatively — avoids reactive subscription that re-renders all panels
      const { panels: allPanels, edges } = useCanvasStore.getState()
      const otherPanels = allPanels.filter((p) => p.id !== panel.id)
      const { x: snappedX, y: snappedY, guides } = calculateSnap(
        { x: newX, y: newY, width: panel.width, height: panel.height },
        otherPanels
      )

      dragCommit.current = { x: snappedX, y: snappedY }
      // Move the panel on the compositor. `left`/`top` stay at the store
      // position for the whole drag, so this delta is always well-defined.
      if (el) el.style.transform = `translate(${snappedX - baseX}px, ${snappedY - baseY}px)`
      // Publish the live position for the (few) consumers that must follow the
      // panel mid-drag — currently just the connection curves.
      setLiveDrag({ id: panel.id, x: snappedX, y: snappedY })

      // Both setters bail out when nothing actually changed, so a drag that
      // stays snapped (or never snaps) performs no store write at all.
      if (guides.length > 0 || hadGuides) setSnapGuides(guides)
      hadGuides = guides.length > 0

      // Auto-connect proximity detection (browser ↔ task)
      const draggedWithPos = { ...panel, x: snappedX, y: snappedY }
      const prox = detectProximityEdge(draggedWithPos, otherPanels, edges)
      useCanvasStore.getState().setProximityEdge(prox)
    }

    const handleMove = (e: MouseEvent) => {
      lastEvent = e
      if (rafId == null) rafId = requestAnimationFrame(processMove)
    }

    const handleUp = () => {
      // Flush any pending move so the final position is committed.
      if (rafId != null) {
        cancelAnimationFrame(rafId)
        processMove()
      }

      // Hand the final position back to React in a single paint: drop the
      // transform and write left/top imperatively *now*, then commit the same
      // values to the store (whose re-render writes identical left/top).
      const { x: finalX, y: finalY } = dragCommit.current
      if (el) {
        el.style.transform = ''
        el.style.willChange = ''
        el.style.left = `${finalX}px`
        el.style.top = `${finalY}px`
      }
      // A click on the title bar that never moved must not re-commit the
      // canvas — only write when the panel actually went somewhere.
      if (finalX !== baseX || finalY !== baseY) {
        updatePanel(panel.id, { x: finalX, y: finalY })
      }
      setLiveDrag(null)

      // If there's a proximity edge, auto-connect on drop
      const prox = useCanvasStore.getState().proximityEdge
      if (prox) {
        const { edges } = useCanvasStore.getState()
        const alreadyExists = edges.some(
          (e) =>
            (e.fromPanelId === prox.fromId && e.toPanelId === prox.toId) ||
            (e.fromPanelId === prox.toId && e.toPanelId === prox.fromId)
        )
        if (!alreadyExists) {
          // Determine edge type from the panel types
          const allPanels = useCanvasStore.getState().panels
          const fromP = allPanels.find((p) => p.id === prox.fromId)
          const toP = allPanels.find((p) => p.id === prox.toId)
          addEdge(prox.fromId, prox.toId, edgeTypeForPanelTypes(fromP?.type, toP?.type))
        }
        useCanvasStore.getState().setProximityEdge(null)
      }

      setIsDragging(false)
      setDraggingPanelId(null)
      setSnapGuides([])
    }

    window.addEventListener('mousemove', handleMove)
    window.addEventListener('mouseup', handleUp)
    return () => {
      if (rafId != null) cancelAnimationFrame(rafId)
      if (el) el.style.willChange = ''
      window.removeEventListener('mousemove', handleMove)
      window.removeEventListener('mouseup', handleUp)
    }
  }, [isDragging, panel.id, panel.width, panel.height, updatePanel, setDraggingPanelId, setSnapGuides, setLiveDrag])

  // ── Resize handling ───────────────────────────────────────
  const handleResizeStart = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault()
      e.stopPropagation()
      bringToFront(panel.id)
      setIsResizing(true)
      resizeStart.current = {
        x: e.clientX,
        y: e.clientY,
        w: panel.width,
        h: panel.height,
      }
      resizeCommit.current = { w: panel.width, h: panel.height }
    },
    [bringToFront, panel.id, panel.width, panel.height]
  )

  useEffect(() => {
    if (!isResizing) return

    // Imperative like drag: size the element directly inside a rAF and commit
    // the final size to the store once, on mouseup. The panel's own content
    // still reflows (plain CSS layout) — but React never re-renders the canvas.
    const el = panelRef.current

    let rafId: number | null = null
    let lastEvent: MouseEvent | null = null

    const processMove = () => {
      rafId = null
      const e = lastEvent
      if (!e) return
      const liveZoom = getLiveViewport().zoom || 1
      const dx = (e.clientX - resizeStart.current.x) / liveZoom
      const dy = (e.clientY - resizeStart.current.y) / liveZoom
      const minW = panel.minWidth ?? 200
      const minH = panel.minHeight ?? 150
      const nextW = Math.max(minW, resizeStart.current.w + dx)
      const nextH = Math.max(minH, resizeStart.current.h + dy)
      resizeCommit.current = { w: nextW, h: nextH }
      if (el) {
        el.style.width = `${nextW}px`
        el.style.height = `${nextH}px`
      }
    }

    const handleMove = (e: MouseEvent) => {
      lastEvent = e
      if (rafId == null) rafId = requestAnimationFrame(processMove)
    }

    const handleUp = () => {
      if (rafId != null) {
        cancelAnimationFrame(rafId)
        processMove()
      }
      const { w: finalW, h: finalH } = resizeCommit.current
      if (finalW !== resizeStart.current.w || finalH !== resizeStart.current.h) {
        updatePanel(panel.id, { width: finalW, height: finalH })
      }
      setIsResizing(false)
    }

    window.addEventListener('mousemove', handleMove)
    window.addEventListener('mouseup', handleUp)
    return () => {
      if (rafId != null) cancelAnimationFrame(rafId)
      window.removeEventListener('mousemove', handleMove)
      window.removeEventListener('mouseup', handleUp)
    }
  }, [isResizing, panel.id, panel.minWidth, panel.minHeight, updatePanel])

  // ── Connect (edge drawing) ─────────────────────────────────
  // Local state tracks whether THIS panel initiated connecting — avoids global subscription
  const [isConnectingLocal, setIsConnectingLocal] = useState(false)

  // Sync local state when store clears connectingFromId (Escape, background click, or edge completed)
  useEffect(() => {
    if (!isConnectingLocal) return
    const unsub = useCanvasStore.subscribe(
      (s) => s.connectingFromId,
      (connectingFromId) => {
        if (connectingFromId !== panel.id) {
          setIsConnectingLocal(false)
        }
      }
    )
    return unsub
  }, [isConnectingLocal, panel.id])

  // ── Click handling ────────────────────────────────────────
  const handleMouseDown = useCallback(
    () => {
      // Read connecting state imperatively — no subscription cost
      const connectingFrom = useCanvasStore.getState().connectingFromId
      if (connectingFrom && connectingFrom !== panel.id) {
        // Complete the edge
        const fromPanel = useCanvasStore.getState().panels.find((p) => p.id === connectingFrom)
        addEdge(connectingFrom, panel.id, edgeTypeForPanelTypes(panel.type, fromPanel?.type))
        setConnectingFromId(null)
        return
      }
      bringToFront(panel.id)
      // Clicking a panel selects it (thicker border, task shortcuts target).
      setSelectedPanelId(panel.id)
    },
    [bringToFront, panel.id, panel.type, addEdge, setConnectingFromId, setSelectedPanelId]
  )

  // ── Focus (zoom-to-fit this panel) ────────────────────────
  const handleFocus = useCallback(
    (e: React.MouseEvent) => {
      e.stopPropagation()
      const canvas = panelRef.current?.closest('[data-canvas-root]') as HTMLElement | null
      if (canvas) {
        commitPendingViewport?.()
        const rect = canvas.getBoundingClientRect()
        focusPanel(panel.id, rect.width, rect.height)
      }
    },
    [focusPanel, panel.id, commitPendingViewport]
  )

  // ── Close ─────────────────────────────────────────────────
  const handleClose = useCallback(
    (e: React.MouseEvent) => {
      e.stopPropagation()
      removePanel(panel.id)
    },
    [removePanel, panel.id]
  )

  // ── Toggle collapse ───────────────────────────────────────
  const handleToggleCollapse = useCallback(
    (e: React.MouseEvent) => {
      e.stopPropagation()
      setIsCollapsed((prev) => !prev)
    },
    []
  )

  // ── Side handle auto-hide after 20s of panel inactivity ──────
  const [sideHandleVisible, setSideHandleVisible] = useState(false)
  const hideTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const handlePanelMouseEnter = useCallback(() => {
    if (hideTimerRef.current) clearTimeout(hideTimerRef.current)
    setSideHandleVisible(true)
    hideTimerRef.current = setTimeout(() => setSideHandleVisible(false), 20_000)
  }, [])

  const handlePanelMouseLeave = useCallback(() => {
    if (hideTimerRef.current) clearTimeout(hideTimerRef.current)
    setSideHandleVisible(false)
  }, [])

  // Clean up timer on unmount
  useEffect(() => {
    return () => { if (hideTimerRef.current) clearTimeout(hideTimerRef.current) }
  }, [])

  // ── Proximity glow — this panel is a target of auto-connect proximity ──
  const [isProximityTarget, setIsProximityTarget] = useState(false)
  useEffect(() => {
    const unsub = useCanvasStore.subscribe(
      (s) => s.proximityEdge,
      (proximityEdge) => {
        const isTarget = proximityEdge
          ? (proximityEdge.fromId === panel.id || proximityEdge.toId === panel.id) &&
            useCanvasStore.getState().draggingPanelId !== panel.id
          : false
        setIsProximityTarget(isTarget)
      }
    )
    return unsub
  }, [panel.id])

  // ── Task status for dynamic color coding ─────────────────
  const taskStatus = useTaskStore(useCallback((s) =>
    panel.type === 'task' ? s.tasks.find(t => t.id === panel.refId)?.status : undefined,
    [panel.type, panel.refId])
  )
  // Same "unseen in review" rule as the task list (@shared/review-seen), so the
  // title indicator clears the moment the task is marked seen anywhere.
  const taskReviewUnseen = useTaskStore(useCallback((s) => {
    if (panel.type !== 'task') return false
    const task = s.tasks.find(t => t.id === panel.refId)
    return task ? isReviewUnseen(task) : false
  }, [panel.type, panel.refId]))
  const taskReviewSeen = panel.type === 'task' && taskStatus === TaskStatus.ReadyForReview && !taskReviewUnseen

  // ── Content mode from the canvas content store (CanvasPanelsLayer) ──
  // Only mount/unmount re-renders this panel (as a transition while the
  // viewport moves, so React renders the new view in slices); shown/hidden
  // is written straight to the content container's attribute.
  const managed = contentManaged && (panel.type === 'task' || panel.type === 'transcript')
  const [storeMounted, setStoreMounted] = useState(() => canvasContentStore.isMounted(panel.id))
  useLayoutEffect(() => {
    if (!managed) return
    setStoreMounted(canvasContentStore.isMounted(panel.id))
    return canvasContentStore.subscribeMount(panel.id, (mounted, urgent) => {
      if (urgent) setStoreMounted(mounted)
      else startTransition(() => setStoreMounted(mounted))
    })
  }, [managed, panel.id])
  useLayoutEffect(() => {
    if (managed && storeMounted) canvasContentStore.markCommitted(panel.id)
  }, [managed, storeMounted, panel.id])
  const contentElRef = useRef<HTMLDivElement | null>(null)
  useLayoutEffect(() => {
    if (!managed) return
    return canvasContentStore.subscribeMode(panel.id, (m) => writeContentState(contentElRef.current, m))
  }, [managed, panel.id])
  // Snapshots (Labs, experimental): show a cached image instead of the live
  // view while it is not shown, and capture the live view once it settles.
  const snapshotsEnabled = useSyncExternalStore(subscribeCanvasSnapshotsEnabled, getCanvasSnapshotsEnabled)
  const snapshotTaskId = managed && panel.type === 'task' ? panel.refId : undefined
  const snapshotUpdatedAt = useTaskStore(useCallback((s) =>
    snapshotTaskId ? s.tasks.find((t) => t.id === snapshotTaskId)?.updated_at ?? null : null, [snapshotTaskId]))
  usePanelSnapshotCapture({
    enabled: snapshotsEnabled && !!snapshotTaskId,
    panelId: panel.id,
    taskId: snapshotTaskId,
    updatedAt: snapshotUpdatedAt,
    panelWidth: panel.width,
    panelHeight: panel.height,
    contentRef: contentElRef,
  })
  const setContentEl = useCallback((el: HTMLDivElement | null) => {
    contentElRef.current = el
    if (el && managed) writeContentState(el, canvasContentStore.getMode(panel.id) ?? 'cold')
  }, [managed, panel.id])

  useEffect(() => {
    if (panel.type !== 'task') {
      previousTaskStatusRef.current = undefined
      setStatusPulse(null)
      return
    }

    const previous = previousTaskStatusRef.current
    previousTaskStatusRef.current = taskStatus
    if (shouldPulseCanvasTaskStatusTransition(previous, taskStatus) && taskStatus) {
      const key = Date.now()
      setStatusPulse({ status: taskStatus, key })
      const timeout = window.setTimeout(() => {
        setStatusPulse((current) => (current?.key === key ? null : current))
      }, 1800)
      return () => window.clearTimeout(timeout)
    }
    return undefined
  }, [panel.type, taskStatus])

  // ── Create connected browser panel (from side handle click) ──
  const handleCreateBrowser = useCallback(
    (e: React.MouseEvent) => {
      e.stopPropagation()
      e.preventDefault()
      // Place new browser panel to the right of this panel with a gap
      const gap = 40
      const newX = panel.x + panel.width + gap
      const newY = panel.y
      const addPanel = useCanvasStore.getState().addPanel
      const newId = addPanel({
        type: 'browser',
        title: 'Browser',
        x: newX,
        y: newY,
        width: DEFAULT_PANEL_WIDTH,
        height: DEFAULT_PANEL_HEIGHT,
      })
      // Auto-connect with browser edge
      if (newId) {
        addEdge(panel.id, newId, 'browser')
      }
    },
    [panel.id, panel.x, panel.y, panel.width, addEdge]
  )

  // ── Start connecting from side handle (drag) ──
  const handleSideHandleDrag = useCallback(
    (e: React.MouseEvent) => {
      e.stopPropagation()
      e.preventDefault()
      // Enter connection mode — the user drags to an existing browser panel
      setConnectingFromId(panel.id)
      setIsConnectingLocal(true)
    },
    [setConnectingFromId, panel.id]
  )

  // ── Panel type styling ────────────────────────────────────
  const cfg = useMemo(() => {
    const TYPE_CONFIG: Record<string, { label: string; color: string; border: string; outline: string; bg: string }> = {
      task: { label: 'Task', color: 'bg-blue-500/20 text-blue-400', border: 'border-blue-500/40', outline: 'outline-blue-500/40', bg: 'bg-[var(--canvas-panel)]' },
      transcript: { label: 'Transcript', color: 'bg-cyan-500/20 text-cyan-300', border: 'border-cyan-500/40', outline: 'outline-cyan-500/40', bg: 'bg-[var(--canvas-panel)]' },
      app: { label: 'App', color: 'bg-teal-500/20 text-teal-300', border: 'border-teal-500/40', outline: 'outline-teal-500/40', bg: 'bg-[var(--canvas-panel)]' },
      webpage: { label: 'Web', color: 'bg-cyan-500/20 text-cyan-400', border: 'border-cyan-500/40', outline: 'outline-cyan-500/40', bg: 'bg-[var(--canvas-panel)]' },
      terminal: { label: 'Terminal', color: 'bg-violet-500/20 text-violet-300', border: 'border-violet-500/45', outline: 'outline-violet-500/45', bg: 'bg-[var(--canvas-panel)]' },
      browser: { label: 'Browser', color: 'bg-orange-500/20 text-orange-300', border: 'border-orange-500/40', outline: 'outline-orange-500/40', bg: 'bg-[var(--canvas-panel)]' },
      artifact: { label: 'Artifact', color: 'bg-fuchsia-500/20 text-fuchsia-300', border: 'border-fuchsia-500/40', outline: 'outline-fuchsia-500/40', bg: 'bg-[var(--canvas-panel)]' },
    }

    if (panel.type === 'task') {
      return getCanvasTaskStatusStyle(taskStatus) ?? TYPE_CONFIG.task
    }

    return TYPE_CONFIG[panel.type] ?? { label: 'Panel', color: 'bg-muted/30 text-muted-foreground', border: 'border-border/50', outline: 'outline-border/50', bg: 'bg-[var(--canvas-panel)]' }
  }, [panel.type, taskStatus])

  const pulseStyle = statusPulse
    ? getCanvasTaskStatusStyle(statusPulse.status)
    : null
  const panelStyle: CSSProperties = {
    left: panel.x,
    top: panel.y,
    width: panel.width,
    height: isCollapsed ? 'auto' : panel.height,
    zIndex: panel.zIndex,
    minWidth: panel.minWidth ?? 200,
    minHeight: isCollapsed ? undefined : (panel.minHeight ?? 150),
    '--canvas-status-rgb': pulseStyle?.rgb ?? '59,130,246',
  } as CSSProperties
  // Task/transcript trees are cheap to reconstruct from the durable projection
  // and can contain thousands of DOM nodes each. Unmount them when off-screen,
  // mirroring a routed chat UI where only the active conversation is mounted.
  // Browser and terminal panels stay mounted because unmounting would destroy
  // their live webContents/PTY sessions.
  const isHeavy = panel.type === 'task' || panel.type === 'transcript'
  const mode: ContentMode | undefined = !isHeavy
    ? undefined
    : managed
      ? (storeMounted ? canvasContentStore.getMode(panel.id) ?? 'warm' : 'cold')
      : (contentMode ?? (frozen ? 'cold' : 'live'))
  const suspendHeavyContent = mode === 'cold'
  // Hidden content keeps its DOM (and scroll position) but costs no paint.
  const hideContent = !mode && frozen
  const memoContent = (
    <MemoizedPanelContent
      type={panel.type}
      id={panel.id}
      refId={panel.refId}
      artifactTaskId={panel.artifactTaskId}
      url={panel.url}
      title={panel.title}
      taskLayout={taskLayout}
      browserSessionId={panel.browserSessionId}
      streamPort={panel.streamPort}
      paused={panel.type === 'browser' ? frozen : undefined}
    />
  )
  // Shown or hidden by the content container's state attribute (globals.css):
  // `warm` hides it with content-visibility, `live` hides the preview after it.
  const panelContent = mode ? (
    <div className="h-full" data-canvas-full-view="">
      {memoContent}
    </div>
  ) : memoContent

  return (
    <div
      ref={panelRef}
      data-canvas-panel="true"
      data-canvas-moving={isDragging || isResizing ? 'true' : undefined}
      data-canvas-panel-selected={isSelected ? 'true' : 'false'}
      onMouseDown={handleMouseDown}
      onMouseEnter={handlePanelMouseEnter}
      onMouseLeave={handlePanelMouseLeave}
      className={`absolute rounded-xl border border-transparent bg-[var(--canvas-chrome)] shadow-2xl flex flex-col transition-shadow duration-150 group/panel ${
        // Selection thickens the outer border with an outline — it is drawn
        // outside the border box, so the content inside is never resized or
        // restyled (unlike border-2, which would shrink the content box).
        isSelected ? `outline-2 ${cfg.outline}` : ''
      } ${
        isDragging ? 'shadow-indigo-500/10 ring-1 ring-indigo-500/30' : ''
      } ${isConnectingLocal ? 'ring-2 ring-orange-500/50' : ''} ${
        isProximityTarget ? 'ring-2 ring-orange-500/60 shadow-orange-500/20 shadow-2xl' : ''
      }`}
      style={panelStyle}
    >
      {statusPulse && panel.type === 'task' && (
        <div
          key={statusPulse.key}
          className="pointer-events-none absolute -inset-2 z-0 rounded-[18px] canvas-status-transition-flash"
          aria-hidden="true"
        >
          <span className="canvas-status-transition-wave" />
          <span className="canvas-status-transition-wave canvas-status-transition-wave-delay" />
        </div>
      )}

      {/* Match the outer radius, minus the panel's 1px border, so content follows the status border. */}
      <div className="relative z-[1] flex flex-col flex-1 min-h-0 overflow-hidden rounded-[calc(var(--radius-xl)-1px)]">
      {/* Title bar — drag handle */}
      <div
        className={`flex items-center gap-2 px-3 py-2 border-b border-border/40 flex-shrink-0 cursor-grab active:cursor-grabbing group select-none ${taskReviewUnseen ? CANVAS_UNSEEN_REVIEW_TITLE_BG : cfg.bg}`}
        data-canvas-title-bar="true"
        onMouseDown={handleDragStart}
      >
        <span
          className={`text-[10px] font-medium uppercase px-1.5 py-0.5 rounded ${cfg.color}`}
        >
          {cfg.label}
        </span>
        {taskReviewUnseen && (
          <span
            data-canvas-review-unseen="true"
            title="Unseen in review"
            aria-label="Unseen in review"
            className={`h-2 w-2 rounded-full shrink-0 bg-pink-400 ${UNSEEN_REVIEW_HALO_CLASS}`}
          />
        )}
        <span
          data-review-seen={taskReviewSeen ? 'seen' : taskReviewUnseen ? 'unseen' : undefined}
          className={`text-xs truncate flex-1 ${taskReviewUnseen ? 'font-semibold' : 'font-medium'} ${taskReviewSeen ? CANVAS_SEEN_REVIEW_TITLE_TEXT : 'text-foreground'}`}
        >
          {panel.title}
        </span>

        {/* Task layout toggle — always visible for task panels */}
        {panel.type === 'task' && (
          <div className="flex items-center gap-0.5 mr-1">
            {([
              { key: 'task-only' as const, icon: PanelLeft, label: 'Task details only' },
              { key: 'both' as const, icon: Columns2, label: 'Task + Transcript' },
              { key: 'transcript-only' as const, icon: PanelRight, label: 'Transcript only' },
            ]).map(({ key, icon: Icon, label }) => (
              <button
                key={key}
                onMouseDown={(e) => e.stopPropagation()}
                onClick={() => setTaskLayout(key)}
                className={`h-5 w-5 rounded flex items-center justify-center transition-colors ${
                  taskLayout === key
                    ? 'bg-white/15 text-foreground'
                    : 'text-muted-foreground/40 hover:text-muted-foreground hover:bg-white/10'
                }`}
                title={label}
              >
                <Icon className="h-3 w-3" />
              </button>
            ))}
          </div>
        )}

        {/* Panel actions — visible on hover */}
        <div className={`flex items-center gap-0.5 transition-opacity duration-150 opacity-0 group-hover:opacity-100`}>
          {/* Focus / zoom-to-fit button */}
          <button
            onMouseDown={(e) => e.stopPropagation()}
            onClick={handleFocus}
            className="h-5 w-5 rounded flex items-center justify-center hover:bg-white/10 text-muted-foreground/50 hover:text-muted-foreground transition-colors"
            title="Focus panel (zoom to fit)"
          >
            <Focus className="h-3 w-3" />
          </button>

          {/* Collapse/expand */}
          <button
            onMouseDown={(e) => e.stopPropagation()}
            onClick={handleToggleCollapse}
            className="h-5 w-5 rounded flex items-center justify-center hover:bg-white/10 text-muted-foreground/50 hover:text-muted-foreground transition-colors"
            title={isCollapsed ? 'Expand' : 'Collapse'}
          >
            {isCollapsed ? (
              <Maximize2 className="h-3 w-3" />
            ) : (
              <Minimize2 className="h-3 w-3" />
            )}
          </button>

          {/* Close button */}
          <button
            onMouseDown={(e) => e.stopPropagation()}
            onClick={handleClose}
            className="h-5 w-5 rounded flex items-center justify-center hover:bg-red-500/20 text-muted-foreground/50 hover:text-red-400 transition-colors"
            title="Close panel"
          >
            <X className="h-3 w-3" />
          </button>
        </div>
      </div>

      {/* Content area */}
      {!isCollapsed && (
        <div
          ref={setContentEl}
          data-canvas-content-mounted={suspendHeavyContent ? 'false' : 'true'}
          data-canvas-content-state={managed ? undefined : mode}
          className={`relative flex-1 overflow-hidden min-h-0 ${panel.type === 'task' || panel.type === 'transcript' || panel.type === 'webpage' || panel.type === 'terminal' || panel.type === 'browser' || panel.type === 'artifact' || (panel.type === 'app' && panel.refId) ? '' : 'p-3 overflow-auto'}`}
          style={hideContent ? FROZEN_CONTENT_STYLE : undefined}
        >
          {!suspendHeavyContent && panelContent}
          {panel.type === 'task' && panel.refId && <TaskPanelPreview taskId={panel.refId} />}
          {snapshotsEnabled && snapshotTaskId && (
            <TaskPanelSnapshot taskId={snapshotTaskId} panelId={panel.id} panelWidth={panel.width} panelHeight={panel.height} />
          )}
        </div>
      )}

      </div>{/* end inner wrapper */}

      {/* Resize handle (bottom-right corner) */}
      {!isCollapsed && (
        <div
          onMouseDown={handleResizeStart}
          className="absolute bottom-0 right-0 w-4 h-4 cursor-se-resize group/resize"
        >
          <svg
            className="absolute bottom-1 right-1 text-muted-foreground/20 group-hover/resize:text-muted-foreground/50 transition-colors"
            width="8"
            height="8"
            viewBox="0 0 8 8"
          >
            <path d="M 6 0 L 8 0 L 8 2 Z" fill="currentColor" />
            <path d="M 3 3 L 8 3 L 8 5 L 5 5 L 5 8 L 3 8 Z" fill="currentColor" />
            <path d="M 0 6 L 2 6 L 2 8 L 0 8 Z" fill="currentColor" />
          </svg>
        </div>
      )}

      {/* Paint the status border above the clipped content and resize handle so the rounded corner stays visible. */}
      <div data-canvas-panel-border="true" className={`pointer-events-none absolute -inset-px z-[2] rounded-[inherit] border ${cfg.border}`} aria-hidden="true" />

      {/* Side handle — React Flow style, for task panels: click to create browser, drag to connect */}
      {panel.type === 'task' && !isCollapsed && !isDragging && (
        <div
          className={`absolute transition-opacity duration-200 ${sideHandleVisible ? 'opacity-100' : 'opacity-0 pointer-events-none'}`}
          style={{
            right: -18,
            top: '50%',
            transform: 'translateY(-50%)',
            zIndex: 10,
          }}
        >
          <button
            onMouseDown={(e) => {
              e.stopPropagation()
              const startX = e.clientX
              const startY = e.clientY
              let moved = false

              const onMove = (me: MouseEvent) => {
                if (Math.abs(me.clientX - startX) > 5 || Math.abs(me.clientY - startY) > 5) {
                  moved = true
                  handleSideHandleDrag(e)
                  window.removeEventListener('mousemove', onMove)
                }
              }
              const onUp = () => {
                window.removeEventListener('mousemove', onMove)
                window.removeEventListener('mouseup', onUp)
                if (!moved) {
                  handleCreateBrowser(e)
                }
              }
              window.addEventListener('mousemove', onMove)
              window.addEventListener('mouseup', onUp)
            }}
            className="flex items-center justify-center w-8 h-8 rounded-full bg-orange-500/20 border border-orange-500/40 hover:bg-orange-500/30 hover:border-orange-500/60 hover:scale-110 transition-all duration-150 cursor-pointer shadow-lg shadow-orange-500/10"
            title="Click to add browser · Drag to connect to existing browser"
          >
            <Globe className="h-3.5 w-3.5 text-orange-400" />
          </button>
        </div>
      )}
    </div>
  )
})

// ── Memoized panel content router ──────────────────────────
// Only re-renders when the content-relevant props change (type, refId, url, id).
// Position/size/zIndex changes do NOT cause content to remount.

interface PanelContentProps {
  type: string
  id: string
  refId?: string
  artifactTaskId?: string
  url?: string
  title: string
  taskLayout?: TaskWorkspaceLayout
  browserSessionId?: string
  streamPort?: number
  /** Only passed for browser panels (others ignore it) so frozen toggles do
   *  not re-render unrelated panel content. */
  paused?: boolean
}

// xterm (~340 KB of source) is only needed once a terminal panel exists, so it
// is split out of the startup bundle.
const TerminalPanelContent = lazy(() => import('./TerminalPanelContent').then((m) => ({ default: m.TerminalPanelContent })))

const MemoizedPanelContent = memo(function PanelContent({ type, id, refId, artifactTaskId, url, title, taskLayout, browserSessionId, streamPort, paused }: PanelContentProps) {
  if (type === 'task' && refId) {
    return <TaskPanelContent panelId={id} taskId={refId} panelLayout={taskLayout} />
  }
  if (type === 'transcript' && refId) {
    return <TranscriptPanelContent taskId={refId} />
  }
  if (type === 'app') {
    return <AppPanelContent appId={refId} title={title} />
  }
  if (type === 'webpage') {
    return <WebPagePanelContent panelId={id} url={url} title={title} />
  }
  if (type === 'terminal') {
    return (
      <Suspense fallback={<div className="h-full w-full bg-background" />}>
        <TerminalPanelContent terminalId={id} cwd={url} />
      </Suspense>
    )
  }
  if (type === 'artifact' && refId && artifactTaskId) {
    return <ArtifactPanelContent panelId={id} artifactId={refId} taskId={artifactTaskId} />
  }
  if (type === 'browser') {
    return <BrowserPanelContent panelId={id} url={url} sessionName={browserSessionId} streamPort={streamPort} paused={paused} />
  }
  return (
    <div className="flex items-center justify-center h-full text-muted-foreground/50 text-xs">
      Panel content will appear here
    </div>
  )
})
