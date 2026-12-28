import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import { render, screen, cleanup, fireEvent } from '@testing-library/react'
import { DashboardWorkspace } from './DashboardWorkspace'
import { useDashboardStore } from '@/stores/dashboard-store'
import { useEnterpriseStore } from '@/stores/enterprise-store'
import { useTaskStore } from '@/stores/task-store'
import { useUIStore } from '@/stores/ui-store'
import { TaskStatus } from '@/types'
import type { WorkfloTask } from '@/types'

// Mock use-snooze-tick to avoid IPC dependency in tests
vi.mock('@/hooks/use-snooze-tick', () => ({
  useSnoozeTick: () => 0
}))

// Mock ipc-client - prevent real API calls during tests
vi.mock('@/lib/ipc-client', () => ({
  enterpriseApi: {
    apiRequest: vi.fn().mockResolvedValue({}),
    login: vi.fn(),
    selectTenant: vi.fn(),
    logout: vi.fn(),
    getSession: vi.fn().mockResolvedValue({ isAuthenticated: false }),
    refreshToken: vi.fn(),
    getApiUrl: vi.fn().mockResolvedValue('http://localhost:2000'),
    getJwt: vi.fn().mockResolvedValue('mock-jwt-token'),
    enableIframeAuth: vi.fn().mockResolvedValue({ apiUrl: 'http://localhost:2000' }),
    disableIframeAuth: vi.fn().mockResolvedValue(undefined)
  },
  taskApi: {
    getAll: vi.fn().mockResolvedValue([])
  },
  // The command box now offers dictation, so the voice store loads with it.
  voiceApi: {
    getSnapshot: vi.fn().mockResolvedValue({
      enabled: false,
      engine: { state: 'model_missing', message: '' },
      models: [],
      shortcut: '',
      runtime: { installed: false, version: null, modulePath: null, sizeBytes: 0 },
      state: 'disabled',
      turnId: null,
      partial: '',
      final: ''
    }),
    getPermission: vi.fn().mockResolvedValue({ status: 'not-determined' }),
    getRuntime: vi.fn().mockResolvedValue({ installed: false, version: null, modulePath: null, sizeBytes: 0 }),
    listModels: vi.fn().mockResolvedValue([]),
    startTurn: vi.fn(),
    endTurn: vi.fn(),
    cancelTurn: vi.fn(),
    pushAudio: vi.fn(),
    onState: vi.fn(() => vi.fn()),
    onPartial: vi.fn(() => vi.fn()),
    onFinal: vi.fn(() => vi.fn()),
    onSegment: vi.fn(() => vi.fn()),
    onOutcome: vi.fn(() => vi.fn()),
    onStatus: vi.fn(() => vi.fn()),
    onError: vi.fn(() => vi.fn()),
    onNavigate: vi.fn(() => vi.fn()),
    onDictate: vi.fn(() => vi.fn()),
    onHotkey: vi.fn(() => vi.fn()),
    onRuntimeProgress: vi.fn(() => vi.fn())
  },
  settingsApi: {
    get: vi.fn().mockResolvedValue(null),
    set: vi.fn().mockResolvedValue(undefined),
    getAll: vi.fn().mockResolvedValue({})
  },
  onTaskUpdated: vi.fn(() => () => {}),
  onTaskCreated: vi.fn(() => () => {}),
  onTaskDeleted: vi.fn(() => () => {}),
  onTasksRefresh: vi.fn(() => () => {}),
  onAgentStatus: vi.fn(() => () => {}),
  onAgentOutput: vi.fn(() => () => {}),
  onAgentOutputBatch: vi.fn(() => () => {}),
  onTranscriptChanged: vi.fn(() => () => {}),
  onAgentApproval: vi.fn(() => () => {}),
  onAgentIncompatibleSession: vi.fn(() => () => {}),
  agentApi: {
    getAll: vi.fn().mockResolvedValue([]),
    create: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
    startSession: vi.fn(),
    stopSession: vi.fn(),
    sendMessage: vi.fn(),
    approveAction: vi.fn(),
    rejectAction: vi.fn()
  },
  taskSourceApi: { sync: vi.fn() }
}))

afterEach(cleanup)

