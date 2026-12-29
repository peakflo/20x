import { memo, useCallback, useEffect, useState, useSyncExternalStore, type CSSProperties } from 'react'
import { useTaskStore } from '@/stores/task-store'
import { useCanvasStore } from '@/stores/canvas-store'
import { TaskStatus } from '@/types'
import { getSnapshotState, requestSnapshotInfo, subscribeSnapshot } from './canvas-snapshot-store'
import { SNAPSHOT_INSET } from './canvas-snapshot-capture'

const IMG_STYLE: CSSProperties = {
  position: 'absolute',
  left: SNAPSHOT_INSET,
  right: SNAPSHOT_INSET,
  top: 0,
  bottom: SNAPSHOT_INSET,
  width: `calc(100% - ${SNAPSHOT_INSET * 2}px)`,
  height: `calc(100% - ${SNAPSHOT_INSET}px)`,
  objectFit: 'cover',
  objectPosition: 'left top',
}

/** The snapshot no longer matches the task: content changed, the task is running, or the panel was resized. */
export function snapshotLooksStale(input: { stale: boolean; running: boolean; resized: boolean }): boolean {
  return input.stale || input.running || input.resized
}

/**
 * A task panel's cached image (experimental, Labs → "Canvas panel snapshots").
 * Sits above the text preview and the live view; globals.css fades it out
 * once the live view is shown. A click on the image selects the panel, which
 * mounts its live view.
 */
export const TaskPanelSnapshot = memo(function TaskPanelSnapshot({ taskId, panelId, panelWidth, panelHeight }: {
  taskId: string
  panelId: string
  panelWidth: number
  panelHeight: number
}) {
  const updatedAt = useTaskStore((s) => s.tasks.find((t) => t.id === taskId)?.updated_at)
  const running = useTaskStore((s) => s.tasks.find((t) => t.id === taskId)?.status === TaskStatus.AgentWorking)
  const subscribe = useCallback((listener: () => void) => subscribeSnapshot(taskId, listener), [taskId])
  const state = useSyncExternalStore(subscribe, () => getSnapshotState(taskId))
  useEffect(() => requestSnapshotInfo(taskId, updatedAt ?? null), [taskId, updatedAt])
  const [loadedUrl, setLoadedUrl] = useState<string | null>(null)

  const snapshot = state?.snapshot
  if (!snapshot) return null
  const resized = Math.abs(snapshot.panelWidth - panelWidth) > 1 || Math.abs(snapshot.panelHeight - panelHeight) > 1
  const stale = snapshotLooksStale({ stale: !!state?.stale, running, resized })
  const select = (e: React.MouseEvent) => {
    if (e.button !== 0) return
    e.stopPropagation()
    useCanvasStore.getState().bringToFront(panelId)
    useCanvasStore.getState().setSelectedPanelId(panelId)
  }
  return (
    <div
      data-canvas-snapshot=""
      data-canvas-snapshot-loaded={loadedUrl === snapshot.url ? '' : undefined}
      data-canvas-snapshot-stale={stale ? 'true' : undefined}
      className="absolute inset-0 overflow-hidden select-none"
      onMouseDown={select}
      title={stale ? 'Snapshot — the task changed since. Click to open the live view.' : 'Snapshot. Click to open the live view.'}
    >
      <img
        src={snapshot.url}
        alt=""
        draggable={false}
        decoding="async"
        style={IMG_STYLE}
        onLoad={() => setLoadedUrl(snapshot.url)}
      />
      {stale && (
        <span className="absolute right-3 bottom-3 rounded bg-black/60 px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wide text-white/80">
          outdated
        </span>
      )}
    </div>
  )
})
