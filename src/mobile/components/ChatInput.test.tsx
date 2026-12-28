import { createRef } from 'react'
import { describe, it, expect, vi, afterEach } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor , act } from '@testing-library/react'
import { ChatInput, type ChatInputHandle } from './ChatInput'
import { api } from '../api/client'

describe('ChatInput draft resize', () => {
  afterEach(cleanup)

  it('reports the final field height so a pinned transcript can follow', () => {
    const onDraftResize = vi.fn()
    render(<ChatInput onSend={vi.fn()} onDraftResize={onDraftResize} />)
    fireEvent.change(screen.getByPlaceholderText('Write a message...'), { target: { value: 'one\ntwo' } })
    expect(onDraftResize).toHaveBeenCalledTimes(1)
  })
})

describe('ChatInput attachments', () => {
  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  it('sends selected attachments with the message', () => {
    const onSend = vi.fn()
    const attachments = [{ id: 'att-1', filename: 'spec.md', size: 512, mime_type: 'text/markdown' }]

    render(<ChatInput onSend={onSend} attachments={attachments} />)

    fireEvent.change(screen.getByPlaceholderText('Write a message...'), { target: { value: 'Please review' } })
    fireEvent.click(screen.getByLabelText('Send message'))

    expect(onSend).toHaveBeenCalledWith('Please review', { attachments })
  })

  it('removes attachment chip when remove is tapped', () => {
    const onRemoveAttachment = vi.fn()
    const attachments = [{ id: 'att-1', filename: 'spec.md', size: 512, mime_type: 'text/markdown' }]

    render(
      <ChatInput
        onSend={vi.fn()}
        attachments={attachments}
        onRemoveAttachment={onRemoveAttachment}
      />
    )

    fireEvent.click(screen.getByLabelText('Remove spec.md'))

    expect(onRemoveAttachment).toHaveBeenCalledWith('att-1')
  })

  it('shows the unavailable voice explanation only when requested', async () => {
    vi.spyOn(api.capabilities, 'get').mockResolvedValue({ voice: { available: false, reason: 'Voice capture is available on desktop.' } } as Awaited<ReturnType<typeof api.capabilities.get>>)
    render(<ChatInput onSend={vi.fn()} />)

    const explanation = 'Voice capture is available on desktop.'
    expect(screen.queryByRole('status')).toBeNull()
    fireEvent.click(await screen.findByRole('button', { name: 'Why voice input is unavailable' }))
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe(explanation))
  })
})

describe('ChatInput next-prompt suggestion', () => {
  afterEach(() => cleanup())

  const box = () => screen.getByRole('textbox') as HTMLTextAreaElement

  it('fills an empty draft when the parent asks, and reports the draft', () => {
    const ref = createRef<ChatInputHandle>()
    const onDraftChange = vi.fn()
    render(<ChatInput ref={ref} onSend={vi.fn()} suggestion="run the tests" onDraftChange={onDraftChange} />)
    expect(box().placeholder).toBe('Write a message...')
    act(() => ref.current?.acceptSuggestion())
    expect(box().value).toBe('run the tests')
    expect(onDraftChange).toHaveBeenLastCalledWith(true)
  })

  it('Tab accepts, Escape dismisses, and typed text is kept', () => {
    const onDismiss = vi.fn()
    const ref = createRef<ChatInputHandle>()
    const { unmount } = render(<ChatInput onSend={vi.fn()} suggestion="next" onDismissSuggestion={onDismiss} />)
    fireEvent.keyDown(box(), { key: 'Escape' })
    expect(onDismiss).toHaveBeenCalled()
    fireEvent.keyDown(box(), { key: 'Tab' })
    expect(box().value).toBe('next')
    unmount()

    render(<ChatInput ref={ref} onSend={vi.fn()} suggestion="next" />)
    fireEvent.change(box(), { target: { value: 'typing' } })
    fireEvent.keyDown(box(), { key: 'Tab' })
    act(() => ref.current?.acceptSuggestion())
    expect(box().value).toBe('typing')
  })
})
