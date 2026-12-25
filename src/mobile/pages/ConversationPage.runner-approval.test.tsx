import { act, cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SessionStatus, useAgentStore } from '../stores/agent-store'
import { useRemoteTaskStore } from '../stores/remote-task-store'
import { api } from '../api/client'
import { ConversationPage } from './ConversationPage'

vi.mock('../stores/connection-store', () => ({ useConnectionStore: () => false }))
vi.mock('../components/UsageLimitRecoveryNotice', () => ({ UsageLimitRecoveryNotice: () => null }))
vi.mock('../components/ChatInput', () => ({
  ChatInput: ({ onSend }: { onSend: (m: string) => void }) => <button data-testid="send" onClick={() => onSend('no, do not run that')}>send</button>
}))
vi.mock('../api/client', () => ({
  api: {
    sessions: { approve: vi.fn(async () => ({ success: true })), send: vi.fn(async () => ({ success: true })) },
    tasks: { remoteState: vi.fn(async () => null) }
  }
}))

const taskId = 'task-1'

function permissionSession() {
  useAgentStore.setState({
    bindTranscript: vi.fn(),
    sessions: new Map([[taskId, {
      taskId, sessionId: 'session', agentId: 'agent', status: SessionStatus.IDLE,
      messages: [{
        id: 'perm', role: 'assistant', content: '', timestamp: new Date(), partType: 'question',
        tool: { name: 'permission', status: 'pending', requestId: 'perm-1', questions: [{ header: '', question: 'git push', options: [{ label: 'Allow' }, { label: 'Reject' }] }] }
      }]
    }]])
  })
}

beforeEach(() => {
  permissionSession()
})
afterEach(() => {
  cleanup()
  vi.clearAllMocks()
  useAgentStore.setState(useAgentStore.getInitialState())
  useRemoteTaskStore.setState({ states: {} })
})

describe('mobile composer on a runner approval', () => {
  it('typed text never approves a runner permission: it is sent as a normal message', async () => {
    useRemoteTaskStore.setState({ states: { [taskId]: { taskId, sync: 'live', runnerName: 'studio-mac' } as never } })
    render(<ConversationPage taskId={taskId} onNavigate={vi.fn()} />)
    await act(async () => { screen.getByTestId('send').click() })
    expect(api.sessions.approve).not.toHaveBeenCalled()
    expect(api.sessions.send).toHaveBeenCalledWith('session', 'no, do not run that', taskId, 'agent', undefined)
  })

  it('a local permission request keeps its existing behaviour', async () => {
    render(<ConversationPage taskId={taskId} onNavigate={vi.fn()} />)
    await act(async () => { screen.getByTestId('send').click() })
    expect(api.sessions.approve).toHaveBeenCalledWith('session', true, 'no, do not run that', 'permission', 'perm-1')
  })
})
