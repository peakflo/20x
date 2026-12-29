import type { Viewport } from '@/stores/canvas-store'
import type { ContentVisibility, PanelGeometry } from './canvas-content-plan'

/**
 * Which task panels get a live TaskWorkspace when snapshots are on
 * (experimental, Labs → "Canvas panel snapshots").
 *
 * With snapshots, a panel shows a cached image instead of its live view,
 * except:
 * - the selected panel (it gets the keyboard shortcuts);
 * - at rest (zoomed in past the level of detail), the panels near the screen
 *   centre, and on-screen panels whose image cannot stand in: none yet or
 *   stale (so they get captured), a running task (its transcript moves), or a
 *   zoom past the capture zoom (the image would blur).
 * While the viewport moves no new live views mount, and mounted ones with a
 * fresh image show the image (cheap to move) until the canvas rests.
 */

export interface SnapshotPanelInfo {
  /** A snapshot of the task's current content exists. */
  fresh: boolean
  /** Zoom the snapshot was captured at (0 without one). */
  captureZoom: number
  /** The task is running: prefer the live view on screen at rest. */
  running: boolean
}

/** Panels near the screen centre that stay live at rest. */
export const SNAPSHOT_NEAR_CENTRE = 2
/** Hidden live views kept mounted with snapshots on (images cover the rest). */
export const SNAPSHOT_KEEP_ALIVE = 2
/** Show the live view at rest once the zoom is this much past the capture zoom. */
export const SNAPSHOT_BLUR_RATIO = 1.1

/** The image would look blurry at this zoom. */
export function snapshotTooBlurry(info: Pick<SnapshotPanelInfo, 'captureZoom'>, zoom: number): boolean {
  return info.captureZoom <= 0 || zoom > info.captureZoom * SNAPSHOT_BLUR_RATIO
}

/**
 * An on-screen panel at rest needs its live view (the image cannot stand in).
 * `undefined` = main has not answered yet: wait (the preview shows), so a
 * warm cache does not mount every panel on first open.
 */
export function needsLiveAtRest(info: SnapshotPanelInfo | undefined, zoom: number): boolean {
  if (!info) return false
  if (!info.fresh) return true
  return info.running || snapshotTooBlurry(info, zoom)
}

/**
 * On-screen panels near the screen centre (the rect holds the centre, or its
 * centre is within a quarter of the smaller screen side), nearest first.
 */
export function nearCentrePanels(
  panels: readonly PanelGeometry[],
  viewport: Viewport,
  containerWidth: number,
  containerHeight: number,
  max = SNAPSHOT_NEAR_CENTRE
): string[] {
  if (containerWidth <= 0 || containerHeight <= 0) return []
  const cx = containerWidth / 2
  const cy = containerHeight / 2
  const radius = Math.min(containerWidth, containerHeight) / 4
  const hits: Array<{ id: string; d: number }> = []
  for (const p of panels) {
    const left = p.x * viewport.zoom + viewport.x
    const top = p.y * viewport.zoom + viewport.y
    const right = left + p.width * viewport.zoom
    const bottom = top + p.height * viewport.zoom
    const d = Math.hypot((left + right) / 2 - cx, (top + bottom) / 2 - cy)
    const holdsCentre = left <= cx && cx <= right && top <= cy && cy <= bottom
    if (holdsCentre || d <= radius) hits.push({ id: p.id, d })
  }
  return hits.sort((a, b) => a.d - b.d).slice(0, max).map((h) => h.id)
}

/**
 * The visibility to plan live views from, with snapshots on: on-screen panels
 * whose image cannot stand in, plus (at rest) the ones near the centre. The
 * caller mounts nothing new while moving, so a moving canvas only keeps live
 * the views it already has and that have no usable image; everything else
 * shows its image (or the text preview when there is none).
 */
export function snapshotVisibility(input: {
  visibility: ContentVisibility
  nearCentre: readonly string[]
  info: (id: string) => SnapshotPanelInfo | undefined
  zoom: number
  moving: boolean
}): ContentVisibility {
  const near = new Set(input.moving ? [] : input.nearCentre)
  const onScreen = input.visibility.onScreen.filter((id) => near.has(id) || needsLiveAtRest(input.info(id), input.zoom))
  return { onScreen, nearby: [] }
}