function makeTask(overrides: Partial<WorkfloTask> = {}): WorkfloTask {
  return {
    id: 'task-1',
    title: 'Test task',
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
    agent_id: null,
    session_id: null,
    external_id: null,
    source_id: null,
    source: 'local',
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
    parent_task_id: null,
    sort_order: 0,
    created_at: '2026-03-28T08:00:00Z',
    updated_at: '2026-03-28T08:00:00Z',
    ...overrides
  }
}

beforeEach(() => {
  // Reset dashboard store with fetchAll as a no-op
  useDashboardStore.setState({
    applications: [],
    presetupTemplates: [],
    stats: null,
    localStats: null,
    timeWindow: '7d',
    applicationsLoading: false,
    presetupLoading: false,
    presetupProvisioning: null,
    statsLoading: false,
    hasFetchedOnce: false,
    applicationsError: null,
    statsError: null,
    fetchAll: vi.fn(),
    fetchAllIfNeeded: vi.fn(),
    startPeriodicRefresh: vi.fn(),
    stopPeriodicRefresh: vi.fn(),
    updateLocalStats: vi.fn()
  })
  useEnterpriseStore.setState({
    isAuthenticated: false,
    isLoading: false,
    error: null,
    userEmail: null,
    userId: null,
    currentTenant: null,
    availableTenants: null,
    authStep: null,
    stepPromptOpen: false,
    activeLoginModals: 0
  })
  useTaskStore.setState({
    tasks: [],
    selectedTaskId: null,
    isLoading: false,
    error: null
  })
  useUIStore.setState({
    showOrchestrator: false,
    createTaskPrefill: null
  })
})

