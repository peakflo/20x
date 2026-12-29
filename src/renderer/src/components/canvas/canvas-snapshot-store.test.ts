import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import {
  clearSnapshotStore,
  flushSnapshotRequests,
  getSnapshotState,
  hasFreshSnapshot,
  isStale,
  recordSnapshot,
  requestSnapshotInfo,
  setSnapshotApi,
  subscribeAnySnapshot,
  subscribeSnapshot,
} from './canvas-snapshot-store'
import type { CanvasSnapshotRecord } from '@/types/electron'

const record = (taskId: string, version: string, url = `canvas-snapshot://img/${taskId}-${version}.webp`): CanvasSnapshotRecord => ({
  taskId, version, url, width: 200, height: 100, captureZoom: 1, panelWidth: 1020, panelHeight: 780, file: 'x', bytes: 1, capturedAt: 1,
})

describe('canvas snapshot store', () => {
  let list: ReturnType<typeof vi.fn>
  let current: Record<string, string>
  let stored: Record<string, CanvasSnapshotRecord | null>

  beforeEach(() => {
    clearSnapshotStore()
    current = {}
    stored = {}
    list = vi.fn(async (entries: Array<{ taskId: string; updatedAt?: string | null }>) =>
      Object.fromEntries(entries.map((e) => [e.taskId, { version: current[e.taskId] ?? `${e.updatedAt}#0`, snapshot: stored[e.taskId] ?? null }])))
    setSnapshotApi({ list } as never)
  })
  afterEach(() => {
    setSnapshotApi(undefined)
    clearSnapshotStore()
  })

  it('batches the tasks asked for together into one call and is fresh when the versions match', async () => {
    stored.a = record('a', 'u1#0')
    requestSnapshotInfo('a', 'u1')
    requestSnapshotInfo('b', 'u1')
    requestSnapshotInfo('a', 'u1')
    await flushSnapshotRequests()
    expect(list).toHaveBeenCalledTimes(1)
    expect(list.mock.calls[0][0]).toEqual([{ taskId: 'a', updatedAt: 'u1' }, { taskId: 'b', updatedAt: 'u1' }])
    expect(getSnapshotState('a')).toMatchObject({ version: 'u1#0', stale: false })
    expect(hasFreshSnapshot('a')).toBe(true)
    expect(getSnapshotState('b')).toMatchObject({ snapshot: null, version: 'u1#0', stale: false })
    expect(hasFreshSnapshot('b')).toBe(false)
  })

  it('marks the snapshot stale when the task changed after the capture', async () => {
    stored.a = record('a', 'u1#0')
    requestSnapshotInfo('a', 'u1')
    await flushSnapshotRequests()
    expect(hasFreshSnapshot('a')).toBe(true)

    requestSnapshotInfo('a', 'u2')
    await flushSnapshotRequests()
    expect(getSnapshotState('a')).toMatchObject({ version: 'u2#0', stale: true })
    expect(hasFreshSnapshot('a')).toBe(false)
  })

  it('treats a transcript change (same updated_at, newer rev) as stale', async () => {
    stored.a = record('a', 'u1#5')
    current.a = 'u1#9'
    requestSnapshotInfo('a', 'u1')
    await flushSnapshotRequests()
    expect(getSnapshotState('a')?.stale).toBe(true)
  })

  it('does not ask again for the same updated_at', async () => {
    requestSnapshotInfo('a', 'u1')
    await flushSnapshotRequests()
    requestSnapshotInfo('a', 'u1')
    await flushSnapshotRequests()
    expect(list).toHaveBeenCalledTimes(1)
  })

  it('a new capture replaces the task entry (keyed by task, versioned) and notifies', async () => {
    requestSnapshotInfo('a', 'u1')
    await flushSnapshotRequests()
    const heard = vi.fn()
    const any = vi.fn()
    const off = subscribeSnapshot('a', heard)
    const offAny = subscribeAnySnapshot(any)
    recordSnapshot('a', record('a', 'u1#0'))
    expect(getSnapshotState('a')?.snapshot?.url).toBe('canvas-snapshot://img/a-u1#0.webp')
    expect(hasFreshSnapshot('a')).toBe(true)
    expect(heard).toHaveBeenCalledTimes(1)
    expect(any).toHaveBeenCalledTimes(1)
    // Same state again: no notification.
    recordSnapshot('a', record('a', 'u1#0'))
    expect(heard).toHaveBeenCalledTimes(1)
    off()
    offAny()
  })

  it('keeps at most 400 tasks in memory, dropping the least recently stored', () => {
    for (let i = 0; i < 401; i++) recordSnapshot(`t${i}`, record(`t${i}`, 'v'))
    expect(getSnapshotState('t0')).toBeUndefined()
    expect(getSnapshotState('t1')).toBeDefined()
    expect(getSnapshotState('t400')).toBeDefined()
  })

  it('retries after a failed call and does nothing without the IPC', async () => {
    list.mockRejectedValueOnce(new Error('down'))
    requestSnapshotInfo('a', 'u1')
    await flushSnapshotRequests()
    expect(getSnapshotState('a')).toBeUndefined()
    requestSnapshotInfo('a', 'u1')
    await flushSnapshotRequests()
    expect(getSnapshotState('a')).toBeDefined()

    setSnapshotApi(null)
    requestSnapshotInfo('b', 'u1')
    await flushSnapshotRequests()
    expect(getSnapshotState('b')).toBeUndefined()
  })

  it('isStale only compares known versions', () => {
    const s = record('a', 'v1')
    expect(isStale(s, 'v1')).toBe(false)
    expect(isStale(s, 'v2')).toBe(true)
    expect(isStale(s, null)).toBe(false)
    expect(isStale(null, 'v2')).toBe(false)
  })
})
