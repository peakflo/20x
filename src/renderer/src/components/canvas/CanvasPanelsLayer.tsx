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
  /**
   * False while another view (dashboard, tasks…) is shown: the canvas stays
   * mounted under `visibility: hidden`, so plan and mount nothing until it is
   * shown again.
   */
  active?: boolean
}

const EMPTY_PLAN: ContentPlan = { modes: {}, mounted: [], pending: false, detailed: false }
/** The viewport counts as moving until this long after its last change. */
const MOTION_SETTLE_MS = 120
/** While moving, only mount after a frame that was on time (60 Hz, with slack). */
const SMOOTH_FRAME_MS = 20
const KEEP_ALIVE = keepAliveForDevice()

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
  active = true,
}: CanvasPanelsLayerProps) {
  const planRef = useRef<ContentPlan>(EMPTY_PLAN)

  const heavyPanels = useMemo(() => panels.filter(isHeavyPanel), [panels])
  const heavyIds = useMemo(() => heavyPanels.map((p) => p.id), [heavyPanels])
  const selectedHeavyId = selectedPanelId && heavyPanels.some((p) => p.id === selectedPanelId && p.type === 'task')
    ? selectedPanelId
    : null

  const inputsRef = useRef({ heavyPanels, heavyIds, selectedHeavyId, containerWidth, containerHeight })
  inputsRef.current = { heavyPanels, heavyIds, selectedHeavyId, containerWidth, containerHeight }

  const planFor = useCallback((vp: Viewport, mountsPerStep?: number): ContentPlan => {
    const { heavyPanels: hp, heavyIds: ids, selectedHeavyId: pinned, containerWidth: cw, containerHeight: ch } = inputsRef.current
    return planContentModes(planRef.current.mounted, {
      visibility: classifyPanels(hp, vp, cw, ch),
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
  const activeRef = useRef(active)
  activeRef.current = active
  function schedule() {
    if (frameRef.current != null || !activeRef.current) return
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
  useLayoutEffect(() => {
    if (!active) {
      // Hidden: stop following the viewport. Views already mounted stay as
      // they are (hidden with the canvas) for an instant return.
      if (frameRef.current != null) cancelAnimationFrame(frameRef.current)
      frameRef.current = null
      return
    }
    const next = planFor(viewport)
    planRef.current = next
    canvasContentStore.apply(next.modes, true)
    if (next.pending) schedule()
  }, [active, viewport, heavyPanels, selectedHeavyId, containerWidth, containerHeight, planFor])

  // Follow the live viewport, at most once per frame.
  useEffect(() => {
    const unsubscribe = subscribeLiveViewport(() => {
      motionRef.current.lastMoveAt = performance.now()
      schedule()
    })
    return () => {
      unsubscribe()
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
