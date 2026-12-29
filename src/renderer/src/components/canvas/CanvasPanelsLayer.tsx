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

  const planFor = useCallback((viewport: Viewport): ContentPlan => {
    const { heavyPanels: hp, heavyIds: ids, selectedHeavyId: pinned, containerWidth: cw, containerHeight: ch } = inputsRef.current
    return planContentModes(planRef.current.mounted, {
      visibility: classifyPanels(hp, viewport, cw, ch),
      zoom: viewport.zoom,
      pinnedId: pinned,
      panelIds: ids,
    })
  }, [])

  const recompute = useCallback(() => {
    const next = planFor(getLiveViewport())
    const changed = !sameModes(next.modes, planRef.current.modes)
    planRef.current = next
    // A pending plan always changes modes (it mounted a batch), so the effect
    // below keeps stepping until everything wanted is mounted.
    if (changed) startTransition(() => setPlan(next))
  }, [planFor])

  // A programmatic jump (focus a panel, fit, minimap click…) or the end of a
  // gesture commits a new store viewport. Plan for it during this render (the
  // live viewport is only republished after the commit), so the target mounts
  // in the same commit, before paint.
  const [plannedViewport, setPlannedViewport] = useState(viewport)
  if (plannedViewport !== viewport) {
    setPlannedViewport(viewport)
    const next = planFor(viewport)
    if (!sameModes(next.modes, planRef.current.modes)) setPlan(next)
    planRef.current = next
  }

  // Follow the live viewport, at most once per frame.
  const frameRef = useRef<number | null>(null)
  useEffect(() => {
    const unsubscribe = subscribeLiveViewport(() => {
      if (frameRef.current != null) return
      frameRef.current = requestAnimationFrame(() => {
        frameRef.current = null
        recompute()
      })
    })
    return () => {
      unsubscribe()
      if (frameRef.current != null) cancelAnimationFrame(frameRef.current)
      frameRef.current = null
    }
  }, [recompute])

  // Panels, container size or selection changed.
  useEffect(() => {
    recompute()
  }, [heavyPanels, heavyIds, selectedHeavyId, containerWidth, containerHeight, recompute])

  // Mount the next batch after the previous one committed (one batch per frame).
  useEffect(() => {
    if (!plan.pending) return
    const id = requestAnimationFrame(() => recompute())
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
