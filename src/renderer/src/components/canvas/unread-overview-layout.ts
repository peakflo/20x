import { DEFAULT_PANEL_HEIGHT, DEFAULT_PANEL_WIDTH, type Viewport } from '@/stores/canvas-store'

/**
 * Pure geometry for the unread overview (G U): the grid the previews settle
 * into, keyboard movement through it, the FLIP transforms between canvas
 * positions and grid cells, and the eased viewport flight to a chosen panel.
 */

export interface Rect {
  x: number
  y: number
  width: number
  height: number
}

/** Space above the grid for the heading and the key hints. */
export const OVERVIEW_HEADER = 72
export const OVERVIEW_PAD = 40
export const OVERVIEW_GAP = 28
/** Room under each preview for its title. */
export const OVERVIEW_LABEL = 30
export const OVERVIEW_MAX_THUMB_WIDTH = 440
/** Previews keep a task panel's shape. */
export const OVERVIEW_THUMB_ASPECT = DEFAULT_PANEL_HEIGHT / DEFAULT_PANEL_WIDTH

/** FLIP and viewport flight timing. */
export const OVERVIEW_ANIMATION_MS = 300
export const OVERVIEW_EASING = 'cubic-bezier(0.2, 0, 0, 1)'

export interface OverviewGrid {
  cols: number
  rows: number
  /** Preview rectangle per item (labels sit under it), container coordinates. */
  cells: Rect[]
}

/**
 * Lay out `count` previews in the largest grid that fits the container.
 * Every column count is tried and the one giving the widest preview wins.
 * Rows are centred, so a short last row sits in the middle.
 */
export function overviewGrid(count: number, containerWidth: number, containerHeight: number): OverviewGrid {
  if (count <= 0 || containerWidth <= 0 || containerHeight <= 0) return { cols: 0, rows: 0, cells: [] }
  const availW = Math.max(1, containerWidth - OVERVIEW_PAD * 2)
  const availH = Math.max(1, containerHeight - OVERVIEW_HEADER - OVERVIEW_PAD)

  let best = { cols: 1, rows: count, width: 0 }
  for (let cols = 1; cols <= count; cols++) {
    const rows = Math.ceil(count / cols)
    const byWidth = (availW - (cols - 1) * OVERVIEW_GAP) / cols
    const byHeight = ((availH - (rows - 1) * OVERVIEW_GAP) / rows - OVERVIEW_LABEL) / OVERVIEW_THUMB_ASPECT
    const width = Math.min(byWidth, byHeight, OVERVIEW_MAX_THUMB_WIDTH)
    if (width > best.width) best = { cols, rows, width }
  }

  const width = Math.max(24, best.width)
  const height = width * OVERVIEW_THUMB_ASPECT
  const rowH = height + OVERVIEW_LABEL
  const gridH = best.rows * rowH + (best.rows - 1) * OVERVIEW_GAP
  const top = OVERVIEW_HEADER + Math.max(0, (availH - gridH) / 2)
  const cells: Rect[] = []
  for (let i = 0; i < count; i++) {
    const row = Math.floor(i / best.cols)
    const inRow = Math.min(best.cols, count - row * best.cols)
    const rowW = inRow * width + (inRow - 1) * OVERVIEW_GAP
    const left = (containerWidth - rowW) / 2
    const col = i - row * best.cols
    cells.push({ x: left + col * (width + OVERVIEW_GAP), y: top + row * (rowH + OVERVIEW_GAP), width, height })
  }
  return { cols: best.cols, rows: best.rows, cells }
}

export type OverviewMove = 'left' | 'right' | 'up' | 'down' | 'next' | 'previous'

/**
 * Next active index for an arrow key. Left/right (and Tab) wrap through the
 * whole list; up/down move by a row and stay put at the top or bottom edge.
 * A move down into a short last row lands on its last item.
 */
export function moveOverviewIndex(index: number, move: OverviewMove, cols: number, count: number): number {
  if (count <= 0) return -1
  if (index < 0 || index >= count) return 0
  const columns = Math.max(1, cols)
  switch (move) {
    case 'left':
    case 'previous':
      return (index - 1 + count) % count
    case 'right':
    case 'next':
      return (index + 1) % count
    case 'up':
      return index - columns >= 0 ? index - columns : index
    case 'down': {
      if (index + columns < count) return index + columns
      const lastRowStart = Math.floor((count - 1) / columns) * columns
      return index < lastRowStart ? count - 1 : index
    }
  }
}

