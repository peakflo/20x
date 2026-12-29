import { useEffect, type RefObject } from 'react'
import { getLiveViewport, subscribeLiveViewport } from '@/stores/canvas-live-viewport'
import type { CanvasSnapshotCapture, CanvasSnapshotPutInfo, CanvasSnapshotRecord } from '@/types/electron'
import { canvasContentStore } from './canvas-content-store'
import { getCanvasSnapshotsEnabled } from './canvas-snapshot-settings'
import { getSnapshotState, recordSnapshot } from './canvas-snapshot-store'
import { snapshotTooBlurry } from './canvas-snapshot-policy'

/**
 * Captures live task panels as snapshots (experimental).
 *
 * A live panel is captured once it is fully on screen and unobstructed, the
 * window is focused, and nothing changed for SNAPSHOT_SETTLE_MS: no DOM
 * mutation inside the panel's content and no viewport movement. Main grabs
 * the pixels (`webContents.capturePage(rect)`), a worker encodes WebP, main
 * stores it in the disk cache. One capture runs at a time.
 */

export const SNAPSHOT_SETTLE_MS = 500
export const SNAPSHOT_QUALITY = 0.8
/** Canvas units cut from the left/right/bottom edges (the panel border sits there). */
export const SNAPSHOT_INSET = 3
/** The same task is captured again for later edits at most this often. */
const RECAPTURE_MIN_MS = 5000

export interface CaptureApi {
  capture: (rect: { x: number; y: number; width: number; height: number }, out: { width: number; height: number } | null) => Promise<CanvasSnapshotCapture | null>
  put: (info: CanvasSnapshotPutInfo, webp: Uint8Array) => Promise<CanvasSnapshotRecord | null>
}
export type SnapshotEncoder = (capture: CanvasSnapshotCapture, quality: number) => Promise<Uint8Array | null>

export interface SnapshotTiming {
  taskId: string
  captureMs: number
  encodeMs: number
  totalMs: number
  bytes: number
  width: number
  height: number
}

let captureApi: CaptureApi | null | undefined
let encoder: SnapshotEncoder | null | undefined
let lastViewportMoveAt = -Infinity
let viewportSubscribed = false
let queue: Promise<unknown> = Promise.resolve()
const lastCaptureAt = new Map<string, number>()
/** Recent capture timings (bench and manual testing: `window.__canvasSnapshotTimings`). */
export const snapshotTimings: SnapshotTiming[] = []

function followViewport(): void {
  if (viewportSubscribed) return
  viewportSubscribed = true
  subscribeLiveViewport(() => {
    lastViewportMoveAt = performance.now()
  })
}

export function setCaptureApi(next: CaptureApi | null | undefined): void {
  captureApi = next
}

export function setSnapshotEncoder(next: SnapshotEncoder | null | undefined): void {
  encoder = next
}

function defaultCaptureApi(): CaptureApi | null {
  const a = typeof window !== 'undefined'
    ? (window as { electronAPI?: { canvasSnapshot?: CaptureApi } }).electronAPI?.canvasSnapshot
    : undefined
  if (typeof a?.capture !== 'function' || typeof a?.put !== 'function') return null
  return { capture: (r, o) => a.capture(r, o), put: (i, w) => a.put(i, w) }
}

let worker: Worker | null = null
let nextJob = 0
const pending = new Map<number, (bytes: Uint8Array | null) => void>()

function workerEncoder(): SnapshotEncoder | null {
  if (typeof Worker === 'undefined' || typeof OffscreenCanvas === 'undefined') return null
  return (capture, quality) => {
    if (!worker) {
      worker = new Worker(new URL('./snapshot-encode.worker.ts', import.meta.url), { type: 'module' })
      worker.onmessage = (e: MessageEvent<{ id: number; bytes?: ArrayBuffer }>) => {
        pending.get(e.data.id)?.(e.data.bytes ? new Uint8Array(e.data.bytes) : null)
        pending.delete(e.data.id)
      }
    }
    const id = ++nextJob
    return new Promise((resolve) => {
      pending.set(id, resolve)
      const bitmap = capture.bitmap
      worker!.postMessage({ id, width: capture.width, height: capture.height, pixelFormat: capture.pixelFormat, bitmap, quality }, [bitmap.buffer])
    })
  }
}

