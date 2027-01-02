import type { CanvasPanelData, Viewport } from '@/stores/canvas-store'

/**
 * How much of a heavy (task / transcript) panel is rendered.
 *
 * - `live`: the full view is mounted and shown.
 * - `warm`: the full view stays mounted but hidden (`visibility: hidden`), so
 *   it shows again without a remount when the panel comes back into view.
 * - `cold`: nothing heavy is mounted; task panels show a cheap preview.
 */
export type ContentMode = 'live' | 'warm' | 'cold'

/** Below this zoom the full view is unreadable; panels show the preview instead. */
export const CONTENT_LOD_ZOOM = 0.45
/**
 * Hysteresis: once full views are shown they stay until the zoom drops below
 * this, so hovering around 45% never flips previews and full views back and forth.
 */
export const CONTENT_LOD_EXIT_ZOOM = 0.4
/**
 * Between this zoom and CONTENT_LOD_ZOOM, the panels that will be on screen
 * at CONTENT_LOD_ZOOM are mounted ahead (hidden), so zooming in past 45%
 * only has to reveal them.
 */
export const CONTENT_PREWARM_ZOOM = 0.25
/** Hidden full views kept mounted (most recently wanted first) for instant return. */
export const CONTENT_KEEP_ALIVE = 8

/**
 * Keep-alive budget for this device: each hidden full view holds its
 * transcript and DOM, so low-memory machines keep fewer.
 * `navigator.deviceMemory` is Chromium's coarse RAM figure in GB.
 */
export function keepAliveForDevice(deviceMemory: number | undefined = readDeviceMemory()): number {
  if (!deviceMemory) return 6
  if (deviceMemory >= 8) return CONTENT_KEEP_ALIVE
  if (deviceMemory >= 4) return 4
  return 2
}

function readDeviceMemory(): number | undefined {
  return typeof navigator !== 'undefined' ? (navigator as Navigator & { deviceMemory?: number }).deviceMemory : undefined
}
/** New full views mounted per step, so a pan never mounts a whole row at once. */
export const CONTENT_MOUNTS_PER_STEP = 2
/** Mount ahead of the viewport by this fraction of its size on every side. */
export const CONTENT_OVERSCAN = 0.5

export interface PanelGeometry {
  id: string
  x: number
  y: number
  width: number
  height: number
}

export interface ContentVisibility {
  /** Panels intersecting the viewport, nearest to its centre first. */
  onScreen: string[]
  /** Panels inside the overscan band but off screen, nearest first. */
  nearby: string[]
}

/** Screen-space visibility of panels for a viewport (pure, cheap: one AABB test per panel). */
export function classifyPanels(
  panels: readonly PanelGeometry[],
  viewport: Viewport,
  containerWidth: number,
  containerHeight: number,
  overscan = CONTENT_OVERSCAN
): ContentVisibility {
  if (!containerWidth || !containerHeight) return { onScreen: [], nearby: [] }
  const padX = containerWidth * overscan
  const padY = containerHeight * overscan
  const cx = containerWidth / 2
  const cy = containerHeight / 2
  const onScreen: { id: string; d: number }[] = []
  const nearby: { id: string; d: number }[] = []
  for (const p of panels) {
    const left = p.x * viewport.zoom + viewport.x
    const top = p.y * viewport.zoom + viewport.y
    const right = left + p.width * viewport.zoom
    const bottom = top + p.height * viewport.zoom
    if (right <= -padX || bottom <= -padY || left >= containerWidth + padX || top >= containerHeight + padY) continue
    const dx = Math.max(left - cx, 0, cx - right)
    const dy = Math.max(top - cy, 0, cy - bottom)
    const entry = { id: p.id, d: dx * dx + dy * dy }
    if (right > 0 && bottom > 0 && left < containerWidth && top < containerHeight) onScreen.push(entry)
    else nearby.push(entry)
  }
  const byDistance = (a: { d: number }, b: { d: number }) => a.d - b.d
  return {
    onScreen: onScreen.sort(byDistance).map((e) => e.id),
    nearby: nearby.sort(byDistance).map((e) => e.id),
  }
}

/**
 * Panels that would be on screen at CONTENT_LOD_ZOOM around the same screen
 * centre, nearest first: what zooming in past 45% will reveal.
 */
