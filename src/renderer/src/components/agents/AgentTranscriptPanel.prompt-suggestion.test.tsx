import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { AgentTranscriptPanel } from './AgentTranscriptPanel'
import { SessionStatus } from '@/stores/agent-store'
import { usePromptSuggestionStore } from '@/stores/prompt-suggestion-store'
import { RemoteDecisionContext, RemoteTaskContext } from '@/hooks/use-remote-task-state'

const event = (over: Record<string, unknown> = {}) => ({
  taskId: 'task-1', sessionId: 's1', runId: 's1:1', text: 'run the tests', ...over
})

function renderPanel(status = SessionStatus.IDLE) {
  return render(
    <AgentTranscriptPanel taskId="task-1" messages={[{ id: 'm1', role: 'assistant', content: 'done', timestamp: new Date() }] as never} status={status} onStop={() => undefined} onSend={() => undefined} />
  )
}

/** Fake IntersectionObserver: reports "visible" on observe; tests flip it with setCardInView. */
const observers = new Set<{ callback: IntersectionObserverCallback; visible: boolean }>()
class FakeIntersectionObserver {
  private entry = { callback: undefined as unknown as IntersectionObserverCallback, visible: true }
  constructor(callback: IntersectionObserverCallback) { this.entry.callback = callback }
  observe() { observers.add(this.entry); this.report() }
  disconnect() { observers.delete(this.entry) }
  unobserve() { /* unused */ }
  takeRecords() { return [] }
  report() {
    const visible = this.entry.visible
    this.entry.callback([{ isIntersecting: visible, intersectionRatio: visible ? 1 : 0 } as IntersectionObserverEntry], this as never)
  }
}
const setCardInView = (visible: boolean) => act(() => {
  for (const entry of observers) {
    entry.visible = visible
    entry.callback([{ isIntersecting: visible, intersectionRatio: visible ? 1 : 0 } as IntersectionObserverEntry], {} as never)
  }
})

const textarea = () => document.querySelector('textarea') as HTMLTextAreaElement