/** The capture can run now (pure; the hook checks it at settle time). */
export function canCaptureNow(input: { enabled: boolean; focused: boolean; hidden: boolean; live: boolean; sinceViewportMoveMs: number }): boolean {
  return input.enabled && input.focused && !input.hidden && input.live && input.sinceViewportMoveMs >= SNAPSHOT_SETTLE_MS
}

/** The panel's content rect (screen px, inset from the border) if it is fully on screen and nothing covers it. */
export function unobstructedRect(el: HTMLElement, zoom: number): DOMRect | null {
  const r = el.getBoundingClientRect()
  const inset = SNAPSHOT_INSET * zoom
  const rect = new DOMRect(r.left + inset, r.top, r.width - 2 * inset, r.height - inset)
  if (rect.width < 8 || rect.height < 8) return null
  if (rect.left < 0 || rect.top < 0 || rect.right > window.innerWidth || rect.bottom > window.innerHeight) return null
  const points: Array<[number, number]> = [
    [rect.left + rect.width / 2, rect.top + rect.height / 2],
    [rect.left + 4, rect.top + 4], [rect.right - 4, rect.top + 4],
    [rect.left + 4, rect.bottom - 4], [rect.right - 4, rect.bottom - 4],
  ]
  for (const [x, y] of points) {
    const hit = document.elementFromPoint(x, y)
    if (!hit || !el.contains(hit)) return null
  }
  return rect
}

export interface CaptureJob {
  taskId: string
  panelId: string
  el: HTMLElement
  updatedAt: string | null
  panelWidth: number
  panelHeight: number
  /** Content changed meanwhile: drop the capture. */
  generation: () => number
}

async function runCapture(job: CaptureJob): Promise<boolean> {
  const api = captureApi === undefined ? defaultCaptureApi() : captureApi
  const encode = encoder === undefined ? workerEncoder() : encoder
  if (!api || !encode) return false
  const zoom = getLiveViewport().zoom
  if (!canCaptureNow({
    enabled: getCanvasSnapshotsEnabled(),
    focused: document.hasFocus(),
    hidden: document.visibilityState === 'hidden',
    live: canvasContentStore.getMode(job.panelId) === 'live' && !!job.el.querySelector('[data-canvas-full-view]'),
    sinceViewportMoveMs: performance.now() - lastViewportMoveAt,
  })) return false
  const rect = unobstructedRect(job.el, zoom)
  if (!rect) return false
  const generation = job.generation()
  const started = performance.now()
  const dpr = window.devicePixelRatio || 1
  const scale = Math.min(dpr, 2)
  const r = { x: Math.round(rect.left), y: Math.round(rect.top), width: Math.round(rect.width), height: Math.round(rect.height) }
  const out = dpr > 2 ? { width: Math.round(r.width * scale), height: Math.round(r.height * scale) } : null
  const capture = await api.capture(r, out)
  if (!capture || job.generation() !== generation) return false
  const captureMs = capture.captureMs
  const encodeStarted = performance.now()
  const webp = await encode(capture, SNAPSHOT_QUALITY)
  if (!webp) return false
  const encodeMs = performance.now() - encodeStarted
  const record = await api.put({
    taskId: job.taskId,
    updatedAt: job.updatedAt,
    width: capture.width,
    height: capture.height,
    captureZoom: zoom,
    panelWidth: job.panelWidth,
    panelHeight: job.panelHeight,
  }, webp)
  if (!record) return false
  recordSnapshot(job.taskId, record)
  lastCaptureAt.set(job.taskId, performance.now())
  snapshotTimings.push({ taskId: job.taskId, captureMs, encodeMs, totalMs: performance.now() - started, bytes: webp.byteLength, width: capture.width, height: capture.height })
  if (snapshotTimings.length > 200) snapshotTimings.shift()
  return true
}

