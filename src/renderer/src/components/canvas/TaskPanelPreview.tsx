import { memo, useCallback, useEffect, useSyncExternalStore, type CSSProperties } from 'react'
import { useTaskStore } from '@/stores/task-store'
import { getCanvasTaskStatusStyle } from './canvas-status-style'
import { getTaskPreview, requestTaskPreview, subscribeTaskPreview } from './task-preview-cache'

/** Skip layout/paint of previews that are off screen (the canvas holds many). */
const PREVIEW_STYLE: CSSProperties = {
  visibility: 'visible',
  contentVisibility: 'auto',
  containIntrinsicSize: 'auto 600px',
}

/**
 * Cheap stand-in for a task panel's full view (a few dozen DOM nodes instead
 * of thousands). Shown at once while the full view is not mounted or hidden:
 * off screen, zoomed out below CONTENT_LOD_ZOOM, or still queued to mount.
 * Large type so it stays readable when zoomed out.
 */
export const TaskPanelPreview = memo(function TaskPanelPreview({ taskId }: { taskId: string }) {
  const title = useTaskStore((s) => s.tasks.find((t) => t.id === taskId)?.title)
  const status = useTaskStore((s) => s.tasks.find((t) => t.id === taskId)?.status)
  const description = useTaskStore((s) => s.tasks.find((t) => t.id === taskId)?.description)
  const updatedAt = useTaskStore((s) => s.tasks.find((t) => t.id === taskId)?.updated_at)
  const style = getCanvasTaskStatusStyle(status)
  const subscribe = useCallback((listener: () => void) => subscribeTaskPreview(taskId, listener), [taskId])
  const lines = useSyncExternalStore(subscribe, () => getTaskPreview(taskId))
  // Tasks never opened in this session: fetch their last lines (batched).
  useEffect(() => requestTaskPreview(taskId, updatedAt), [taskId, updatedAt])

  return (
    <div
      data-canvas-preview="true"
      aria-hidden="true"
      className="absolute inset-0 overflow-hidden px-6 py-5 flex flex-col gap-4 bg-[var(--canvas-panel)] pointer-events-none select-none"
      style={PREVIEW_STYLE}
    >
      <div className="flex items-center gap-3 min-w-0">
        {style && <span className={`shrink-0 text-sm font-medium uppercase px-2 py-0.5 rounded ${style.color}`}>{style.label}</span>}
        <span className="text-2xl font-semibold text-foreground truncate">{title ?? ''}</span>
      </div>
      {description && <p className="text-base text-muted-foreground line-clamp-3 whitespace-pre-line">{description}</p>}
      {lines && lines.length > 0 && (
        <div className="flex flex-col gap-3 min-h-0">
          {lines.map((line, i) => (
            <p
              key={i}
              data-canvas-preview-line=""
              className={`text-base leading-6 line-clamp-3 ${line.role === 'user' ? 'self-end max-w-[80%] rounded-xl bg-muted/40 px-3 py-2 text-foreground' : 'text-foreground/80'}`}
            >
              {line.text}
            </p>
          ))}
        </div>
      )}
    </div>
  )
})
