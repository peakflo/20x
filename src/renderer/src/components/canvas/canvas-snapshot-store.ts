import type { CanvasSnapshotRecord } from '@/types/electron'

/**
 * Renderer side of canvas panel snapshots (experimental).
 *
 * An in-memory LRU of the latest snapshot per task plus the task's current
 * content version (`${updated_at}#${transcript max rev}`, computed in main).
 * A snapshot is stale when its version is not the current one. Both come from
 * one batched `canvasSnapshot:list` call per screenful of tasks; the disk
 * cache in main keeps the images across restarts.
 */

export type PanelSnapshot = Pick<CanvasSnapshotRecord, 'version' | 'url' | 'width' | 'height' | 'captureZoom' | 'panelWidth' | 'panelHeight' | 'capturedAt'>

export interface SnapshotState {
  snapshot: PanelSnapshot | null
  /** Current content version (null until main answered). */
  version: string | null
  /** The snapshot shows an older version of the task. */
  stale: boolean
}

interface Entry {
  state: SnapshotState
  /** `updated_at` the version was asked for. */
  askedFor: string | null
}

export interface SnapshotApi {
  list: (entries: Array<{ taskId: string; updatedAt?: string | null }>) => Promise<Record<string, { version: string; snapshot: CanvasSnapshotRecord | null }>>
}

const MAX_ENTRIES = 400
const BATCH_DELAY_MS = 16
const BATCH_SIZE = 100

const entries = new Map<string, Entry>()
const listeners = new Map<string, Set<() => void>>()
const anyListeners = new Set<() => void>()
const queued = new Map<string, string>()
const inFlight = new Map<string, string>()
let flushTimer: ReturnType<typeof setTimeout> | null = null
let api: SnapshotApi | null | undefined

export function isStale(snapshot: PanelSnapshot | null, version: string | null): boolean {
  return !!snapshot && version != null && snapshot.version !== version
}

function notify(taskId: string): void {
  listeners.get(taskId)?.forEach((l) => l())
  anyListeners.forEach((l) => l())
}

function store(taskId: string, snapshot: PanelSnapshot | null, version: string | null, askedFor: string | null): void {
  const previous = entries.get(taskId)
  const state: SnapshotState = { snapshot, version, stale: isStale(snapshot, version) }
  entries.delete(taskId)
  entries.set(taskId, { state, askedFor })
  while (entries.size > MAX_ENTRIES) {
    const oldest = entries.keys().next().value
    if (oldest === undefined) break
    entries.delete(oldest)
  }
  const p = previous?.state
  if (!p || p.snapshot?.url !== snapshot?.url || p.version !== version || p.stale !== state.stale) notify(taskId)
}

export function getSnapshotState(taskId: string): SnapshotState | undefined {
  return entries.get(taskId)?.state
}

/** A snapshot for the task's current content exists. */
export function hasFreshSnapshot(taskId: string): boolean {
  const s = entries.get(taskId)?.state
  return !!s?.snapshot && !s.stale && s.version != null
}

export function subscribeSnapshot(taskId: string, listener: () => void): () => void {
  let set = listeners.get(taskId)
  if (!set) listeners.set(taskId, (set = new Set()))
  set.add(listener)
  return () => {
    set!.delete(listener)
    if (set!.size === 0 && listeners.get(taskId) === set) listeners.delete(taskId)
  }
}

/** Any task's snapshot state changed (the content plan re-plans). */
export function subscribeAnySnapshot(listener: () => void): () => void {
  anyListeners.add(listener)
  return () => anyListeners.delete(listener)
}

/** Record a capture that main just stored. */
export function recordSnapshot(taskId: string, record: CanvasSnapshotRecord): void {
  const askedFor = entries.get(taskId)?.askedFor ?? null
  store(taskId, record, record.version, askedFor)
}

/** Tests / bench: replace the IPC. */
export function setSnapshotApi(next: SnapshotApi | null | undefined): void {
  api = next
}

function defaultApi(): SnapshotApi | null {
  const a = typeof window !== 'undefined'
    ? (window as { electronAPI?: { canvasSnapshot?: SnapshotApi } }).electronAPI?.canvasSnapshot
    : undefined
  if (typeof a?.list !== 'function') return null
  return { list: (e) => a.list(e) }
}

/** Make sure the task's snapshot and current version are known for this `updated_at`. */
export function requestSnapshotInfo(taskId: string, updatedAt: string | null | undefined): void {
  const v = updatedAt ?? ''
  if (entries.get(taskId)?.askedFor === v) return
  if (inFlight.get(taskId) === v || queued.get(taskId) === v) return
  queued.set(taskId, v)
  if (flushTimer == null) flushTimer = setTimeout(() => void flushSnapshotRequests(), BATCH_DELAY_MS)
}

export async function flushSnapshotRequests(): Promise<void> {
  if (flushTimer != null) {
    clearTimeout(flushTimer)
    flushTimer = null
  }
  const ipc = api === undefined ? defaultApi() : api
  const requests = [...queued]
  queued.clear()
  if (!ipc || requests.length === 0) return
  for (const [id, v] of requests) inFlight.set(id, v)
  const batches: Array<Array<[string, string]>> = []
  for (let i = 0; i < requests.length; i += BATCH_SIZE) batches.push(requests.slice(i, i + BATCH_SIZE))
  await Promise.all(batches.map(async (batch) => {
    try {
      const result = await ipc.list(batch.map(([taskId, updatedAt]) => ({ taskId, updatedAt: updatedAt || null })))
      for (const [id, v] of batch) {
        if (inFlight.get(id) !== v) continue
        inFlight.delete(id)
        const row = result?.[id]
        store(id, row?.snapshot ?? null, row?.version ?? null, v)
      }
    } catch {
      for (const [id, v] of batch) if (inFlight.get(id) === v) inFlight.delete(id)
    }
  }))
}

export function clearSnapshotStore(): void {
  const ids = [...entries.keys()]
  entries.clear()
  queued.clear()
  inFlight.clear()
  if (flushTimer != null) clearTimeout(flushTimer)
  flushTimer = null
  for (const id of ids) notify(id)
}
