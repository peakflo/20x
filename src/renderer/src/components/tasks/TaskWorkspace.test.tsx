import { useProgressToastStore } from '@/stores/progress-toast-store'
import { useTaskSourceStore } from '@/stores/task-source-store'
import { useTaskStore } from '@/stores/task-store'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { useRemoteTaskStore } from '@/stores/remote-task-store'
import { render, act, fireEvent, screen, waitFor, cleanup, within } from '@testing-library/react'
import { clampTranscriptWidth, TaskWorkspace } from './TaskWorkspace'
import { useAgentStore, SessionStatus, __clearProjectionsForTest } from '@/stores/agent-store'
import { useSettingsStore } from '@/stores/settings-store'
import { useArtifactStore } from '@/stores/artifact-store'
import { CodingAgentType, TaskStatus } from '@/types'
import type { WorkfloTask, Agent } from '@/types'
import { dispatchTaskShortcut, onShortcutFeedback, TaskShortcutAction } from '@/lib/keyboard-shortcuts'
import { PinnedArtifactTabId } from '@/stores/artifact-store'

vi.mock('@/components/agents/AgentTranscriptPanel', () => ({
  AgentTranscriptPanel: ({ onSend, externalHeaderHeight }: { onSend?: (message: string) => void; externalHeaderHeight?: number }) => (
    <button data-testid="mock-send" data-external-header-height={externalHeaderHeight} onClick={() => onSend?.('approved')}>send</button>
  )
}))

vi.mock('@/components/github/RepoSelectorDialog', () => ({
  RepoSelectorDialog: ({ open, onConfirm }: { open: boolean; onConfirm: (repos: Array<{ fullName: string; defaultBranch: string }>, org: string, provider: 'github' | 'gitlab') => void }) => (
    open
      ? <button data-testid="mock-confirm-repo" onClick={() => onConfirm([{ fullName: 'peakflo/api', defaultBranch: 'main' }], 'peakflo', 'github')}>confirm repo</button>
      : null
  )
}))

// Add missing electronAPI mocks that child components need
const api = window.electronAPI as unknown as Record<string, unknown>
if (!api.onGithubDeviceCode) api.onGithubDeviceCode = vi.fn(() => vi.fn())
if (!api.onHeartbeatAlert) api.onHeartbeatAlert = vi.fn(() => vi.fn())
if (!api.onHeartbeatDisabled) api.onHeartbeatDisabled = vi.fn(() => vi.fn())
if (!api.tasks) api.tasks = { getWorkspaceDir: vi.fn().mockResolvedValue('/tmp') }
if (!api.artifacts) api.artifacts = { scan: vi.fn().mockResolvedValue([]), read: vi.fn().mockResolvedValue(null) }

// Minimal task factory
function makeRendererTask(overrides: Partial<WorkfloTask> = {}): WorkfloTask {
  return {
    id: 'task-1',
    title: 'Test Task',
    description: '',
    type: 'general',
    priority: 'medium',
    status: TaskStatus.NotStarted,
    assignee: '',
    due_date: null,
    labels: [],
    attachments: [],
    repos: [],
    output_fields: [],
    agent_id: 'agent-1',
    session_id: null,
    external_id: null,
    source_id: null,
    source: 'manual',
    skill_ids: null,
    snoozed_until: null,
    resolution: null,
    feedback_rating: null,
    feedback_comment: null,
    is_recurring: false,
    recurrence_pattern: null,
    recurrence_parent_id: null,
    last_occurrence_at: null,
    next_occurrence_at: null,
    auto_start_agent: false,
    auto_complete_without_review: false,
    complete_at_source: null,
    review_entered_at: null,
    review_seen_at: null,
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
    parent_task_id: null,
    sort_order: 0,
    ...overrides
  }
}

function makeAgent(overrides: Partial<Agent> = {}): Agent {
  return {
    id: 'agent-1',
    name: 'Test Agent',
    server_url: 'http://localhost:4096',
    config: {},
    is_default: true,
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
    ...overrides
  } as Agent
}

const noopFn = vi.fn()
const noopAsync = vi.fn().mockResolvedValue(undefined)

function renderWorkspace(task: WorkfloTask, agents: Agent[] = [makeAgent()], onOpenSubtaskInWindow?: (taskId: string) => void) {
  return render(
    <TaskWorkspace
      task={task}
      agents={agents}
      onEdit={noopFn}
      onDelete={noopFn}
      onUpdateAttachments={noopFn}
      onUpdateOutputFields={noopFn}
      onCompleteTask={noopFn}
      onAssignAgent={noopFn}
      onUpdateTask={noopAsync}
      onOpenSubtaskInWindow={onOpenSubtaskInWindow}
    />
  )
}

afterEach(() => {
  cleanup()
})

beforeEach(() => {
  useTaskSourceStore.setState({sources: []})
  // Transcript projections are module state; a projection retained from an
  // earlier test would otherwise overwrite the messages set up here.
  __clearProjectionsForTest()
  useAgentStore.setState({
    agents: [],
    isLoading: false,
    error: null,
    sessions: new Map()
  })
  useSettingsStore.setState({
    githubOrg: 'peakflo',
    ghCliStatus: null,
    glabCliStatus: null,
    gitProvider: 'github',
    isLoading: false
  })
  useArtifactStore.getState().resetTask('task-1')
  vi.clearAllMocks()
  vi.mocked(window.electronAPI.agentSession.start).mockReset().mockResolvedValue({ sessionId: 'session-1' })
  vi.mocked(window.electronAPI.agentSession.resume).mockReset().mockResolvedValue({ sessionId: 'session-1' })
  vi.mocked(window.electronAPI.agentSession.sendByTaskId).mockReset().mockResolvedValue({ success: true, sessionId: 'backend-session' })
  ;(window.electronAPI.settings.getAll as ReturnType<typeof vi.fn>).mockResolvedValue({
    github_org: 'peakflo',
    git_provider: 'github'
  })
})

