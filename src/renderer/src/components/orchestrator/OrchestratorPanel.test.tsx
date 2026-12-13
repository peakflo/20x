import { describe, it, expect, beforeEach, vi } from 'vitest'
import type { ReactNode } from 'react'

const agentSessionApi = vi.hoisted(() => ({
  start: vi.fn(),
  stop: vi.fn(async () => undefined),
  send: vi.fn(async () => ({ newSessionId: null })),
  respondToApproval: vi.fn(async () => undefined),
  resume: vi.fn(),
  getTranscriptSnapshot: vi.fn(async () => ({ parts: [], rev: 0 })),
}))
const settingsApi = vi.hoisted(() => ({
  get: vi.fn(async () => null as string | null),
  set: vi.fn(async () => undefined),
}))
const agentApi = vi.hoisted(() => ({
  getAll: vi.fn(async () => [
    { id: 'default-agent', name: 'Claude', is_default: true },
    { id: 'other-agent', name: 'Codex', is_default: false },
  ]),
}))

vi.mock('@/lib/ipc-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/ipc-client')>()),
  agentApi,
  settingsApi,
  agentSessionApi,
}))

/**
 * The transcript is a large tree with its own IPC; this file is about the
 * session. Its send handler is captured so a test can send like a user.
 */
const composer = vi.hoisted(() => ({ send: null as ((text: string) => void) | null }))
vi.mock('@/components/agents/AgentTranscriptPanel', () => ({
  AgentTranscriptPanel: ({ onSend, headerLeading, headerTrailing }: { onSend?: (text: string) => void; headerLeading?: ReactNode; headerTrailing?: ReactNode }) => {
    composer.send = onSend ?? null
    return <div>{headerLeading}{headerTrailing}</div>
  },
}))

import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import { OrchestratorPanel } from './OrchestratorPanel'
import { useAgentStore } from '@/stores/agent-store'

/**
 * Mastermind starts before there is anything to say.
 *
 * The rule this file protects: warming creates a window in which a message can
 * arrive while the session is still coming up. A message sent in that window
 * must wait for the session, not be dropped.
 */

const MASTERMIND = 'mastermind-session'

/** Resolves `start` by hand, so the warm-up can be held mid-flight. */
function deferredStart(): { resolve: () => void } {
  let release!: () => void
  agentSessionApi.start.mockImplementation(
    () =>
      new Promise((resolve) => {
        release = () => resolve({ sessionId: 'session-1' })
      })
  )
  return { resolve: () => release() }
}

beforeEach(() => {
  cleanup()
  vi.clearAllMocks()
  useAgentStore.setState({ sessions: new Map() })
  settingsApi.get.mockResolvedValue(null)
  agentSessionApi.start.mockResolvedValue({ sessionId: 'session-1' })
  composer.send = null
})

describe('OrchestratorPanel — warming the session', () => {
  it('starts the default agent at launch, before any message', async () => {
    await act(async () => {
      render(<OrchestratorPanel onClose={vi.fn()} />)
    })

    await waitFor(() => expect(agentSessionApi.start).toHaveBeenCalledTimes(1))
    // skipInitialPrompt: the agent must stay quiet until the user speaks.
    expect(agentSessionApi.start).toHaveBeenCalledWith('default-agent', MASTERMIND, undefined, true)
    expect(agentSessionApi.send).not.toHaveBeenCalled()
  })

  it('does not start anything when the preference is off', async () => {
    settingsApi.get.mockResolvedValue('false')
    await act(async () => {
      render(<OrchestratorPanel onClose={vi.fn()} />)
    })
    await act(async () => {
      await Promise.resolve()
    })
    expect(agentSessionApi.start).not.toHaveBeenCalled()
  })

  it('shows the agent as a plain name, not a picker', async () => {
    await act(async () => {
      render(<OrchestratorPanel onClose={vi.fn()} />)
    })
    await waitFor(() => expect(agentSessionApi.start).toHaveBeenCalled())

    // The header used to carry a <select>, which invited switching agents
    // mid-conversation; now it is a read-only name + icon badge.
    expect(screen.getByText('Claude')).toBeInTheDocument()
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument()
  })

  it('starts the session only once, however many times it re-renders', async () => {
    const view = render(<OrchestratorPanel onClose={vi.fn()} />)
    await waitFor(() => expect(agentSessionApi.start).toHaveBeenCalledTimes(1))
    await act(async () => {
      view.rerender(<OrchestratorPanel onClose={vi.fn()} />)
    })
    expect(agentSessionApi.start).toHaveBeenCalledTimes(1)
  })

  /**
   * The reason warming needs care. Between the click and the session there is
   * a window in which there is no session yet and one is already being made.
   * The old code sent nothing in that window and said nothing about it.
   */
  it('holds a message sent while the session is still coming up', async () => {
    const started = deferredStart()
    await act(async () => {
      render(<OrchestratorPanel onClose={vi.fn()} />)
    })
    await waitFor(() => expect(agentSessionApi.start).toHaveBeenCalledTimes(1))
    expect(composer.send).toBeTypeOf('function')

    // The user speaks before the agent has finished coming up.
    let sent: Promise<unknown> | undefined
    await act(async () => {
      sent = (composer.send as (t: string) => Promise<unknown>)('what is blocking the release')
    })
    expect(agentSessionApi.send).not.toHaveBeenCalled()

    await act(async () => {
      started.resolve()
      await sent
    })

    // One session, and the sentence survived the wait.
    expect(agentSessionApi.start).toHaveBeenCalledTimes(1)
    expect(agentSessionApi.send).toHaveBeenCalledWith(
      'session-1',
      'what is blocking the release',
      MASTERMIND,
      'default-agent',
      undefined
    )
  })

  it('sends at once when the session is already warm', async () => {
    await act(async () => {
      render(<OrchestratorPanel onClose={vi.fn()} />)
    })
    await waitFor(() => expect(agentSessionApi.start).toHaveBeenCalledTimes(1))

    await act(async () => {
      await (composer.send as (t: string) => Promise<unknown>)('hello')
    })

    // No second start: the whole point of warming.
    expect(agentSessionApi.start).toHaveBeenCalledTimes(1)
    expect(agentSessionApi.send).toHaveBeenCalledTimes(1)
  })
})

