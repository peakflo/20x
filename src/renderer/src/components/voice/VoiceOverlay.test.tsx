import { describe, it, expect, beforeEach, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, act } from '@testing-library/react'
import { VoiceOverlay } from './VoiceOverlay'
import { useVoiceStore } from '@/stores/voice-store'
import type { VoiceIntentProposal } from '@shared/voice'

const CREATE_PROPOSAL: VoiceIntentProposal = {
  intent: { type: 'create_task', title: 'Fix login' },
  confidence: 0.95,
  transcript: 'create a task to fix login',
  source: 'deterministic',
  summary: 'Create task “Fix login”',
}

function reset(partial: Partial<ReturnType<typeof useVoiceStore.getState>> = {}): void {
  useVoiceStore.setState({
    speaking: false,
    replyMic: false,
    available: true,
    enabled: true,
    runtime: { installed: true, version: '1.0.0', modulePath: '/tmp/voice', sizeBytes: 0 },
    engine: { state: 'ready', modelId: 'test', engine: 'sherpa-onnx' },
    state: 'idle',
    turnId: null,
    partial: '',
    final: '',
    level: 0,
    confirmation: null,
    result: null,
    micSilent: false,
    micOpening: false,
    modelLoading: false,
    ...partial,
  })
}

describe('VoiceOverlay', () => {
  beforeEach(() => {
    cleanup()
    vi.clearAllMocks()
    reset()
  })

  it('says only that it is listening, in every mode', () => {
    // "Listening — pause to send" read as an instruction to do something,
    // when it only described what happens next by itself.
    reset({ state: 'listening', turnId: 'turn-1', mode: 'conversation' })
    render(<VoiceOverlay />)
    expect(screen.getByText('Listening')).toBeInTheDocument()
    expect(screen.queryByText(/pause to send/i)).not.toBeInTheDocument()
  })

  it('does not repeat a sentence it has already sent', () => {
    // The sent sentence is in the transcript above the composer. Showing it
    // again in the bubble says the same thing twice, and the bubble is for
    // what is being said now.
    reset({
      state: 'listening',
      turnId: 'turn-1',
      mode: 'conversation',
      sentSentences: ['run the tests again'],
      partial: '',
    })
    render(<VoiceOverlay />)

    expect(screen.getByTestId('voice-transcript')).toHaveTextContent('Speak now')
    expect(screen.queryByText(/run the tests again/)).not.toBeInTheDocument()
  })

  it('shows nothing once the sentence has been sent', () => {
    // The words are in the transcript now. Leaving them in the bubble shows
    // the user something they have already sent, as though it were still
    // being heard.
    reset({ state: 'listening', turnId: 'turn-1', mode: 'conversation', partial: '' })
    render(<VoiceOverlay />)

    expect(screen.getByTestId('voice-transcript')).toHaveTextContent('Speak now')
  })

  it('brightens and swells with the voice, visibly', () => {
    reset({ state: 'listening', turnId: 'turn-1', level: 0 })
    const { rerender } = render(<VoiceOverlay />)
    const halo = (): HTMLElement => screen.getByTestId('voice-level').firstElementChild as HTMLElement
    const quiet = halo().style.opacity

    act(() => {
      useVoiceStore.setState({ level: 1 })
    })
    rerender(<VoiceOverlay />)

    // Both must move: light alone was hard to read, size alone was missed.
    expect(Number(halo().style.opacity)).toBeGreaterThan(Number(quiet) * 3)
    expect(halo().style.transform).toBe('scale(1.7)')
  })

  it('moves for a quiet voice too', () => {
    reset({ state: 'listening', turnId: 'turn-1', level: 0.01 })
    render(<VoiceOverlay />)
    const halo = screen.getByTestId('voice-level').firstElementChild as HTMLElement
    expect(Number(/scale\((.*)\)/.exec(halo.style.transform)?.[1])).toBeGreaterThan(1)
  })

  it('says that the microphone delivers no sound, until it does', () => {
    reset({ state: 'listening', turnId: 'turn-1', micSilent: true })
    render(<VoiceOverlay />)
    expect(screen.getByTestId('voice-transcript')).toHaveTextContent('No sound from the microphone.')
    act(() => useVoiceStore.setState({ micSilent: false, micOpening: true }))
    expect(screen.getByTestId('voice-transcript')).toHaveTextContent('Opening the mic…')
    act(() => useVoiceStore.setState({ micOpening: false }))
    expect(screen.getByTestId('voice-transcript')).toHaveTextContent('Speak now')
  })

  it('tells a loading model from a slow one', () => {
    vi.useFakeTimers()
    reset({ state: 'transcribing', turnId: 'turn-1', modelLoading: true })
    render(<VoiceOverlay />)
    const text = screen.getByTestId('voice-transcript')
    expect(text).toHaveTextContent('Loading LFM3…')
    act(() => useVoiceStore.setState({ modelLoading: false }))
    expect(text).toHaveTextContent('One moment…')
    act(() => void vi.advanceTimersByTime(10_000))
    expect(text).toHaveTextContent('Still working…')
    vi.useRealTimers()
  })

  it('offers a cross that stops listening', async () => {
    const endTurn = vi.fn(async () => undefined)
    reset({ state: 'listening', turnId: 'turn-1', endTurn: endTurn as never })
    render(<VoiceOverlay />)

    await act(async () => {
      screen.getByTestId('voice-stop').click()
    })
    expect(endTurn).toHaveBeenCalledTimes(1)
  })

  it('hides the cross when there is nothing to stop', () => {
    reset({ state: 'transcribing', turnId: 'turn-1', partial: 'half a sentence' })
    render(<VoiceOverlay />)
    expect(screen.queryByTestId('voice-stop')).not.toBeInTheDocument()
  })

  it('shows nothing while voice is switched off', () => {
    reset({ enabled: false, state: 'listening' })
    const { container } = render(<VoiceOverlay />)
    expect(container).toBeEmptyDOMElement()
  })

  it('shows nothing while the speech runtime is not installed', () => {
    reset({
      state: 'listening',
      partial: 'create a task',
      runtime: { installed: false, version: null, modulePath: null, sizeBytes: 0 },
    })
    const { container } = render(<VoiceOverlay />)
    expect(container).toBeEmptyDOMElement()
  })

  it('shows nothing while the session is idle', () => {
    const { container } = render(<VoiceOverlay />)
    expect(container).toBeEmptyDOMElement()
  })

  it('shows the live transcript while listening', () => {
    reset({ state: 'listening', turnId: 'turn-1', partial: 'create a task to' })
    render(<VoiceOverlay />)
    expect(screen.getByTestId('voice-transcript')).toHaveTextContent('create a task to')
  })

  it('shows who gets a message and its exact words', () => {
    const text = 'use Postgres\n<b>and</b> confirm'
    reset({
      confirmation: {
        turnId: 'turn-1',
        reason: 'policy',
        proposal: {
          intent: { type: 'lfm3_tool', tool: 'send_message', arguments: { task_id: 't1', text } },
          confidence: 1,
          transcript: 'tell the agent',
          source: 'lfm3',
          summary: 'Message the agent on “Dark mode”',
        },
      },
    })
    render(<VoiceOverlay />)
    expect(screen.getByTestId('voice-confirmation')).toHaveTextContent('Message the agent on “Dark mode”')
    expect(screen.getByTestId('voice-confirm-message').textContent).toBe(text)
    expect(screen.getByTestId('voice-confirm-yes')).toHaveTextContent('Send')
  })

  it('shows everything that goes to Mastermind, with Send and Cancel', () => {
    const text = 'Do that for all of them.\n\nEarlier I said:\nShow my critical tasks.'
    reset({
      confirmation: {
        turnId: 'turn-1',
        reason: 'policy',
        proposal: { intent: { type: 'lfm3_tool', tool: 'ask_mastermind', arguments: { text } }, confidence: 1, transcript: 'x', source: 'lfm3', summary: 'Ask Mastermind' },
      },
    })
    render(<VoiceOverlay />)
    expect(screen.getByTestId('voice-confirmation')).toHaveTextContent('Ask Mastermind')
    expect(screen.getByTestId('voice-confirm-message').textContent).toBe(text)
    expect(screen.getByTestId('voice-confirm-yes')).toHaveTextContent('Send')
    expect(screen.getByTestId('voice-confirmation')).toHaveTextContent('Cancel')
  })

  it('asks for a confirmation before the action runs', async () => {
    reset({ confirmation: { turnId: 'turn-1', proposal: CREATE_PROPOSAL, reason: 'policy' } })
    render(<VoiceOverlay />)

    expect(screen.getByTestId('voice-confirmation')).toHaveTextContent('Create task “Fix login”')
    const confirmButton = screen.getByTestId('voice-confirm-yes')

    await act(async () => {
      confirmButton.click()
    })
    expect(window.electronAPI.voice.confirm).toHaveBeenCalledWith('turn-1', undefined)
  })

  it('offers the matching records when a name is ambiguous', async () => {
    reset({
      confirmation: {
        turnId: 'turn-2',
        proposal: CREATE_PROPOSAL,
        reason: 'ambiguous_task',
        candidates: [
          { id: 't1', label: 'Fix login', kind: 'task' },
          { id: 't2', label: 'Fix login on mobile', kind: 'task' },
        ],
      },
    })
    render(<VoiceOverlay />)

    await act(async () => {
      screen.getByRole('button', { name: 'Fix login on mobile' }).click()
    })
    expect(window.electronAPI.voice.confirm).toHaveBeenCalledWith('turn-2', { taskId: 't2' })
  })

  it('runs nothing when the user cancels the card', async () => {
    reset({ confirmation: { turnId: 'turn-3', proposal: CREATE_PROPOSAL, reason: 'destructive' } })
    render(<VoiceOverlay />)

    await act(async () => {
      screen.getByRole('button', { name: /cancel/i }).click()
    })
    expect(window.electronAPI.voice.dismiss).toHaveBeenCalledWith('turn-3')
    expect(window.electronAPI.voice.confirm).not.toHaveBeenCalled()
  })

  it('reports the result of an action', () => {
    reset({ result: { kind: 'ok', message: 'Created “Fix login”.', at: Date.now() } })
    render(<VoiceOverlay />)
    expect(screen.getByTestId('voice-result')).toHaveTextContent('Created “Fix login”.')
  })

  it('keeps showing a spoken command while LFM3 works on it', () => {
    reset({ state: 'executing', mode: 'command', final: 'what is ready for review' })
    render(<VoiceOverlay />)
    expect(screen.getByText('Working on it')).toBeInTheDocument()
    expect(screen.getByTestId('voice-transcript')).toHaveTextContent('what is ready for review')
  })

  it('shows the spoken answer of a command as the result', () => {
    reset({ result: { kind: 'ok', message: 'Two tasks are ready for review.', at: Date.now() } })
    render(<VoiceOverlay />)
    expect(screen.getByTestId('voice-result')).toHaveTextContent('Two tasks are ready for review.')
  })

  it('says LFM3 is working once the words are in, not that it is still writing them', () => {
    reset({ state: 'transcribing', mode: 'command', final: 'create a task' })
    render(<VoiceOverlay />)
    expect(screen.getByText('Working on it')).toBeInTheDocument()
    expect(screen.queryByText('Writing the words')).not.toBeInTheDocument()
  })
})

