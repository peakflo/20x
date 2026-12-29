import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import {
  canCaptureNow,
  captureTaskPanel,
  setCaptureApi,
  setSnapshotEncoder,
  snapshotNeedsCapture,
  SNAPSHOT_SETTLE_MS,
  unobstructedRect,
} from './canvas-snapshot-capture'
import { canvasContentStore } from './canvas-content-store'
import { clearSnapshotStore, getSnapshotState, recordSnapshot, setSnapshotApi, requestSnapshotInfo, flushSnapshotRequests } from './canvas-snapshot-store'
import type { CanvasSnapshotRecord } from '@/types/electron'

const rec = (over: Partial<CanvasSnapshotRecord> = {}): CanvasSnapshotRecord => ({
  taskId: 't1', version: 'u1#0', url: 'canvas-snapshot://img/x.webp', width: 200, height: 100, captureZoom: 1,
  panelWidth: 1020, panelHeight: 780, file: 'x', bytes: 1, capturedAt: 1, ...over,
})

function panelEl(rect = { left: 100, top: 100, width: 600, height: 400 }) {
  const el = document.createElement('div')
  const full = document.createElement('div')
  full.setAttribute('data-canvas-full-view', '')
  el.append(full)
  document.body.append(el)
  el.getBoundingClientRect = () => new DOMRect(rect.left, rect.top, rect.width, rect.height)
  return { el, full }
}

describe('canCaptureNow', () => {
  const ok = { enabled: true, focused: true, hidden: false, live: true, sinceViewportMoveMs: SNAPSHOT_SETTLE_MS }
  it('needs the setting, focus, a visible page, a live view and a resting viewport', () => {
    expect(canCaptureNow(ok)).toBe(true)
    expect(canCaptureNow({ ...ok, enabled: false })).toBe(false)
    expect(canCaptureNow({ ...ok, focused: false })).toBe(false)
    expect(canCaptureNow({ ...ok, hidden: true })).toBe(false)
    expect(canCaptureNow({ ...ok, live: false })).toBe(false)
    expect(canCaptureNow({ ...ok, sinceViewportMoveMs: SNAPSHOT_SETTLE_MS - 1 })).toBe(false)
  })
})

describe('unobstructedRect', () => {
  const originalFromPoint = document.elementFromPoint
  afterEach(() => {
    document.elementFromPoint = originalFromPoint
    document.body.innerHTML = ''
  })

  it('returns the inset content rect when fully on screen and nothing covers it', () => {
    const { el, full } = panelEl()
    document.elementFromPoint = () => full
    const r = unobstructedRect(el, 1)!
    expect([r.left, r.top, r.width, r.height]).toEqual([103, 100, 594, 397])
  })

  it('rejects a panel partly off screen or covered by something else', () => {
    const { el, full } = panelEl({ left: -10, top: 100, width: 600, height: 400 })
    document.elementFromPoint = () => full
    expect(unobstructedRect(el, 1)).toBeNull()
    const covered = panelEl()
    document.elementFromPoint = () => document.body
    expect(unobstructedRect(covered.el, 1)).toBeNull()
  })
})

describe('snapshotNeedsCapture', () => {
  beforeEach(() => clearSnapshotStore())
  afterEach(() => setSnapshotApi(undefined))

  it('waits until the version is known, then captures when missing, stale, resized or blurry', async () => {
    expect(snapshotNeedsCapture('t1', 1020, 780, 1)).toBe(false)
    setSnapshotApi({ list: async () => ({ t1: { version: 'u1#0', snapshot: null } }) })
    requestSnapshotInfo('t1', 'u1')
    await flushSnapshotRequests()
    expect(snapshotNeedsCapture('t1', 1020, 780, 1)).toBe(true)
    recordSnapshot('t1', rec())
    expect(snapshotNeedsCapture('t1', 1020, 780, 1)).toBe(false)
    expect(snapshotNeedsCapture('t1', 900, 780, 1)).toBe(true)
    expect(snapshotNeedsCapture('t1', 1020, 780, 1.5)).toBe(true)
  })
})

describe('captureTaskPanel', () => {
  const originalFromPoint = document.elementFromPoint
  beforeEach(() => {
    clearSnapshotStore()
    canvasContentStore.reset()
    vi.spyOn(document, 'hasFocus').mockReturnValue(true)
    // Snapshots are only on when the IPC exists.
    ;(window.electronAPI as unknown as Record<string, unknown>).canvasSnapshot = { list: vi.fn(), capture: vi.fn() }
  })
  afterEach(() => {
    delete (window.electronAPI as unknown as Record<string, unknown>).canvasSnapshot
    setCaptureApi(undefined)
    setSnapshotEncoder(undefined)
    canvasContentStore.reset()
    document.elementFromPoint = originalFromPoint
    document.body.innerHTML = ''
    vi.restoreAllMocks()
  })

  it('captures the inset rect, encodes, stores and records the snapshot', async () => {
    const { el, full } = panelEl()
    document.elementFromPoint = () => full
    canvasContentStore.apply({ p1: 'live' })
    const capture = vi.fn(async () => ({ width: 1188, height: 794, pixelFormat: 'bgra' as const, bitmap: new Uint8Array(4), captureMs: 40 }))
    const put = vi.fn(async (info: { taskId: string }) => rec({ taskId: info.taskId, url: 'canvas-snapshot://img/new.webp' }))
    setCaptureApi({ capture, put } as never)
    setSnapshotEncoder(async () => new Uint8Array([1, 2, 3]))

    const ok = await captureTaskPanel({ taskId: 't1', panelId: 'p1', el, updatedAt: 'u1', panelWidth: 1020, panelHeight: 780, generation: () => 0 })
    expect(ok).toBe(true)
    expect(capture).toHaveBeenCalledWith({ x: 103, y: 100, width: 594, height: 397 }, null)
    expect(put.mock.calls[0][0]).toMatchObject({ taskId: 't1', updatedAt: 'u1', width: 1188, height: 794, captureZoom: 1, panelWidth: 1020 })
    expect(getSnapshotState('t1')?.snapshot?.url).toBe('canvas-snapshot://img/new.webp')
  })

  it('skips when the view is not live, the window is not focused, or content changed during the capture', async () => {
    const { el, full } = panelEl()
    document.elementFromPoint = () => full
    const capture = vi.fn(async () => ({ width: 10, height: 10, pixelFormat: 'bgra' as const, bitmap: new Uint8Array(4), captureMs: 1 }))
    const put = vi.fn(async () => rec())
    setCaptureApi({ capture, put } as never)
    setSnapshotEncoder(async () => new Uint8Array([1]))
    const job = { taskId: 't1', panelId: 'p1', el, updatedAt: 'u1', panelWidth: 1020, panelHeight: 780, generation: () => 0 }

    canvasContentStore.apply({ p1: 'warm' })
    expect(await captureTaskPanel(job)).toBe(false)

    canvasContentStore.apply({ p1: 'live' })
    vi.mocked(document.hasFocus).mockReturnValue(false)
    expect(await captureTaskPanel(job)).toBe(false)
    expect(capture).not.toHaveBeenCalled()

    vi.mocked(document.hasFocus).mockReturnValue(true)
    let gen = 0
    capture.mockImplementationOnce(async () => { gen++; return { width: 10, height: 10, pixelFormat: 'bgra' as const, bitmap: new Uint8Array(4), captureMs: 1 } })
    expect(await captureTaskPanel({ ...job, generation: () => gen })).toBe(false)
    expect(put).not.toHaveBeenCalled()
  })
})
