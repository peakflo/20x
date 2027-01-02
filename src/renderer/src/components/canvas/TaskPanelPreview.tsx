import { memo, useCallback, useEffect, useSyncExternalStore, type CSSProperties } from 'react'
import { useTaskStore } from '@/stores/task-store'
import { getCanvasTaskStatusStyle } from './canvas-status-style'
import { getTaskPreview, requestTaskPreview, subscribeTaskPreview } from './task-preview-cache'
import { PreviewMarkdown } from './preview-markdown'

/**
 * Skip layout/paint of previews that are off screen (the canvas holds many).
 * Never set `visibility` here: the canvas stays mounted under
 * `visibility: hidden` while another view is shown, and a `visible` override
 * would paint the previews on top of that view.
 */
const PREVIEW_STYLE: CSSProperties = {
  contentVisibility: 'auto',
  containIntrinsicSize: 'auto 600px',
}

/**
 * Cheap stand-in for a task panel's full view (a few dozen DOM nodes instead
 * of thousands). Shown at once while the full view is not mounted or hidden:
 * off screen, zoomed out below CONTENT_LOD_ZOOM, or still queued to mount.
 *
 * A smaller, read-only copy of the transcript: the last user and agent
 * messages (no tool calls, progress or system lines), styled and aligned like
 * the live view's bubbles, newest at the bottom; older ones are clipped at the
 * top edge.
 */
export const TaskPanelPreview = memo(function TaskPanelPreview({ taskId, fallbackTitle }: { taskId: string; fallbackTitle?: string }) {
  const task = useTaskStore((s) => s.tasks.find((t) => t.id === taskId))
  const title = task?.title ?? fallbackTitle
  const status = task?.status
  const description = task?.description
  const updatedAt = task?.updated_at
  const style = getCanvasTaskStatusStyle(status)
  const subscribe = useCallback((listener: () => void) => subscribeTaskPreview(taskId, listener), [taskId])
  const lines = useSyncExternalStore(subscribe, () => getTaskPreview(taskId))
  // Tasks never opened in this session: fetch their last lines (batched).
  useEffect(() => requestTaskPreview(taskId, updatedAt), [taskId, updatedAt])
  // Completed tasks are not preloaded (see task-store): load this one, or its
  // preview stays blank until the full view mounts.
  const ensureTask = useTaskStore((s) => s.ensureTask)
  const taskMissing = !task
  useEffect(() => {
    if (taskMissing && typeof ensureTask === 'function') void ensureTask(taskId)
  }, [taskMissing, taskId, ensureTask])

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
        <div className="flex-1 min-h-0 overflow-hidden flex flex-col justify-end gap-3">
          {lines.map((line, i) => line.role === 'user' ? (
            <div key={i} data-canvas-preview-line="" data-role="user" className="shrink-0 flex justify-end">
              <div className="max-w-[90%] min-w-0 overflow-hidden rounded-md px-3 py-2 bg-secondary text-foreground">
                <PreviewMarkdown text={line.text} />
              </div>
            </div>
          ) : (
            <div key={i} data-canvas-preview-line="" data-role="assistant" className="shrink-0 w-full min-w-0 text-foreground/80 py-1">
              <PreviewMarkdown text={line.text} />
            </div>
          ))}
        </div>
      )}
    </div>
  )
})