export function prewarmCandidates(
  panels: readonly PanelGeometry[],
  viewport: Viewport,
  containerWidth: number,
  containerHeight: number
): string[] {
  if (viewport.zoom >= CONTENT_LOD_ZOOM || viewport.zoom < CONTENT_PREWARM_ZOOM) return []
  const cx = containerWidth / 2
  const cy = containerHeight / 2
  const zoom = CONTENT_LOD_ZOOM
  const at: Viewport = {
    zoom,
    x: cx - ((cx - viewport.x) / viewport.zoom) * zoom,
    y: cy - ((cy - viewport.y) / viewport.zoom) * zoom,
  }
  return classifyPanels(panels, at, containerWidth, containerHeight, 0).onScreen
}

export interface ContentPlan {
  modes: Record<string, ContentMode>
  /** Mounted full views, least recently wanted first. */
  mounted: string[]
  /** More panels still want a full view (the next step mounts them). */
  pending: boolean
  /** Full views are shown (zoom is past the level-of-detail threshold, with hysteresis). */
  detailed: boolean
}

export interface ContentPlanInput {
  visibility: ContentVisibility
  zoom: number
  /** Always live (the selected task panel: it receives the task shortcuts). */
  pinnedId?: string | null
  /** Panels that still exist; anything else is dropped from the plan. */
  panelIds: readonly string[]
  /** Whether the previous plan showed full views (hysteresis around the threshold). */
  wasDetailed?: boolean
  /** Panels to mount hidden ahead of zooming in (see prewarmCandidates). */
  prewarm?: readonly string[]
  keepAlive?: number
  mountsPerStep?: number
}

/**
 * Next content modes from the previous mounted list. Mounts at most
 * `mountsPerStep` new full views (on-screen panels first, nearest to the
 * centre first, then the overscan band), keeps up to `keepAlive` hidden ones
 * and never unmounts a panel that is still wanted.
 */
export function planContentModes(previousMounted: readonly string[], input: ContentPlanInput): ContentPlan {
  const keepAlive = input.keepAlive ?? CONTENT_KEEP_ALIVE
  const perStep = input.mountsPerStep ?? CONTENT_MOUNTS_PER_STEP
  const exists = new Set(input.panelIds)
  const pinned = input.pinnedId && exists.has(input.pinnedId) ? input.pinnedId : null
  const lodOk = input.zoom >= CONTENT_LOD_ZOOM || (!!input.wasDetailed && input.zoom >= CONTENT_LOD_EXIT_ZOOM)
  const onScreen = new Set(input.visibility.onScreen)

  const wanted: string[] = []
  if (pinned) wanted.push(pinned)
  if (lodOk) {
    for (const id of input.visibility.onScreen) if (id !== pinned) wanted.push(id)
    for (const id of input.visibility.nearby) if (id !== pinned) wanted.push(id)
  } else if (input.prewarm) {
    for (const id of input.prewarm) if (id !== pinned && exists.has(id)) wanted.push(id)
  }
  const wantedSet = new Set(wanted)

  // LRU: wanted panels that are already mounted become the most recent.
  const mounted = previousMounted.filter((id) => exists.has(id) && !wantedSet.has(id))
  const previous = new Set(previousMounted)
  let added = 0
  let pending = false
  for (const id of wanted) {
    if (previous.has(id)) {
      mounted.push(id)
    } else if (id === pinned || added < perStep) {
      mounted.push(id)
      if (id !== pinned) added++
    } else {
      pending = true
    }
  }

  // Evict the least recently wanted hidden views beyond the keep-alive budget.
  const wantedMounted = mounted.filter((id) => wantedSet.has(id)).length
  const limit = Math.max(keepAlive, wantedMounted)
  while (mounted.length > limit) {
    const index = mounted.findIndex((id) => !wantedSet.has(id))
    if (index < 0) break
    mounted.splice(index, 1)
  }

  const modes: Record<string, ContentMode> = {}
  for (const id of input.panelIds) modes[id] = 'cold'
  for (const id of mounted) modes[id] = id === pinned || (lodOk && onScreen.has(id)) ? 'live' : 'warm'
  return { modes, mounted, pending, detailed: lodOk }
}

export function sameModes(a: Record<string, ContentMode>, b: Record<string, ContentMode>): boolean {
  const keys = Object.keys(a)
  if (keys.length !== Object.keys(b).length) return false
  for (const key of keys) if (a[key] !== b[key]) return false
  return true
}

export function isHeavyPanel(panel: Pick<CanvasPanelData, 'type'>): boolean {
  return panel.type === 'task' || panel.type === 'transcript'
}
