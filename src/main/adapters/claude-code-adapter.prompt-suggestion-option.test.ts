/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const queryMock = vi.fn()
vi.mock('@anthropic-ai/claude-agent-sdk', () => ({
  query: (...args: unknown[]) => queryMock(...args),
  AbortError: class AbortError extends Error {}
}))
vi.mock('child_process', () => ({ execFile: vi.fn() }))
vi.mock('fs', () => ({ existsSync: vi.fn(() => false) }))

import { ClaudeCodeAdapter } from './claude-code-adapter'
import { MessagePartType } from './coding-agent-adapter'

const emptyQuery = () => ({
  [Symbol.asyncIterator]() { return this },
  async next() { return { done: true, value: undefined } }
})

describe('ClaudeCodeAdapter promptSuggestions option', () => {
  beforeEach(() => queryMock.mockReset())

  it.each([[true], [false]])('suggestNextPrompt=%s', async (on) => {
    queryMock.mockReturnValue(emptyQuery())
    const adapter = new ClaudeCodeAdapter()
    await (adapter as any).ensureSDKLoaded()
    ;(adapter as any).findClaudeExecutable = async () => '/bin/claude'
    const config = { taskId: 't1', agentId: 'a1', workspaceDir: '/tmp', suggestNextPrompt: on }
    ;(adapter as any).sessions.set('claude-1', {
      sessionId: 'claude-1', queryIterator: null, abortController: null, status: 'idle', messageBuffer: [],
      messageCursor: 0, streamTask: null, lastError: null, config, createdInApp: true, backgroundTasks: new Map(),
      sawResult: false, turnSeq: 0, resultTurnSeq: -1, enqueuePrompt: null, releasePrompt: null
    })
    await adapter.sendPrompt('claude-1', [{ type: MessagePartType.TEXT, text: 'hi' }], config)
    const options = queryMock.mock.calls[0][0].options
    if (on) expect(options.promptSuggestions).toBe(true)
    else expect('promptSuggestions' in options).toBe(false)
  })
})
