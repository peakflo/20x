import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef } from 'react'
import type { CanvasPanelData, Viewport } from '@/stores/canvas-store'
import { getLiveViewport, subscribeLiveViewport } from '@/stores/canvas-live-viewport'
import { CanvasPanel } from './CanvasPanel'
import {
  classifyPanels,
  isHeavyPanel,
  keepAliveForDevice,
  planContentModes,
  prewarmCandidates,
  type ContentPlan,
} from './canvas-content-plan'
import { canvasContentStore } from './canvas-content-store'
import { useTaskStore } from '@/stores/task-store'
import { TaskStatus } from '@/types'
import { getCanvasSnapshotsEnabled, loadCanvasSnapshotsSetting, subscribeCanvasSnapshotsEnabled } from './canvas-snapshot-settings'
import { getSnapshotState, hasFreshSnapshot, subscribeAnySnapshot } from './canvas-snapshot-store'
import { nearCentrePanels, snapshotVisibility, SNAPSHOT_KEEP_ALIVE, type SnapshotPanelInfo } from './canvas-snapshot-policy'

interface CanvasPanelsLayerProps {
  panels: CanvasPanelData[]
  /** Committed (store) viewport: changes at the end of a gesture and on jumps. */
  viewport: Viewport
  /** Panels near the committed viewport (browser/terminal panels pause outside it). */
  visiblePanelIds: Set<string>
  selectedPanelId: string | null
  containerWidth: number
  containerHeight: number
  commitViewport: () => void
}

const EMPTY_PLAN: ContentPlan = { modes: {}, mounted: [], pending: false, detailed: false }
/** The viewport counts as moving until this long after its last change. */
const MOTION_SETTLE_MS = 120
/** While moving, only mount after a frame that was on time (60 Hz, with slack). */
const SMOOTH_FRAME_MS = 20
const KEEP_ALIVE = keepAliveForDevice()
/** Snapshots: near-centre panels go live at the first idle period after open, at the latest after this. */
const BOOT_IDLE_TIMEOUT_MS = 400

/**
 * Renders the canvas panels and decides, from the LIVE viewport, which task /
 * transcript panels get their full view (see canvas-content-plan):
 * - it follows the viewport during a pan/zoom gesture (the store viewport is
 *   only committed when the gesture ends), so content appears while moving;
 * - it mounts ahead of the viewport (overscan, and ahead of zooming in past
 *   the level-of-detail threshold), nearest first, a few views per step;
 * - it keeps recently seen views mounted (hidden) for an instant return.
 *
 * The plan lives in `canvasContentStore`, not in React state: showing or
 * hiding a mounted view is a DOM attribute write, and only the panels whose
 * view mounts or unmounts re-render — as a transition while moving, at most
 * one batch in flight, so React renders new views in slices between frames.
 */
