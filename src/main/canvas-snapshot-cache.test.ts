import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { CanvasSnapshotDiskCache, snapshotFileName, type SnapshotInfo } from './canvas-snapshot-cache'
import { snapshotUrl, snapshotVersion } from './canvas-snapshot-ipc'

const info = (taskId: string, version = 'v1'): SnapshotInfo => ({
  taskId, version, width: 200, height: 100, captureZoom: 1, panelWidth: 1020, panelHeight: 780,
})
const bytes = (n: number) => new Uint8Array(n).fill(7)

let dir: string
let clock: number
const now = () => clock

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'snapshots-'))
  clock = 1000
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const webps = () => readdirSync(dir).filter((f) => f.endsWith('.webp'))

describe('CanvasSnapshotDiskCache', () => {
  it('keeps the latest capture per task, in a new file each time, and deletes the old one', () => {
    const cache = new CanvasSnapshotDiskCache(dir, 1e9, now)
    const first = cache.put(info('t1', 'v1'), bytes(10))
    clock = 2000
    const second = cache.put(info('t1', 'v2'), bytes(20))
    expect(second.file).not.toBe(first.file)
    expect(cache.get('t1')).toMatchObject({ version: 'v2', bytes: 20, capturedAt: 2000 })
    expect(webps()).toEqual([second.file])
  })

  it('uses unique file names even within the same millisecond', () => {
    const cache = new CanvasSnapshotDiskCache(dir, 1e9, now)
    const a = cache.put(info('t1'), bytes(1))
    const b = cache.put(info('t1'), bytes(1))
    expect(a.file).not.toBe(b.file)
  })

  it('survives a restart (index on disk) and drops entries whose file is gone', () => {
    const cache = new CanvasSnapshotDiskCache(dir, 1e9, now)
    cache.put(info('t1'), bytes(10))
    const t2 = cache.put(info('t2'), bytes(10))
    rmSync(join(dir, t2.file))
    const reopened = new CanvasSnapshotDiskCache(dir, 1e9, now)
    expect(reopened.get('t1')?.version).toBe('v1')
    expect(reopened.get('t2')).toBeUndefined()
  })

  it('starts empty with an unreadable index', () => {
    writeFileSync(join(dir, 'index.json'), '{not json')
    expect(new CanvasSnapshotDiskCache(dir, 1e9, now).get('t1')).toBeUndefined()
  })

  it('evicts the oldest captures beyond the size cap, never the one just written', () => {
    const cache = new CanvasSnapshotDiskCache(dir, 25, now)
    cache.put(info('old'), bytes(10))
    clock = 2000
    cache.put(info('mid'), bytes(10))
    clock = 3000
    cache.put(info('new'), bytes(10))
    expect(cache.get('old')).toBeUndefined()
    expect(cache.get('mid')).toBeDefined()
    expect(cache.get('new')).toBeDefined()
    expect(cache.totalBytes()).toBe(20)
    expect(webps()).toHaveLength(2)

    clock = 4000
    cache.put(info('huge'), bytes(100))
    expect(cache.get('huge')).toBeDefined()
    expect(cache.get('mid')).toBeUndefined()
    expect(cache.get('new')).toBeUndefined()
  })

  it('serves only files it holds (no path traversal)', () => {
    const cache = new CanvasSnapshotDiskCache(dir, 1e9, now)
    const meta = cache.put(info('t1'), bytes(5))
    expect(cache.pathFor(meta.file)).toBe(join(dir, meta.file))
    expect(cache.pathFor('../index.json')).toBeNull()
    expect(cache.pathFor(snapshotFileName('other', 1))).toBeNull()
  })

  it('removes one task and clears everything', () => {
    const cache = new CanvasSnapshotDiskCache(dir, 1e9, now)
    const a = cache.put(info('a'), bytes(5))
    cache.put(info('b'), bytes(5))
    cache.remove('a')
    expect(existsSync(join(dir, a.file))).toBe(false)
    cache.clear()
    expect(cache.get('b')).toBeUndefined()
    expect(webps()).toEqual([])
  })
})

describe('snapshot versions and URLs', () => {
  it('versions by updated_at and transcript max rev', () => {
    expect(snapshotVersion('2026-01-01T00:00:00Z', 42)).toBe('2026-01-01T00:00:00Z#42')
    expect(snapshotVersion(null, 0)).toBe('#0')
    expect(snapshotVersion('a', 1)).not.toBe(snapshotVersion('a', 2))
  })

  it('serves images from the canvas-snapshot scheme', () => {
    const cache = new CanvasSnapshotDiskCache(dir, 1e9, now)
    const meta = cache.put(info('t1'), bytes(5))
    expect(snapshotUrl(meta)).toBe(`canvas-snapshot://img/${meta.file}`)
  })
})