describe('AgentTranscriptPanel next-prompt suggestion card', () => {
  beforeEach(() => {
    // Give the real virtualizer a viewport in happy-dom.
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(400)
    vi.stubGlobal('IntersectionObserver', FakeIntersectionObserver)
    observers.clear()
    usePromptSuggestionStore.setState({ byTask: {}, dismissed: {} })
  })
  afterEach(() => {
    cleanup()
    document.body.innerHTML = ''
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  const push = (over: Record<string, unknown> = {}) =>
    act(() => usePromptSuggestionStore.getState().apply(event(over) as never))

  it('measures a late suggestion as the next message until the user types', () => {
    renderPanel()
    expect(screen.queryByTestId('prompt-suggestion-card')).toBeNull()
    push()
    const card = screen.getByTestId('prompt-suggestion-card')
    const reply = screen.getByText('done').closest('[data-index]')
    const row = card.closest('[data-index]')
    expect(row).toHaveAttribute('data-index', '1')
    expect(reply?.nextElementSibling).toBe(row)
    expect(screen.getByTestId('transcript-virtual-window')).toContainElement(card)
    push({ text: 'A longer suggestion that wraps onto multiple lines' })
    expect(screen.getByTestId('prompt-suggestion-card').closest('[data-index]')).toBe(row)
    push()
    expect(screen.getByTestId('prompt-suggestion-text')).toHaveTextContent('run the tests')
    expect(screen.getByTestId('prompt-suggestion-hint')).toHaveTextContent('Tab')
    expect(textarea().placeholder).toBe('Write a message...')

    fireEvent.change(textarea(), { target: { value: 'hello' } })
    expect(screen.queryByTestId('prompt-suggestion-card')).toBeNull()
    expect(reply?.nextElementSibling).toBeNull()
  })

  it.each(['Tab', 'ArrowRight', 'Escape'])('handles %s with the suggestion outside the virtual window', (key) => {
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
    expect(screen.queryByTestId('prompt-suggestion-card')).toBeNull()
    const id = textarea().getAttribute('aria-describedby')
    expect(document.getElementById(id!)?.textContent).toContain('run the tests')
    expect(fireEvent.keyDown(textarea(), { key })).toBe(false)
    expect(textarea().value).toBe(key === 'Escape' ? '' : 'run the tests')
    expect(textarea()).not.toHaveAttribute('aria-describedby')
    if (key === 'Escape') expect(fireEvent.keyDown(textarea(), { key: 'Tab' })).toBe(true)
  })

  it('excludes suggestion text and type from search while keeping real matches', () => {
    renderPanel()
    push({ text: 'Verify the work is done' })
    fireEvent.click(screen.getByRole('button', { name: 'Search transcript' }))
    const search = screen.getByPlaceholderText('Search transcript...')
    for (const value of ['verify', 'prompt']) {
      fireEvent.change(search, { target: { value } })
      expect(screen.getByText('0/0')).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Next result' })).toBeDisabled()
    }
    fireEvent.change(search, { target: { value: 'done' } })
    expect(screen.getByText('1/1')).toBeInTheDocument()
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

  it('Tab does nothing while the card is scrolled out of view, and works again when it returns', () => {
    renderPanel()
    push()
    setCardInView(false)
    expect(pressTab()).toBe(true)
    expect(textarea().value).toBe('')
    expect(document.activeElement).not.toBe(textarea())
    setCardInView(true)
    expect(pressTab()).toBe(false)
    expect(textarea().value).toBe('run the tests')
  })

  it('Tab does nothing when the card is not rendered because it is far below the visible rows', () => {
    const messages = Array.from({ length: 50 }, (_, index) => ({
      id: String(index), role: 'assistant' as const, content: `Reply ${index}`, timestamp: new Date()
    }))
    render(<AgentTranscriptPanel taskId="task-1" messages={messages} status={SessionStatus.IDLE} onStop={() => undefined} onSend={() => undefined} />)
    push()
    expect(screen.queryByTestId('prompt-suggestion-card')).toBeNull()
    expect(pressTab()).toBe(true)
    expect(textarea().value).toBe('')
    // The focused composer keeps its own Tab, as before.
    expect(fireEvent.keyDown(textarea(), { key: 'Tab' })).toBe(false)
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

describe('AgentTranscriptPanel suggestion card on a runner approval', () => {
  beforeEach(() => usePromptSuggestionStore.setState({ byTask: {}, dismissed: {} }))
  afterEach(() => { cleanup(); vi.clearAllMocks() })

  it.each(['Tab', 'ArrowRight'])('%s only fills the composer and never answers the approval', (key) => {
    const onSend = vi.fn()
    const decide = vi.fn()
    const approval = {
      id: 'p1', role: 'assistant', content: '', timestamp: new Date(), partType: 'question',
      tool: { name: 'permission', status: 'pending', requestId: 'p1', questions: [{ header: '', question: 'git push', options: [{ label: 'Allow' }, { label: 'Reject' }] }] }
    }
    render(
      <RemoteTaskContext.Provider value={{ taskId: 'task-1', sync: 'live' } as never}>
        <RemoteDecisionContext.Provider value={decide}>
          <AgentTranscriptPanel taskId="task-1" messages={[approval] as never} status={SessionStatus.IDLE} onStop={() => undefined} onSend={onSend} />
        </RemoteDecisionContext.Provider>
      </RemoteTaskContext.Provider>
    )
    act(() => usePromptSuggestionStore.getState().apply(event({ text: 'Allow' }) as never))
    const box = screen.getByRole('textbox') as HTMLTextAreaElement
    fireEvent.keyDown(box, { key })
    expect(box.value).toBe('Allow') // inserted as draft text only
    expect(onSend).not.toHaveBeenCalled()
    expect(decide).not.toHaveBeenCalled()
  })
})
