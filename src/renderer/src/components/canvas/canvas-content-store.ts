import type { ContentMode } from './canvas-content-plan'

/**
 * Per-panel content modes, outside React state.
 *
 * The canvas re-plans content every frame while the viewport moves. Most
 * changes only flip a mounted full view between shown (`live`) and hidden
 * (`warm`); that is a DOM attribute (see CANVAS_CONTENT_STATE_ATTR and the
 * rules in globals.css), not a React render. React only re-renders a panel
 * when its full view has to be mounted or unmounted (cold ↔ warm/live), and
 * only that one panel.
 *
 * Listeners:
 * - mode listeners (the panel's DOM writer) hear every change, synchronously;
 * - mount listeners (the panel's React state) hear only cold ↔ mounted.
 */

export const CANVAS_CONTENT_STATE_ATTR = 'data-canvas-content-state'

type ModeListener = (mode: ContentMode) => void
type MountListener = (mounted: boolean, urgent: boolean) => void

export interface ContentModeStore {
  getMode(id: string): ContentMode | undefined
  isMounted(id: string): boolean
  /** Apply a new mode per panel. `urgent` mounts are rendered synchronously (jumps, first open). */
  apply(modes: Record<string, ContentMode>, urgent?: boolean): { changed: number; mountChanges: number }
  subscribeMode(id: string, listener: ModeListener): () => void
  subscribeMount(id: string, listener: MountListener): () => void
  /** A panel rendered the full view it was asked to mount (called from its layout effect). */
  markCommitted(id: string): void
  /** Mounts requested as transitions that React has not committed yet. */
  uncommittedMounts(): number
  reset(): void
}

export function createContentModeStore(): ContentModeStore {
  let modes: Record<string, ContentMode> = {}
  const awaitingCommit = new Set<string>()
  const modeListeners = new Map<string, Set<ModeListener>>()
  const mountListeners = new Map<string, Set<MountListener>>()

  const add = <T>(map: Map<string, Set<T>>, id: string, listener: T) => {
    let set = map.get(id)
    if (!set) map.set(id, (set = new Set()))
    set.add(listener)
    return () => {
      set!.delete(listener)
      if (set!.size === 0 && map.get(id) === set) map.delete(id)
    }
  }

  return {
    getMode: (id) => modes[id],
    isMounted: (id) => modes[id] === 'live' || modes[id] === 'warm',
    apply(next, urgent = false) {
      const previous = modes
      modes = next
      let changed = 0
      let mountChanges = 0
      const ids = new Set([...Object.keys(previous), ...Object.keys(next)])
      for (const id of ids) {
        const before = previous[id]
        const after = next[id]
        if (before === after) continue
        changed++
        modeListeners.get(id)?.forEach((l) => l(after ?? 'cold'))
        const wasMounted = before === 'live' || before === 'warm'
        const isMounted = after === 'live' || after === 'warm'
        if (wasMounted !== isMounted) {
          mountChanges++
          if (isMounted && !urgent && mountListeners.has(id)) awaitingCommit.add(id)
          else awaitingCommit.delete(id)
          mountListeners.get(id)?.forEach((l) => l(isMounted, urgent))
        }
      }
      return { changed, mountChanges }
    },
    subscribeMode: (id, listener) => add(modeListeners, id, listener),
    subscribeMount: (id, listener) => add(mountListeners, id, listener),
    markCommitted(id) {
      awaitingCommit.delete(id)
    },
    uncommittedMounts: () => awaitingCommit.size,
    reset() {
      modes = {}
      awaitingCommit.clear()
    },
  }
}

/** The canvas content store (one canvas per window). */
export const canvasContentStore = createContentModeStore()

/** Reflect a mode on a panel's content container (CSS in globals.css does the rest). */
export function writeContentState(el: HTMLElement | null, mode: ContentMode | undefined): void {
  if (!el) return
  if (mode) el.setAttribute(CANVAS_CONTENT_STATE_ATTR, mode)
  else el.removeAttribute(CANVAS_CONTENT_STATE_ATTR)
}