/** Queue a capture (one at a time). Resolves to whether it was stored. */
export function captureTaskPanel(job: CaptureJob): Promise<boolean> {
  const run = queue.then(() => runCapture(job)).catch(() => false)
  queue = run
  return run
}

/**
 * The panel needs a (new) capture: no snapshot for its current content, the
 * panel was resized since, or the current zoom is past the capture zoom.
 */
export function snapshotNeedsCapture(taskId: string, panelWidth: number, panelHeight: number, zoom: number): boolean {
  const state = getSnapshotState(taskId)
  if (!state || state.version == null) return false // not known yet: ask main first
  const s = state.snapshot
  if (!s || state.stale) return true
  if (Math.abs(s.panelWidth - panelWidth) > 1 || Math.abs(s.panelHeight - panelHeight) > 1) return true
  return snapshotTooBlurry(s, zoom)
}

/**
 * Captures a live task panel when it settles. Mounted for every managed task
 * panel; it only observes while the panel's view is live.
 */
export function usePanelSnapshotCapture(input: {
  enabled: boolean
  panelId: string
  taskId: string | undefined
  updatedAt: string | null
  panelWidth: number
  panelHeight: number
  contentRef: RefObject<HTMLElement | null>
}): void {
  const { enabled, panelId, taskId, updatedAt, panelWidth, panelHeight, contentRef } = input
  useEffect(() => {
    if (!enabled || !taskId) return
    followViewport()
    let generation = 0
    let baseline: number | null = null
    let timer: ReturnType<typeof setTimeout> | null = null
    let observer: MutationObserver | null = null

    const settle = () => {
      timer = null
      const el = contentRef.current
      if (!el || canvasContentStore.getMode(panelId) !== 'live') return
      const sinceMove = performance.now() - lastViewportMoveAt
      if (sinceMove < SNAPSHOT_SETTLE_MS) {
        arm(SNAPSHOT_SETTLE_MS - sinceMove)
        return
      }
      const zoom = getLiveViewport().zoom
      const first = baseline == null
      if (first) baseline = generation
      const edited = !first && generation !== baseline && performance.now() - (lastCaptureAt.get(taskId) ?? -Infinity) >= RECAPTURE_MIN_MS
      if (!snapshotNeedsCapture(taskId, panelWidth, panelHeight, zoom) && !edited) return
      const at = generation
      void captureTaskPanel({ taskId, panelId, el, updatedAt, panelWidth, panelHeight, generation: () => generation }).then((ok) => {
        if (ok) baseline = at
      })
    }
    const arm = (ms = SNAPSHOT_SETTLE_MS) => {
      if (timer) clearTimeout(timer)
      timer = setTimeout(settle, ms)
    }
    const watch = () => {
      const el = contentRef.current
      if (!el || observer || typeof MutationObserver === 'undefined') return
      observer = new MutationObserver(() => {
        generation++
        arm()
      })
      observer.observe(el, { childList: true, subtree: true, characterData: true })
    }
    const onMode = (mode: string) => {
      if (mode === 'live') {
        baseline = null
        watch()
        arm()
      } else {
        observer?.disconnect()
        observer = null
        if (timer) clearTimeout(timer)
        timer = null
      }
    }
    onMode(canvasContentStore.getMode(panelId) ?? 'cold')
    const offMode = canvasContentStore.subscribeMode(panelId, onMode)
    const offViewport = subscribeLiveViewport(() => {
      if (canvasContentStore.getMode(panelId) === 'live') arm()
    })
    const onFocus = () => arm()
    window.addEventListener('focus', onFocus)
    return () => {
      offMode()
      offViewport()
      window.removeEventListener('focus', onFocus)
      observer?.disconnect()
      if (timer) clearTimeout(timer)
    }
  }, [enabled, panelId, taskId, updatedAt, panelWidth, panelHeight, contentRef])
}

if (typeof window !== 'undefined') (window as { __canvasSnapshotTimings?: SnapshotTiming[] }).__canvasSnapshotTimings = snapshotTimings
