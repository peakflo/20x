/**
 * Labs → "Canvas panel snapshots" (experimental). Default ON on this branch.
 * Stored in the settings table as `canvas_panel_snapshots` ('true' / 'false').
 */
export const CANVAS_SNAPSHOTS_SETTING = 'canvas_panel_snapshots'

export function isCanvasSnapshotsEnabled(value: string | null | undefined): boolean {
  return value !== 'false'
}

let enabled = true
let loaded = false
const listeners = new Set<() => void>()

/** Snapshots need the capture IPC (absent in tests and older preloads). */
function supported(): boolean {
  if (typeof window === 'undefined') return false
  const api = (window as { electronAPI?: { canvasSnapshot?: { list?: unknown; capture?: unknown } } }).electronAPI?.canvasSnapshot
  return typeof api?.list === 'function' && typeof api?.capture === 'function'
}

/** Snapshots are on (setting) and available (IPC present). */
export function getCanvasSnapshotsEnabled(): boolean {
  return enabled && supported()
}

/** The stored setting (for the Labs toggle). */
export function getCanvasSnapshotsSetting(): boolean {
  return enabled
}

export function setCanvasSnapshotsEnabled(next: boolean): void {
  loaded = true
  if (next === enabled) return
  enabled = next
  listeners.forEach((l) => l())
}

export function subscribeCanvasSnapshotsEnabled(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

/** Read the stored setting once (the canvas calls this on mount). */
export function loadCanvasSnapshotsSetting(): void {
  if (loaded) return
  loaded = true
  const api = typeof window !== 'undefined'
    ? (window as { electronAPI?: { settings?: { get?: (key: string) => Promise<string | null> } } }).electronAPI?.settings
    : undefined
  if (typeof api?.get !== 'function') return
  void Promise.resolve(api.get(CANVAS_SNAPSHOTS_SETTING))
    .then((value) => setCanvasSnapshotsEnabled(isCanvasSnapshotsEnabled(value)))
    .catch(() => undefined)
}