export const CanvasPanelsLayer = memo(function CanvasPanelsLayer({
  panels,
  viewport,
  visiblePanelIds,
  selectedPanelId,
  containerWidth,
  containerHeight,
  commitViewport,
}: CanvasPanelsLayerProps) {
  const planRef = useRef<ContentPlan>(EMPTY_PLAN)
  /** Snapshots: until the first idle period after mount (see planFor). */
  const bootingRef = useRef(true)

  const heavyPanels = useMemo(() => panels.filter(isHeavyPanel), [panels])
  const heavyIds = useMemo(() => heavyPanels.map((p) => p.id), [heavyPanels])
  const selectedHeavyId = selectedPanelId && heavyPanels.some((p) => p.id === selectedPanelId && p.type === 'task')
    ? selectedPanelId
    : null

  const inputsRef = useRef({ heavyPanels, heavyIds, selectedHeavyId, containerWidth, containerHeight })
  inputsRef.current = { heavyPanels, heavyIds, selectedHeavyId, containerWidth, containerHeight }

  const planFor = useCallback((vp: Viewport, mountsPerStep?: number, committed = false): ContentPlan => {
    const { heavyPanels: hp, heavyIds: ids, selectedHeavyId: pinned, containerWidth: cw, containerHeight: ch } = inputsRef.current
    const visibility = classifyPanels(hp, vp, cw, ch)
    if (getCanvasSnapshotsEnabled()) {
      // Snapshots (Labs): images stand in for most panels; see canvas-snapshot-policy.
      const moving = !committed && isMoving()
      const tasks = useTaskStore.getState().tasks
      const refs = new Map(hp.map((p) => [p.id, p]))
      const info = (id: string): SnapshotPanelInfo | undefined => {
        const panel = refs.get(id)
        if (!panel || panel.type !== 'task' || !panel.refId) return { fresh: false, captureZoom: 0, running: false }
        const state = getSnapshotState(panel.refId)
        if (!state || state.version == null) return undefined
        const fresh = hasFreshSnapshot(panel.refId)
          && Math.abs((state.snapshot?.panelWidth ?? 0) - panel.width) <= 1
          && Math.abs((state.snapshot?.panelHeight ?? 0) - panel.height) <= 1
        const running = tasks.find((t) => t.id === panel.refId)?.status === TaskStatus.AgentWorking
        return { fresh, captureZoom: state.snapshot?.captureZoom ?? 0, running }
      }
      return planContentModes(planRef.current.mounted, {
        // On first open, images stand in everywhere; near-centre panels go live once the browser is idle.
        visibility: snapshotVisibility({ visibility, nearCentre: bootingRef.current ? [] : nearCentrePanels(hp, vp, cw, ch), info, zoom: vp.zoom, moving }),
        zoom: vp.zoom,
        pinnedId: pinned,
        panelIds: ids,
        keepAlive: SNAPSHOT_KEEP_ALIVE,
        mountsPerStep: moving ? 0 : mountsPerStep,
        wasDetailed: planRef.current.detailed,
        prewarm: [],
      })
    }
    return planContentModes(planRef.current.mounted, {
      visibility,
      zoom: vp.zoom,
      pinnedId: pinned,
      panelIds: ids,
      keepAlive: KEEP_ALIVE,
      mountsPerStep,
      wasDetailed: planRef.current.detailed,
      prewarm: prewarmCandidates(hp, vp, cw, ch),
    })
  }, [])

  // Motion tracking: while the viewport moves, mount at most one full view per
  // frame, none when the previous frame was already late, and none while the
  // previous mount is still rendering — the preview covers the panel meanwhile.
  const motionRef = useRef({ lastMoveAt: -Infinity, lastFrameAt: -Infinity, frameDt: 0 })
  const frameRef = useRef<number | null>(null)
  function isMoving(): boolean {
    return performance.now() - motionRef.current.lastMoveAt < MOTION_SETTLE_MS
  }

  const step = useCallback(() => {
    const m = motionRef.current
    const moving = performance.now() - m.lastMoveAt < MOTION_SETTLE_MS
    const busy = canvasContentStore.uncommittedMounts() > 0
    const mountsPerStep = busy ? 0 : moving ? (m.frameDt > 0 && m.frameDt <= SMOOTH_FRAME_MS ? 1 : 0) : undefined
    const next = planFor(getLiveViewport(), mountsPerStep)
    planRef.current = next
    canvasContentStore.apply(next.modes)
    if (next.pending) schedule()
  }, [planFor])

  const stepRef = useRef(step)
  stepRef.current = step
  function schedule() {
    if (frameRef.current != null) return
    frameRef.current = requestAnimationFrame((ts) => {
      frameRef.current = null
      const m = motionRef.current
      m.frameDt = ts - m.lastFrameAt
      m.lastFrameAt = ts
      stepRef.current()
    })
  }

  // A committed viewport (a jump: focus a panel, fit, minimap click…, or the
  // end of a gesture), the first container measurement, panel or selection
  // changes: plan now and mount synchronously, before paint. (The live
  // viewport is republished after this commit, so use the committed one.)
  const committedRef = useRef(viewport)
  useLayoutEffect(() => {
    committedRef.current = viewport
    const next = planFor(viewport, undefined, true)
    planRef.current = next
    canvasContentStore.apply(next.modes, true)
    if (next.pending) schedule()
  }, [viewport, heavyPanels, selectedHeavyId, containerWidth, containerHeight, planFor])

  // Follow the live viewport, at most once per frame.
  useEffect(() => {
    let settleTimer: ReturnType<typeof setTimeout> | null = null
    const unsubscribe = subscribeLiveViewport((vp) => {
      // The canvas republishes the committed viewport after a commit: not a move.
      const c = committedRef.current
      if (vp.x === c.x && vp.y === c.y && vp.zoom === c.zoom) return
      motionRef.current.lastMoveAt = performance.now()
      schedule()
      // Re-plan once the canvas rests (snapshots mount live views only at rest).
      if (settleTimer) clearTimeout(settleTimer)
      if (typeof requestIdleCallback === 'function' && typeof idle === 'number') cancelIdleCallback(idle)
      else clearTimeout(idle as ReturnType<typeof setTimeout>)
      settleTimer = setTimeout(schedule, MOTION_SETTLE_MS + 16)
    })
    // Snapshots (Labs): re-plan when a snapshot, the setting or a task changes.
    const offSnapshots = subscribeAnySnapshot(() => { if (getCanvasSnapshotsEnabled()) schedule() })
    const offSetting = subscribeCanvasSnapshotsEnabled(schedule)
    const offTasks = typeof useTaskStore.subscribe === 'function'
      ? useTaskStore.subscribe((state, previous) => {
        if (state.tasks !== previous.tasks && getCanvasSnapshotsEnabled()) schedule()
      })
      : () => {}
    loadCanvasSnapshotsSetting()
    const endBoot = () => {
      bootingRef.current = false
      schedule()
    }
    const idle = typeof requestIdleCallback === 'function'
      ? requestIdleCallback(endBoot, { timeout: BOOT_IDLE_TIMEOUT_MS })
      : setTimeout(endBoot, 0)
    return () => {
      unsubscribe()
      offSnapshots()
      offSetting()
      offTasks()
      if (settleTimer) clearTimeout(settleTimer)
      if (frameRef.current != null) cancelAnimationFrame(frameRef.current)
      frameRef.current = null
    }
  }, [])

  // A new canvas starts from an empty plan.
  useLayoutEffect(() => () => {
    canvasContentStore.reset()
    planRef.current = EMPTY_PLAN
  }, [])

  return (
    <>
      {panels.map((panel) => (
        <CanvasPanel
          key={panel.id}
          panel={panel}
          commitPendingViewport={commitViewport}
          frozen={!visiblePanelIds.has(panel.id) && !(panel.type === 'task' && panel.id === selectedPanelId)}
          contentManaged={isHeavyPanel(panel)}
        />
      ))}
    </>
  )
})