describe('DashboardWorkspace', () => {
  it('shows connect CTA when not authenticated', () => {
    render(<DashboardWorkspace />)
    expect(screen.getByText('Connect to 20x Cloud')).toBeDefined()
    expect(screen.getByText('Connect')).toBeDefined() // CTA button
  })

  it('renders hero section with rotating title', () => {
    render(<DashboardWorkspace />)
    // One of the rotating titles should be visible
    expect(screen.getByText('What do you want to finish today?')).toBeDefined()
  })

  it('renders command input', () => {
    render(<DashboardWorkspace />)
    expect(screen.getByPlaceholderText('Ask Mastermind or describe a task...')).toBeDefined()
  })

  it('renders quick chips', () => {
    render(<DashboardWorkspace />)
    expect(screen.getByText('Summarize this week')).toBeDefined()
    expect(screen.getByText('Draft outreach email')).toBeDefined()
  })

  it('renders task board with status columns', () => {
    useTaskStore.setState({
      tasks: [
        makeTask({ id: 'task-1', title: 'Some task', status: TaskStatus.NotStarted })
      ]
    })
    render(<DashboardWorkspace />)
    expect(screen.getByText('Task Board')).toBeDefined()
    expect(screen.getByText('Not Started')).toBeDefined()
    expect(screen.getByText('Agent Working')).toBeDefined()
  })

  it('hides applications section when no data', () => {
    useEnterpriseStore.setState({ isAuthenticated: true })

    render(<DashboardWorkspace />)
    // Applications block should not render at all when empty
    expect(screen.queryByText(/No applications found/)).toBeNull()
    expect(screen.queryByText('Applications')).toBeNull()
  })

  it('renders application tabs when data is loaded', () => {
    useEnterpriseStore.setState({ isAuthenticated: true })
    useDashboardStore.setState({
      applications: [
        {
          workflowId: 'wf-1',
          tenantId: 'tenant-1',
          name: 'AI Accountant',
          description: 'Automated accounting',
          status: 'Active',
          lastRun: '2026-03-28T10:00:00Z',
          runCount: 42,
          updatedAt: '2026-03-28T10:00:00Z',
          version: 3
        }
      ]
    })

    render(<DashboardWorkspace />)
    expect(screen.getByText('AI Accountant')).toBeDefined()
  })

  it('renders task board columns with local 20x tasks', () => {
    useEnterpriseStore.setState({ isAuthenticated: true })
    useTaskStore.setState({
      tasks: [
        makeTask({ id: 'task-1', title: 'Review invoice', status: TaskStatus.NotStarted, priority: 'high' }),
        makeTask({ id: 'task-2', title: 'Process payment', status: TaskStatus.AgentWorking, priority: 'medium' })
      ]
    })

    render(<DashboardWorkspace />)
    // Column headers (20x task statuses)
    expect(screen.getByText('Not Started')).toBeDefined()
    expect(screen.getByText('Agent Working')).toBeDefined()
    // Task cards
    expect(screen.getByText('Review invoice')).toBeDefined()
    expect(screen.getByText('Process payment')).toBeDefined()
    expect(screen.getByText('high')).toBeDefined()
  })

  it('hides the Model Error column when no task is in that state', () => {
    useTaskStore.setState({
      tasks: [
        makeTask({ id: 'task-1', title: 'Some task', status: TaskStatus.NotStarted })
      ]
    })

    render(<DashboardWorkspace />)
    expect(screen.queryByText('Model Error')).toBeNull()
    // Other empty columns still render
    expect(screen.getByText('Triaging')).toBeDefined()
    expect(screen.getByText('Ready for Review')).toBeDefined()
  })

  it('shows the Model Error column when at least one task is in that state', () => {
    useTaskStore.setState({
      tasks: [
        makeTask({ id: 'task-1', title: 'Some task', status: TaskStatus.NotStarted }),
        makeTask({ id: 'task-2', title: 'Failed task', status: TaskStatus.ModelError })
      ]
    })

    render(<DashboardWorkspace />)
    expect(screen.getByText('Model Error')).toBeDefined()
    expect(screen.getByText('Failed task')).toBeDefined()
  })

  it('filters out subtasks from the task board', () => {
    useEnterpriseStore.setState({ isAuthenticated: true })
    useTaskStore.setState({
      tasks: [
        makeTask({ id: 'parent-1', title: 'Parent task', status: TaskStatus.NotStarted }),
        makeTask({ id: 'sub-1', title: 'Subtask', status: TaskStatus.NotStarted, parent_task_id: 'parent-1' })
      ]
    })

    render(<DashboardWorkspace />)
    expect(screen.getByText('Parent task')).toBeDefined()
    expect(screen.queryByText('Subtask')).toBeNull()
    // Count shows 1 active task (only parent)
    expect(screen.getByText('1 active task')).toBeDefined()
  })

  it('shows empty task board when no tasks', () => {
    useEnterpriseStore.setState({ isAuthenticated: true })

    render(<DashboardWorkspace />)
    expect(screen.getByText(/No tasks yet/)).toBeDefined()
  })

  it('calls fetchAllIfNeeded on mount when authenticated (no reload on tab switch)', () => {
    const mockFetchAllIfNeeded = vi.fn()
    const mockStartPeriodicRefresh = vi.fn()
    useDashboardStore.setState({
      fetchAllIfNeeded: mockFetchAllIfNeeded,
      startPeriodicRefresh: mockStartPeriodicRefresh
    })
    useEnterpriseStore.setState({ isAuthenticated: true })

    render(<DashboardWorkspace />)
    expect(mockFetchAllIfNeeded).toHaveBeenCalledOnce()
    expect(mockStartPeriodicRefresh).toHaveBeenCalledOnce()
  })

  it('does not refetch when component remounts (tab switch) if data already loaded', () => {
    const mockFetchAll = vi.fn()
    const mockFetchAllIfNeeded = vi.fn()
    useDashboardStore.setState({
      fetchAll: mockFetchAll,
      fetchAllIfNeeded: mockFetchAllIfNeeded,
      startPeriodicRefresh: vi.fn(),
      stopPeriodicRefresh: vi.fn(),
      hasFetchedOnce: true
    })
    useEnterpriseStore.setState({ isAuthenticated: true })

    render(<DashboardWorkspace />)
    // fetchAllIfNeeded is called but should be a no-op since hasFetchedOnce is true
    expect(mockFetchAllIfNeeded).toHaveBeenCalledOnce()
    // fetchAll should NOT be called directly
    expect(mockFetchAll).not.toHaveBeenCalled()
  })

  it('computes local stats on mount even when not authenticated', () => {
    const mockUpdateLocalStats = vi.fn()
    useDashboardStore.setState({ updateLocalStats: mockUpdateLocalStats })
    useTaskStore.setState({
      tasks: [
        makeTask({ id: 'task-1', title: 'Task 1', status: TaskStatus.NotStarted }),
        makeTask({ id: 'task-2', title: 'Task 2', status: TaskStatus.Completed })
      ]
    })

    render(<DashboardWorkspace />)
    expect(mockUpdateLocalStats).toHaveBeenCalled()
  })

  it('hides snoozed tasks from the task board', () => {
    const futureDate = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString()
    useTaskStore.setState({
      tasks: [
        makeTask({ id: 'active-1', title: 'Active task', status: TaskStatus.NotStarted }),
        makeTask({ id: 'snoozed-1', title: 'Snoozed task', status: TaskStatus.NotStarted, snoozed_until: futureDate }),
        makeTask({ id: 'snoozed-2', title: 'Someday task', status: TaskStatus.AgentWorking, snoozed_until: '9999-12-31T00:00:00.000Z' })
      ]
    })

    render(<DashboardWorkspace />)
    expect(screen.getByText('Active task')).toBeDefined()
    expect(screen.queryByText('Snoozed task')).toBeNull()
    expect(screen.queryByText('Someday task')).toBeNull()
    // Only 1 active task (snoozed ones are excluded)
    expect(screen.getByText('1 active task')).toBeDefined()
  })

  it('shows tasks whose snooze has expired', () => {
    const pastDate = new Date(Date.now() - 60 * 60 * 1000).toISOString()
    useTaskStore.setState({
      tasks: [
        makeTask({ id: 'expired-snooze', title: 'Expired snooze task', status: TaskStatus.NotStarted, snoozed_until: pastDate })
      ]
    })

    render(<DashboardWorkspace />)
    expect(screen.getByText('Expired snooze task')).toBeDefined()
  })

  it('resets hasFetchedOnce and errors when isAuthenticated goes false (re-login scenario)', () => {
    // Simulate: previous fetch failed and set hasFetchedOnce + errors
    useDashboardStore.setState({
      hasFetchedOnce: true,
      applicationsError: 'No refresh token available — please sign in again',
      statsError: 'Session expired — please sign in again',
      fetchAllIfNeeded: vi.fn(),
      startPeriodicRefresh: vi.fn(),
      stopPeriodicRefresh: vi.fn()
    })
    useEnterpriseStore.setState({ isAuthenticated: true })

    const { rerender } = render(<DashboardWorkspace />)

    // Simulate logout / session clear: isAuthenticated → false
    useEnterpriseStore.setState({ isAuthenticated: false })
    rerender(<DashboardWorkspace />)

    // Dashboard fetch state should be reset
    const state = useDashboardStore.getState()
    expect(state.hasFetchedOnce).toBe(false)
    expect(state.applicationsError).toBeNull()
    expect(state.statsError).toBeNull()
  })

  it('clicking a task card sets dashboardPreviewTaskId in UI store', () => {
    useTaskStore.setState({
      tasks: [
        makeTask({ id: 'task-abc', title: 'Clickable task', status: TaskStatus.NotStarted })
      ]
    })

    render(<DashboardWorkspace />)
    fireEvent.click(screen.getByText('Clickable task'))

    // Should set the preview task ID in the UI store (dialog rendered by AppLayout)
    expect(useUIStore.getState().dashboardPreviewTaskId).toBe('task-abc')
  })

  it('quick chip click for task opens create modal with prefill', () => {
    render(<DashboardWorkspace />)
    fireEvent.click(screen.getByText('Draft outreach email'))

    const state = useUIStore.getState()
    expect(state.activeModal).toBe('create')
    expect(state.createTaskPrefill).toBeDefined()
    expect(state.createTaskPrefill?.title).toBe('Draft outreach email')
  })

  it('does not auto-open a second login modal while another login modal is open', () => {
    useEnterpriseStore.setState({
      availableTenants: [
        { id: 'tenant-1', name: 'Alpha Studio', isPrimary: true },
        { id: 'tenant-2', name: 'Beta Labs', isPrimary: false }
      ],
      activeLoginModals: 1
    })

    render(<DashboardWorkspace />)

    expect(screen.queryByText('Select Organization')).toBeNull()
  })

  it('auto-opens the login modal for tenant selection when no other login modal is open', () => {
    useEnterpriseStore.setState({
      availableTenants: [
        { id: 'tenant-1', name: 'Alpha Studio', isPrimary: true },
        { id: 'tenant-2', name: 'Beta Labs', isPrimary: false }
      ],
      activeLoginModals: 0
    })

    render(<DashboardWorkspace />)

    expect(screen.getByText('Select Organization')).toBeInTheDocument()
    expect(useEnterpriseStore.getState().activeLoginModals).toBe(1)
  })
})
