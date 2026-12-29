import { useCallback, useEffect } from 'react'
import { TaskWorkspace, type TaskWorkspaceLayout } from '@/components/tasks/TaskWorkspace'
import { useCanvasStore, DEFAULT_PANEL_WIDTH, DEFAULT_PANEL_HEIGHT, openArtifactPanel } from '@/stores/canvas-store'
import { useTaskStore } from '@/stores/task-store'
import { useAgentStore } from '@/stores/agent-store'
import { useUIStore } from '@/stores/ui-store'
import { useTaskCompletion } from '@/hooks/use-task-completion'
import type { FileAttachment } from '@/types'
import type { Artifact } from '@shared/artifacts'
import { rememberTaskPreview } from './task-preview-cache'

interface TaskPanelContentProps {
  panelId: string
  taskId: string
  /** Controlled layout from CanvasPanel title bar */
  panelLayout?: TaskWorkspaceLayout
}

/**
 * Embeds the full TaskWorkspace inside a canvas panel.
 * Self-contained: fetches its own task from the store and provides all callbacks.
 */
export function TaskPanelContent({ panelId, taskId, panelLayout = 'both' }: TaskPanelContentProps) {
  const task = useTaskStore((s) => s.tasks.find((t) => t.id === taskId))
  // Completed history is not preloaded; a panel for a completed task loads it.
  const ensureTask = useTaskStore((s) => s.ensureTask)
  const taskMissing = !task
  useEffect(() => {
    if (taskMissing) void ensureTask(taskId)
  }, [taskMissing, taskId, ensureTask])
  // Keep the last transcript lines for the canvas preview, which is shown
  // once this full view is unmounted (agent-store then drops the messages).
  useEffect(() => {
    let last = useAgentStore.getState().sessions.get(taskId)?.messages
    if (last) rememberTaskPreview(taskId, last)
    return useAgentStore.subscribe((state) => {
      const messages = state.sessions.get(taskId)?.messages
      if (!messages || messages === last) return
      last = messages
      rememberTaskPreview(taskId, messages)
    })
  }, [taskId])
  const agents = useAgentStore((s) => s.agents)
  const updateTask = useTaskStore((s) => s.updateTask)
  const updatePanel = useCanvasStore((s) => s.updatePanel)
  const addPanel = useCanvasStore((s) => s.addPanel)
  const addEdge = useCanvasStore((s) => s.addEdge)
  const bringToFront = useCanvasStore((s) => s.bringToFront)
  // Per-action selectors: a selector-less useStore() subscribes to the whole
  // store, so every ui-store change (modals, filters, sidebar) would re-render
  // every canvas task panel's entire TaskWorkspace tree.
  const openEditModal = useUIStore((s) => s.openEditModal)
  const openDeleteModal = useUIStore((s) => s.openDeleteModal)
  // Completion is server-confirmed through the shared hook (same for every source).
  const { requestComplete, completionDialog } = useTaskCompletion()

  const handleEdit = useCallback(() => {
    if (task) openEditModal(task.id)
  }, [task, openEditModal])

  const handleDelete = useCallback(() => {
    if (task) openDeleteModal(task.id)
  }, [task, openDeleteModal])

  const handleUpdateAttachments = useCallback(
    async (attachments: FileAttachment[]) => {
      if (task) await updateTask(task.id, { attachments })
    },
    [task, updateTask]
  )

  const handleUpdateOutputFields = useCallback(
    async (output_fields: unknown[]) => {
      if (task) await updateTask(task.id, { output_fields } as Record<string, unknown>)
    },
    [task, updateTask]
  )

  const handleCompleteTask = useCallback(async (completeAtSource?: boolean) => {
    if (task) await requestComplete(task.id, { completeAtSource })
  }, [task, requestComplete])

  const handleAssignAgent = useCallback(
    async (tid: string, agentId: string | null) => {
      await updateTask(tid, { agent_id: agentId })
    },
    [updateTask]
  )

  const handleUpdateTask = useCallback(
    async (tid: string, data: Record<string, unknown>) => {
      await updateTask(tid, data)
    },
    [updateTask]
  )

  const handleNavigateToTask = useCallback(
    (tid: string) => {
      const targetTask = useTaskStore.getState().tasks.find((candidate) => candidate.id === tid)
      if (!targetTask) return

      updatePanel(panelId, {
        refId: targetTask.id,
        title: targetTask.title,
      })
      useTaskStore.getState().selectTask(targetTask.id)
    },
    [panelId, updatePanel]
  )

  // Open a subtask as a separate window (a new task panel) on the canvas,
  // rather than replacing the current panel. Positions the new panel to the
  // right of this one and links them with an edge. If the subtask is already
  // open, bring its panel to the front instead of duplicating it.
  const handleOpenSubtaskInWindow = useCallback(
    (tid: string) => {
      const targetTask = useTaskStore.getState().tasks.find((candidate) => candidate.id === tid)
      if (!targetTask) return

      const { panels } = useCanvasStore.getState()

      const existing = panels.find((p) => p.type === 'task' && p.refId === tid)
      if (existing) {
        bringToFront(existing.id)
        return
      }

      const currentPanel = panels.find((p) => p.id === panelId)
      const gap = 40
      const newX = currentPanel ? currentPanel.x + currentPanel.width + gap : 0
      const newY = currentPanel ? currentPanel.y : 0

      const newId = addPanel({
        type: 'task',
        title: targetTask.title,
        refId: targetTask.id,
        x: newX,
        y: newY,
        width: DEFAULT_PANEL_WIDTH,
        height: DEFAULT_PANEL_HEIGHT,
      })

      if (newId) addEdge(panelId, newId)
    },
    [panelId, addPanel, addEdge, bringToFront]
  )

  // Open a task artifact as its own canvas panel, linked to this task panel
  // by an artifact edge. Other task panels can then be connected to it so
  // their agents can read it (see canvas_artifact_* MCP tools).
  const handleOpenArtifactInWindow = useCallback(
    (artifact: Artifact) => {
      openArtifactPanel(panelId, { id: artifact.id, taskId: artifact.taskId, title: artifact.title })
    },
    [panelId]
  )

  if (!task) {
    return (
      <div className="flex items-center justify-center h-full text-muted-foreground/50 text-xs">
        Task not found or deleted
      </div>
    )
  }

  return (
    <div className="h-full select-text">
      {completionDialog}
      <TaskWorkspace
        task={task}
        agents={agents}
        onEdit={handleEdit}
        onDelete={handleDelete}
        onUpdateAttachments={handleUpdateAttachments}
        onUpdateOutputFields={handleUpdateOutputFields}
        onCompleteTask={handleCompleteTask}
        onAssignAgent={handleAssignAgent}
        onUpdateTask={handleUpdateTask}
        onNavigateToTask={handleNavigateToTask}
        onOpenSubtaskInWindow={handleOpenSubtaskInWindow}
        onOpenArtifactInWindow={handleOpenArtifactInWindow}
        panelLayout={panelLayout}
        markSeenWhenOpen={false}
      />
    </div>
  )
}
