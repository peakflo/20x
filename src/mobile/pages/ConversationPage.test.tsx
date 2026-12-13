import { act, cleanup, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { PROMPT_SUGGESTION_CHANNEL } from '@shared/prompt-suggestion'
import { onEvent } from '../api/websocket'
import { SessionStatus, useAgentStore } from '../stores/agent-store'
import { ConversationPage } from './ConversationPage'

vi.mock('../stores/connection-store', () => ({ useConnectionStore: () => false }))
vi.mock('../components/UsageLimitRecoveryNotice', () => ({ UsageLimitRecoveryNotice: () => null }))

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  useAgentStore.setState(useAgentStore.getInitialState())
})

it('includes a late suggestion in the measured final message row', async () => {
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(400)
  const taskId = 'task-1'
  useAgentStore.setState({
    bindTranscript: vi.fn(),
    sessions: new Map([[taskId, {
      taskId, sessionId: 'session', agentId: 'agent', status: SessionStatus.IDLE,
      messages: [{ id: 'reply', role: 'assistant', content: 'Done', timestamp: new Date() }]
    }]])
  })
  render(<ConversationPage taskId={taskId} onNavigate={vi.fn()} />)
  const row = screen.getByText('Done').closest('[data-index]')
  const listener = vi.mocked(onEvent).mock.calls.find(([channel]) => channel === PROMPT_SUGGESTION_CHANNEL)?.[1]
  await act(async () => listener?.({ taskId, text: 'Run the tests' }))
  expect(row?.contains(screen.getByTestId('prompt-suggestion-card'))).toBe(true)
})