describe('clampTranscriptWidth', () => {
  it('keeps both split panes visible when a persisted width exceeds the container', () => {
    expect(clampTranscriptWidth(1_200, 900)).toBe(576)
    expect(clampTranscriptWidth(100, 900)).toBe(320)
  })
})

describe('TaskWorkspace background updates', () => {
  it('does not read the task list when the agent session status changes', () => {
    const task = makeRendererTask({ session_id: 'session-1' })
    useAgentStore.getState().initSession(task.id, 'session-1', 'agent-1')
    useAgentStore.setState((state) => {
      const sessions = new Map(state.sessions)
      sessions.set(task.id, { ...sessions.get(task.id)!, status: SessionStatus.IDLE })
      return { sessions }
    })
    const originalRefresh = useTaskStore.getState().requestTasksRefresh
    const refresh = vi.fn()
    useTaskStore.setState({ requestTasksRefresh: refresh })
    try {
      renderWorkspace(task)
      act(() => {
        useAgentStore.setState((state) => {
          const sessions = new Map(state.sessions)
          sessions.set(task.id, { ...sessions.get(task.id)!, status: SessionStatus.WORKING })
          return { sessions }
        })
      })
      expect(refresh).not.toHaveBeenCalled()
    } finally {
      cleanup()
      useTaskStore.setState({ requestTasksRefresh: originalRefresh })
    }
  })
})

describe('TaskWorkspace completed artifacts', () => {
  it('stops a completed task session without deleting its workspace and hydrates artifacts on reopen', async () => {
    const task = makeRendererTask({
      status: TaskStatus.AgentLearning,
      session_id: 'learning-session',
      repos: ['peakflo/20x']
    })
    useAgentStore.getState().initSession(task.id, 'learning-session', 'agent-1')
    const view = renderWorkspace(task)

    view.rerender(
      <TaskWorkspace
        task={{ ...task, status: TaskStatus.Completed }}
        agents={[makeAgent()]}
        onEdit={noopFn}
        onDelete={noopFn}
        onUpdateAttachments={noopFn}
        onUpdateOutputFields={noopFn}
        onCompleteTask={noopFn}
        onAssignAgent={noopFn}
        onUpdateTask={noopAsync}
      />
    )

    await waitFor(() => expect(window.electronAPI.agentSession.stop).toHaveBeenCalledWith('learning-session'))
    await act(async () => { await Promise.resolve() })
    expect(window.electronAPI.worktree.cleanup).not.toHaveBeenCalled()
    expect(window.electronAPI.artifacts.scan).toHaveBeenCalledWith(task.id)
  })
})

