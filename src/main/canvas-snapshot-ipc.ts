import { BrowserWindow, ipcMain, net, protocol } from 'electron'
import { pathToFileURL } from 'url'
import { CanvasSnapshotDiskCache, type SnapshotInfo, type SnapshotMeta } from './canvas-snapshot-cache'

/**
 * IPC for canvas panel snapshots (experimental, Labs → "Canvas panel snapshots").
 *
 * - `canvasSnapshot:capture(rect, out)`: `webContents.capturePage(rect)` of the
 *   calling window (focused only), resized to `out` when given, returned as raw
 *   BGRA pixels; the renderer encodes WebP in a worker.
 * - `canvasSnapshot:put(info, webp)`: store a capture; the version is computed
 *   here from the task's updated_at and transcript max rev.
 * - `canvasSnapshot:list(entries)`: snapshot metadata + current version per task.
 * - images are served from the disk cache as `canvas-snapshot://img/<file>`.
 */

export const CANVAS_SNAPSHOT_SCHEME = 'canvas-snapshot'

export interface SnapshotVersionSource {
  getTranscriptMaxRev(taskId: string): number
}

export type RendererSnapshot = SnapshotMeta & { url: string }

export function snapshotVersion(updatedAt: string | null | undefined, maxRev: number): string {
  return `${updatedAt ?? ''}#${maxRev}`
}

export function snapshotUrl(meta: SnapshotMeta): string {
  return `${CANVAS_SNAPSHOT_SCHEME}://img/${meta.file}`
}

function int(value: unknown, min: number, max: number): number | null {
  const n = typeof value === 'number' && Number.isFinite(value) ? Math.round(value) : NaN
  return Number.isNaN(n) ? null : Math.min(max, Math.max(min, n))
}

export function registerCanvasSnapshotIpc(cache: CanvasSnapshotDiskCache, db: SnapshotVersionSource): void {
  const versionFor = (taskId: string, updatedAt: unknown) =>
    snapshotVersion(typeof updatedAt === 'string' ? updatedAt : null, db.getTranscriptMaxRev(taskId))

  ipcMain.handle('canvasSnapshot:capture', async (event, rect: unknown, out: unknown) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    if (!win || !win.isFocused() || win.isMinimized() || !win.isVisible()) return null
    const r = rect as Record<string, unknown> | null
    const x = int(r?.x, 0, 100000), y = int(r?.y, 0, 100000)
    const width = int(r?.width, 1, 8192), height = int(r?.height, 1, 8192)
    if (x == null || y == null || width == null || height == null) return null
    const started = performance.now()
    let image = await event.sender.capturePage({ x, y, width, height })
    if (image.isEmpty()) return null
    const o = out as Record<string, unknown> | null
    const ow = int(o?.width, 1, 8192), oh = int(o?.height, 1, 8192)
    const size = image.getSize()
    if (ow && oh && (size.width !== ow || size.height !== oh)) image = image.resize({ width: ow, height: oh, quality: 'good' })
    const final = image.getSize()
    const bitmap = image.toBitmap()
    return { width: final.width, height: final.height, pixelFormat: 'bgra' as const, bitmap, captureMs: performance.now() - started }
  })

  ipcMain.handle('canvasSnapshot:put', (_event, info: unknown, data: unknown) => {
    const i = info as Partial<SnapshotInfo> & { updatedAt?: unknown }
    if (!i || typeof i.taskId !== 'string' || !(data instanceof Uint8Array) || data.byteLength === 0) return null
    const meta = cache.put({
      taskId: i.taskId,
      version: versionFor(i.taskId, i.updatedAt),
      width: int(i.width, 1, 16384) ?? 1,
      height: int(i.height, 1, 16384) ?? 1,
      captureZoom: typeof i.captureZoom === 'number' ? i.captureZoom : 1,
      panelWidth: typeof i.panelWidth === 'number' ? i.panelWidth : 0,
      panelHeight: typeof i.panelHeight === 'number' ? i.panelHeight : 0,
    }, data)
    return { ...meta, url: snapshotUrl(meta) } satisfies RendererSnapshot
  })

  ipcMain.handle('canvasSnapshot:list', (_event, entries: unknown) => {
    const out: Record<string, { version: string; snapshot: RendererSnapshot | null }> = {}
    if (!Array.isArray(entries)) return out
    for (const entry of entries.slice(0, 500)) {
      const taskId = (entry as { taskId?: unknown })?.taskId
      if (typeof taskId !== 'string') continue
      const meta = cache.get(taskId)
      out[taskId] = {
        version: versionFor(taskId, (entry as { updatedAt?: unknown }).updatedAt),
        snapshot: meta ? { ...meta, url: snapshotUrl(meta) } : null,
      }
    }
    return out
  })

  ipcMain.handle('canvasSnapshot:clear', () => {
    cache.clear()
  })

  protocol.handle(CANVAS_SNAPSHOT_SCHEME, (request) => {
    try {
      const file = new URL(request.url).pathname.replace(/^\//, '')
      const path = cache.pathFor(file)
      if (!path) return new Response('Not found', { status: 404 })
      return net.fetch(pathToFileURL(path).href)
    } catch {
      return new Response('Internal error', { status: 500 })
    }
  })
}
