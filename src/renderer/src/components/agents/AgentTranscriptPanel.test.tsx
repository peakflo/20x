import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { AgentTranscriptPanel } from './AgentTranscriptPanel'
import { SessionStatus } from '@/stores/agent-store'
import { onShortcutFeedback } from '@/lib/keyboard-shortcuts'
import { usePromptSuggestionStore } from '@/stores/prompt-suggestion-store'
import { useArtifactStore } from '@/stores/artifact-store'
import { ArtifactContentKind, ArtifactType, type Artifact } from '@shared/artifacts'
import { SYSTEM_MESSAGE_MARKER } from '@shared/system-authority'

const virtualizerOptions = vi.hoisted(() => vi.fn())
const scrollToIndex = vi.hoisted(() => vi.fn())
const visibleRange = vi.hoisted(() => vi.fn<() => [number, number?]>(() => [0]))

/** Tool rows live inside collapsed activity blocks; open them all. */
function openActivityBlocks() {
  for (const block of screen.queryAllByTestId('activity-block')) {
    const header = block.querySelector('button[aria-expanded="false"]')
    if (header) fireEvent.click(header)
  }
}

vi.mock('@tanstack/react-virtual', () => {
  // One stable instance, like the real hook, so effects keyed on the
  // virtualizer do not re-run on every render.
  let latest: { count: number; paddingEnd?: number } = { count: 0 }
  const virtualizer = {
    getTotalSize: () => latest.count * 120 + (latest.paddingEnd ?? 0),
    getVirtualItems: () => Array.from({ length: latest.count }, (_, index) => ({
      index,
      key: index,
      start: index * 120,
      end: (index + 1) * 120,
      size: 120
    })).slice(...visibleRange()),
    scrollToIndex,
    measureElement: vi.fn()
  }
  return {
    useVirtualizer: (options: { count: number; paddingStart?: number; paddingEnd?: number }) => {
      virtualizerOptions(options)
      latest = options
      return virtualizer
    }
  }
})

describe('AgentTranscriptPanel drag and drop attachments', () => {
  afterEach(() => {
    cleanup()
    vi.clearAllMocks()
  })

  it('includes header and working indicator clearance in the virtualized scroll height', () => {
    render(
      <AgentTranscriptPanel
        messages={[{ id: 'latest', role: 'assistant', content: 'Newest answer', timestamp: new Date(), partType: 'text' }]}
        status={SessionStatus.IDLE}
        onStop={() => undefined}
        onSend={() => undefined}
      />
    )

    expect(virtualizerOptions.mock.lastCall?.[0]).toMatchObject({ paddingStart: 48, paddingEnd: 80, scrollPaddingEnd: 80 })
    fireEvent.click(screen.getByRole('button', { name: 'Search transcript' }))
    expect(virtualizerOptions.mock.lastCall?.[0]).toMatchObject({ paddingStart: 96, paddingEnd: 80 })
  })

  it('uses the task header without duplicating the transcript title, and opens search from it', async () => {
    const { rerender } = render(
      <AgentTranscriptPanel embeddedHeader searchRequest={0} messages={[]} status={SessionStatus.IDLE} onStop={() => undefined} onSend={() => undefined} />
    )

    expect(screen.queryByText('Agent transcript')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Search transcript' })).not.toBeInTheDocument()
    expect(virtualizerOptions.mock.lastCall?.[0]).toMatchObject({ paddingStart: 16, paddingEnd: 80 })

    rerender(
      <AgentTranscriptPanel embeddedHeader searchRequest={1} messages={[]} status={SessionStatus.IDLE} onStop={() => undefined} onSend={() => undefined} />
    )
    expect(await screen.findByPlaceholderText('Search transcript...')).toBeInTheDocument()
    expect(virtualizerOptions.mock.lastCall?.[0]).toMatchObject({ paddingStart: 80, paddingEnd: 80 })
  })

  it('keeps the floating task header and pinned todos in the virtualized scroll clearance', () => {
    const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      return { height: this.classList.contains('glass-bar') ? 88 : 0 } as DOMRect
    })

    try {
      const { container } = render(
        <AgentTranscriptPanel
          embeddedHeader
          externalHeaderHeight={48}
          messages={[{
            id: 'todo', role: 'assistant', content: '', timestamp: new Date(), partType: 'todowrite',
            tool: { name: 'todowrite', status: 'completed', todos: [{ id: 'one', content: 'Draft plan', status: 'in_progress' }] }
          }]}
          status={SessionStatus.IDLE}
          onStop={() => undefined}
          onSend={() => undefined}
        />
      )

      expect(container.querySelector('.glass-todo-summary')).toHaveTextContent('Tasks')
      expect(container.querySelector('.glass-todo-summary')?.closest('.glass-bar')).toBeTruthy()
      expect(virtualizerOptions.mock.lastCall?.[0]).toMatchObject({ paddingStart: 100, paddingEnd: 80 })
    } finally {
      rect.mockRestore()
    }
  })

  it('keeps the Send icon visible when the draft is empty', () => {
    render(
      <AgentTranscriptPanel
        messages={[]}
        status={SessionStatus.IDLE}
        onStop={vi.fn()}
        onSend={vi.fn()}
      />
    )
    const send = screen.getByRole('button', { name: 'Send message' })
    expect(send).toBeDisabled()
    expect(send).toHaveClass('glass-action', 'glass-send')
    expect(send.className).not.toMatch(/disabled:opacity-50|disabled:!text-muted-foreground|bg-primary/)
    fireEvent.change(screen.getByPlaceholderText('Write a message...'), { target: { value: 'Hello' } })
    expect(send).toBeEnabled()
  })

  it('adds dropped files as pending attachments and sends them with the message', async () => {
    const onSend = vi.fn()
    const onAddAttachmentPaths = vi.fn().mockResolvedValue([
      {
        id: 'att-1',
        filename: 'spec.md',
        size: 512,
        mime_type: 'text/markdown'
      }
    ])

    Object.assign(window, {
      electronAPI: {
        ...window.electronAPI,
        webUtils: {
          ...window.electronAPI?.webUtils,
          getPathForFile: vi.fn(() => '/tmp/spec.md')
        }
      }
    })

    render(
      <AgentTranscriptPanel
        messages={[]}
        status={SessionStatus.IDLE}
        onStop={() => undefined}
        onSend={onSend}
        onAddAttachmentPaths={onAddAttachmentPaths}
      />
    )

    const composer = screen.getByTestId('transcript-composer')
    const file = new File(['spec'], 'spec.md', { type: 'text/markdown' })

    fireEvent.drop(composer, {
      dataTransfer: {
        files: [file],
        types: ['Files']
      }
    })

    await waitFor(() => {
      expect(onAddAttachmentPaths).toHaveBeenCalledWith(['/tmp/spec.md'])
    })
    expect(await screen.findByText('spec.md')).toBeInTheDocument()

    fireEvent.change(screen.getByPlaceholderText('Write a message...'), {
      target: { value: 'Please use this file' }
    })
    fireEvent.click(screen.getByLabelText('Send message'))

    expect(onSend).toHaveBeenCalledWith('Please use this file', {
      attachments: [
        {
          id: 'att-1',
          filename: 'spec.md',
          size: 512,
          mime_type: 'text/markdown'
        }
      ]
    })
  })
})

