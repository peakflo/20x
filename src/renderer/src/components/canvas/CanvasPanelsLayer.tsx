import { memo, startTransition, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { CanvasPanelData, Viewport } from '@/stores/canvas-store'
import { getLiveViewport, subscribeLiveViewport } from '@/stores/canvas-live-viewport'
import { CanvasPanel } from './CanvasPanel'
import { classifyPanels, isHeavyPanel, planContentModes, sameModes, type ContentPlan } from './canvas-content-plan'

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

const EMPTY_PLAN: ContentPlan = { modes: {}, mounted: [], pending: false }
/** The viewport counts as moving until this long after its last change. */
const MOTION_SETTLE_MS = 120
/** While moving, only mount after a frame that was on time (60 Hz, with slack). */
const SMOOTH_FRAME_MS = 20

/**
 * Renders the canvas panels and decides, from the LIVE viewport, which task /
 * transcript panels get their full view (see canvas-content-plan):
 * - it follows the viewport during a pan/zoom gesture (the store viewport is
 *   only committed when the gesture ends), so content appears while moving
 *   instead of after the gesture;
 * - it mounts ahead of the viewport (overscan) and a few panels per step,
 *   nearest first, as a transition, so React renders the new views in slices
 *   between frames instead of one long task;
 * - it keeps recently seen views mounted (hidden) for an instant return.
 * Only panels whose mode changed re-render.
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
  const [plan, setPlan] = useState<ContentPlan>(EMPTY_PLAN)
  const planRef = useRef<ContentPlan>(EMPTY_PLAN)

  const heavyPanels = useMemo(() => panels.filter(isHeavyPanel), [panels])
  const heavyIds = useMemo(() => heavyPanels.map((p) => p.id), [heavyPanels])
  const selectedHeavyId = selectedPanelId && heavyPanels.some((p) => p.id === selectedPanelId && p.type === 'task')
    ? selectedPanelId
    : null

  const inputsRef = useRef({ heavyPanels, heavyIds, selectedHeavyId, containerWidth, containerHeight })
  inputsRef.current = { heavyPanels, heavyIds, selectedHeavyId, containerWidth, containerHeight }

  // Motion tracking: while the viewport moves, mount at most one full view per
  // frame, and none when the previous frame was already late — the preview
  // covers the panel until the main thread has room.
  const motionRef = useRef({ lastMoveAt: -Infinity, lastFrameAt: -Infinity, frameDt: 0 })
  const noteFrame = (ts: number) => {
    const m = motionRef.current
    m.frameDt = ts - m.lastFrameAt
    m.lastFrameAt = ts
  }

  const planFor = useCallback((viewport: Viewport, mountsPerStep?: number): ContentPlan => {
    const { heavyPanels: hp, heavyIds: ids, selectedHeavyId: pinned, containerWidth: cw, containerHeight: ch } = inputsRef.current
    return planContentModes(planRef.current.mounted, {
      visibility: classifyPanels(hp, viewport, cw, ch),
      zoom: viewport.zoom,
      pinnedId: pinned,
      panelIds: ids,
      mountsPerStep,
    })
  }, [])

  const retryRef = useRef<number | null>(null)
  const recompute = useCallback(() => {
    const m = motionRef.current
    const now = performance.now()
    const moving = now - m.lastMoveAt < MOTION_SETTLE_MS
    const mountsPerStep = moving ? (m.frameDt > 0 && m.frameDt <= SMOOTH_FRAME_MS ? 1 : 0) : undefined
    const next = planFor(getLiveViewport(), mountsPerStep)
    const changed = !sameModes(next.modes, planRef.current.modes)
    planRef.current = next
    if (changed) {
      // The effect below steps again once this batch has committed.
      startTransition(() => setPlan(next))
    } else if (next.pending && retryRef.current == null) {
      // Mounting was deferred (busy frame while moving): try next frame.
      retryRef.current = requestAnimationFrame((ts) => {
        retryRef.current = null
        noteFrame(ts)
        recomputeRef.current()
      })
    }
  }, [planFor])
  const recomputeRef = useRef(recompute)
  recomputeRef.current = recompute

  // A committed viewport (a jump: focus a panel, fit, minimap click…, or the
  // end of a gesture), the first container measurement, panel or selection
  // changes: plan during this render, so the content mounts in the same
  // commit, before paint. (The live viewport is only republished after the
  // commit, so use the committed one.) Only the live-viewport path below
  // renders new content as a transition.
  const [plannedFor, setPlannedFor] = useState<{
    viewport: Viewport
    heavyPanels: CanvasPanelData[]
    selectedHeavyId: string | null
    containerWidth: number
    containerHeight: number
  } | null>(null)
  if (
    !plannedFor ||
    plannedFor.viewport !== viewport ||
    plannedFor.heavyPanels !== heavyPanels ||
    plannedFor.selectedHeavyId !== selectedHeavyId ||
    plannedFor.containerWidth !== containerWidth ||
    plannedFor.containerHeight !== containerHeight
  ) {
    setPlannedFor({ viewport, heavyPanels, selectedHeavyId, containerWidth, containerHeight })
    const next = planFor(viewport)
    if (!sameModes(next.modes, planRef.current.modes)) setPlan(next)
    planRef.current = next
  }

  // Follow the live viewport, at most once per frame.
  const frameRef = useRef<number | null>(null)
  useEffect(() => {
    const unsubscribe = subscribeLiveViewport(() => {
      if (frameRef.current != null) return
      motionRef.current.lastMoveAt = performance.now()
      if (frameRef.current != null) return
      frameRef.current = requestAnimationFrame((ts) => {
        frameRef.current = null
        noteFrame(ts)
        recompute()
      })
    })
    return () => {
      unsubscribe()
      if (frameRef.current != null) cancelAnimationFrame(frameRef.current)
      if (retryRef.current != null) cancelAnimationFrame(retryRef.current)
      frameRef.current = null
      retryRef.current = null
    }
  }, [recompute])

  // Mount the next batch after the previous one committed (one batch per frame).
  useEffect(() => {
    if (!plan.pending) return
    const id = requestAnimationFrame((ts) => {
      noteFrame(ts)
      recompute()
    })
    return () => cancelAnimationFrame(id)
  }, [plan, recompute])

  return (
    <>
      {panels.map((panel) => (
        <CanvasPanel
          key={panel.id}
          panel={panel}
          commitPendingViewport={commitViewport}
          frozen={!visiblePanelIds.has(panel.id) && !(panel.type === 'task' && panel.id === selectedPanelId)}
          contentMode={isHeavyPanel(panel) ? plan.modes[panel.id] ?? 'cold' : undefined}
        />
      ))}
    </>
  )
})
