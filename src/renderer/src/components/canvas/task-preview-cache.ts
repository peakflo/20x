import type { AgentMessage } from '@/stores/agent-store'

/**
 * Last few transcript lines per task for the canvas previews.
 *
 * Two sources fill it:
 * - a task whose full view is (or was) mounted remembers its own messages
 *   (`rememberTaskPreview`, exact and live);
 * - any other task is fetched in batches with one cheap IPC for many tasks
 *   (`requestTaskPreview` → `agentSession.getTranscriptPreview`, an indexed
 *   LIMIT query per task in main), so previews show text for tasks that were
 *   never opened in this session.
 *
 * Fetched entries are keyed by the task's `updated_at`: a newer task version
 * fetches again. Components subscribe per task (`subscribeTaskPreview`).
 */
export interface TaskPreviewLine {
  role: AgentMessage['role']
  text: string
}

const MAX_TASKS = 300
const MAX_LINES = 4
const MAX_CHARS = 320
/** Ask main for a few more rows than lines shown: blanks are dropped here. */
const FETCH_LIMIT = 6
/** Tasks per IPC round trip. */
const BATCH_SIZE = 40
/** Collect requests for this long so one round trip serves a whole screen. */
const BATCH_DELAY_MS = 16

interface Entry {
  lines: TaskPreviewLine[]
  /**
   * `updated_at` the entry is current for. A remembered (live) entry takes the
   * version of the first request after it, so a task that changes after its
   * full view unmounted is fetched again.
   */
  version: string | null
  source: 'live' | 'fetched'
}

const cache = new Map<string, Entry>()
const listeners = new Map<string, Set<() => void>>()
/** taskId → version wanted, for the next batch. */
const queued = new Map<string, string>()
/** taskId → version being fetched. */
const inFlight = new Map<string, string>()
let flushTimer: ReturnType<typeof setTimeout> | null = null

function clip(text: string): string {
  const collapsed = text.replace(/\s+/g, ' ').trim()
  return collapsed.length > MAX_CHARS ? `${collapsed.slice(0, MAX_CHARS)}…` : collapsed
}

export function previewLinesFrom(messages: readonly AgentMessage[]): TaskPreviewLine[] {
  const lines: TaskPreviewLine[] = []
  for (let i = messages.length - 1; i >= 0 && lines.length < MAX_LINES; i--) {
    const m = messages[i]
    if (m.role === 'system' || m.tool) continue
    const text = clip(m.content)
    if (!text) continue
    lines.push({ role: m.role, text })
  }
  return lines.reverse()
}

/** Rows from `getTranscriptPreview` (newest first) → preview lines (oldest first). */
export function previewLinesFromRows(rows: ReadonlyArray<{ role: string; content: string }>): TaskPreviewLine[] {
  const lines: TaskPreviewLine[] = []
  for (const row of rows) {
    if (lines.length >= MAX_LINES) break
    if (row.role !== 'user' && row.role !== 'assistant') continue
    const text = clip(row.content ?? '')
    if (!text) continue
    lines.push({ role: row.role, text })
  }
  return lines.reverse()
}

function notify(taskId: string): void {
  listeners.get(taskId)?.forEach((l) => l())
}

function store(taskId: string, entry: Entry): void {
  cache.delete(taskId)
  cache.set(taskId, entry)
  while (cache.size > MAX_TASKS) {
    const oldest = cache.keys().next().value
    if (oldest === undefined) break
    cache.delete(oldest)
  }
  notify(taskId)
}

export function rememberTaskPreview(taskId: string, messages: readonly AgentMessage[]): void {
  if (messages.length === 0) return
  const lines = previewLinesFrom(messages)
  if (lines.length === 0) return
  const previous = cache.get(taskId)
  if (previous?.source === 'live' && sameLines(previous.lines, lines)) return
  store(taskId, { lines, version: null, source: 'live' })
}

function sameLines(a: TaskPreviewLine[], b: TaskPreviewLine[]): boolean {
  return a.length === b.length && a.every((l, i) => l.role === b[i].role && l.text === b[i].text)
}

export function getTaskPreview(taskId: string): TaskPreviewLine[] | undefined {
  return cache.get(taskId)?.lines
}

export function subscribeTaskPreview(taskId: string, listener: () => void): () => void {
  let set = listeners.get(taskId)
  if (!set) listeners.set(taskId, (set = new Set()))
  set.add(listener)
  return () => {
    set!.delete(listener)
    if (set!.size === 0 && listeners.get(taskId) === set) listeners.delete(taskId)
  }
}

type PreviewFetcher = (taskIds: string[], limit: number) => Promise<Record<string, Array<{ role: string; content: string }>>>

function defaultFetcher(): PreviewFetcher | null {
  const api = typeof window !== 'undefined'
    ? (window as { electronAPI?: { agentSession?: { getTranscriptPreview?: PreviewFetcher } } }).electronAPI?.agentSession
    : undefined
  if (typeof api?.getTranscriptPreview !== 'function') return null
  return (taskIds, limit) => api.getTranscriptPreview!(taskIds, limit)
}

let fetcher: PreviewFetcher | null | undefined

/** Tests: replace the IPC. */
export function setTaskPreviewFetcher(next: PreviewFetcher | null | undefined): void {
  fetcher = next
}

/**
 * Make sure `taskId` has preview lines for `version` (its `updated_at`).
 * A no-op when a live or same-version entry exists or a fetch is under way.
 */
export function requestTaskPreview(taskId: string, version: string | null | undefined): void {
  const v = version ?? ''
  const entry = cache.get(taskId)
  if (entry?.source === 'live' && entry.version === null) entry.version = v
  if (entry && entry.version === v) return
  if (inFlight.get(taskId) === v || queued.get(taskId) === v) return
  queued.set(taskId, v)
  if (flushTimer == null) flushTimer = setTimeout(flushPreviewRequests, BATCH_DELAY_MS)
}

/** Send queued requests now (batched). Resolves when every batch answered. */
export async function flushPreviewRequests(): Promise<void> {
  if (flushTimer != null) {
    clearTimeout(flushTimer)
    flushTimer = null
  }
  const fetch = fetcher === undefined ? defaultFetcher() : fetcher
  const requests = [...queued]
  queued.clear()
  if (!fetch || requests.length === 0) return
  for (const [id, v] of requests) inFlight.set(id, v)
  const batches: Array<Array<[string, string]>> = []
  for (let i = 0; i < requests.length; i += BATCH_SIZE) batches.push(requests.slice(i, i + BATCH_SIZE))
  await Promise.all(batches.map(async (batch) => {
    try {
      const rows = await fetch(batch.map(([id]) => id), FETCH_LIMIT)
      for (const [id, v] of batch) {
        if (inFlight.get(id) !== v) continue
        inFlight.delete(id)
        // A live entry for this version (the full view mounted meanwhile) is more current.
        const current = cache.get(id)
        if (current?.source === 'live' && (current.version === null || current.version === v)) continue
        store(id, { lines: previewLinesFromRows(rows?.[id] ?? []), version: v, source: 'fetched' })
      }
    } catch {
      for (const [id, v] of batch) if (inFlight.get(id) === v) inFlight.delete(id)
    }
  }))
}

export function clearTaskPreviews(): void {
  cache.clear()
  queued.clear()
  inFlight.clear()
  if (flushTimer != null) clearTimeout(flushTimer)
  flushTimer = null
}
