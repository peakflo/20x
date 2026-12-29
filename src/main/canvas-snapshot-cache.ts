import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'fs'
import { join } from 'path'
import { createHash } from 'crypto'

/**
 * Disk cache of canvas task-panel snapshots (experimental, Labs setting).
 *
 * One WebP per task (the latest capture), described in `index.json`. Each
 * capture gets a new file name, so the `canvas-snapshot://` URL changes with
 * it and the renderer's image cache never serves an old picture. The total
 * size is capped; the oldest captures are evicted first.
 */

export interface SnapshotInfo {
  taskId: string
  /** Content version the image shows: `${updated_at}#${transcript max rev}`. */
  version: string
  width: number
  height: number
  /** Canvas zoom when captured (text blurs when shown much larger). */
  captureZoom: number
  /** Panel size (canvas units) when captured; a resized panel is stale. */
  panelWidth: number
  panelHeight: number
}

export interface SnapshotMeta extends SnapshotInfo {
  file: string
  bytes: number
  capturedAt: number
}

export const SNAPSHOT_CACHE_CAP_BYTES = 200 * 1024 * 1024
const FILE_RE = /^[a-f0-9]{16}-\d+\.webp$/

export function snapshotFileName(taskId: string, capturedAt: number): string {
  return `${createHash('sha1').update(taskId).digest('hex').slice(0, 16)}-${capturedAt}.webp`
}

export class CanvasSnapshotDiskCache {
  private index: Map<string, SnapshotMeta> | null = null
  private lastStamp = 0

  constructor(
    private readonly dir: string,
    private readonly capBytes = SNAPSHOT_CACHE_CAP_BYTES,
    private readonly now: () => number = Date.now
  ) {}

  private load(): Map<string, SnapshotMeta> {
    if (this.index) return this.index
    const index = new Map<string, SnapshotMeta>()
    try {
      const raw = JSON.parse(readFileSync(join(this.dir, 'index.json'), 'utf8')) as SnapshotMeta[]
      for (const meta of Array.isArray(raw) ? raw : []) {
        if (meta && typeof meta.taskId === 'string' && FILE_RE.test(meta.file) && existsSync(join(this.dir, meta.file))) {
          index.set(meta.taskId, meta)
        }
      }
    } catch {
      // No index yet (or unreadable): start empty.
    }
    this.index = index
    return index
  }

  private save(): void {
    mkdirSync(this.dir, { recursive: true })
    const tmp = join(this.dir, 'index.json.tmp')
    writeFileSync(tmp, JSON.stringify([...this.load().values()]))
    renameSync(tmp, join(this.dir, 'index.json'))
  }

  private unlink(file: string): void {
    try {
      unlinkSync(join(this.dir, file))
    } catch {
      // Already gone.
    }
  }

  get(taskId: string): SnapshotMeta | undefined {
    return this.load().get(taskId)
  }

  totalBytes(): number {
    let total = 0
    for (const meta of this.load().values()) total += meta.bytes
    return total
  }

  /** Absolute path for a file served by the protocol, or null for anything not in the cache. */
  pathFor(file: string): string | null {
    if (!FILE_RE.test(file)) return null
    for (const meta of this.load().values()) if (meta.file === file) return join(this.dir, file)
    return null
  }

  put(info: SnapshotInfo, data: Uint8Array): SnapshotMeta {
    const index = this.load()
    mkdirSync(this.dir, { recursive: true })
    // Strictly increasing stamps keep file names unique within a millisecond.
    const capturedAt = Math.max(this.now(), this.lastStamp + 1)
    this.lastStamp = capturedAt
    const file = snapshotFileName(info.taskId, capturedAt)
    writeFileSync(join(this.dir, file), data)
    const previous = index.get(info.taskId)
    if (previous) this.unlink(previous.file)
    const meta: SnapshotMeta = { ...info, file, bytes: data.byteLength, capturedAt }
    index.delete(info.taskId)
    index.set(info.taskId, meta)
    this.evict(info.taskId)
    this.save()
    return meta
  }

  /** Drop the oldest captures until the cache fits its cap (never the one just written). */
  private evict(keep: string): void {
    const index = this.load()
    let total = this.totalBytes()
    if (total <= this.capBytes) return
    const oldest = [...index.values()].filter((m) => m.taskId !== keep).sort((a, b) => a.capturedAt - b.capturedAt)
    for (const meta of oldest) {
      if (total <= this.capBytes) break
      index.delete(meta.taskId)
      this.unlink(meta.file)
      total -= meta.bytes
    }
  }

  remove(taskId: string): void {
    const meta = this.load().get(taskId)
    if (!meta) return
    this.load().delete(taskId)
    this.unlink(meta.file)
    this.save()
  }

  clear(): void {
    for (const meta of this.load().values()) this.unlink(meta.file)
    this.load().clear()
    this.save()
  }
}