describe('OrchestratorPanel — a request handed over by voice', () => {
  const TEXT = 'check the GCP logs'
  async function handOver(expiresAt = Date.now() + 60_000): Promise<{ taken: boolean; done: ReturnType<typeof vi.fn> }> {
    const done = vi.fn()
    let taken = false
    await act(async () => {
      taken = !window.dispatchEvent(new CustomEvent('mastermind-prefill', { detail: { message: TEXT, handoff: { expiresAt, done } }, cancelable: true }))
    })
    return { taken, done }
  }
  const mount = async (prewarm: string | null = null): Promise<void> => {
    settingsApi.get.mockResolvedValue(prewarm)
    await act(async () => {
      render(<OrchestratorPanel onClose={vi.fn()} />)
    })
  }
  const patch = (change: Record<string, unknown>): void => {
    const sessions = new Map(useAgentStore.getState().sessions)
    sessions.set(MASTERMIND, { ...sessions.get(MASTERMIND)!, ...change } as never)
    useAgentStore.setState({ sessions })
  }

  it('starts the session when there is none, then sends once', async () => {
    await mount('false')
    expect(agentSessionApi.start).not.toHaveBeenCalled()
    const { taken, done } = await handOver()
    expect(taken).toBe(true)
    await waitFor(() => expect(done).toHaveBeenCalledWith('sent'))
    expect(agentSessionApi.start).toHaveBeenCalledTimes(1)
    expect(agentSessionApi.send).toHaveBeenCalledTimes(1)
    expect(agentSessionApi.send).toHaveBeenCalledWith('session-1', TEXT, MASTERMIND, 'default-agent', undefined)
    expect(done).toHaveBeenCalledTimes(1)
  })

  it.each(['idle', 'working'])('uses the session that is there when it is %s', async (status) => {
    await mount()
    await waitFor(() => expect(useAgentStore.getState().sessions.get(MASTERMIND)?.sessionId).toBe('session-1'))
    patch({ status })
    const { done } = await handOver()
    await waitFor(() => expect(done).toHaveBeenCalledWith('sent'))
    expect(agentSessionApi.start).toHaveBeenCalledTimes(1)
    expect(agentSessionApi.send).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['an approval', { pendingApproval: { action: 'x', description: 'y' } }],
    ['a question', { messages: [{ id: 'q', role: 'assistant', content: 'Which one?', partType: 'question' }] }],
  ])('never answers %s', async (_name, change) => {
    await mount()
    await waitFor(() => expect(useAgentStore.getState().sessions.get(MASTERMIND)?.sessionId).toBe('session-1'))
    patch(change)
    const { done } = await handOver()
    await waitFor(() => expect(done).toHaveBeenCalledWith('waiting'))
    expect(agentSessionApi.send).not.toHaveBeenCalled()
    expect(agentSessionApi.respondToApproval).not.toHaveBeenCalled()
  })

  it('sends nothing without an agent, after a failed start, or too late', async () => {
    agentApi.getAll.mockResolvedValue([])
    await mount('false')
    const none = await handOver()
    await waitFor(() => expect(none.done).toHaveBeenCalledWith('no_agent'))

    // An agent added since then is found.
    agentApi.getAll.mockResolvedValue([{ id: 'default-agent', name: 'Claude', is_default: true }])
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    agentSessionApi.start.mockRejectedValue(new Error('no CLI'))
    const failed = await handOver()
    await waitFor(() => expect(failed.done).toHaveBeenCalledWith('failed'))

    agentSessionApi.start.mockResolvedValue({ sessionId: 'session-1' })
    const late = await handOver(Date.now() - 1)
    await waitFor(() => expect(late.done).toHaveBeenCalledWith('failed'))
    expect(agentSessionApi.send).not.toHaveBeenCalled()
    error.mockRestore()
  })
})
