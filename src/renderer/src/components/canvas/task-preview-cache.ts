import type { AgentMessage } from '@/stores/agent-store'

/**
 * Last few transcript lines per task, kept after a task panel's full view is
 * unmounted (agent-store drops the messages of unbound tasks). The canvas
 * shows them in the cheap preview while the full view is not mounted.
 */
export interface TaskPreviewLine {
  role: AgentMessage['role']
  text: string
}

const MAX_TASKS = 300
const MAX_LINES = 4
const MAX_CHARS = 320
const cache = new Map<string, TaskPreviewLine[]>()

export function previewLinesFrom(messages: readonly AgentMessage[]): TaskPreviewLine[] {
  const lines: TaskPreviewLine[] = []
  for (let i = messages.length - 1; i >= 0 && lines.length < MAX_LINES; i--) {
    const m = messages[i]
    if (m.role === 'system' || m.tool) continue
    const text = m.content.replace(/\s+/g, ' ').trim()
    if (!text) continue
    lines.push({ role: m.role, text: text.length > MAX_CHARS ? `${text.slice(0, MAX_CHARS)}…` : text })
  }
  return lines.reverse()
}

export function rememberTaskPreview(taskId: string, messages: readonly AgentMessage[]): void {
  if (messages.length === 0) return
  const lines = previewLinesFrom(messages)
  if (lines.length === 0) return
  cache.delete(taskId)
  cache.set(taskId, lines)
  while (cache.size > MAX_TASKS) {
    const oldest = cache.keys().next().value
    if (oldest === undefined) break
    cache.delete(oldest)
  }
}

export function getTaskPreview(taskId: string): TaskPreviewLine[] | undefined {
  return cache.get(taskId)
}

export function clearTaskPreviews(): void {
  cache.clear()
}
