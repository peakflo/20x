import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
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
  vi.clearAllMocks()
  useAgentStore.setState(useAgentStore.getInitialState())
})

function renderConversation(count = 1) {
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(400)
  const taskId = 'task-1'
  useAgentStore.setState({
    bindTranscript: vi.fn(),
    sessions: new Map([[taskId, {
      taskId, sessionId: 'session', agentId: 'agent', status: SessionStatus.IDLE,
      messages: Array.from({ length: count }, (_, index) => ({
        id: String(index), role: 'assistant' as const, content: index ? `Reply ${index}` : 'Done', timestamp: new Date()
      }))
    }]])
  })
  render(<ConversationPage taskId={taskId} onNavigate={vi.fn()} />)
  const listener = vi.mocked(onEvent).mock.calls.find(([channel]) => channel === PROMPT_SUGGESTION_CHANNEL)?.[1]
  return (text: string | null) => act(async () => listener?.({ taskId, text }))
}

it('measures a late suggestion as the next message until it clears', async () => {
  const push = renderConversation()
  const reply = screen.getByText('Done').closest('[data-index]')!
  await push('Run the tests')
  const card = screen.getByTestId('prompt-suggestion-card')
  const row = card.closest('[data-index]')
  expect(row?.getAttribute('data-index')).toBe('1')
  expect(reply.nextElementSibling).toBe(row)
  const rail = screen.getByRole('textbox').closest<HTMLElement>('.glass-composer-rail')!
  // The rail floats over the transcript and is never shorter than its overlap.
  expect(rail.className).toContain('-mt-[80px]')
  expect(rail.className).toContain('min-h-[80px]')

  await push(null)
  expect(screen.queryByTestId('prompt-suggestion-card')).toBeNull()
  expect(reply.nextElementSibling).toBeNull()
})

it.each(['Tab', 'ArrowRight', 'Escape'])('handles %s with the suggestion outside the virtual window', async (key) => {
  const push = renderConversation(50)
  await push('Run the tests')
  expect(screen.queryByTestId('prompt-suggestion-card')).toBeNull()
  const input = screen.getByRole('textbox') as HTMLTextAreaElement
  const id = input.getAttribute('aria-describedby')
  expect(document.getElementById(id!)?.textContent).toContain('Run the tests')
  expect(fireEvent.keyDown(input, { key })).toBe(false)
  expect(input.value).toBe(key === 'Escape' ? '' : 'Run the tests')
  expect(input.hasAttribute('aria-describedby')).toBe(false)
  if (key === 'Escape') expect(fireEvent.keyDown(input, { key: 'Tab' })).toBe(true)
})

it('excludes suggestion text and type from search while keeping real matches', async () => {
  const push = renderConversation()
  await push('Verify the work is done')
  fireEvent.click(screen.getByRole('button', { name: 'Search transcript' }))
  const search = screen.getByPlaceholderText('Search transcript...')
  for (const value of ['verify', 'prompt']) {
    fireEvent.change(search, { target: { value } })
    expect(screen.getByText('0/0')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Next search result' }).hasAttribute('disabled')).toBe(true)
  }
  fireEvent.change(search, { target: { value: 'done' } })
  expect(screen.getByText('1/1')).toBeTruthy()
})