describe('TaskWorkspace subtasks tab', () => {
  it('offers the canvas open action in the Subtasks tab', () => {
    const task = makeRendererTask({ session_id: null })
    const subtask = makeRendererTask({ id: 'child-1', title: 'Build the view', parent_task_id: task.id })
    const onOpenSubtaskInWindow = vi.fn()
    useTaskStore.setState({ tasks: [task, subtask] })

    renderWorkspace(task, [makeAgent()], onOpenSubtaskInWindow)
    fireEvent.click(screen.getByRole('button', { name: 'Subtasks' }))
    fireEvent.click(screen.getByRole('button', { name: 'Open Build the view in a separate window' }))

    expect(onOpenSubtaskInWindow).toHaveBeenCalledExactlyOnceWith('child-1')
  })

  it('shows the right rail before an agent session starts', () => {
    const task = makeRendererTask({ session_id: null })
    const working = makeRendererTask({ id: 'working-1', title: 'Build the view', parent_task_id: task.id, status: TaskStatus.AgentWorking })
    useTaskStore.setState({ tasks: [task, working] })

    renderWorkspace(task)
    fireEvent.click(screen.getByRole('button', { name: 'Subtasks' }))
    expect(screen.getByTestId('subtasks-tab-content')).toHaveTextContent('Build the view')
  })

  it('shows counts in the right tab and keeps the task top bar clear', () => {
    const task = makeRendererTask({ session_id: 'session-1' })
    const working = makeRendererTask({ id: 'working-1', title: 'Build the view', parent_task_id: task.id, status: TaskStatus.AgentWorking })
    const review = makeRendererTask({ id: 'review-1', title: 'Check the view', parent_task_id: task.id, status: TaskStatus.ReadyForReview })
    useTaskStore.setState({ tasks: [task, working, review] })

    const view = renderWorkspace(task)
    expect(view.container.querySelector('header')).not.toHaveTextContent('Subtasks')
    expect(screen.getByTestId('mock-send')).toHaveAttribute('data-external-header-height', '48')
    fireEvent.click(screen.getByRole('button', { name: 'Subtasks' }))
    expect(screen.getByTestId('subtasks-tab-content')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Subtasks 1 in progress 1 in review' })).toBeInTheDocument()

    act(() => useTaskStore.setState({ tasks: [task, { ...working, status: TaskStatus.ReadyForReview }, review] }))
    expect(screen.getByRole('button', { name: 'Subtasks 2 in review' })).toBeInTheDocument()
    expect(screen.queryByText('0 in progress')).not.toBeInTheDocument()

    act(() => useTaskStore.setState({ tasks: [task, working, { ...review, status: TaskStatus.Completed }] }))
    expect(screen.getByRole('button', { name: 'Subtasks 1 in progress' })).toBeInTheDocument()
    expect(screen.queryByText('0 in review')).not.toBeInTheDocument()

    act(() => useTaskStore.setState({ tasks: [task, { ...working, status: TaskStatus.Completed }, { ...review, status: TaskStatus.Completed }] }))
    expect(screen.getAllByRole('button', { name: 'Subtasks' }).length).toBeGreaterThan(0)
    expect(screen.queryByText('0 in progress')).not.toBeInTheDocument()
    expect(screen.queryByText('0 in review')).not.toBeInTheDocument()
    expect(screen.getByTestId('mock-send')).toHaveAttribute('data-external-header-height', '48')
  })
})

describe('TaskWorkspace keyboard actions', () => {
  it('starts triage for an unassigned task through the R action', async () => {
    const task = makeRendererTask({ agent_id: null })
    const agent = makeAgent({ config: { coding_agent: CodingAgentType.CODEX, model: 'gpt-6' } })
    vi.mocked(window.electronAPI.agentSession.start).mockResolvedValueOnce({ sessionId: 'triage-session' })
    renderWorkspace(task, [agent])

    act(() => dispatchTaskShortcut({ action: TaskShortcutAction.RUN, taskId: task.id }))

    await waitFor(() => expect(window.electronAPI.agentSession.start).toHaveBeenCalledWith(agent.id, task.id, undefined, undefined))
    expect(window.electronAPI.db.updateTask).not.toHaveBeenCalledWith(task.id, { status: TaskStatus.Triaging })
  })

  it('starts triage once when R is pressed twice in quick succession', async () => {
    const task = makeRendererTask({ agent_id: null })
    const agent = makeAgent({ config: { coding_agent: CodingAgentType.CODEX, model: 'gpt-6' } })
    let finishStart: (value: { sessionId: string }) => void = () => {}
    vi.mocked(window.electronAPI.agentSession.start).mockImplementationOnce(
      () => new Promise((resolve) => { finishStart = resolve })
    )
    renderWorkspace(task, [agent])

    act(() => dispatchTaskShortcut({ action: TaskShortcutAction.RUN, taskId: task.id }))
    act(() => dispatchTaskShortcut({ action: TaskShortcutAction.RUN, taskId: task.id }))
    await act(async () => { finishStart({ sessionId: 'triage-session' }) })

    expect(window.electronAPI.agentSession.start).toHaveBeenCalledTimes(1)
  })

  it('offers Start and runs assigned work with R when the triage transcript is still visible', async () => {
    const task = makeRendererTask()
    useAgentStore.setState({ sessions: new Map([[task.id, {
      taskId: task.id, sessionId: null, agentId: 'triage-agent', status: SessionStatus.IDLE,
      messages: [{ id: 'msg', role: 'assistant', content: 'Assigned', timestamp: new Date() }],
      pendingApproval: null
    }]]) })
    renderWorkspace(task, [makeAgent({ config: { coding_agent: CodingAgentType.CODEX, model: 'gpt-6' } })])
    expect(screen.getByRole('button', { name: 'Start' })).toBeInTheDocument()
    act(() => dispatchTaskShortcut({ action: TaskShortcutAction.RUN, taskId: task.id }))
    await waitFor(() => expect(window.electronAPI.agentSession.start).toHaveBeenCalledWith('agent-1', task.id, undefined, undefined))
    expect(window.electronAPI.agentSession.resume).not.toHaveBeenCalled()
  })

  it('resumes an assigned task that has a persisted session through R', async () => {
    const task = makeRendererTask({ agent_id: 'agent-1', session_id: 'persisted-session' })
    renderWorkspace(task, [makeAgent({ config: { coding_agent: CodingAgentType.CODEX, model: 'gpt-6' } })])

    act(() => dispatchTaskShortcut({ action: TaskShortcutAction.RUN, taskId: task.id }))

    await waitFor(() => expect(window.electronAPI.agentSession.resume).toHaveBeenCalledWith('agent-1', task.id, 'persisted-session'))
    expect(window.electronAPI.agentSession.start).not.toHaveBeenCalled()
  })

  it('shows the ended reason, offers Restart and does not retry Resume after Cancel', async () => {
    const task = makeRendererTask({ agent_id: 'agent-1', session_id: 'persisted-session' })
    vi.mocked(window.electronAPI.agentSession.resume).mockResolvedValueOnce({ sessionId: '', ended: true, reason: 'The saved conversation is missing. Use Restart to carry prior context.' })
    renderWorkspace(task, [makeAgent({ config: { coding_agent: CodingAgentType.CODEX, model: 'gpt-6' } })])
    act(() => dispatchTaskShortcut({ action: TaskShortcutAction.RUN, taskId: task.id }))
    const dialog = await screen.findByRole('alertdialog')
    expect(within(dialog).getByText('The saved conversation is missing. Use Restart to carry prior context.')).toBeInTheDocument()
    expect(within(dialog).getByRole('button', { name: 'Restart' })).toBeInTheDocument()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByRole('button', { name: /resume/i })).not.toBeInTheDocument()
    act(() => dispatchTaskShortcut({ action: TaskShortcutAction.RUN, taskId: task.id }))
    expect(window.electronAPI.agentSession.resume).toHaveBeenCalledTimes(1)
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Restart' }))
    await waitFor(() => expect(window.electronAPI.agentSession.start).toHaveBeenCalledWith('agent-1', task.id, undefined, false, { reason: 'user_restart', caller: 'task_workspace_restart' }))
    expect(window.electronAPI.db.updateTask).not.toHaveBeenCalledWith(task.id, { session_id: null })
  })

  it('shows a visible error when a non-Cursor resume fails', async () => {
    const task = makeRendererTask({ agent_id: 'agent-1', session_id: 'persisted-session' })
    vi.mocked(window.electronAPI.agentSession.resume).mockRejectedValueOnce(new Error('Provider unavailable'))
    renderWorkspace(task, [makeAgent({ config: { coding_agent: CodingAgentType.CODEX, model: 'gpt-6' } })])

    act(() => dispatchTaskShortcut({ action: TaskShortcutAction.RUN, taskId: task.id }))

    await waitFor(() => expect(useProgressToastStore.getState().toasts.get(`session-resume-${task.id}`))
      .toMatchObject({ status: 'error', message: 'Provider unavailable' }))
    expect(useAgentStore.getState().sessions.get(task.id)?.sessionId).toBeNull()
  })

  it('sends continue to a failed live session through R', async () => {
    const task = makeRendererTask({
      agent_id: 'agent-1',
      session_id: 'failed-session',
      status: TaskStatus.AgentWorking
    })
    useAgentStore.getState().initSession(task.id, 'failed-session', 'agent-1')
    const failed = useAgentStore.getState().sessions.get(task.id)!
    useAgentStore.setState({ sessions: new Map([[task.id, { ...failed, status: SessionStatus.ERROR }]]) })
    renderWorkspace(task, [makeAgent({ config: { coding_agent: CodingAgentType.CODEX, model: 'gpt-6' } })])

    act(() => dispatchTaskShortcut({ action: TaskShortcutAction.RUN, taskId: task.id }))

    await waitFor(() => expect(window.electronAPI.agentSession.send).toHaveBeenCalledWith(
      'failed-session', 'continue', task.id, 'agent-1', undefined
    ))
    expect(window.electronAPI.agentSession.start).not.toHaveBeenCalled()
    expect(window.electronAPI.agentSession.resume).not.toHaveBeenCalled()
  })

  it('acts on the task as last rendered, not on a stale copy', async () => {
    const unassigned = makeRendererTask({ agent_id: null })
    const agent = makeAgent({ config: { coding_agent: CodingAgentType.CODEX, model: 'gpt-6' } })
    const { rerender } = renderWorkspace(unassigned, [agent])
    rerender(
      <TaskWorkspace
        task={makeRendererTask({ agent_id: 'agent-1' })}
        agents={[agent]}
        onEdit={noopFn}
        onDelete={noopFn}
        onUpdateAttachments={noopFn}
        onUpdateOutputFields={noopFn}
        onCompleteTask={noopFn}
        onAssignAgent={noopFn}
        onUpdateTask={noopAsync}
      />
    )

    act(() => dispatchTaskShortcut({ action: TaskShortcutAction.RUN, taskId: unassigned.id }))

    await waitFor(() => expect(window.electronAPI.agentSession.start).toHaveBeenCalledWith('agent-1', unassigned.id, undefined, undefined))
  })

  it('explains why R did nothing for a completed task', () => {
    const messages: Array<{ message: string; isError: boolean }> = []
    const unsubscribe = onShortcutFeedback((detail) => messages.push(detail))
    const task = makeRendererTask({ status: TaskStatus.Completed })
    renderWorkspace(task)

    act(() => dispatchTaskShortcut({ action: TaskShortcutAction.RUN, taskId: task.id }))
    unsubscribe()

    expect(messages).toEqual([{ message: 'This task is already completed', isError: true }])
    expect(window.electronAPI.agentSession.start).not.toHaveBeenCalled()
    expect(window.electronAPI.agentSession.resume).not.toHaveBeenCalled()
  })

  it('uses Notion for both the feedback button and action description', () => {
    useTaskSourceStore.setState({sources: [{id: 'src-notion', name: 'dmitry ai tasks', plugin_id: 'notion',
      mcp_server_id: '', config: {}, list_tool: '', list_tool_args: {}, update_tool: '', update_tool_args: {},
      enabled: true, last_synced_at: null, created_at: '', updated_at: ''}]})
    const task = makeRendererTask({source_id: 'src-notion', source: 'Notion', session_id: 'persisted', status: TaskStatus.ReadyForReview})
    renderWorkspace(task)
    act(() => dispatchTaskShortcut({action: TaskShortcutAction.COMPLETE, taskId: task.id}))
    expect(screen.getByRole('radio', {name: 'Close it in Notion'})).toBeInTheDocument()
    expect(screen.getByText('Action at Notion: complete. Completion sends this action and the task outputs to the source.')).toBeInTheDocument()
    expect(screen.queryByRole('radio', {name: 'Close it in dmitry ai tasks'})).toBeNull()
  })

  it.each([
    ['Submit Feedback', true], ['Submit Feedback', false], ['Skip', true], ['Skip', false]
  ] as const)('%s with source completion %s', async (button, completeAtSource) => {
    const task = makeRendererTask({status: TaskStatus.ReadyForReview, session_id: 'persisted', source_id: 'feedback', source: 'Notion'})
    useAgentStore.getState().initSession(task.id, 'persisted', 'agent-1')
    useAgentStore.setState(state => ({sessions: new Map(state.sessions).set(task.id, {
      ...state.sessions.get(task.id)!, status: SessionStatus.IDLE,
      messages: [{id: 'previous', role: 'assistant', content: 'Task done', timestamp: new Date()}]
    })}))
    renderWorkspace(task)
    act(() => dispatchTaskShortcut({ action: TaskShortcutAction.COMPLETE, taskId: task.id }))
    if (!completeAtSource) fireEvent.click(screen.getByRole('radio', {name: "I'll do it manually"}))
    const stars = screen.getAllByRole('button').filter(button => button.querySelector('svg.lucide-star'))
    fireEvent.click(stars[3])
    fireEvent.click(screen.getByRole('button', {name: button}))
    if (button === 'Submit Feedback') {
      await waitFor(() => expect(window.electronAPI.agentSession.send).toHaveBeenCalledWith('persisted', expect.stringContaining('Review the session and update skills'), task.id, 'agent-1', undefined))
      expect(window.electronAPI.db.updateTask).toHaveBeenCalledWith(task.id, {
        status: TaskStatus.AgentLearning, feedback_rating: 4, feedback_comment: null, complete_at_source: completeAtSource
      })
      expect(noopFn).not.toHaveBeenCalled()
    } else {
      await waitFor(() => expect(noopFn).toHaveBeenCalledWith(completeAtSource))
      expect(window.electronAPI.agentSession.send).not.toHaveBeenCalled()
    }
  })

  it.each([true, false])('starts learning after an ended session with source completion %s', async (completeAtSource) => {
    vi.mocked(window.electronAPI.agentSession.sendByTaskId).mockResolvedValueOnce({ success: true, sessionId: 'learning-session' })
    const task = makeRendererTask({ status: TaskStatus.ReadyForReview, session_id: 'ended-session', source: 'Notion', source_id: 'notion' })
    renderWorkspace(task)
    act(() => dispatchTaskShortcut({ action: TaskShortcutAction.COMPLETE, taskId: task.id }))
    if (!completeAtSource) fireEvent.click(screen.getByRole('radio', { name: "I'll do it manually" }))
    fireEvent.click(screen.getAllByRole('button').filter(button => button.querySelector('svg.lucide-star'))[4])
    fireEvent.click(screen.getByRole('button', { name: 'Submit Feedback' }))
    await waitFor(() => expect(window.electronAPI.agentSession.sendByTaskId).toHaveBeenCalledWith(
      task.id, expect.stringContaining('User rated this session 5/5'), undefined
    ))
    expect(window.electronAPI.agentSession.start).not.toHaveBeenCalled()
    expect(window.electronAPI.db.updateTask).toHaveBeenCalledWith(task.id, expect.objectContaining({
      status: TaskStatus.AgentLearning, complete_at_source: completeAtSource, feedback_rating: 5
    }))
    expect(window.electronAPI.db.updateTask).not.toHaveBeenCalledWith(task.id, { status: TaskStatus.ReadyForReview })
    expect(noopFn).not.toHaveBeenCalled()
  })

  it('shows a retryable error when the learning session cannot start', async () => {
    vi.mocked(window.electronAPI.agentSession.sendByTaskId).mockRejectedValueOnce(new Error('Agent is unavailable'))
    const task = makeRendererTask({status: TaskStatus.ReadyForReview, session_id: 'saved', source: 'Notion', source_id: 'notion'})
    renderWorkspace(task)
    act(() => dispatchTaskShortcut({action: TaskShortcutAction.COMPLETE, taskId: task.id}))
    fireEvent.click(screen.getAllByRole('button').filter(button => button.querySelector('svg.lucide-star'))[4])
    fireEvent.click(screen.getByRole('button', {name: 'Submit Feedback'}))
    await waitFor(() => expect(useProgressToastStore.getState().toasts.get('feedback-task-1')).toMatchObject({
      status: 'error', message: 'Agent is unavailable'
    }))
    await waitFor(() => expect(screen.getByRole('dialog')).toBeInTheDocument())
    expect(window.electronAPI.db.updateTask).toHaveBeenCalledWith(task.id, {status: TaskStatus.ReadyForReview})
    expect(window.electronAPI.agentSession.send).not.toHaveBeenCalled()
    expect(noopFn).not.toHaveBeenCalled()
  })

  it.each(['approve', undefined])('shows the Session Feedback source action %s before completion', async (action) => {
    const task = makeRendererTask({
      status: TaskStatus.ReadyForReview,
      session_id: 'persisted-session-1',
      source_id: 'session-feedback',
      source: 'Session Feedback',
      output_fields: action ? [{ id: 'action', name: 'Action', type: 'text', value: action }] : []
    })
    renderWorkspace(task)
    act(() => dispatchTaskShortcut({ action: TaskShortcutAction.COMPLETE, taskId: task.id }))
    expect(screen.getByText(`Action at Session Feedback: ${action || 'complete'}. Completion sends this action and the task outputs to the source.`)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('radio', { name: "I'll do it manually" }))
    expect(screen.getByText('Complete in 20x only. The source record will not change.')).toBeInTheDocument()
    expect(noopFn).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Skip' }))
    await waitFor(() => expect(noopFn).toHaveBeenCalledWith(false))
  })

  it('opens session feedback instead of completing immediately', () => {
    const task = makeRendererTask({
      status: TaskStatus.ReadyForReview,
      session_id: 'persisted-session-1'
    })

    renderWorkspace(task)
    act(() => dispatchTaskShortcut({ action: TaskShortcutAction.COMPLETE, taskId: task.id }))

    expect(screen.getByText('Session Feedback')).toBeInTheDocument()
    expect(noopFn).not.toHaveBeenCalled()
  })

  it('opens the snooze dialog for the selected task', () => {
    renderWorkspace(makeRendererTask())
    act(() => dispatchTaskShortcut({ action: TaskShortcutAction.SNOOZE, taskId: 'task-1' }))
    expect(screen.getByText('Snooze Task')).toBeInTheDocument()
  })

  it('opens the requested task panel', () => {
    renderWorkspace(makeRendererTask())
    act(() => dispatchTaskShortcut({ action: TaskShortcutAction.OPEN_DETAILS, taskId: 'task-1' }))
    expect(useArtifactStore.getState().getUI('task-1').activeTabId).toBe(PinnedArtifactTabId.DETAILS)
  })

})

