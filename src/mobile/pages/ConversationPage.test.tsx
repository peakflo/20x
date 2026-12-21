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

it('measures a late suggestion as the next message until it clears', async () => {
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
  const reply = screen.getByText('Done').closest('[data-index]')!
  const listener = vi.mocked(onEvent).mock.calls.find(([channel]) => channel === PROMPT_SUGGESTION_CHANNEL)?.[1]
  await act(async () => listener?.({ taskId, text: 'Run the tests' }))
  const card = screen.getByTestId('prompt-suggestion-card')
  const row = card.closest('[data-index]')
  expect(row?.getAttribute('data-index')).toBe('1')
  expect(reply.nextElementSibling).toBe(row)
  expect(screen.getByRole('textbox').closest<HTMLElement>('.glass-composer-rail')!.style.marginTop).toBe('')

  await act(async () => listener?.({ taskId, text: null }))
  expect(screen.queryByTestId('prompt-suggestion-card')).toBeNull()
  expect(reply.nextElementSibling).toBeNull()
})
