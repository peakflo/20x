/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, it, expect, vi } from 'vitest'

vi.mock('@anthropic-ai/claude-agent-sdk', () => ({
  query: vi.fn(),
  AbortError: class AbortError extends Error {}
}))
vi.mock('child_process', () => ({ execFile: vi.fn() }))
vi.mock('fs', () => ({ existsSync: vi.fn(() => false) }))

import { ClaudeCodeAdapter } from './claude-code-adapter'

function fakeQuery(messages: unknown[]) {
  const queue = [...messages]
  return {
    [Symbol.asyncIterator]() { return this },
    async next() {
      const value = queue.shift()
      return value === undefined ? { done: true, value: undefined } : { done: false, value }
    }
  }
}

function makeSession(over: Record<string, unknown> = {}) {
  return {
    sessionId: 'claude-1',
    queryIterator: null,
    abortController: null,
    status: 'idle',
    messageBuffer: [],
    messageCursor: 0,
    streamTask: null,
    lastError: null,
    config: { taskId: 't1', agentId: 'a1', workspaceDir: '/tmp', suggestNextPrompt: true },
    createdInApp: true,
    backgroundTasks: new Map(),
    sawResult: false,
    turnSeq: 0,
    resultTurnSeq: -1,
    enqueuePrompt: null,
    releasePrompt: null,
    ...over
  }
}

const result = { type: 'result', subtype: 'success', is_error: false, result: 'done', session_id: 'claude-1', uuid: 'r' }
const suggestion = (text: unknown) => ({ type: 'prompt_suggestion', suggestion: text, uuid: 's', session_id: 'claude-1' })

async function run(messages: unknown[], session: any) {
  const adapter = new ClaudeCodeAdapter()
  session.queryIterator = fakeQuery(messages)
  ;(adapter as any).sessions.set('claude-1', session)
  const got: Array<{ sessionId: string; text: string }> = []
  adapter.onPromptSuggestion = (s) => got.push(s)
  session.turnSeq = 1
  await (adapter as any).consumeStream('claude-1', session)
  return { got, session }
}

describe('ClaudeCodeAdapter prompt suggestions', () => {
  it('emits a prompt_suggestion that arrives after result, trimmed', async () => {
    const { got, session } = await run([result, suggestion('  run the tests  ')], makeSession())
    expect(got).toEqual([{ sessionId: 'claude-1', text: 'run the tests' }])
    // Never part of the transcript.
    expect(session.messageBuffer.some((m: any) => m.type === 'prompt_suggestion')).toBe(false)
  })

  it('reports a new session under its real id, not the temporary stream id', async () => {
    // The stream was started under 'claude-1'; the CLI then assigned the real id.
    const { got } = await run([result, suggestion('run the tests')], makeSession({ sessionId: 'real-id' }))
    expect(got).toEqual([{ sessionId: 'real-id', text: 'run the tests' }])
  })

  it('drops empty or non-string suggestions', async () => {
    const { got } = await run([result, suggestion('   '), suggestion(undefined)], makeSession())
    expect(got).toEqual([])
  })

  it('drops a suggestion that arrives before any result', async () => {
    const { got } = await run([suggestion('early')], makeSession())
    expect(got).toEqual([])
  })

  it('drops a stale suggestion once a new turn started (wake-up after result)', async () => {
    const { got } = await run([result, { type: 'assistant', message: { content: [] } }, suggestion('stale')], makeSession())
    expect(got).toEqual([])
  })

  it('drops a suggestion for a background wake-up turn', async () => {
    const { got } = await run(
      [result, { type: 'assistant', message: { content: [] } }, { ...result, uuid: 'r2' }, suggestion('wake')],
      makeSession()
    )
    expect(got).toEqual([])
  })

  it('drops a suggestion when the setting is off', async () => {
    const s = makeSession({ config: { taskId: 't1', agentId: 'a1', workspaceDir: '/tmp' } })
    const { got } = await run([result, suggestion('x')], s)
    expect(got).toEqual([])
  })

  it('drops a suggestion for an errored turn', async () => {
    const { got } = await run([{ ...result, is_error: true }, suggestion('x')], makeSession())
    expect(got).toEqual([])
  })
})
