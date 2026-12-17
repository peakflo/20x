import { getSourceCompletionDescription, getTaskSourceName } from '@shared/task-completion'
import { useMemo, useCallback, useEffect, useState, useRef } from 'react'
import { isTaskClosed, TASK_STATUSES, TaskStatus } from '@shared/constants'
import { countSubtasksByFilter, filterSubtasks, SUBTASK_FILTERS, type SubtaskFilter } from '@shared/subtask-filter'
import { isAgentConfigured, getAgentConfigIssue } from '@shared/agent-utils'
import { harnessInstanceDisplayName, type HarnessInstanceView } from '@shared/harness-instances'
import { CollapsibleDescription } from '../components/CollapsibleDescription'
import { useTaskStore, type Task, type TaskAttachment } from '../stores/task-store'
import { ScadAttachmentEditor } from '@/components/artifacts/viewers/ScadAttachmentEditor'
import { useAgentStore, SessionStatus } from '../stores/agent-store'
import { api } from '../api/client'
import { useSessionControls } from '../hooks/useSessionControls'
import { useMarkReviewSeen } from '../hooks/useMarkReviewSeen'
import { Badge } from '../components/Badge'
import { PriorityBadge } from '../components/PriorityBadge'
import { TaskStatusDot } from '../components/TaskStatusDot'
import { MessageActivityGroup, MessageBubble, isCompactActivityMessage } from '../components/MessageBubble'
import { ArtifactCard } from '../components/ArtifactCard'
import { RemoteTaskBanner } from '../components/RemoteTaskBanner'
import { RemoteApprovalCard, type RemoteApprovalRequest } from '../components/RemoteApprovalCard'
import { useRemoteTaskStore } from '../stores/remote-task-store'
import { useArtifactStore } from '../stores/artifact-store'
import { cn, formatDate, isOverdue, formatRelativeDate, formatRelativeFuture, STATUS_VARIANT, STATUS_DOT_COLORS } from '../lib/utils'
import type { Route } from '../App'

