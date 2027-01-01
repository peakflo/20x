/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, it, expect, vi } from 'vitest'
import {
  CodexAppServerAdapter,
  NEXT_PROMPT_SAMPLE_PROMPT,
  cleanCodexSuggestion,
  isCodexVersionAtLeast,
  parseCodexVersion
} from './codex-app-server-adapter'
import { SessionStatusType } from './coding-agent-adapter'

vi.mock('child_process', () => ({
  spawn: vi.fn(),
  execFile: vi.fn((_cmd, _args, callback) => callback(null, '/usr/local/bin/codex\n', ''))
}))

function setup(opts: { version?: string | null; suggest?: boolean; sample?: (method: string, params: any) => Promise<unknown> } = {}) {
  const adapter = new CodexAppServerAdapter() as any
  const session: any = {
    sessionId: 'task-1',
    threadId: 'thread-1',
    activeTurnId: null,
    process: { stdin: { write: vi.fn() }, exitCode: null, signalCode: null },
    stdoutBuffer: '',
    status: SessionStatusType.IDLE,
    messageBuffer: [],
    permanentMessages: [],
    bufferedThreadItemIds: new Set(),
    pendingCompletionRefreshes: 0,
    sawThreadStatusNotification: false,
    pendingThreadIdle: false,
    pendingRequests: new Map(),
    pendingApproval: null,
    nextRequestId: 1,
    lastError: null,
    config: { taskId: 't', agentId: 'a', suggestNextPrompt: opts.suggest ?? true },
    streamedTextByItemId: new Map(),
    assistantTextKeysByTurn: new Map(),
    runningTools: new Map(),
    codexUseApiKey: false,
    codexAuthSummary: '',
    createdInApp: true,
    pendingUsage: null,
    codexVersion: opts.version === undefined ? '0.165.0' : opts.version
  }
  adapter.sessions.set('task-1', session)
  const calls: Array<{ method: string; params: any }> = []
  adapter.sendRpcRequest = vi.fn(async (_s: unknown, method: string, params: any) => {
    calls.push({ method, params })
    if (method === 'thread/sample') return opts.sample ? opts.sample(method, params) : { text: 'run the tests' }
    return {}
  })
  adapter.reconcileCompletedTurn = vi.fn(async () => {})
  const got: Array<{ sessionId: string; text: string }> = []
  adapter.onPromptSuggestion = (s: any) => got.push(s)
  const complete = (turn: Record<string, unknown> = { id: 'turn-9', status: 'completed' }) =>
    adapter.handleRpcMessage(session, { jsonrpc: '2.0', method: 'turn/completed', params: { threadId: 'thread-1', turn } })
  const samples = () => calls.filter((c) => c.method === 'thread/sample')
  const flush = () => new Promise((r) => setImmediate(r))
  return { adapter, session, got, complete, samples, flush }
}

describe('Codex next-prompt suggestion', () => {
  it('asks for a best guess instead of allowing an empty reply', () => {
    // Live: with a "reply with nothing" escape hatch, Codex answered nothing on 3 of 4 turns.
    expect(NEXT_PROMPT_SAMPLE_PROMPT).toMatch(/best guess/i)
    expect(NEXT_PROMPT_SAMPLE_PROMPT).not.toMatch(/reply with nothing/i)
  })

  it('samples after a completed turn and emits the text', async () => {
    const { got, complete, samples, flush } = setup()
    complete()
    await flush()
    expect(samples()).toHaveLength(1)
    expect(samples()[0].params).toEqual({
      threadId: 'thread-1',
      expectedTurnId: 'turn-9',
      prompt: NEXT_PROMPT_SAMPLE_PROMPT,
      effort: 'low'
    })
    // A new session: the manager knows it by thread id, not by the task id.
    expect(got).toEqual([{ sessionId: 'thread-1', text: 'run the tests' }])
  })

  it.each(['failed', 'interrupted', 'inProgress'])('does not sample after a %s turn', async (status) => {
    const { complete, samples, flush } = setup()
    complete({ id: 'turn-9', status, error: status === 'failed' ? { message: 'boom' } : undefined })
    await flush()
    expect(samples()).toHaveLength(0)
  })

  it('does nothing on Codex older than 0.164 or with an unknown version', async () => {
    for (const version of ['0.163.9', '0.100.0', null]) {
      const { complete, samples, flush } = setup({ version })
      complete()
      await flush()
      expect(samples()).toHaveLength(0)
    }
    const ok = setup({ version: '0.164.0' })
    ok.complete()
    await ok.flush()
    expect(ok.samples()).toHaveLength(1)
  })

  it('does nothing when the setting is off', async () => {
    const { complete, samples, flush } = setup({ suggest: false })
    complete()
    await flush()
    expect(samples()).toHaveLength(0)
  })

  it.each([[null], [''], ['   '], ['Delegated task finished: x'], ['delegated task done']])('drops %j', async (text) => {
    const { got, complete, flush } = setup({ sample: async () => ({ text }) })
    complete()
    await flush()
    expect(got).toEqual([])
  })

  it('swallows sample errors', async () => {
    const debug = vi.spyOn(console, 'debug').mockImplementation(() => {})
    const { got, complete, flush } = setup({ sample: async () => { throw new Error('turn is no longer latest') } })
    complete()
    await flush()
    expect(got).toEqual([])
    expect(debug).toHaveBeenCalled()
    debug.mockRestore()
  })

  it('drops a result that arrives after a new turn started', async () => {
    let release: (v: unknown) => void = () => {}
    const { adapter, session, got, complete, flush } = setup({ sample: () => new Promise((r) => { release = r }) })
    complete()
    adapter.handleRpcMessage(session, { jsonrpc: '2.0', method: 'turn/started', params: { turnId: 'turn-10' } })
    release({ text: 'stale' })
    await flush()
    expect(got).toEqual([])
  })
})

describe('Codex version helpers', () => {
  it('parses and compares versions', () => {
    expect(parseCodexVersion('codex_cli_rs/0.165.0 (Mac OS 15.1.0; arm64) iTerm')).toBe('0.165.0')
    expect(parseCodexVersion('nothing')).toBeNull()
    expect(isCodexVersionAtLeast('0.165.0', '0.165.0')).toBe(true)
    expect(isCodexVersionAtLeast('1.0.0', '0.165.0')).toBe(true)
    expect(isCodexVersionAtLeast('0.9.99', '0.164.0')).toBe(false)
  })
  it('cleans suggestions', () => {
    expect(cleanCodexSuggestion('  hi  ')).toBe('hi')
    expect(cleanCodexSuggestion(undefined)).toBeNull()
  })
})