describe('TaskWorkspace – artifacts/details sidebar default width', () => {
  // Keys older than the current one must all be ignored as stale.
  const STALE_KEYS = [
    '20x:task:transcriptWidth', // v1: pre-redesign widths
    '20x:task:transcriptWidth:v2' // v2: poisoned by scaled-canvas drags
  ]
  const V3_KEY = '20x:task:transcriptWidth:v3'

  let layoutWidth: number
  let screenScale: number

  beforeEach(() => {
    STALE_KEYS.forEach((key) => window.localStorage.removeItem(key))
    window.localStorage.removeItem(V3_KEY)
    // jsdom reports zero-sized rects and offsetWidth 0; give the workspace
    // body a deterministic layout width, optionally scaled by a canvas-style
    // ancestor transform: offsetWidth is LAYOUT px, getBoundingClientRect()
    // is SCREEN px (scaled) — exactly how canvas task panels behave.
    // offsetWidth lives on Element.prototype in jsdom, so shadow it directly
    // on HTMLDivElement.prototype rather than spyOn.
    layoutWidth = 1_000
    screenScale = 1
    Object.defineProperty(HTMLDivElement.prototype, 'offsetWidth', {
      configurable: true,
      get: () => layoutWidth
    })
    vi.spyOn(HTMLDivElement.prototype, 'getBoundingClientRect').mockImplementation(() => ({
      width: layoutWidth * screenScale, height: 800, top: 0, left: 0,
      bottom: 800, right: layoutWidth * screenScale, x: 0, y: 0,
      toJSON: () => ({})
    } as DOMRect))
    // jsdom may throw "no active pointer" on pointer capture; the drag tests
    // only need the pointermove/pointerup handlers to fire. Define the stubs
    // (rather than spyOn) since this jsdom build may not implement them.
    for (const capture of ['setPointerCapture', 'releasePointerCapture'] as const) {
      Object.defineProperty(HTMLDivElement.prototype, capture, {
        configurable: true,
        writable: true,
        value: vi.fn()
      })
    }
  })

  afterEach(() => {
    delete (HTMLDivElement.prototype as unknown as Record<string, unknown>).offsetWidth
    for (const capture of ['setPointerCapture', 'releasePointerCapture'] as const) {
      delete (HTMLDivElement.prototype as unknown as Record<string, unknown>)[capture]
    }
    vi.restoreAllMocks()
  })

  const renderWorkingTask = () => {
    const task = makeRendererTask({
      status: TaskStatus.AgentWorking,
      session_id: 'persisted-session-1'
    })
    renderWorkspace(task)
  }

  const openDetailsPanel = () => {
    fireEvent.click(screen.getAllByRole('button', { name: 'Details' })[0])
  }

  it('gives the artifacts/details sidebar ~40% of the workspace by default', () => {
    renderWorkingTask()
    openDetailsPanel()

    // 60% of the 1000px workspace body goes to the transcript; the remaining
    // ~396px (minus the resizer) is the artifacts/details sidebar.
    expect(screen.getByTestId('transcript-pane').style.width).toBe('600px')
  })

  it('ignores stale widths persisted under legacy storage keys', () => {
    STALE_KEYS.forEach((key) => window.localStorage.setItem(key, '340'))
    renderWorkingTask()
    openDetailsPanel()

    expect(screen.getByTestId('transcript-pane').style.width).toBe('600px')
  })

  it('respects a user-dragged width persisted under the current key', () => {
    window.localStorage.setItem(V3_KEY, '340')
    renderWorkingTask()
    openDetailsPanel()

    expect(screen.getByTestId('transcript-pane').style.width).toBe('340px')
  })

  it('does not persist system clamps back to storage as user preferences', () => {
    // Width far beyond the 1000px container must be clamped on screen...
    window.localStorage.setItem(V3_KEY, '1200')
    renderWorkingTask()
    openDetailsPanel()

    expect(screen.getByTestId('transcript-pane').style.width).toBe('676px')
    // ...but the stored preference keeps its original value.
    expect(window.localStorage.getItem(V3_KEY)).toBe('1200')
  })

  it('computes the default split in layout px inside scaled canvas panels', () => {
    // Canvas task panels render under scale(zoom): rect measurements come
    // back scaled while width styles apply in local px. A 1020px panel at
    // zoom 0.5 must default to 60% of its LOCAL width (612px), not collapse
    // to the 320px floor and leave the sidebar at ~70%.
    layoutWidth = 1_020
    screenScale = 0.5
    renderWorkingTask()
    openDetailsPanel()

    expect(screen.getByTestId('transcript-pane').style.width).toBe('612px')
  })

  it('converts drag positions to layout px so the sidebar can shrink in scaled panels', () => {
    layoutWidth = 1_020
    screenScale = 0.5
    renderWorkingTask()
    openDetailsPanel()

    const resizer = screen.getByRole('separator', { name: 'Resize transcript' })
    fireEvent.pointerDown(resizer, { pointerId: 1, clientX: 300 })
    // Pointer at screen x=400 → local x=800 (scale 0.5) → clamped to 696.
    // The sidebar can now go down to ~31% instead of being stuck at ~70%.
    fireEvent.pointerMove(resizer, { pointerId: 1, clientX: 400 })
    fireEvent.pointerUp(resizer, { pointerId: 1 })

    expect(screen.getByTestId('transcript-pane').style.width).toBe('696px')
    // The drag persists a LOCAL px value under the current key.
    expect(window.localStorage.getItem(V3_KEY)).toBe('696')
  })
})