/** Where a canvas panel is drawn on screen, in canvas-container coordinates. */
export function panelScreenRect(panel: Rect, viewport: Viewport): Rect {
  return {
    x: panel.x * viewport.zoom + viewport.x,
    y: panel.y * viewport.zoom + viewport.y,
    width: panel.width * viewport.zoom,
    height: panel.height * viewport.zoom,
  }
}

/**
 * Where a task with no canvas panel appears: picking it opens a panel in the
 * middle of the view, so it flies there.
 */
export function centredPanelRect(viewport: Viewport, containerWidth: number, containerHeight: number): Rect {
  const width = DEFAULT_PANEL_WIDTH * viewport.zoom
  const height = DEFAULT_PANEL_HEIGHT * viewport.zoom
  return { x: (containerWidth - width) / 2, y: (containerHeight - height) / 2, width, height }
}

/**
 * The FLIP "invert" transform: applied to an element laid out at `to`, it
 * draws the element at `from`. Needs `transform-origin: 0 0`.
 */
export function flipTransform(from: Rect, to: Rect): string {
  const sx = to.width > 0 ? from.width / to.width : 1
  const sy = to.height > 0 ? from.height / to.height : 1
  return `translate(${round(from.x - to.x)}px, ${round(from.y - to.y)}px) scale(${round(sx, 4)}, ${round(sy, 4)})`
}

function round(value: number, digits = 2): number {
  const f = 10 ** digits
  return Math.round(value * f) / f
}

/** The same curve as OVERVIEW_EASING, for JS-driven motion (viewport flight). */
export function easeOverview(t: number): number {
  return cubicBezier(0.2, 0, 0, 1, Math.min(1, Math.max(0, t)))
}

function cubicBezier(x1: number, y1: number, x2: number, y2: number, x: number): number {
  if (x <= 0) return 0
  if (x >= 1) return 1
  // Solve bezierX(u) = x by bisection (monotonic in u), then return bezierY(u).
  const bx = (u: number) => 3 * x1 * u * (1 - u) ** 2 + 3 * x2 * u ** 2 * (1 - u) + u ** 3
  const by = (u: number) => 3 * y1 * u * (1 - u) ** 2 + 3 * y2 * u ** 2 * (1 - u) + u ** 3
  let lo = 0
  let hi = 1
  for (let i = 0; i < 32; i++) {
    const mid = (lo + hi) / 2
    if (bx(mid) < x) lo = mid
    else hi = mid
  }
  return by((lo + hi) / 2)
}

/**
 * Viewport part way (`t` in 0..1) from `from` to `to`. Zoom moves on a log
 * scale and the canvas point under the middle of the screen moves in a straight line,
 * so a far jump reads as one smooth glide instead of a lurch.
 */
export function interpolateViewport(
  from: Viewport,
  to: Viewport,
  t: number,
  containerWidth: number,
  containerHeight: number
): Viewport {
  if (t <= 0) return from
  if (t >= 1) return to
  const cx = containerWidth / 2
  const cy = containerHeight / 2
  const fromCenter = { x: (cx - from.x) / from.zoom, y: (cy - from.y) / from.zoom }
  const toCenter = { x: (cx - to.x) / to.zoom, y: (cy - to.y) / to.zoom }
  const zoom = Math.exp(Math.log(from.zoom) + (Math.log(to.zoom) - Math.log(from.zoom)) * t)
  const centerX = fromCenter.x + (toCenter.x - fromCenter.x) * t
  const centerY = fromCenter.y + (toCenter.y - fromCenter.y) * t
  return { x: cx - centerX * zoom, y: cy - centerY * zoom, zoom }
}

export function prefersReducedMotion(): boolean {
  return typeof window !== 'undefined'
    && typeof window.matchMedia === 'function'
    && window.matchMedia('(prefers-reduced-motion: reduce)').matches
}