describe('AgentTranscriptPanel clipboard paste attachments', () => {
  afterEach(() => {
    cleanup()
    vi.clearAllMocks()
  })

  function pasteData(files: File[], text = '') {
    return {
      files,
      items: files.map((file) => ({ kind: 'file', type: file.type, getAsFile: () => file })),
      types: files.length ? ['Files'] : ['text/plain'],
      getData: (type: string) => (type === 'text/plain' ? text : '')
    }
  }

  function renderComposer(onAddAttachmentPaths = vi.fn().mockResolvedValue([
    { id: 'att-shot', filename: 'pasted-image.png', size: 2048, mime_type: 'image/png' }
  ])) {
    Object.assign(window, {
      electronAPI: { ...window.electronAPI, webUtils: { getPathForFile: vi.fn(() => '') } }
    })
    render(
      <AgentTranscriptPanel
        messages={[]}
        status={SessionStatus.IDLE}
        onStop={() => undefined}
        onSend={vi.fn()}
        onAddAttachmentPaths={onAddAttachmentPaths}
      />
    )
    return { onAddAttachmentPaths, textarea: screen.getByPlaceholderText('Write a message...') }
  }

  it('stages a pasted screenshot and shows it as a pending attachment chip', async () => {
    const { onAddAttachmentPaths, textarea } = renderComposer()
    const stage = vi.mocked(window.electronAPI.attachments.stageClipboardFile)
    stage.mockResolvedValue('/tmp/staged/pasted-image.png')

    const shot = new File([new Uint8Array([1, 2, 3])], 'image.png', { type: 'image/png' })
    const notPrevented = fireEvent.paste(textarea, { clipboardData: pasteData([shot]) })

    expect(notPrevented).toBe(false)
    await waitFor(() => expect(onAddAttachmentPaths).toHaveBeenCalledWith(['/tmp/staged/pasted-image.png']))
    expect(stage).toHaveBeenCalledWith(expect.stringMatching(/^pasted-image-\d{8}-\d{6}\.png$/), expect.any(Uint8Array))
    expect(await screen.findByText('pasted-image.png')).toBeInTheDocument()
  })

  it('leaves text pastes to the textarea default behavior', () => {
    const { onAddAttachmentPaths, textarea } = renderComposer()
    const notPrevented = fireEvent.paste(textarea, { clipboardData: pasteData([], 'line 1\nline 2') })
    expect(notPrevented).toBe(true)
    expect(onAddAttachmentPaths).not.toHaveBeenCalled()
  })

  it('reports a failed paste instead of dropping it silently', async () => {
    const feedback = vi.fn()
    const unsubscribe = onShortcutFeedback(feedback)
    const { textarea } = renderComposer(vi.fn().mockRejectedValue(new Error('disk full')))
    const shot = new File([new Uint8Array([1])], 'image.png', { type: 'image/png' })
    fireEvent.paste(textarea, { clipboardData: pasteData([shot]) })
    await waitFor(() => expect(feedback).toHaveBeenCalledWith({ message: expect.stringContaining('disk full'), isError: true }))
    unsubscribe()
  })
})