describe('TaskWorkspace – messaging a task whose session has ended', () => {
  const sessionApi = () => window.electronAPI.agentSession as unknown as Record<string, ReturnType<typeof vi.fn>>

  const renderCompletedTask = () =>
    renderWorkspace(
      makeRendererTask({ status: TaskStatus.Completed, session_id: 'persisted-session-1' })
    )

  it('asks the backend to continue a saved session when the renderer has no mapping', async () => {
    renderCompletedTask()
    fireEvent.click(screen.getByTestId('mock-send'))
    await waitFor(() => expect(sessionApi().sendByTaskId).toHaveBeenCalledWith('task-1', 'approved', undefined))
    expect(sessionApi().start).not.toHaveBeenCalled()
    expect(sessionApi().resume).not.toHaveBeenCalled()
  })

  it('does not send a new initial prompt after an idle mapping is remounted with a null task ID', async () => {
    const task = makeRendererTask({ status: TaskStatus.ReadyForReview, session_id: null })
    useAgentStore.getState().initSession(task.id, 'existing-session', 'agent-1')
    useAgentStore.setState(state => ({ sessions: new Map(state.sessions).set(task.id, { ...state.sessions.get(task.id)!, status: SessionStatus.IDLE }) }))
    const view = renderWorkspace(task)
    view.unmount()
    renderWorkspace(task)
    fireEvent.click(screen.getByTestId('mock-send'))
    await waitFor(() => expect(sessionApi().send).toHaveBeenCalledWith('existing-session', 'approved', 'task-1', 'agent-1', undefined))
    expect(sessionApi().start).not.toHaveBeenCalled()
    expect(useAgentStore.getState().sessions.get(task.id)?.sessionId).toBe('existing-session')
  })
})

