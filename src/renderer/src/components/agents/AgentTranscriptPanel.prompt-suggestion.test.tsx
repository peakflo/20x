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

const textarea = () => document.querySelector('textarea') as HTMLTextAreaElement

describe('AgentTranscriptPanel next-prompt suggestion card', () => {
  beforeEach(() => {
    // Give the real virtualizer a viewport in happy-dom.
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(400)
    usePromptSuggestionStore.setState({ byTask: {}, dismissed: {} })
  })
  afterEach(() => {
    cleanup()
    document.body.innerHTML = ''
    vi.restoreAllMocks()
  })

  const push = (over: Record<string, unknown> = {}) =>
    act(() => usePromptSuggestionStore.getState().apply(event(over) as never))

  it('shows the suggestion after the messages, not in the composer, while the draft is empty', () => {
    renderPanel()
    expect(screen.queryByTestId('prompt-suggestion-card')).toBeNull()
    push()
    // The virtualizer observes this row when the suggestion wraps or changes.
    const row = screen.getByText('done').closest('[data-index]')
    expect(row).toContainElement(screen.getByTestId('prompt-suggestion-card'))
    expect(screen.getByTestId('prompt-suggestion-text')).toHaveTextContent('run the tests')
    expect(screen.getByTestId('prompt-suggestion-hint')).toHaveTextContent('Tab')
    expect(textarea().placeholder).toBe('Write a message...')

    fireEvent.change(textarea(), { target: { value: 'hello' } })
    expect(screen.queryByTestId('prompt-suggestion-card')).toBeNull()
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

  const pressTab = (target: Element | Window = document.body, over: Record<string, unknown> = {}) =>
    fireEvent.keyDown(target, { key: 'Tab', ...over })

  it('Tab inserts it and focuses the composer when nothing is focused', () => {
    renderPanel()
    push()
    expect(document.activeElement).not.toBe(textarea())
    expect(pressTab()).toBe(false)
    expect(textarea().value).toBe('run the tests')
    expect(document.activeElement).toBe(textarea())
  })

  it('leaves Tab alone in other text fields, in dialogs, with Shift and while tabbing through buttons', () => {
    renderPanel()
    push()
    const input = document.body.appendChild(document.createElement('input'))
    const button = document.body.appendChild(document.createElement('button'))
    expect(pressTab(input)).toBe(true)
    expect(pressTab(document.body, { shiftKey: true })).toBe(true)
    fireEvent.keyUp(button, { key: 'Tab' })
    expect(pressTab(button)).toBe(true)
    const dialog = document.body.appendChild(document.createElement('div'))
    dialog.setAttribute('role', 'dialog')
    expect(pressTab()).toBe(true)
    expect(textarea().value).toBe('')
  })

  it('Tab works after a button was clicked with the mouse', () => {
    renderPanel()
    push()
    const button = document.body.appendChild(document.createElement('button'))
    fireEvent.pointerDown(button)
    expect(pressTab(button)).toBe(false)
    expect(textarea().value).toBe('run the tests')
  })

  it('with two panels open only one takes Tab', () => {
    renderPanel()
    renderPanel()
    push()
    pressTab()
    const values = screen.getAllByRole('textbox').map((el) => (el as HTMLTextAreaElement).value)
    expect(values).toEqual(['run the tests', ''])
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