describe('AgentTranscriptPanel error display', () => {
  afterEach(() => {
    cleanup()
    vi.clearAllMocks()
  })

  it('does not render a separate banner for an error already shown as the final message', () => {
    render(
      <AgentTranscriptPanel
        messages={[
          {
            id: 'error-1',
            role: 'system',
            content: 'API Error: Server is temporarily limiting requests',
            timestamp: new Date(),
            partType: 'error'
          }
        ]}
        status={SessionStatus.IDLE}
        onStop={() => undefined}
      />
    )

    expect(screen.getAllByText('API Error: Server is temporarily limiting requests')).toHaveLength(1)
  })
})

describe('AgentTranscriptPanel message layout', () => {
  afterEach(() => {
    cleanup()
    vi.clearAllMocks()
  })

  it('shows a SCAD model card in the chat message that names the file', () => {
    useArtifactStore.setState({ artifactsByTask: { task: [{ id: 'case', taskId: 'task', type: ArtifactType.FILE, title: 'Case', path: 'attachments/zero2w_case.scad', updatedAt: 1, reloadTrigger: 0 }] } })
    render(<AgentTranscriptPanel taskId="task" messages={[{
      id: 'case-message', role: 'assistant', content: 'Open zero2w_case.scad here', timestamp: new Date(), partType: 'text'
    }]} status={SessionStatus.IDLE} onStop={() => undefined} />)
    expect(screen.getByRole('button', { name: 'Show 3D' })).toBeInTheDocument()
    act(() => useArtifactStore.setState({ artifactsByTask: {} }))
  })

  it('always renders transcript content as markdown without a raw content control', () => {
    render(
      <AgentTranscriptPanel
        messages={[
          {
            id: 'agent-markdown',
            role: 'assistant',
            content: '**Rendered markdown**',
            timestamp: new Date(),
            partType: 'text'
          }
        ]}
        status={SessionStatus.IDLE}
        onStop={() => undefined}
      />
    )

    expect(screen.getByText('Rendered markdown').tagName).toBe('STRONG')
    expect(screen.queryByTitle('Show raw content')).toBeNull()
  })

  it('renders agent text full width without card bubble chrome while keeping user bubbles', () => {
    render(
      <AgentTranscriptPanel
        messages={[
          {
            id: 'agent-1',
            role: 'assistant',
            content: 'Here is the result',
            timestamp: new Date(),
            partType: 'text'
          },
          {
            id: 'user-1',
            role: 'user',
            content: 'Thanks',
            timestamp: new Date(),
            partType: 'text'
          }
        ]}
        status={SessionStatus.IDLE}
        onStop={() => undefined}
      />
    )

    const agentMessage = screen.getByText('Here is the result').closest('.overflow-hidden')
    const userMessage = screen.getByText('Thanks').closest('.overflow-hidden')

    expect(agentMessage).toHaveClass('w-full')
    expect(agentMessage).not.toHaveClass('bg-card')
    expect(agentMessage).not.toHaveClass('rounded-md')
    expect(userMessage).toHaveClass('rounded-md')
    expect(userMessage).toHaveClass('bg-secondary')
  })

  it('renders a machine-authored role=user prompt as an automated system message, not a user bubble', () => {
    render(
      <AgentTranscriptPanel
        messages={[
          {
            id: 'auto-1',
            role: 'user',
            content: `${SYSTEM_MESSAGE_MARKER}\nHeartbeat findings body`,
            timestamp: new Date(),
            partType: 'text'
          }
        ]}
        status={SessionStatus.IDLE}
        onStop={() => undefined}
      />
    )

    const bubble = screen.getByText(/Heartbeat findings body/).closest('.overflow-hidden')
    expect(bubble).toHaveAttribute('data-automated-message', 'true')
    expect(bubble).not.toHaveClass('bg-secondary')
    expect(screen.getByText(/Automated system message — not from a human$/)).toBeInTheDocument()
  })

  it('stacks measured transcript rows in normal flow so a tall message cannot be overlaid', () => {
    const { container } = render(
      <AgentTranscriptPanel
        messages={[
          {
            id: 'long-user-message',
            role: 'user',
            content: Array.from({ length: 40 }, (_, index) => `Long instruction line ${index + 1}`).join('\n\n'),
            timestamp: new Date(),
            partType: 'text'
          },
          {
            id: 'agent-reply',
            role: 'assistant',
            content: 'Reply after the long message',
            timestamp: new Date(),
            partType: 'text'
          }
        ]}
        status={SessionStatus.WORKING}
        onStop={() => undefined}
      />
    )

    const virtualWindow = screen.getByTestId('transcript-virtual-window')
    const rows = container.querySelectorAll<HTMLElement>('[data-index]')

    expect(virtualWindow.style.transform).toBe('')
    expect(virtualWindow.parentElement?.style.height).toBe('')
    expect(rows).toHaveLength(2)
    expect(rows[0].style.position).toBe('')
    expect(rows[1].style.position).toBe('')
    expect(rows[0].style.transform).toBe('')
    expect(rows[1].style.transform).toBe('')
  })

  it('reserves space only for unmounted rows when reading earlier details', () => {
    const messages = Array.from({ length: 6 }, (_, i) => ({
      id: String(i), role: 'user' as const, content: 'Check details', timestamp: new Date()
    }))
    visibleRange.mockReturnValue([2, 4])
    try {
      const props = { messages, status: SessionStatus.WORKING, onStop: () => undefined, onSend: () => undefined }
      const { rerender } = render(<AgentTranscriptPanel {...props} />)
      const wrapper = screen.getByTestId('transcript-virtual-window').parentElement!
      // Two rows above and below. The working indicator is still offscreen.
      expect(wrapper).toHaveStyle({ paddingTop: '240px', paddingBottom: '348px' })
      expect(screen.queryByText('Agent is working...')).toBeNull()

      visibleRange.mockReturnValue([2])
      rerender(<AgentTranscriptPanel {...props} />)
      expect(wrapper).toHaveStyle({ paddingTop: '240px', paddingBottom: '80px' })
      expect(wrapper.style.height).toBe('')
      expect(screen.getByText('Agent is working...')).toBeInTheDocument()
    } finally {
      visibleRange.mockReset()
    }
  })

  it('renders the working indicator inside the message list, after the last message and before the composer', () => {
    render(
      <AgentTranscriptPanel
        messages={[{ id: 'latest', role: 'assistant', content: 'Working on it', timestamp: new Date(), partType: 'text' }]}
        status={SessionStatus.WORKING}
        onStop={() => undefined}
        onSend={() => undefined}
      />
    )

    const indicator = screen.getByText('Agent is working...')
    const virtualWindow = screen.getByTestId('transcript-virtual-window')
    const composer = screen.getByTestId('transcript-composer')

    // The indicator stays after the final transcript message.
    expect(virtualWindow.contains(indicator)).toBe(true)
    // The actual rows and indicator set the height even if a report shrinks
    // before the next measurement. Only the composer gap follows them.
    expect(virtualWindow.parentElement?.style.height).toBe('')
    expect(virtualWindow.parentElement).toHaveStyle({ paddingBottom: '80px' })
    expect(composer.contains(indicator)).toBe(false)

    expect(virtualizerOptions.mock.lastCall?.[0]).toMatchObject({ paddingEnd: 64 + 16 + 28, scrollPaddingEnd: 64 + 16 + 28 })

    // All rows scroll within the space above the input.
    // The composer floats over the scroll area so rows scroll behind its glass.
    // The rail is at least as tall as its overlap, so the scroll area ends at the panel edge.
    expect(composer.parentElement?.className).toContain('-mt-[64px]')
    expect(composer.parentElement?.className).toContain('min-h-[64px]')

    // The scroll container renders the virtual-size wrapper, then the virtual
    // window (which now contains the indicator) — never the indicator as a
    // trailing sibling of the whole message list.
    const scrollContainer = virtualWindow.closest('.overflow-y-auto') as HTMLElement
    const directChildren = Array.from(scrollContainer.children)
    expect(directChildren).toHaveLength(1)
    expect(directChildren[0].contains(indicator)).toBe(true)
  })

  it('scrolls to a new suggestion by message index without changing the bottom gap', async () => {
    const taskId = 'suggestion-scroll'
    const messages = [{ id: 'reply', role: 'assistant' as const, content: 'Done', timestamp: new Date() }]
    render(
      <AgentTranscriptPanel taskId={taskId} messages={messages} status={SessionStatus.IDLE} onStop={() => undefined} onSend={() => undefined} />
    )
    await waitFor(() => expect(scrollToIndex).toHaveBeenCalledWith(0, { align: 'end' }))
    const { paddingEnd, scrollPaddingEnd } = virtualizerOptions.mock.lastCall![0]
    const event = { taskId, sessionId: 's', runId: 'r', text: 'Check the results' }
    act(() => usePromptSuggestionStore.getState().apply(event))
    await waitFor(() => expect(scrollToIndex).toHaveBeenLastCalledWith(1, { align: 'end' }))
    expect(virtualizerOptions.mock.lastCall?.[0]).toMatchObject({ count: 2, paddingEnd, scrollPaddingEnd })

    act(() => usePromptSuggestionStore.getState().apply({ ...event, text: null }))
    await waitFor(() => expect(scrollToIndex).toHaveBeenLastCalledWith(0, { align: 'end' }))
    expect(virtualizerOptions.mock.lastCall?.[0]).toMatchObject({ count: 1, paddingEnd, scrollPaddingEnd })
  })

  it('scrolls the working indicator into view when the agent starts working', async () => {
    const messages = [{ id: 'latest', role: 'assistant' as const, content: 'Done for now', timestamp: new Date(), partType: 'text' as const }]
    const { rerender } = render(
      <AgentTranscriptPanel messages={messages} status={SessionStatus.IDLE} onStop={() => undefined} onSend={() => undefined} />
    )
    await waitFor(() => expect(scrollToIndex).toHaveBeenCalled())
    scrollToIndex.mockClear()

    // Same messages, only the status changes: the indicator row appears and
    // the list grows, so the view must follow it to the bottom.
    rerender(
      <AgentTranscriptPanel messages={messages} status={SessionStatus.WORKING} onStop={() => undefined} onSend={() => undefined} />
    )
    await waitFor(() => expect(scrollToIndex).toHaveBeenCalledWith(0, { align: 'end' }))
  })

  it('keeps the bottom in view on resize until the user scrolls up', async () => {
    const observers = new Map<Element, () => void>()
    vi.stubGlobal('ResizeObserver', class {
      constructor(private notify: () => void) {}
      observe(target: Element) { observers.set(target, this.notify) }
      disconnect() { observers.clear() }
    })
    try {
      render(
        <AgentTranscriptPanel
          messages={[{ id: 'last', role: 'user', content: 'Check the list', timestamp: new Date() }]}
          status={SessionStatus.WORKING}
          onStop={() => undefined}
          onSend={() => undefined}
        />
      )
      await waitFor(() => expect(scrollToIndex).toHaveBeenCalled())
      const viewport = screen.getByTestId('transcript-virtual-window').closest('.overflow-y-auto') as HTMLElement
      Object.defineProperties(viewport, {
        scrollTop: { writable: true, value: 400 },
        scrollHeight: { configurable: true, value: 1000 },
        clientHeight: { configurable: true, value: 600 }
      })
      const scroll = async (top: number) => {
        viewport.scrollTop = top
        await act(async () => {
          fireEvent.scroll(viewport)
          await new Promise(requestAnimationFrame)
        })
      }
      const resize = (height: number) => {
        Object.defineProperty(viewport, 'clientHeight', { value: height })
        observers.get(viewport)?.()
      }

      // A taller composer or a smaller panel changes only the visible height.
      await scroll(400)
      resize(516)
      expect(viewport.scrollTop).toBe(484)

      // Clearing the draft clamps scrollTop. The text can wrap onto more
      // lines before the browser delivers that scroll event.
      await scroll(484)
      resize(600)
      Object.defineProperty(viewport, 'scrollHeight', { value: 1050 })
      await scroll(400)
      resize(550)
      expect(viewport.scrollTop).toBe(500)

      await scroll(500)
      await scroll(466)
      resize(480)
      expect(viewport.scrollTop).toBe(466)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('keeps following streamed text when content growth fires a scroll event', async () => {
    const message = { id: 'latest', role: 'assistant' as const, content: 'First line', timestamp: new Date(), partType: 'text' as const }
    const onSend = () => undefined
    const { rerender } = render(
      <AgentTranscriptPanel messages={[message]} status={SessionStatus.WORKING} onStop={() => undefined} onSend={onSend} />
    )
    await waitFor(() => expect(scrollToIndex).toHaveBeenCalled())

    const scrollElement = screen.getByTestId('transcript-virtual-window').closest('.overflow-y-auto') as HTMLElement
    Object.defineProperties(scrollElement, {
      scrollTop: { configurable: true, writable: true, value: 400 },
      scrollHeight: { configurable: true, writable: true, value: 600 },
      clientHeight: { configurable: true, value: 200 }
    })
    await act(async () => {
      fireEvent.scroll(scrollElement)
      await new Promise(requestAnimationFrame)
    })

    // The viewport has not moved upward; only the content below it grew.
    Object.defineProperty(scrollElement, 'scrollHeight', { configurable: true, value: 800 })
    await act(async () => {
      fireEvent.scroll(scrollElement)
      await new Promise(requestAnimationFrame)
    })
    scrollToIndex.mockClear()

    rerender(
      <AgentTranscriptPanel messages={[{ ...message, content: 'First line\nSecond line' }]} status={SessionStatus.WORKING} onStop={() => undefined} onSend={onSend} />
    )
    await waitFor(() => expect(scrollToIndex).toHaveBeenCalledWith(0, { align: 'end' }))
  })

  it('renders tool calls as compact expandable rows without a card bubble', () => {
    render(
      <AgentTranscriptPanel
        messages={[
          {
            id: 'tool-1',
            role: 'assistant',
            content: 'Bash',
            timestamp: new Date(),
            partType: 'tool',
            tool: {
              name: 'Bash',
              status: 'success',
              title: 'pnpm test',
              input: 'pnpm test',
              output: 'pass'
            }
          }
        ]}
        status={SessionStatus.IDLE}
        onStop={() => undefined}
      />
    )

    openActivityBlocks()
    const toolButton = screen.getByRole('button', { name: /Bash pnpm test/i })
    const toolContainer = toolButton.parentElement

    expect(toolContainer).toHaveClass('w-full')
    expect(toolContainer).not.toHaveClass('bg-card')
    expect(toolContainer).not.toHaveClass('rounded-md')
    expect(screen.queryByText('Output:')).toBeNull()

    fireEvent.click(toolButton)

    expect(screen.getByText('Output:')).toBeInTheDocument()
    expect(screen.getByText('pass')).toBeInTheDocument()
  })

  it('searches collapsed tool details without filtering transcript context', () => {
    render(
      <AgentTranscriptPanel
        messages={[
          {
            id: 'assistant-1',
            role: 'assistant',
            content: 'Visible context',
            timestamp: new Date(),
            partType: 'text'
          },
          {
            id: 'tool-1',
            role: 'assistant',
            content: 'Bash',
            timestamp: new Date(),
            partType: 'tool',
            tool: {
              name: 'Bash',
              status: 'success',
              title: 'pnpm test',
              input: 'pnpm test',
              output: 'hidden needle output'
            }
          }
        ]}
        status={SessionStatus.IDLE}
        onStop={() => undefined}
      />
    )

    fireEvent.click(screen.getByTitle('Search transcript'))
    fireEvent.change(screen.getByPlaceholderText('Search transcript...'), {
      target: { value: 'needle' }
    })

    expect(screen.getByText('1/1')).toBeInTheDocument()
    expect(screen.getByText('Visible context')).toBeInTheDocument()
    expect(screen.queryByText('hidden needle output')).toBeNull()
  })

  it('highlights the matched word instead of the whole message', () => {
    render(
      <AgentTranscriptPanel
        messages={[
          {
            id: 'agent-1',
            role: 'assistant',
            content: 'Search should highlight only this needle word',
            timestamp: new Date(),
            partType: 'text'
          }
        ]}
        status={SessionStatus.IDLE}
        onStop={() => undefined}
      />
    )

    fireEvent.click(screen.getByTitle('Search transcript'))
    fireEvent.change(screen.getByPlaceholderText('Search transcript...'), {
      target: { value: 'needle' }
    })

    const highlightedMatch = screen.getByText('needle')
    expect(highlightedMatch.tagName).toBe('MARK')
    expect(highlightedMatch.closest('.ring-1')).toBeNull()
  })

  it('shows tool descriptions in compact rows and exact commands in expanded details', () => {
    const command = `cd "/Users/dmitryvedenyapin/Library/Application Support/20x/workspaces/vebrwpyobv88637krcachtxa/workflow-builder" && git add packages/ui/app/business-context/graph/page.tsx && git commit -q -F - <<'MSG'
fix(ui): move custom-property editor from Overview into the Properties tab

The "add custom property" controls were on the Overview (main) tab, so users
who went to Properties to add a field saw only the read-only cube params.
MSG
git push 2>&1 | tail -2`

    render(
      <AgentTranscriptPanel
        messages={[
          {
            id: 'tool-description',
            role: 'assistant',
            content: 'Bash',
            timestamp: new Date(),
            partType: 'tool',
            tool: {
              name: 'Bash',
              status: 'success',
              input: JSON.stringify({
                command,
                description: 'Commit and push placement fix'
              }, null, 2),
              output: 'pass'
            }
          }
        ]}
        status={SessionStatus.IDLE}
        onStop={() => undefined}
      />
    )

    openActivityBlocks()
    const toolButton = screen.getByRole('button', { name: /Bash Commit and push placement fix/i })
    expect(screen.queryByRole('button', { name: /workflow-builder/i })).toBeNull()
    expect(screen.queryByText('Command:')).toBeNull()

    fireEvent.click(toolButton)

    expect(screen.getByText('Command:')).toBeInTheDocument()
    expect(screen.getByText((_, element) => element?.tagName === 'PRE' && element.textContent === command)).toBeInTheDocument()
  })

  it('shows only filenames for file editing tool subtitles', () => {
    const filePath = '/Users/dmitryvedenyapin/Library/Application Support/20x/workspaces/vebrwpyobv88637krcachtxa/workflow-builder/packages/ui/app/business-context/graph/page.tsx'

    render(
      <AgentTranscriptPanel
        messages={[
          {
            id: 'tool-edit',
            role: 'assistant',
            content: 'Edit',
            timestamp: new Date(),
            partType: 'tool',
            tool: {
              name: 'Edit',
              status: 'success',
              input: JSON.stringify({
                replace_all: false,
                file_path: filePath,
                old_string: '              {/* Properties Tab */}',
                new_string: '              {/* Properties Tab */}'
              }, null, 2),
              output: 'updated'
            }
          }
        ]}
        status={SessionStatus.IDLE}
        onStop={() => undefined}
      />
    )

    openActivityBlocks()
    expect(screen.getByRole('button', { name: /Edit page\.tsx/i })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /workflow-builder/i })).toBeNull()
  })

  it('renders an inline HTML artifact above the reply, not the open-in-panel card', async () => {
    const taskId = 'task-inline-1'
    const artifact: Artifact = {
      id: `${taskId}:workpiece:artifact_chart_abc12345`,
      taskId,
      type: ArtifactType.HTML,
      title: 'Q3 revenue',
      path: 'artifacts/artifact_chart_abc12345/index.html',
      inline: true,
      heightHint: 320,
      updatedAt: 1,
      reloadTrigger: 0
    }
    useArtifactStore.setState({ artifactsByTask: { [taskId]: [artifact] } })

    Object.assign(window, {
      electronAPI: {
        ...window.electronAPI,
        artifacts: {
          scan: vi.fn().mockResolvedValue([]),
          read: vi.fn().mockResolvedValue({ kind: ArtifactContentKind.TEXT, content: '<p>chart</p>' }),
          mcpCall: vi.fn(),
          copyFile: vi.fn(),
          saveAs: vi.fn()
        }
      }
    })

    render(
      <AgentTranscriptPanel
        taskId={taskId}
        messages={[
          {
            id: 'tool-html-render',
            role: 'assistant',
            content: '',
            timestamp: new Date(),
            partType: 'tool',
            tool: {
              name: 'html_render',
              status: 'success',
              input: JSON.stringify({ title: 'Q3 revenue' }),
              output: JSON.stringify({ artifact_id: 'artifact_chart_abc12345', path: artifact.path, title: 'Q3 revenue' })
            }
          }
        ]}
        status={SessionStatus.IDLE}
        onStop={() => undefined}
      />
    )

    expect(screen.getByTestId('inline-html-render')).not.toHaveTextContent('Q3 revenue')
    expect(screen.queryByText('Preview · Click to open')).not.toBeInTheDocument()
    await waitFor(() => expect(screen.getByTitle('Q3 revenue').getAttribute('srcdoc')).toContain('<p>chart</p>'))

    // Sits at message level — not nested inside the indented tool-call
    // column (.border-l.pl-2) that the ToolCallMessage row above it uses.
    // (The transcript panel's own outer chrome also uses a plain .border-l
    // for an unrelated edge, hence matching both classes together here.)
    const frame = screen.getByTitle('Q3 revenue')
    const indentedColumn = frame.closest('.border-l.pl-2')
    expect(indentedColumn).toBeNull()

    useArtifactStore.setState({ artifactsByTask: {} })
  })

  it('still uses the small open-in-panel card for a non-inline HTML artifact', () => {
    const taskId = 'task-card-1'
    const artifact: Artifact = {
      id: `${taskId}:workpiece:artifact_report_xyz98765`,
      taskId,
      type: ArtifactType.HTML,
      title: 'Report',
      path: 'artifacts/artifact_report_xyz98765/index.html',
      updatedAt: 1,
      reloadTrigger: 0
    }
    useArtifactStore.setState({ artifactsByTask: { [taskId]: [artifact] } })

    render(
      <AgentTranscriptPanel
        taskId={taskId}
        messages={[
          {
            id: 'tool-write-artifact',
            role: 'assistant',
            content: '',
            timestamp: new Date(),
            partType: 'tool',
            tool: {
              name: 'write_artifact_file',
              status: 'success',
              input: JSON.stringify({ filename: 'index.html' }),
              output: JSON.stringify({ artifact: { path: artifact.path } })
            }
          }
        ]}
        status={SessionStatus.IDLE}
        onStop={() => undefined}
      />
    )

    expect(screen.getByText('Report')).toBeInTheDocument()
    expect(screen.getByText('Preview · Click to open')).toBeInTheDocument()
    expect(screen.queryByTitle('Report')).not.toBeInTheDocument()

    useArtifactStore.setState({ artifactsByTask: {} })
  })

  it('shows only filenames for read tool subtitles', () => {
    const filePath = '/Users/dmitryvedenyapin/Library/Application Support/20x/workspaces/vebrwpyobv88637krcachtxa/workflow-builder/packages/cubejs/lib/custom-dimensions.js'

    render(
      <AgentTranscriptPanel
        messages={[
          {
            id: 'tool-read',
            role: 'assistant',
            content: 'Read',
            timestamp: new Date(),
            partType: 'tool',
            tool: {
              name: 'Read',
              status: 'success',
              input: JSON.stringify({ file_path: filePath }, null, 2),
              output: 'const customDimensions = []'
            }
          }
        ]}
        status={SessionStatus.IDLE}
        onStop={() => undefined}
      />
    )

    openActivityBlocks()
    expect(screen.getByRole('button', { name: /Read custom-dimensions\.js/i })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /workflow-builder/i })).toBeNull()
  })

  it('folds a turn of tool calls into one collapsed block, keeping questions and the answer outside', () => {
    const t0 = new Date('2026-03-10T00:00:00.000Z').getTime()
    render(
      <AgentTranscriptPanel
        messages={[
          { id: 'u1', role: 'user', content: 'Fix the build', timestamp: new Date(t0), partType: 'text' },
          { id: 'r1', role: 'assistant', content: 'Look at the error', timestamp: new Date(t0 + 1000), partType: 'reasoning' },
          { id: 't1', role: 'assistant', content: 'Read', timestamp: new Date(t0 + 2000), partType: 'tool', tool: { name: 'Read', status: 'completed', title: 'src/app.ts' } },
          { id: 'n1', role: 'assistant', content: 'Now running the tests', timestamp: new Date(t0 + 3000), partType: 'text' },
          { id: 't2', role: 'assistant', content: 'Bash', timestamp: new Date(t0 + 45000), partType: 'tool', tool: { name: 'Bash', status: 'completed', title: 'pnpm test' } },
          {
            id: 'q1',
            role: 'assistant',
            content: 'Question',
            timestamp: new Date(t0 + 46000),
            partType: 'question',
            tool: { name: 'AskUserQuestion', status: 'pending', questions: [{ header: 'Deploy', question: 'Ship it?', options: [] }] }
          },
          { id: 'a1', role: 'assistant', content: 'The build is fixed.', timestamp: new Date(t0 + 47000), partType: 'text' }
        ]}
        status={SessionStatus.IDLE}
        onStop={() => undefined}
      />
    )

    const header = screen.getByRole('button', { name: /Worked for 46s · 2 steps · 1 file read · 1 command/ })
    expect(header).toHaveAttribute('aria-expanded', 'false')
    expect(screen.getAllByTestId('activity-block')).toHaveLength(1)
    expect(screen.queryByRole('button', { name: /Bash pnpm test/ })).toBeNull()
    expect(screen.queryByText('Now running the tests')).toBeNull()
    expect(screen.getByText('Ship it?')).toBeInTheDocument()
    expect(screen.getByText('The build is fixed.')).toBeInTheDocument()

    fireEvent.click(header)
    expect(header).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByRole('button', { name: /Bash pnpm test/ })).toBeInTheDocument()
    expect(screen.getByTestId('activity-note')).toHaveTextContent('Now running the tests')
  })

  it('marks the latest block as running while the agent works', () => {
    render(
      <AgentTranscriptPanel
        messages={[
          { id: 'u1', role: 'user', content: 'Go', timestamp: new Date(), partType: 'text' },
          { id: 't1', role: 'assistant', content: 'Bash', timestamp: new Date(), partType: 'tool', tool: { name: 'Bash', status: 'running' } }
        ]}
        status={SessionStatus.WORKING}
        onStop={() => undefined}
      />
    )

    const block = screen.getByTestId('activity-block')
    expect(block).toHaveAttribute('data-running', 'true')
    expect(screen.getByRole('button', { name: /Working… · 1 command so far|Working… · 1 step so far/ })).toBeInTheDocument()
  })

  it('shows child agent tools in the running step count', () => {
    const now = new Date()
    render(
      <AgentTranscriptPanel
        messages={[
          { id: 'u1', role: 'user', content: 'Fix it', timestamp: now, partType: 'text' },
          { id: 'agent', role: 'assistant', content: 'Agent', timestamp: now, partType: 'tool', tool: { name: 'Agent', status: 'running' } },
          {
            id: 'child', role: 'assistant', content: '', timestamp: now, partType: 'task_progress',
            taskProgress: { taskId: 'child-1', status: 'running', description: 'Fix bug', usage: { total_tokens: 5000, tool_uses: 86, duration_ms: 720000 } }
          }
        ]}
        status={SessionStatus.WORKING}
        onStop={() => undefined}
      />
    )
    expect(screen.getByRole('button', { name: /Working… · 87 steps so far/ })).toBeInTheDocument()
  })
})