function ParentTaskContextMobile({ parentTask, onNavigate }: { parentTask: Task; onNavigate: (route: Route) => void }) {
  const [isExpanded, setIsExpanded] = useState(false)

  return (
    <div className="border-b border-border/30 bg-accent/30">
      <div className="flex items-center gap-1">
        <button
          onClick={() => setIsExpanded(!isExpanded)}
          className="flex-1 flex items-center gap-2 px-4 py-2.5 text-left active:opacity-60"
        >
          <svg className={cn("h-3 w-3 text-muted-foreground shrink-0 transition-transform", isExpanded && "rotate-90")} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="m9 18 6-6-6-6" />
          </svg>
          <span className="text-xs text-muted-foreground shrink-0">Parent task:</span>
          <span className="text-sm truncate">{parentTask.title}</span>
        </button>
        <button
          onClick={() => onNavigate({ page: 'detail', taskId: parentTask.id })}
          className="shrink-0 mr-3 px-2 py-1 text-xs text-muted-foreground active:opacity-60 flex items-center gap-1"
        >
          <svg className="h-3 w-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="m15 18-6-6 6-6" />
          </svg>
          Go to parent
        </button>
      </div>
      {isExpanded && (
        <div className="px-4 pb-3 space-y-2.5 border-t border-border/30">
          <div className="flex items-center gap-2 pt-2.5 flex-wrap">
            <TaskStatusDot status={parentTask.status} />
            {STATUS_VARIANT[parentTask.status] && (
              <Badge variant={STATUS_VARIANT[parentTask.status].variant}>{STATUS_VARIANT[parentTask.status].label}</Badge>
            )}
            <PriorityBadge priority={parentTask.priority} />
            {parentTask.type !== 'general' && (
              <Badge variant={parentTask.type === 'coding' ? 'blue' : parentTask.type === 'review' ? 'teal' : 'default'}>
                {parentTask.type}
              </Badge>
            )}
          </div>
          {parentTask.description && (
            <CollapsibleDescription
              taskId={parentTask.id}
              description={parentTask.description}
              size="sm"
            />
          )}
          {parentTask.labels && parentTask.labels.length > 0 && (
            <div className="flex flex-wrap gap-1">
              {parentTask.labels.map((label) => (
                <Badge key={label} variant="blue" className="text-[10px]">{label}</Badge>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  )
}

export function TaskDetailPage({ taskId, onNavigate }: { taskId: string; onNavigate: (route: Route) => void }) {
  const task = useTaskStore((s) => s.tasks.find((t) => t.id === taskId))
  const updateTask = useTaskStore((s) => s.updateTask)
  const completeTask = useTaskStore((s) => s.completeTask)
  // Opening a task in review for a moment marks it seen (shared with desktop).
  useMarkReviewSeen(task)
  const agents = useAgentStore((s) => s.agents)
  // Read-only account labels (harness instances) for the agent menu.
  const [harnessInstances, setHarnessInstances] = useState<HarnessInstanceView[]>([])
  useEffect(() => {
    let cancelled = false
    Promise.resolve()
      .then(() => api.harnessInstances.list())
      .then((list) => { if (!cancelled) setHarnessInstances(list) })
      .catch(() => {})
    return () => { cancelled = true }
  }, [])
  const accountLabelOf = (agent: { config?: { harness_instance_id?: string } }): string | null => {
    const id = agent.config?.harness_instance_id
    const instance = id ? harnessInstances.find((i) => i.id === id) : undefined
    return instance ? harnessInstanceDisplayName(instance.harness_type, instance.label) : null
  }
  const skills = useAgentStore((s) => s.skills)
  const session = useAgentStore((s) => s.sessions.get(taskId))
  // Enterprise runner sync state (null for local tasks). Fed by the
  // `enterprise-runners:task-state` WebSocket event and loaded once on open.
  const remote = useRemoteTaskStore((s) => s.states[taskId]) ?? null
  const loadRemote = useRemoteTaskStore((s) => s.load)
  useEffect(() => { void loadRemote(taskId) }, [taskId, loadRemote])
  const remoteApproval = useMemo<RemoteApprovalRequest | null>(() => {
    if (!remote || !session) return null
    const msgs = session.messages
    for (let i = msgs.length - 1; i >= 0; i--) {
      const m = msgs[i]
      if (m.partType !== 'question' || !m.tool?.questions) continue
      if (msgs.slice(i + 1).some((x) => x.role === 'user')) return null
      const q = m.tool.questions[0]
      return {
        requestId: m.tool.requestId,
        kind: m.tool.name === 'permission' ? 'approval' : 'question',
        text: q?.question || m.content,
        options: q?.options?.map((o) => ({ label: o.label })),
        runnerName: remote.runnerName,
        requestedAtMs: m.timestamp instanceof Date ? m.timestamp.getTime() : Date.now()
      }
    }
    return null
  }, [remote, session])
  const answerRemote = useCallback(async (approved: boolean, message?: string) => {
    if (!session?.sessionId || !remoteApproval) return
    await api.sessions.approve(session.sessionId, approved, message, remoteApproval.kind === 'approval' ? 'permission' : 'question', remoteApproval.requestId)
  }, [session?.sessionId, remoteApproval])
  const initSession = useAgentStore((s) => s.initSession)
  const endSession = useAgentStore((s) => s.endSession)

  // Session feedback is collected before the completion request.
  const [completeModal, setCompleteModal] = useState<{ withFeedback: boolean } | null>(null)
  const [completionError, setCompletionError] = useState<string | null>(null)
  const [completionBusy, setCompletionBusy] = useState(false)
  const completionBusyRef = useRef(false)
  const [activeSection, setActiveSection] = useState<'details' | 'artifacts' | 'subtasks'>('details')
  const [subtaskFilter, setSubtaskFilter] = useState<SubtaskFilter>('all')
  const [subtaskQuery, setSubtaskQuery] = useState('')
  const [openScad, setOpenScad] = useState<TaskAttachment | null>(null)
  const [agentMenuOpen, setAgentMenuOpen] = useState(false)
  const agentMenuRef = useRef<HTMLDivElement>(null)
  const artifactsByTask = useArtifactStore((s) => s.artifactsByTask)
  const hydrateArtifacts = useArtifactStore((s) => s.hydrate)
  const artifactLoadingTaskIds = useArtifactStore((s) => s.loadingTaskIds)
  const artifacts = artifactsByTask.get(taskId) || []
  const artifactsLoading = artifactLoadingTaskIds.has(taskId)
  const { handleStart: _startSession, handleResume: _resumeSession, handleStop: _stopSession, busyRef } = useSessionControls(taskId)

  useEffect(() => {
    if (!agentMenuOpen) return
    const close = (event: PointerEvent) => {
      if (!agentMenuRef.current?.contains(event.target as Node)) setAgentMenuOpen(false)
    }
    window.addEventListener('pointerdown', close)
    return () => window.removeEventListener('pointerdown', close)
  }, [agentMenuOpen])

  useEffect(() => {
    if (task) void hydrateArtifacts(taskId)
  }, [hydrateArtifacts, task, taskId])

  // Session is already synced and running (from desktop or elsewhere)
  const isSessionRunning = session?.sessionId && (session.status === SessionStatus.WORKING || session.status === SessionStatus.WAITING_APPROVAL)

  const handleAssignAgent = useCallback(async (agentId: string | null) => {
    if (!task) return
    await updateTask(task.id, { agent_id: agentId || null })
  }, [task, updateTask])

  const handleTriage = useCallback(async () => {
    if (!task || task.agent_id || busyRef.current) return
    const defaultAgent = agents.find((a) => a.is_default) || agents[0]
    if (!defaultAgent) return
    busyRef.current = true
    try {
      await updateTask(task.id, { status: TaskStatus.Triaging })
      initSession(task.id, '', defaultAgent.id)
      const { sessionId } = await api.sessions.start(defaultAgent.id, task.id)
      initSession(task.id, sessionId, defaultAgent.id)
    } catch (e) {
      console.error('Failed to triage:', e)
      endSession(task.id)
      await updateTask(task.id, { status: TaskStatus.NotStarted })
    } finally {
      busyRef.current = false
    }
  }, [task, agents, updateTask, initSession, endSession])

  const handleUpdateSkillIds = useCallback(async (ids: string[] | null) => {
    if (!task) return
    await updateTask(task.id, { skill_ids: ids })
  }, [task, updateTask])

  const handleRemoveRepo = useCallback(async (repo: string) => {
    if (!task) return
    await updateTask(task.id, { repos: task.repos.filter((r) => r !== repo) })
  }, [task, updateTask])

  const handleReorderSubtasks = useCallback(async (orderedIds: string[]) => {
    if (!task) return
    try {
      await api.tasks.reorderSubtasks(task.id, orderedIds)
    } catch (err) {
      console.error('[TaskDetailPage] Failed to reorder subtasks:', err)
    }
  }, [task])

  // Session controls (shared hook provides double-click protection and rollback)
  const handleStart = useCallback(() => {
    if (task?.agent_id) _startSession(task.agent_id)
  }, [task?.agent_id, _startSession])

  const handleResume = useCallback(() => {
    if (task?.agent_id && task?.session_id) _resumeSession(task.agent_id, task.session_id)
  }, [task?.agent_id, task?.session_id, _resumeSession])

  const handleStop = useCallback(() => {
    if (session?.sessionId) _stopSession(session.sessionId)
  }, [session?.sessionId, _stopSession])

  // Match desktop behavior: once an explicit completion moves a learning task
  // to Completed, terminate the learning session but keep its transcript.
  const previousTaskStatusRef = useRef(task?.status)
  useEffect(() => {
    const previousStatus = previousTaskStatusRef.current
    previousTaskStatusRef.current = task?.status
    if (session?.sessionId && task?.status === TaskStatus.Completed && previousStatus !== TaskStatus.Completed) {
      void _stopSession(session.sessionId)
    }
  }, [task?.status, session?.sessionId, _stopSession])

  const completeTaskNow = useCallback(async (t: Task, completeAtSource = true) => {
    if (completionBusyRef.current) return
    completionBusyRef.current = true
    setCompletionBusy(true)
    setCompletionError(null)
    try {
      await completeTask(t.id, completeAtSource)
      setCompleteModal(null)
    } catch (error) {
      setCompletionError(error instanceof Error ? error.message : 'The task could not be completed.')
    } finally {
      completionBusyRef.current = false
      setCompletionBusy(false)
    }
  }, [completeTask])

  const handleCompleteTask = useCallback(async () => {
    if (!task) return
    setCompletionError(null)
    const withFeedback = !!task.agent_id &&
      (!!task.session_id || (!!session?.sessionId && session.messages.length > 0))
    if (withFeedback || task.source_id) setCompleteModal({ withFeedback })
    else await completeTaskNow(task)
  }, [task, session, completeTaskNow])

  const handleFeedbackSubmit = useCallback(async (rating: number, comment: string, completeAtSource: boolean) => {
    if (!task?.agent_id || completionBusyRef.current) return
    completionBusyRef.current = true
    setCompletionBusy(true)
    setCompletionError(null)
    try {
      const saved = await updateTask(task.id, {status: TaskStatus.AgentLearning, feedback_rating: rating,
        feedback_comment: comment || null, complete_at_source: completeAtSource})
      if (!saved) throw new Error('Could not save feedback. Try again.')
      // An idle session can still have an ID in the mobile store. Resume its
      // durable session before sending feedback to avoid a stale live handle.
      const liveSession = session?.status === SessionStatus.WORKING || session?.status === SessionStatus.WAITING_APPROVAL
      let sessionId = liveSession ? session?.sessionId : null
      if (!sessionId && task.session_id) {
        sessionId = (await api.sessions.resume(task.session_id, task.agent_id, task.id)).sessionId
      }
      if (!sessionId) sessionId = (await api.sessions.start(task.agent_id, task.id, true)).sessionId
      initSession(task.id, sessionId, task.agent_id)
      await api.sessions.send(sessionId,
        `User rated this session ${rating}/5. Comment: "${comment}". Review the session and update skills in .agents/skills/. Update confidence, uses, lastUsed, and tags for useful skills. Create skills for new reusable patterns.`,
        task.id, task.agent_id)
      setCompleteModal(null)
    } catch (error) {
      if (useTaskStore.getState().tasks.find((t) => t.id === task.id)?.status === TaskStatus.AgentLearning) {
        await updateTask(task.id, { status: TaskStatus.ReadyForReview })
      }
      setCompletionError(error instanceof Error ? error.message : 'Could not start the learning session.')
    } finally {
      completionBusyRef.current = false
      setCompletionBusy(false)
    }
  }, [task, session, updateTask, initSession])

  const handleFeedbackSkip = useCallback(async (completeAtSource: boolean) => {
    if (!task) return
    await completeTaskNow(task, completeAtSource)
  }, [task, completeTaskNow])

  // Skills available for this agent — must be before conditional return (Rules of Hooks)
  const agentSkills = useMemo(() => {
    if (!task?.agent_id) return []
    return skills.filter((s) => !s.agent_id || s.agent_id === task.agent_id)
  }, [skills, task?.agent_id])

  // Subtasks and parent task — derive via useMemo from stable store ref.
  // IMPORTANT: Do NOT use .filter() / .map() / [] inside a Zustand 5 selector.
  // Zustand 5 passes `() => selector(state)` directly to useSyncExternalStore's
  // getSnapshot, which must return referentially-stable values. .filter() creates
  // a new array on every call, violating that contract. useShallow's useRef-based
  // caching also fails under rapid WebSocket updates because the subscription
  // handler mutates the ref between renders, causing Object.is to always fail.
  // The safe pattern: select the raw store array (stable ref) + useMemo.
  const allTasks = useTaskStore((s) => s.tasks)

  const subtasks = useMemo(
    () =>
      allTasks
        .filter((t) => t.parent_task_id === taskId)
        .sort((a, b) => {
          const orderDiff = (a.sort_order ?? 0) - (b.sort_order ?? 0)
          if (orderDiff !== 0) return orderDiff
          return new Date(a.created_at).getTime() - new Date(b.created_at).getTime()
        }),
    [allTasks, taskId]
  )
  const workingSubtaskCount = subtasks.filter((subtask) => subtask.status === TaskStatus.AgentWorking).length
  const reviewSubtaskCount = subtasks.filter((subtask) => subtask.status === TaskStatus.ReadyForReview).length
  const subtaskCountLabels = [
    workingSubtaskCount > 0 ? `${workingSubtaskCount} in progress` : null,
    reviewSubtaskCount > 0 ? `${reviewSubtaskCount} in review` : null
  ].filter((label): label is string => label !== null)
  const visibleSubtasks = filterSubtasks(subtasks, subtaskFilter, subtaskQuery)
  const subtaskFilterCounts = countSubtasksByFilter(subtasks)

  useEffect(() => {
    if (activeSection === 'subtasks' && subtasks.length === 0) setActiveSection('details')
  }, [activeSection, subtasks.length])

  const parentTask = useMemo(() => {
    if (!task?.parent_task_id) return null
    return allTasks.find((t) => t.id === task.parent_task_id) || null
  }, [allTasks, task?.parent_task_id])

  if (!task) {
    return (
      <div className="flex flex-col h-full">
        <Header onBack={() => onNavigate({ page: 'list' })} title="Not found" />
        <div className="flex-1 flex items-center justify-center text-muted-foreground text-sm">Task not found</div>
      </div>
    )
  }

  // Agent configuration gating — block start/triage when the relevant agent is
  // missing a provider or model. Mirrors the desktop TaskDetailView behavior.
  const assignedAgent = task.agent_id ? agents.find((a) => a.id === task.agent_id) : null
  const triageAgent = !task.agent_id ? (agents.find((a) => a.is_default) || agents[0] || null) : null
  const assignedAgentConfigured = isAgentConfigured(assignedAgent)
  const triageAgentConfigured = isAgentConfigured(triageAgent)
  const unconfiguredAgent = assignedAgent && !assignedAgentConfigured
    ? assignedAgent
    : (triageAgent && !triageAgentConfigured ? triageAgent : null)

  // Session state logic — don't show Resume if session is already running
  const canStart = task.agent_id && assignedAgentConfigured && !task.session_id && (!session || session.status === SessionStatus.IDLE) && !isTaskClosed(task.status)
  const canResume = task.agent_id && task.session_id && !isSessionRunning && (!session?.sessionId) && (!session || session.status === SessionStatus.IDLE) && !isTaskClosed(task.status)
  const canStop = isSessionRunning
  const canTriage = !task.agent_id && agents.length > 0 && triageAgentConfigured && !isTaskClosed(task.status) && task.status !== TaskStatus.Triaging && !isSessionRunning
  // The server owns completion of a task that runs on a runner: no local Complete.
  const canComplete = !isTaskClosed(task.status) && !isSessionRunning && !remote
  const hasMessages = session && session.messages.length > 0

  // Preview: last 3 messages
  const previewMessages = session?.messages.slice(-3) || []

  return (
    <div className="flex flex-col h-full">
      <div className="relative z-10 -mb-[9.5rem] shrink-0">
      <Header
        onBack={() => parentTask ? onNavigate({ page: 'detail', taskId: parentTask.id }) : onNavigate({ page: 'list' })}
        title={task.title}
        rightAction={
          <button
            onClick={() => onNavigate({ page: 'edit', taskId })}
            className="glass-action !h-10 !w-10"
            aria-label="Edit task"
          >
            <svg className="w-4 h-4 text-foreground" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z"/><path d="m15 5 4 4"/>
            </svg>
          </button>
        }
      />

      {/* Top-bar agent switcher — mirrors desktop TaskHeaderBar, always visible without opening Details */}
      <div className="glass-bar relative z-10 flex h-12 items-center justify-between gap-2 px-4 py-2">
        {/* Keep the bar's blur separate so the agent menu can blur the task below. */}
        <div aria-hidden="true" className="glass-task-detail-bar pointer-events-none absolute inset-0 -z-10 border-b" />
        <Badge variant={STATUS_VARIANT[task.status]?.variant || 'default'} className="shrink-0 gap-1.5 rounded-full whitespace-nowrap">
          <TaskStatusDot status={task.status} className="!h-1.5 !w-1.5" />
          {STATUS_VARIANT[task.status]?.label || task.status}
        </Badge>
        <div ref={agentMenuRef} className="relative min-w-0">
          <button
            type="button"
            onClick={() => setAgentMenuOpen((o) => !o)}
            className="glass-control inline-flex h-8 max-w-[45vw] items-center gap-1.5 px-2.5 text-xs text-muted-foreground"
            aria-label="Change agent"
            aria-haspopup="menu"
            aria-expanded={agentMenuOpen}
            data-testid="mobile-header-agent-trigger"
          >
            <svg className="h-3 w-3 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M12 8V4H8"/><rect width="16" height="12" x="4" y="8" rx="2"/><path d="M2 14h2"/><path d="M20 14h2"/><path d="M15 13v2"/><path d="M9 13v2"/></svg>
            <span className="truncate">{assignedAgent?.name || 'Unassigned'}</span>
            <svg className="h-3 w-3 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="m6 9 6 6 6-6"/></svg>
          </button>
          {agentMenuOpen && (
            <div role="menu" aria-label="Agent" className="absolute right-0 top-7 z-50 w-48 overflow-hidden glass-popover rounded-xl border p-1 shadow-xl">
              <button
                type="button"
                role="menuitemradio"
                aria-checked={!task.agent_id}
                onClick={() => { setAgentMenuOpen(false); if (task.agent_id) void handleAssignAgent(null) }}
                className="flex w-full items-center justify-between gap-2 rounded-md px-2.5 py-2 text-left text-xs text-foreground active:bg-accent"
                data-testid="mobile-header-agent-option-unassigned"
              >
                <span>Unassigned</span>
                {!task.agent_id && <svg className="h-3.5 w-3.5 text-primary shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M20 6 9 17l-5-5"/></svg>}
              </button>
              {agents.map((a) => (
                <button
                  key={a.id}
                  type="button"
                  role="menuitemradio"
                  aria-checked={task.agent_id === a.id}
                  onClick={() => { setAgentMenuOpen(false); if (task.agent_id !== a.id) void handleAssignAgent(a.id) }}
                  className="flex w-full items-center justify-between gap-2 rounded-md px-2.5 py-2 text-left text-xs text-foreground active:bg-accent"
                  data-testid={`mobile-header-agent-option-${a.id}`}
                >
                  <span className="min-w-0">
                    <span className="block truncate">{a.name}</span>
                    {accountLabelOf(a) && (
                      <span className="block truncate text-[10px] text-muted-foreground" data-testid={`mobile-header-agent-account-${a.id}`}>{accountLabelOf(a)}</span>
                    )}
                  </span>
                  {task.agent_id === a.id && <svg className="h-3.5 w-3.5 text-primary shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M20 6 9 17l-5-5"/></svg>}
                </button>
              ))}
            </div>
          )}
        </div>
      </div>

      <div className="glass-bar glass-task-detail-bar flex h-12 items-center overflow-x-auto border-b px-4 py-2">
        <div className="flex shrink-0 rounded-md bg-muted/40 p-0.5 text-xs">
          <button
            type="button"
            onClick={() => setActiveSection('details')}
            className={cn('rounded px-3 py-1.5 transition-colors', activeSection === 'details' ? 'bg-background text-foreground shadow-sm' : 'text-muted-foreground')}
          >
            Details
          </button>
          <button
            type="button"
            onClick={() => setActiveSection('artifacts')}
            className={cn('rounded px-3 py-1.5 transition-colors', activeSection === 'artifacts' ? 'bg-background text-foreground shadow-sm' : 'text-muted-foreground')}
          >
            Artifacts{artifacts.length > 0 ? ` (${artifacts.length})` : ''}
          </button>
          {subtasks.length > 0 && <button type="button" onClick={() => setActiveSection('subtasks')} aria-label={subtaskCountLabels.length > 0 ? `Subtasks: ${subtaskCountLabels.join(', ')}` : 'Subtasks'} className={cn('inline-flex shrink-0 items-center gap-1.5 rounded px-3 py-1.5 transition-colors', activeSection === 'subtasks' ? 'bg-background text-foreground shadow-sm' : 'text-muted-foreground')}>
            <span>Subtasks</span>
            {workingSubtaskCount > 0 && <span className="tabular-nums text-amber-400">{workingSubtaskCount} in progress</span>}
            {reviewSubtaskCount > 0 && <span className="tabular-nums text-violet-400">{reviewSubtaskCount} in review</span>}
          </button>}
        </div>
      </div>
      </div>

      <div className={cn('flex-1 overflow-y-auto pt-[9.5rem]', activeSection !== 'details' && 'hidden')}>
        {remote && <RemoteTaskBanner state={remote} />}
        {remote && remoteApproval && (
          <RemoteApprovalCard
            request={remoteApproval}
            onAllow={() => void answerRemote(true)}
            onReject={() => void answerRemote(false)}
            onPick={(label) => void answerRemote(true, label)}
          />
        )}
        {/* Parent task context panel */}
        {parentTask && (
          <ParentTaskContextMobile parentTask={parentTask} onNavigate={onNavigate} />
        )}

        {/* Priority and type stay in the details; status stays in the pinned header. */}
        <div className="flex items-center gap-2.5 px-4 py-3 border-b border-border flex-wrap">
          <PriorityBadge priority={task.priority} />
          {task.type !== 'general' && (
            <Badge variant={task.type === 'coding' ? 'blue' : task.type === 'review' ? 'teal' : 'default'}>
              {task.type}
            </Badge>
          )}
        </div>

        {/* Description — matches desktop max-w-2xl content area. Always render
            when we can edit, so users can add a description inline. */}
        <div className="px-4 py-4 border-b border-border">
          <CollapsibleDescription
            taskId={task.id}
            description={task.description || ''}
            size="sm"
            collapsedLines={3}
            onSave={async (description) => {
              await updateTask(task.id, { description })
            }}
          />
        </div>

        {task.attachments?.some((attachment) => attachment.filename.toLowerCase().endsWith('.scad')) && (
          <div className="border-b border-border px-4 py-4">
            <div className="mb-2 text-sm font-medium">SCAD files</div>
            {task.attachments.filter((attachment) => attachment.filename.toLowerCase().endsWith('.scad')).map((attachment) => (
              <button key={attachment.id} type="button" onClick={() => setOpenScad(attachment)} className="block py-2 text-sm text-primary" aria-label={`Edit ${attachment.filename}`}>{attachment.filename}</button>
            ))}
          </div>
        )}

        {/* Metadata grid — matches desktop grid-cols-[auto_1fr], always visible */}
        <div className="px-4 py-4 border-b border-border">
          <div className="grid grid-cols-[auto_1fr] gap-x-10 gap-y-3 text-sm">
            {/* Agent — always visible with select dropdown */}
            <span className="text-muted-foreground flex items-center gap-1.5">
              <svg className="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M12 8V4H8"/><rect width="16" height="12" x="4" y="8" rx="2"/><path d="M2 14h2"/><path d="M20 14h2"/><path d="M15 13v2"/><path d="M9 13v2"/></svg>
              Agent
            </span>
            <div className="flex items-center gap-2 flex-wrap">
              <select
                value={task.agent_id || ''}
                onChange={(e) => handleAssignAgent(e.target.value || null)}
                className="glass-surface border border-border rounded px-2 py-1 text-sm cursor-pointer text-foreground min-w-0"
              >
                <option value="">No agent assigned</option>
                {agents.map((a) => (
                  <option key={a.id} value={a.id}>{a.name}</option>
                ))}
              </select>
              {/* Per-row action buttons are outline/secondary — the big
                  state-aware primary CTA lives in the main CTA section below
                  (see the Main CTA block). Keeping these inline for quick
                  access but visually secondary so there's only one primary-
                  colored button on screen at a time. Stop stays destructive
                  since it's a conceptually distinct "halt" action. */}
              {canTriage && (
                <button onClick={handleTriage} className="inline-flex items-center gap-1.5 border border-border glass-surface text-foreground hover:bg-accent h-7 rounded-md px-3 text-xs font-medium shrink-0">
                  <svg className="h-3 w-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <path d="m12 3-1.912 5.813a2 2 0 0 1-1.275 1.275L3 12l5.813 1.912a2 2 0 0 1 1.275 1.275L12 21l1.912-5.813a2 2 0 0 1 1.275-1.275L21 12l-5.813-1.912a2 2 0 0 1-1.275-1.275L12 3Z"/>
                  </svg>
                  Triage
                </button>
              )}
              {canStart && (
                <button onClick={handleStart} className="inline-flex items-center gap-1.5 border border-border glass-surface text-foreground hover:bg-accent h-7 rounded-md px-3 text-xs font-medium shrink-0">
                  Start
                </button>
              )}
              {canResume && (
                <button onClick={handleResume} className="inline-flex items-center gap-1.5 border border-border glass-surface text-foreground hover:bg-accent h-7 rounded-md px-3 text-xs font-medium shrink-0">
                  Resume
                </button>
              )}
              {canStop && (
                <button onClick={handleStop} className="inline-flex items-center gap-1.5 bg-destructive text-destructive-foreground hover:bg-destructive/90 h-7 rounded-md px-3 text-xs font-medium shrink-0">
                  Stop
                </button>
              )}
              {session && (
                <span className={cn(
                  'text-xs flex items-center gap-1.5 ml-auto',
                  session.status === SessionStatus.WORKING && 'text-green-400',
                  session.status === SessionStatus.ERROR && 'text-red-400',
                  session.status === SessionStatus.WAITING_APPROVAL && 'text-yellow-400',
                  session.status === SessionStatus.IDLE && 'text-muted-foreground'
                )}>
                  {session.status === SessionStatus.WORKING && (
                    <svg className="h-3 w-3 animate-spin" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M21 12a9 9 0 1 1-6.219-8.56"/></svg>
                  )}
                  {session.status === SessionStatus.WORKING && 'Working'}
                  {session.status === SessionStatus.IDLE && 'Idle'}
                  {session.status === SessionStatus.ERROR && '● Error'}
                  {session.status === SessionStatus.WAITING_APPROVAL && '● Waiting'}
                </span>
              )}
              {unconfiguredAgent && !isTaskClosed(task.status) && (
                <div
                  data-testid="agent-config-warning"
                  className="w-full mt-1 flex items-start gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-300"
                >
                  <svg className="h-3.5 w-3.5 shrink-0 mt-0.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <circle cx="12" cy="12" r="10" />
                    <line x1="12" x2="12" y1="8" y2="12" />
                    <line x1="12" x2="12.01" y1="16" y2="16" />
                  </svg>
                  <p className="flex-1 leading-snug">
                    {assignedAgent
                      ? `${getAgentConfigIssue(unconfiguredAgent) || 'Agent is not fully configured'}. Start is disabled — edit this agent on desktop to continue.`
                      : `The default agent "${unconfiguredAgent.name}" is not fully configured (${(getAgentConfigIssue(unconfiguredAgent) || 'missing settings').toLowerCase()}). Triage is disabled — edit the agent on desktop to continue.`}
                  </p>
                </div>
              )}
            </div>

            {/* Repos — always visible, with add/remove */}
            <span className="text-muted-foreground flex items-center gap-1.5">
              <svg className="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M15 22v-4a4.8 4.8 0 0 0-1-3.5c3 0 6-2 6-5.5.08-1.25-.27-2.48-1-3.5.28-1.15.28-2.35 0-3.5 0 0-1 0-3 1.5-2.64-.5-5.36-.5-8 0C6 2 5 2 5 2c-.3 1.15-.3 2.35 0 3.5A5.403 5.403 0 0 0 4 9c0 3.5 3 5.5 6 5.5-.39.49-.68 1.05-.85 1.65-.17.6-.22 1.23-.15 1.85v4"/><path d="M9 18c-4.51 2-5-2-7-2"/></svg>
              Repos
            </span>
            <div className="space-y-1.5">
              <div className="flex flex-wrap items-center gap-1.5">
                {task.repos.map((repo) => (
                  <span key={repo} className="inline-flex items-center gap-1 rounded-md border border-border px-2 py-0.5 text-[11px] font-medium pr-1">
                    {repo.split('/').pop()}
                    <button
                      onClick={() => handleRemoveRepo(repo)}
                      className="rounded-full hover:bg-foreground/10 p-0.5"
                    >
                      <svg className="h-2.5 w-2.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                        <path d="M18 6 6 18"/><path d="m6 6 12 12"/>
                      </svg>
                    </button>
                  </span>
                ))}
                <button
                  onClick={() => onNavigate({ page: 'repos', taskId })}
                  className="inline-flex items-center gap-1 h-6 px-2 text-xs text-muted-foreground hover:text-foreground hover:bg-accent rounded-md transition-colors"
                >
                  <svg className="h-3 w-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M5 12h14"/><path d="M12 5v14"/>
                  </svg>
                  Add
                </button>
              </div>
            </div>

            {/* Skills — visible when agent is assigned */}
            {task.agent_id && (
              <>
                <span className="text-muted-foreground flex items-center gap-1.5">
                  <svg className="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M2 3h6a4 4 0 0 1 4 4v14a3 3 0 0 0-3-3H2z"/><path d="M22 3h-6a4 4 0 0 0-4 4v14a3 3 0 0 1 3-3h7z"/></svg>
                  Skills
                </span>
                <div className="space-y-1.5">
                  <div className="flex flex-wrap items-center gap-1.5">
                    {task.skill_ids === null ? (
                      <span className="text-xs text-muted-foreground">Using agent defaults</span>
                    ) : (
                      <>
                        {task.skill_ids.map((skillId) => {
                          const skill = agentSkills.find((s) => s.id === skillId)
                          if (!skill) return null
                          return (
                            <span key={skillId} className="inline-flex items-center gap-1 rounded-md border border-border px-2 py-0.5 text-[11px] font-medium pr-1">
                              {skill.name}
                              <button
                                onClick={() => handleUpdateSkillIds(task.skill_ids!.filter((id) => id !== skillId))}
                                className="rounded-full hover:bg-foreground/10 p-0.5"
                              >
                                <svg className="h-2.5 w-2.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                  <path d="M18 6 6 18"/><path d="m6 6 12 12"/>
                                </svg>
                              </button>
                            </span>
                          )
                        })}
                      </>
                    )}
                    <button
                      onClick={() => onNavigate({ page: 'skills', taskId })}
                      className="inline-flex items-center gap-1 h-6 px-2 text-xs text-muted-foreground hover:text-foreground hover:bg-accent rounded-md transition-colors"
                    >
                      <svg className="h-3 w-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                        <path d="M5 12h14"/><path d="M12 5v14"/>
                      </svg>
                      {task.skill_ids === null ? 'Customize' : 'Add'}
                    </button>
                    {task.skill_ids !== null && (
                      <button
                        onClick={() => handleUpdateSkillIds(null)}
                        className="text-xs text-muted-foreground active:opacity-60"
                      >
                        Reset to defaults
                      </button>
                    )}
                  </div>
                </div>
              </>
            )}

            {/* Auto-start / Auto-complete toggles for recurring templates with agent */}
            {task.is_recurring && !task.recurrence_parent_id && task.agent_id && (
              <>
                <span className="text-muted-foreground flex items-center gap-1.5">
                  <svg className="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><polygon points="5 3 19 12 5 21 5 3"/></svg>
                  Auto-start
                </span>
                <label className="flex items-center gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={task.auto_start_agent}
                    onChange={(e) => updateTask(task.id, { auto_start_agent: e.target.checked })}
                    className="h-4 w-4 rounded"
                  />
                  <span className="text-sm">Auto-start agent on new instances</span>
                </label>
                <span className="text-muted-foreground flex items-center gap-1.5">
                  <svg className="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="m12 3-1.912 5.813a2 2 0 0 1-1.275 1.275L3 12l5.813 1.912a2 2 0 0 1 1.275 1.275L12 21l1.912-5.813a2 2 0 0 1 1.275-1.275L21 12l-5.813-1.912a2 2 0 0 1-1.275-1.275L12 3Z"/></svg>
                  Auto-complete
                </span>
                <label className="flex items-center gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={task.auto_complete_without_review}
                    onChange={(e) => updateTask(task.id, { auto_complete_without_review: e.target.checked })}
                    className="h-4 w-4 rounded"
                  />
                  <span className="text-sm">Auto-complete without review</span>
                </label>
              </>
            )}

            {/* Due date */}
            {task.due_date && (
              <>
                <span className="text-muted-foreground flex items-center gap-1.5">
                  <svg className="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><rect x="3" y="4" width="18" height="18" rx="2" /><path d="M16 2v4" /><path d="M8 2v4" /><path d="M3 10h18" /></svg>
                  Due
                </span>
                <span className={isOverdue(task.due_date) ? 'text-red-400' : 'text-foreground'}>
                  {formatDate(task.due_date)}
                </span>
              </>
            )}

            {/* Labels — always visible */}
            <span className="text-muted-foreground flex items-center gap-1.5">
              <svg className="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M12 2H2v10l9.29 9.29c.94.94 2.48.94 3.42 0l6.58-6.58c.94-.94.94-2.48 0-3.42L12 2Z"/><path d="M7 7h.01"/></svg>
              Labels
            </span>
            <div className="flex flex-wrap gap-1">
              {task.labels.length > 0 ? (
                task.labels.map((l) => (
                  <Badge key={l} variant="blue">{l}</Badge>
                ))
              ) : (
                <span className="text-muted-foreground text-xs">None</span>
              )}
            </div>

            {/* Updated */}
            <span className="text-muted-foreground flex items-center gap-1.5">
              <svg className="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>
              Updated
            </span>
            <span className="text-foreground">{formatRelativeDate(task.updated_at)}</span>

            {/* Heartbeat */}
            {!isTaskClosed(task.status) && (task.status === TaskStatus.ReadyForReview || task.heartbeat_enabled) && (
              <>
                <span className="text-muted-foreground flex items-center gap-1.5">
                  <svg className={`h-3.5 w-3.5 ${task.heartbeat_enabled ? 'text-rose-500' : ''}`} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M19 14c1.49-1.46 3-3.21 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.76 0-3 .5-4.5 2-1.5-1.5-2.74-2-4.5-2A5.5 5.5 0 0 0 2 8.5c0 2.3 1.5 4.05 3 5.5l7 7Z" />
                    <path d="M3.22 12H9.5l.5-1 2 4.5 2-7 1.5 3.5h5.27" />
                  </svg>
                  Heartbeat
                </span>
                <div>
                  <div className="flex items-center gap-2 mb-1">
                    <Badge variant={task.heartbeat_enabled ? 'green' : 'default'}>
                      {task.heartbeat_enabled ? 'On' : 'Off'}
                    </Badge>
                    {task.heartbeat_enabled && task.heartbeat_next_check_at && (
                      <span className="text-[10px] text-muted-foreground/60">
                        next {formatRelativeFuture(task.heartbeat_next_check_at)}
                      </span>
                    )}
                    <button
                      onClick={async () => {
                        await updateTask(task.id, { heartbeat_enabled: !task.heartbeat_enabled })
                      }}
                      className="text-xs text-primary active:opacity-60 ml-auto"
                    >
                      {task.heartbeat_enabled ? 'Disable' : 'Enable'}
                    </button>
                  </div>
                </div>
              </>
            )}
          </div>
        </div>

        {/* Subtasks — shown for parent tasks (not subtasks themselves) */}
        {!task.parent_task_id && subtasks.length > 0 && (
          <SubtasksSection
            subtasks={subtasks}
            onNavigateToTask={(id) => onNavigate({ page: 'detail', taskId: id })}
            onReorderSubtasks={handleReorderSubtasks}
          />
        )}

        {/* Main CTA — state-aware primary.
            In most states the happy path is to move the task forward with an
            agent action, so Start > Resume > Triage wins over the always-
            available Complete escape hatch. In ReadyForReview the happy path
            flips: the agent has finished, the user is reviewing the result,
            and the expected next step is to accept (Complete). Resume stays
            visible as a secondary "needs another pass" affordance. */}
        {(canStart || canResume || canTriage || canComplete) && (() => {
          type AgentAction = { label: string; onClick: () => void; testId: string }
          let agentAction: AgentAction | null = null
          if (canStart) {
            agentAction = { label: 'Start Task', onClick: handleStart, testId: 'main-cta-start' }
          } else if (canResume) {
            agentAction = { label: 'Resume Session', onClick: handleResume, testId: 'main-cta-resume' }
          } else if (canTriage) {
            agentAction = { label: 'Triage', onClick: handleTriage, testId: 'main-cta-triage' }
          }

          const isReadyForReview = task.status === TaskStatus.ReadyForReview

          // In ReadyForReview the happy path is acceptance — the agent action
          // stays visible for "needs another pass" but always as secondary,
          // even when canComplete is false (e.g. output fields not yet filled).
          const agentActionIsPrimary = !!agentAction && !isReadyForReview
          const completeIsPrimary =
            canComplete && (!agentAction || isReadyForReview)

          const primaryBtnClass =
            'w-full inline-flex items-center justify-center gap-2 bg-primary text-primary-foreground hover:bg-primary/90 active:opacity-60 rounded-md px-4 py-2.5 text-sm font-medium'
          const secondaryBtnClass =
            'w-full inline-flex items-center justify-center gap-2 rounded-md px-4 py-2 text-sm font-medium active:opacity-60 border border-border glass-surface text-foreground hover:bg-accent'

          return (
            <div className="px-4 py-4 flex flex-col gap-2 border-b border-border">
              {agentAction && agentActionIsPrimary && (
                <button
                  onClick={agentAction.onClick}
                  data-testid={agentAction.testId}
                  className={primaryBtnClass}
                >
                  <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <polygon points="6 3 20 12 6 21 6 3" />
                  </svg>
                  {agentAction.label}
                </button>
              )}
              {canComplete && (
                <button
                  onClick={handleCompleteTask}
                  disabled={completionBusy}
                  data-testid="main-cta-complete"
                  className={completeIsPrimary ? primaryBtnClass : secondaryBtnClass}
                >
                  <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <polyline points="20 6 9 17 4 12" />
                  </svg>
                  Complete Task
                </button>
              )}
              {completionError && !completeModal && <p role="alert" className="w-full text-xs text-destructive">{completionError}</p>}
              {agentAction && !agentActionIsPrimary && (
                <button
                  onClick={agentAction.onClick}
                  data-testid={agentAction.testId}
                  className={secondaryBtnClass}
                >
                  <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <polygon points="6 3 20 12 6 21 6 3" />
                  </svg>
                  {agentAction.label}
                </button>
              )}
            </div>
          )
        })()}

        {/* Transcript — always show link when agent is assigned */}
        {task.agent_id && (
          <div className="px-4 py-3">
            <button
              onClick={() => onNavigate({ page: 'conversation', taskId })}
              className="w-full text-left"
            >
              <div className="flex items-center justify-between mb-2">
                <span className="text-xs font-medium text-muted-foreground flex items-center gap-1.5">
                  <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><polyline points="4 17 10 11 4 5"/><line x1="12" x2="20" y1="19" y2="19"/></svg>
                  Agent Transcript
                </span>
                <span className="text-xs text-primary">Open →</span>
              </div>
            </button>
            {hasMessages && (
              <>
                <div className="space-y-2 bg-background rounded-md border border-border/50 p-3">
                  {previewMessages.map((msg, index) => {
                    if (!isCompactActivityMessage(msg)) {
                      return <MessageBubble key={msg.id} message={msg} />
                    }
                    if (index > 0 && isCompactActivityMessage(previewMessages[index - 1])) return null

                    const group = [msg]
                    for (let nextIndex = index + 1; nextIndex < previewMessages.length && isCompactActivityMessage(previewMessages[nextIndex]); nextIndex += 1) {
                      group.push(previewMessages[nextIndex])
                    }
                    // Stable key (first member) so a growing trailing group doesn't remount.
                    return <MessageActivityGroup key={group[0].id} messages={group} />
                  })}
                </div>
                {session!.messages.length > 3 && (
                  <button
                    onClick={() => onNavigate({ page: 'conversation', taskId })}
                    className="w-full text-center text-xs text-primary mt-2 py-2 active:opacity-60 font-mono"
                  >
                    View all {session!.messages.length} messages
                  </button>
                )}
              </>
            )}
          </div>
        )}
      </div>

      <div className={cn('flex-1 overflow-y-auto px-4 pb-4 pt-[10.5rem]', activeSection !== 'artifacts' && 'hidden')}>
        {artifactsLoading && artifacts.length === 0 && (
          <div className="flex h-full items-center justify-center text-sm text-muted-foreground">Scanning workspace…</div>
        )}
        {!artifactsLoading && artifacts.length === 0 && (
          <div className="flex h-full flex-col items-center justify-center gap-2 text-center text-muted-foreground">
            <svg className="h-8 w-8 opacity-30" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"/><path d="M14 2v4a2 2 0 0 0 2 2h4"/></svg>
            <p className="text-sm">No artifacts yet</p>
            <p className="max-w-xs text-xs">Files created by the agent will appear here.</p>
          </div>
        )}
        {artifacts.length > 0 && (
          <div className="space-y-2">
            {artifacts.map((artifact) => (
              <ArtifactCard
                key={artifact.id}
                artifact={artifact}
                onOpen={() => onNavigate({ page: 'artifact', taskId, artifactId: artifact.id })}
              />
            ))}
          </div>
        )}
      </div>

      {subtasks.length > 0 && <div className={cn('flex-1 overflow-y-auto px-4 pb-4 pt-[10.5rem]', activeSection !== 'subtasks' && 'hidden')} data-testid="mobile-subtasks-tab">
        <div className="space-y-3 pb-3">
          <input type="search" aria-label="Search subtasks" placeholder="Search subtasks" value={subtaskQuery} onChange={(event) => setSubtaskQuery(event.target.value)} className="glass-control h-10 w-full px-3 text-sm text-foreground outline-none placeholder:text-[var(--glass-placeholder)] focus:border-ring" />
          <div className="flex flex-wrap gap-1.5" aria-label="Filter subtasks">
            {SUBTASK_FILTERS.map(({ id, label }) => <button key={id} type="button" aria-pressed={subtaskFilter === id} onClick={() => setSubtaskFilter(id)} className={cn('glass-filter-block rounded-full px-2.5 py-1.5 text-xs', subtaskFilter === id ? 'glass-filter-active' : 'text-muted-foreground')}>{label} <span className="tabular-nums">{subtaskFilterCounts[id]}</span></button>)}
          </div>
          <p className="text-xs text-muted-foreground">{visibleSubtasks.length} of {subtasks.length}</p>
        </div>
        {visibleSubtasks.length === 0 ? <p className="py-8 text-center text-sm text-muted-foreground">No subtasks match this search.</p> : (
          <div className="divide-y divide-border/50">
            {visibleSubtasks.map((subtask) => <button key={subtask.id} type="button" onClick={() => onNavigate({ page: 'detail', taskId: subtask.id })} className="flex w-full items-center justify-between gap-3 py-3 text-left active:bg-accent/30">
              <span className="min-w-0 break-words text-sm text-foreground">{subtask.title}</span>
              <span className="shrink-0 text-xs text-muted-foreground">{TASK_STATUSES.find((entry) => entry.value === subtask.status)?.label || subtask.status}</span>
            </button>)}
          </div>
        )}
      </div>}

      {openScad && <div role="dialog" aria-label={`Edit ${openScad.filename}`} className="fixed inset-0 z-50 flex flex-col bg-background">
        <div className="glass-bar flex shrink-0 items-center justify-between border-b px-4 py-3">
          <span className="truncate text-sm font-medium">{openScad.filename}</span>
          <button type="button" onClick={() => setOpenScad(null)} className="px-2 py-1 text-sm text-primary" aria-label="Close SCAD editor">Close</button>
        </div>
        <div className="min-h-0 flex-1"><ScadAttachmentEditor taskId={taskId} attachment={openScad} api={api.attachments} /></div>
      </div>}

      {/* Show the source action before submitting or skipping session feedback. */}
      {completeModal && (
        <FeedbackModal
          completionDescription={getSourceCompletionDescription(task)}
          sourceName={task.source_id ? getTaskSourceName(task) : undefined}
          withFeedback={completeModal.withFeedback}
          busy={completionBusy}
          error={completionError}
          onSubmit={handleFeedbackSubmit}
          onSkip={handleFeedbackSkip}
          onCancel={() => setCompleteModal(null)}
        />
      )}
    </div>
  )
}

function SubtasksSection({ subtasks, onNavigateToTask, onReorderSubtasks }: { subtasks: Task[]; onNavigateToTask: (taskId: string) => void; onReorderSubtasks?: (orderedIds: string[]) => void }) {
  const completedCount = subtasks.filter(s => s.status === TaskStatus.Completed).length
  const [dragIndex, setDragIndex] = useState<number | null>(null)
  const [overIndex, setOverIndex] = useState<number | null>(null)
  const itemRefs = useRef<Map<number, HTMLDivElement>>(new Map())
  const longPressTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const startY = useRef(0)

  const handleTouchStart = (index: number, e: React.TouchEvent) => {
    startY.current = e.touches[0].clientY
    longPressTimer.current = setTimeout(() => {
      setDragIndex(index)
      setOverIndex(index)
    }, 300)
  }

  const handleTouchMove = (e: React.TouchEvent) => {
    // Cancel long press if finger moves too far before activation
    if (dragIndex === null && longPressTimer.current) {
      const dy = Math.abs(e.touches[0].clientY - startY.current)
      if (dy > 10) {
        clearTimeout(longPressTimer.current)
        longPressTimer.current = null
      }
      return
    }
    if (dragIndex === null) return
    e.preventDefault()

    const touchY = e.touches[0].clientY
    // Find which item we're over
    for (const [idx, el] of itemRefs.current.entries()) {
      const rect = el.getBoundingClientRect()
      if (touchY >= rect.top && touchY <= rect.bottom) {
        setOverIndex(idx)
        break
      }
    }
  }

  const handleTouchEnd = () => {
    if (longPressTimer.current) {
      clearTimeout(longPressTimer.current)
      longPressTimer.current = null
    }
    if (dragIndex !== null && overIndex !== null && dragIndex !== overIndex && onReorderSubtasks) {
      const newOrder = [...subtasks]
      const [moved] = newOrder.splice(dragIndex, 1)
      newOrder.splice(overIndex, 0, moved)
      onReorderSubtasks(newOrder.map(s => s.id))
    }
    setDragIndex(null)
    setOverIndex(null)
  }

  const getDisplayOrder = () => {
    if (dragIndex === null || overIndex === null || dragIndex === overIndex) return subtasks
    const reordered = [...subtasks]
    const [moved] = reordered.splice(dragIndex, 1)
    reordered.splice(overIndex, 0, moved)
    return reordered
  }

  const displaySubtasks = getDisplayOrder()

  return (
    <div className="glass-bar px-4 py-3 border-b">
      <div className="flex items-center justify-between mb-2">
        <span className="text-xs font-medium text-muted-foreground flex items-center gap-1.5">
          <svg className="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M3 6h18"/><path d="M7 12h10"/><path d="M10 18h4"/>
          </svg>
          Subtasks
          <span className="text-[10px] tabular-nums">({completedCount}/{subtasks.length})</span>
        </span>
      </div>
      <div className="rounded-md border border-border divide-y divide-border">
        {displaySubtasks.map((subtask, idx) => (
          <div
            key={subtask.id}
            ref={(el) => { if (el) itemRefs.current.set(idx, el); else itemRefs.current.delete(idx) }}
            className={cn(
              'flex items-center gap-1 px-1 py-2.5 transition-colors',
              dragIndex !== null && displaySubtasks[idx]?.id === subtasks[dragIndex]?.id && 'bg-accent/30'
            )}
            onTouchStart={(e) => handleTouchStart(idx, e)}
            onTouchMove={handleTouchMove}
            onTouchEnd={handleTouchEnd}
          >
            {/* Drag handle */}
            <div className="shrink-0 p-1 text-muted-foreground/50 touch-none">
              <svg className="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <circle cx="9" cy="5" r="1"/><circle cx="15" cy="5" r="1"/>
                <circle cx="9" cy="12" r="1"/><circle cx="15" cy="12" r="1"/>
                <circle cx="9" cy="19" r="1"/><circle cx="15" cy="19" r="1"/>
              </svg>
            </div>
            <button
              onClick={() => { if (dragIndex === null) onNavigateToTask(subtask.id) }}
              className="flex-1 flex items-center gap-3 text-left min-w-0 pr-2"
            >
              <div className={cn('h-1.5 w-1.5 rounded-full shrink-0', STATUS_DOT_COLORS[subtask.status] || 'bg-muted-foreground')} />
              <div className="min-w-0 flex-1">
                <div className="text-sm truncate">{subtask.title}</div>
              </div>
              <svg className="h-3.5 w-3.5 text-muted-foreground shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <path d="m9 18 6-6-6-6" />
              </svg>
            </button>
          </div>
        ))}
      </div>
    </div>
  )
}

function FeedbackModal({ onSubmit, onSkip, onCancel, completionDescription, sourceName, withFeedback, busy, error }: {
  completionDescription?: string
  sourceName?: string
  withFeedback: boolean
  busy: boolean
  error: string | null
  onSubmit: (rating: number, comment: string, completeAtSource: boolean) => void
  onSkip: (completeAtSource: boolean) => void
  onCancel: () => void
}) {
  const [rating, setRating] = useState(0)
  const [comment, setComment] = useState('')
  const [completeAtSource, setCompleteAtSource] = useState(true)
  return (
    <div className="fixed inset-0 z-[100] flex items-end justify-center bg-black/60 p-3 pb-[max(env(safe-area-inset-bottom),12px)] sm:items-center">
      <div role="dialog" aria-modal="true" aria-label={withFeedback ? 'Session feedback' : 'Complete task'} className="glass-popover max-h-[calc(100dvh-24px)] w-full max-w-md overflow-y-auto rounded-2xl border p-5 text-foreground shadow-xl space-y-4">
        <h2 className="text-base font-semibold">{withFeedback ? 'Session feedback' : 'Complete task'}</h2>
        {withFeedback && <p className="text-xs text-muted-foreground">Rate this session to help the agent improve its skills. The task closes after learning ends.</p>}
        {sourceName && (
          <div className="rounded-lg border border-border/50 p-3 text-sm space-y-2">
            <p className="text-xs text-muted-foreground">{completeAtSource ? completionDescription : 'Complete in 20x only. The source record will not change.'}</p>
            <div role="radiogroup" aria-label="Source completion" className="flex gap-2">
              <button type="button" disabled={busy} className={`min-h-11 flex-1 rounded-lg border px-2 py-2 text-xs font-medium ${completeAtSource ? 'border-primary bg-primary/10 text-foreground' : 'border-border text-muted-foreground'}`} role="radio" aria-checked={completeAtSource} onClick={() => setCompleteAtSource(true)}>Close it in {sourceName}</button>
              <button type="button" disabled={busy} className={`min-h-11 flex-1 rounded-lg border px-2 py-2 text-xs font-medium ${!completeAtSource ? 'border-primary bg-primary/10 text-foreground' : 'border-border text-muted-foreground'}`} role="radio" aria-checked={!completeAtSource} onClick={() => setCompleteAtSource(false)}>I'll do it manually</button>
            </div>
          </div>
        )}
        {withFeedback && <>
          <div role="group" aria-label="Session rating" className="flex justify-center gap-2">
            {[1, 2, 3, 4, 5].map(value => <button key={value} type="button" disabled={busy} aria-label={`Rate ${value}`} aria-pressed={rating === value} className={`flex h-11 w-11 items-center justify-center rounded-lg text-xl ${rating >= value ? 'text-amber-400' : 'text-muted-foreground/50'}`} onClick={() => setRating(value)}>★</button>)}
          </div>
          <textarea aria-label="Feedback" placeholder="Optional feedback..." value={comment} disabled={busy} onChange={event => setComment(event.target.value)} className="min-h-24 w-full resize-y rounded-lg border border-border glass-surface p-3 text-sm text-foreground" />
        </>}
        {error && <p role="alert" className="rounded-lg bg-destructive/10 p-2 text-xs text-destructive">{error}</p>}
        <div className="flex flex-wrap justify-end gap-2">
          <button type="button" disabled={busy} className="min-h-11 rounded-lg px-3 text-sm text-muted-foreground" onClick={onCancel}>Cancel</button>
          <button type="button" disabled={busy} className="min-h-11 rounded-lg border border-border px-3 text-sm" onClick={() => onSkip(completeAtSource)}>{withFeedback ? 'Skip' : 'Complete'}</button>
          {withFeedback && <button type="button" disabled={!rating || busy} className="min-h-11 rounded-lg bg-primary px-3 text-sm font-medium text-primary-foreground disabled:opacity-50" onClick={() => onSubmit(rating, comment, completeAtSource)}>{busy ? 'Saving…' : 'Submit Feedback'}</button>}
        </div>
      </div>
    </div>
  )
}

function Header({ onBack, title, rightAction }: { onBack: () => void; title: string; rightAction?: React.ReactNode }) {
  return (
    <div className="glass-bar glass-task-detail-bar relative z-20 flex h-14 shrink-0 items-center gap-2 border-b px-2 py-3">
      <button onClick={onBack} className="glass-action !h-10 !w-10" aria-label="Back">
        <svg className="w-5 h-5 text-foreground" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <path d="m15 18-6-6 6-6" />
        </svg>
      </button>
      <h1 className="text-sm font-semibold truncate flex-1">{title}</h1>
      {rightAction}
    </div>
  )
}
