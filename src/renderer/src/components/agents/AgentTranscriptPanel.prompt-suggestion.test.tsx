import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { AgentTranscriptPanel } from './AgentTranscriptPanel'
import { SessionStatus } from '@/stores/agent-store'
import { usePromptSuggestionStore } from '@/stores/prompt-suggestion-store'

const event = (over: Record<string, unknown> = {}) => ({
  taskId: 'task-1', sessionId: 's1', runId: 's1:1', text: 'run the tests', ...over
})

function renderPanel(status = SessionStatus.IDLE) {
  return render(
    <AgentTranscriptPanel taskId="task-1" messages={[{ id: 'm1', role: 'assistant', content: 'done', timestamp: new Date() }] as never} status={status} onStop={() => undefined} onSend={() => undefined} />
  )
}

const textarea = () => screen.getByRole('textbox') as HTMLTextAreaElement

describe('AgentTranscriptPanel next-prompt suggestion card', () => {
  beforeEach(() => {
    // Give the real virtualizer a viewport in happy-dom.
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(400)
    usePromptSuggestionStore.setState({ byTask: {}, dismissed: {} })
  })
  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  const push = (over: Record<string, unknown> = {}) =>
    act(() => usePromptSuggestionStore.getState().apply(event(over) as never))

  it('shows the suggestion after the messages, not in the composer, while the draft is empty', () => {
    renderPanel()
    expect(screen.queryByTestId('prompt-suggestion-card')).toBeNull()
    push()
    const card = screen.getByTestId('prompt-suggestion-card')
    const rail = screen.getByTestId('transcript-composer').parentElement!
    const list = screen.getByTestId('transcript-virtual-window').parentElement!
    expect(list).toHaveStyle({ paddingBottom: '16px' })
    expect(list.closest('.overflow-y-auto')?.parentElement?.nextElementSibling).toBe(card)
    expect(card.nextElementSibling).toBe(rail)
    expect(rail).toHaveStyle({ marginTop: '0px' })
    expect(screen.getByTestId('prompt-suggestion-text')).toHaveTextContent('run the tests')
    expect(screen.getByTestId('prompt-suggestion-hint')).toHaveTextContent('Tab')
    expect(textarea().placeholder).toBe('Write a message...')

    fireEvent.change(textarea(), { target: { value: 'hello' } })
    expect(screen.queryByTestId('prompt-suggestion-card')).toBeNull()
    expect(rail).toHaveStyle({ marginTop: '-64px' })
    expect(list).toHaveStyle({ paddingBottom: '80px' })
  })

  it('keeps the suggestion usable when the last message is outside the virtual window', () => {
    const messages = Array.from({ length: 50 }, (_, index) => ({
      id: String(index), role: 'assistant' as const, content: `Reply ${index}`, timestamp: new Date()
    }))
    render(
      <AgentTranscriptPanel
        taskId="task-1"
        messages={messages}
        status={SessionStatus.IDLE}
        onStop={() => undefined}
        onSend={() => undefined}
      />
    )
    push()
    expect(screen.getByText('Reply 0')).toBeInTheDocument()
    expect(screen.queryByText('Reply 49')).toBeNull()
    fireEvent.click(screen.getByTestId('prompt-suggestion-accept'))
    expect(textarea().value).toBe('run the tests')
  })

  it('announces the suggestion and the Tab shortcut to screen readers; Shift+Tab still moves focus', () => {
    renderPanel()
    push()
    const id = textarea().getAttribute('aria-describedby')
    expect(id).toBeTruthy()
    expect(document.getElementById(id as string)?.textContent).toBe('Suggested message: run the tests. Press Tab to use it, Escape to dismiss.')
    expect(fireEvent.keyDown(textarea(), { key: 'Tab', shiftKey: true })).toBe(true)
    expect(textarea().value).toBe('')
    fireEvent.keyDown(textarea(), { key: 'Escape' })
    expect(textarea().getAttribute('aria-describedby')).toBeNull()
  })

  it('is hidden while the agent is working', () => {
    renderPanel(SessionStatus.WORKING)
    push()
    expect(screen.queryByTestId('prompt-suggestion-card')).toBeNull()
  })

  it('Tab inserts the suggestion', () => {
    renderPanel()
    push()
    fireEvent.keyDown(textarea(), { key: 'Tab' })
    expect(textarea().value).toBe('run the tests')
    expect(screen.queryByTestId('prompt-suggestion-card')).toBeNull()
  })

  it('Right arrow inserts it when the draft is empty', () => {
    renderPanel()
    push()
    fireEvent.keyDown(textarea(), { key: 'ArrowRight' })
    expect(textarea().value).toBe('run the tests')
  })

  it('clicking the card inserts it', () => {
    renderPanel()
    push()
    fireEvent.click(screen.getByTestId('prompt-suggestion-accept'))
    expect(textarea().value).toBe('run the tests')
  })

  it('Escape dismisses it for that run, then Tab is left alone', () => {
    renderPanel()
    push()
    const prevented = fireEvent.keyDown(textarea(), { key: 'Escape' })
    expect(prevented).toBe(false)
    expect(screen.queryByTestId('prompt-suggestion-card')).toBeNull()
    // Tab is no longer intercepted: the default (move focus) is not prevented.
    expect(fireEvent.keyDown(textarea(), { key: 'Tab' })).toBe(true)
    expect(textarea().value).toBe('')

    // A suggestion from a later run shows again.
    push({ runId: 's1:2', text: 'next one' })
    expect(screen.getByTestId('prompt-suggestion-text')).toHaveTextContent('next one')
  })

  it('a late accept with text present does nothing', () => {
    renderPanel()
    push()
    const el = textarea()
    // The user typed straight into the DOM node before React saw the change.
    el.value = 'typing'
    fireEvent.click(screen.getByTestId('prompt-suggestion-accept'))
    expect(el.value).toBe('typing')
    fireEvent.keyDown(el, { key: 'Tab' })
    expect(el.value).toBe('typing')
  })

  it('dismisses it with the close button', () => {
    renderPanel()
    push()
    fireEvent.click(screen.getByTestId('prompt-suggestion-dismiss'))
    expect(screen.queryByTestId('prompt-suggestion-card')).toBeNull()
    expect(textarea().value).toBe('')
  })

  it('removes the card when the suggestion is cleared', () => {
    renderPanel()
    push()
    push({ text: null })
    expect(screen.queryByTestId('prompt-suggestion-card')).toBeNull()
  })

  it('follows text direction and wraps the whole text', () => {
    renderPanel()
    push({ text: 'שלום עולם' })
    const text = screen.getByTestId('prompt-suggestion-text')
    expect(text).toHaveAttribute('dir', 'auto')
    expect(text.className).toContain('break-words')
  })
})