describe('VoiceOverlay — LFM3 conversation', () => {
  beforeEach(() => {
    cleanup()
    reset()
  })

  const entries = [
    { id: '1', role: 'user' as const, text: 'What is the capital of France?' },
    { id: '2', role: 'assistant' as const, text: 'The capital of France is Paris.' },
    { id: '3', role: 'user' as const, text: 'Which tasks are high priority?' },
    { id: '4', role: 'assistant' as const, text: 'Fix the login bug.', tools: ['list_tasks'] },
  ]

  it('shows the conversation with the tool used and the turn latency as tooltips', () => {
    reset({
      standalone: true,
      chat: { entries, latency: { asrMs: 600, firstAudioMs: 1900, totalMs: 5400 } },
      chatUpdatedAt: Date.now(),
    })
    render(<VoiceOverlay />)
    expect(screen.getAllByTestId('voice-chat-user').map((e) => e.textContent)).toEqual([
      expect.stringContaining('capital of France'),
      expect.stringContaining('high priority'),
    ])
    expect(screen.getAllByTestId('voice-chat-assistant')[1].querySelector('p')?.title).toBe('list_tasks')
    expect(screen.getByTestId('voice-chat-title').title).toBe('heard in 0.6 s · first audio 1.9 s · done 5.4 s')
  })

  it('leaves out recognition time for a confirmed step, which had no speech', () => {
    reset({
      standalone: true,
      chat: { entries, latency: { asrMs: 0, firstAudioMs: 470, totalMs: 2600 } },
      chatUpdatedAt: Date.now(),
    })
    render(<VoiceOverlay />)
    expect(screen.getByTestId('voice-chat-title').title).not.toContain('heard')
  })

  it('stays hidden outside LFM3 mode', () => {
    reset({ standalone: false, chat: { entries }, chatUpdatedAt: Date.now() })
    render(<VoiceOverlay />)
    expect(screen.queryByTestId('voice-chat')).not.toBeInTheDocument()
  })

  it('shows the open microphone while LFM3 speaks, and how to use it', async () => {
    const cancel = vi.fn(async () => undefined)
    reset({ standalone: true, speaking: true, replyMic: true, cancel, final: 'tell me a story', mode: 'command' })
    render(<VoiceOverlay />)
    expect(screen.getByText('LFM3 is speaking')).toBeInTheDocument()
    expect(screen.getByTestId('voice-transcript').textContent).toBe('Talk to interrupt')
    fireEvent.click(screen.getByTestId('voice-stop'))
    expect(cancel).toHaveBeenCalledTimes(1)
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(cancel).toHaveBeenCalledTimes(2)
  })

  it('claims no open microphone when it is closed', () => {
    reset({ standalone: true, speaking: true, replyMic: false })
    render(<VoiceOverlay />)
    expect(screen.queryByText('Talk to interrupt')).not.toBeInTheDocument()
  })

  it('marks a reply that was cut short', () => {
    reset({
      standalone: true,
      chat: { entries: [{ id: '1', role: 'assistant', text: 'Once upon a…', cut: 'interrupted' }] },
      chatUpdatedAt: Date.now(),
    })
    render(<VoiceOverlay />)
    expect(screen.getByTestId('voice-chat-assistant').textContent).toContain('Once upon a…interrupted')
  })
})