describe('TaskWorkspace – stale triage session cleanup', () => {
  it('sets up worktrees when adding repos to a task with only a persisted session_id', async () => {
    ;(window.electronAPI.github.checkCli as ReturnType<typeof vi.fn>).mockResolvedValue({ installed: true, authenticated: true })
    ;(window.electronAPI.gitlab.checkCli as ReturnType<typeof vi.fn>).mockResolvedValue({ installed: false, authenticated: false })

    const task = makeRendererTask({
      repos: ['peakflo/20x'],
      status: TaskStatus.AgentWorking,
      session_id: 'persisted-session-1'
    })

    renderWorkspace(task)

    fireEvent.click(screen.getAllByRole('button', { name: 'Details' })[0])
    // Use exact-match regex — loose /add/i would also match the
    // CollapsibleDescription's "Add description..." inline-edit placeholder.
    fireEvent.click(screen.getAllByRole('button', { name: /^add$/i })[0])
    fireEvent.click(await screen.findByTestId('mock-confirm-repo'))

    await waitFor(() => {
      expect(window.electronAPI.worktree.setup).toHaveBeenCalledWith(
        task.id,
        [{ fullName: 'peakflo/api', defaultBranch: 'main' }],
        'peakflo',
        'github'
      )
    })
  })

  it('keeps an idle mapping until the backend confirms its identity', () => {
    // Simulate a leftover triage session: sessionId set, idle, has messages, but task
    // has already transitioned to NotStarted and has no persisted session_id.
    const taskId = 'task-1'
    useAgentStore.getState().initSession(taskId, 'triage-session-123', 'agent-1')
    // Manually set status to idle and add a message (simulating triage completion while unmounted)
    useAgentStore.setState((state) => {
      const session = state.sessions.get(taskId)!
      const updated = {
        ...session,
        status: SessionStatus.IDLE,
        messages: [
          {
            id: 'msg-1',
            role: 'assistant' as const,
            content: 'Triage complete',
            timestamp: new Date()
          }
        ]
      }
      return { sessions: new Map(state.sessions).set(taskId, updated) }
    })

    // Sanity: session exists before render
    expect(useAgentStore.getState().sessions.has(taskId)).toBe(true)

    const task = makeRendererTask({
      id: taskId,
      status: TaskStatus.NotStarted,
      agent_id: 'agent-1',
      session_id: null // triage never persists session_id
    })

    act(() => {
      renderWorkspace(task)
    })

    // A null task projection does not prove that this mapping is stale.
    expect(useAgentStore.getState().sessions.has(taskId)).toBe(true)
  })

  it('does NOT remove session when task is still triaging', () => {
    const taskId = 'task-1'
    useAgentStore.getState().initSession(taskId, 'triage-session-123', 'agent-1')

    // Session is working (triage still in progress)
    expect(useAgentStore.getState().sessions.has(taskId)).toBe(true)

    const task = makeRendererTask({
      id: taskId,
      status: TaskStatus.Triaging,
      agent_id: null,
      session_id: null
    })

    act(() => {
      renderWorkspace(task)
    })

    // Session should still be present — triage is still running
    expect(useAgentStore.getState().sessions.has(taskId)).toBe(true)
  })

  it('does NOT remove session when task has a persisted session_id (coding session)', () => {
    const taskId = 'task-1'
    useAgentStore.getState().initSession(taskId, 'coding-session-456', 'agent-1')
    // Set to idle with messages (completed coding session transcript)
    useAgentStore.setState((state) => {
      const session = state.sessions.get(taskId)!
      const updated = {
        ...session,
        status: SessionStatus.IDLE,
        messages: [
          {
            id: 'msg-1',
            role: 'assistant' as const,
            content: 'Coding done',
            timestamp: new Date()
          }
        ]
      }
      return { sessions: new Map(state.sessions).set(taskId, updated) }
    })

    const task = makeRendererTask({
      id: taskId,
      status: TaskStatus.NotStarted,
      agent_id: 'agent-1',
      session_id: 'coding-session-456' // persisted — this is a real coding session
    })

    act(() => {
      renderWorkspace(task)
    })

    // Session should still be present — it's a legitimate coding session, not stale triage
    expect(useAgentStore.getState().sessions.has(taskId)).toBe(true)
  })

  it('routes unresolved question replies to approve even when status is not waiting approval', async () => {
    const taskId = 'task-1'
    const agentId = 'agent-1'

    useAgentStore.getState().initSession(taskId, 'session-1', agentId)
    useAgentStore.setState((state) => {
      const session = state.sessions.get(taskId)!
      return {
        sessions: new Map(state.sessions).set(taskId, {
          ...session,
          status: SessionStatus.IDLE,
          messages: [
            {
              id: 'question-1',
              role: 'assistant' as const,
              content: 'Need approval',
              timestamp: new Date(),
              partType: 'question',
              tool: {
                name: 'permission',
                status: 'pending',
                requestId: 'pi-request-1',
                questions: [
                  {
                    header: 'Permission',
                    question: 'Allow write?',
                    options: [{ label: 'Yes', description: 'Allow once' }]
                  }
                ]
              }
            }
          ]
        })
      }
    })

    const task = makeRendererTask({ id: taskId, status: TaskStatus.AgentWorking, session_id: 'session-1' })
    renderWorkspace(task)

    fireEvent.click(screen.getByTestId('mock-send'))
    fireEvent.click(screen.getByTestId('mock-send'))

    await waitFor(() => {
      expect(window.electronAPI.agentSession.approve).toHaveBeenCalledWith(
        'session-1',
        true,
        'approved',
        'permission',
        'pi-request-1'
      )
    })
    expect(window.electronAPI.agentSession.approve).toHaveBeenCalledTimes(1)
    expect(window.electronAPI.agentSession.send).not.toHaveBeenCalled()
  })

  it('on a runner, composer text never answers a pending permission request', async () => {
    const taskId = 'task-1'
    const agentId = 'agent-1'

    useAgentStore.getState().initSession(taskId, 'session-1', agentId)
    useAgentStore.setState((state) => {
      const session = state.sessions.get(taskId)!
      return {
        sessions: new Map(state.sessions).set(taskId, {
          ...session,
          status: SessionStatus.IDLE,
          messages: [
            {
              id: 'question-1',
              role: 'assistant' as const,
              content: 'Need approval',
              timestamp: new Date(),
              partType: 'question',
              tool: {
                name: 'permission',
                status: 'pending',
                requestId: 'pi-request-1',
                questions: [
                  {
                    header: 'Permission',
                    question: 'Allow write?',
                    options: [{ label: 'Yes', description: 'Allow once' }]
                  }
                ]
              }
            }
          ]
        })
      }
    })

    useRemoteTaskStore.setState({ states: { [taskId]: { taskId, sync: 'live', runnerName: 'studio-mac' } as never } })
    const task = makeRendererTask({ id: taskId, status: TaskStatus.AgentWorking, session_id: 'session-1' })
    renderWorkspace(task)

    fireEvent.click(screen.getByTestId('mock-send'))
    fireEvent.click(screen.getByTestId('mock-send'))

    await waitFor(() => {
      expect(window.electronAPI.agentSession.send).toHaveBeenCalled()
    })
    expect(window.electronAPI.agentSession.approve).not.toHaveBeenCalled()
    useRemoteTaskStore.setState({ states: {} })
  })

  it('resumes a lost session before it answers a persisted Pi question', async () => {
    const taskId = 'task-1'
    const agentId = 'agent-1'
    useAgentStore.setState({
      sessions: new Map([[taskId, {
        sessionId: null,
        agentId,
        taskId,
        status: SessionStatus.IDLE,
        messages: [{
          id: 'pi-question-request-3',
          role: 'assistant',
          content: 'Choose an environment',
          timestamp: new Date(),
          partType: 'question',
          tool: {
            name: 'question',
            status: 'running',
            requestId: 'request-3',
            questions: [{
              header: 'Environment',
              question: 'Choose an environment',
              options: [{ label: 'Stage', description: 'Stage' }]
            }]
          }
        }],
        pendingApproval: null
      }]])
    })
    vi.mocked(window.electronAPI.agentSession.resume).mockResolvedValue({ sessionId: 'resumed-session-3' })
    const task = makeRendererTask({
      id: taskId,
      status: TaskStatus.AgentWorking,
      agent_id: agentId,
      session_id: 'persisted-session-3'
    })

    renderWorkspace(task)
    fireEvent.click(screen.getByTestId('mock-send'))

    await waitFor(() => {
      expect(window.electronAPI.agentSession.resume).toHaveBeenCalledWith(agentId, taskId, 'persisted-session-3')
      expect(window.electronAPI.agentSession.approve).toHaveBeenCalledWith(
        'resumed-session-3',
        true,
        'approved',
        'question',
        'request-3'
      )
    })
  })

  it('uses backend continuation for a persisted session without a renderer mapping', async () => {
    const taskId = 'task-1'
    const agentId = 'agent-1'

    useAgentStore.setState({
      sessions: new Map([
        [taskId, {
          sessionId: null,
          agentId,
          taskId,
          status: SessionStatus.IDLE,
          messages: [
            {
              id: 'msg-1',
              role: 'assistant',
              content: 'Previous transcript',
              timestamp: new Date()
            }
          ],
          pendingApproval: null
        }]
      ])
    })

    vi.mocked(window.electronAPI.agentSession.resume).mockResolvedValue({ sessionId: 'resumed-session-1' })

    const task = makeRendererTask({
      id: taskId,
      status: TaskStatus.ReadyForReview,
      agent_id: agentId,
      session_id: 'persisted-session-1'
    })

    renderWorkspace(task)

    fireEvent.click(screen.getByTestId('mock-send'))

    await waitFor(() => {
      expect(window.electronAPI.agentSession.sendByTaskId).toHaveBeenCalledWith(taskId, 'approved', undefined)
    })

    await waitFor(() => {
      expect(window.electronAPI.agentSession.start).not.toHaveBeenCalled()
    })
  })
})
