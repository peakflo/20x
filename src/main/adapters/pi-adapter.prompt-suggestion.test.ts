/* eslint-disable @typescript-eslint/no-explicit-any */
import { EventEmitter } from 'events'
import { StringDecoder } from 'string_decoder'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { spawnMock, execFileMock } = vi.hoisted(() => ({ spawnMock: vi.fn(), execFileMock: vi.fn() }))
vi.mock('child_process', () => ({ spawn: spawnMock, execFile: execFileMock }))
vi.mock('../enterprise-ai-gateway', () => ({
  ENTERPRISE_AI_GATEWAY_PROVIDER_ID: 'peakflo',
  ENTERPRISE_AI_GATEWAY_PROVIDER_NAME: 'Peakflo',
  buildPiAiGatewayProviderConfig: vi.fn(() => ({})),
  readEnterpriseAiGatewayConfig: vi.fn(() => null),
}))

import { PiAdapter } from './pi-adapter'
import {
  PI_NEXT_PROMPT_EXTENSION_SOURCE,
  PI_NEXT_PROMPT_KEY,
  piSupportsSuggestions,
  loadNextPromptExtension,
} from './pi-next-prompt-extension'
import { isWindows } from '../../../test/helpers/can-symlink'

function fakeProcess() {
  const process = new EventEmitter() as EventEmitter & Record<string, any>
  process.pid = 1
  process.exitCode = null
  process.stdin = { writable: true, write: vi.fn((_v: string, cb?: (e?: Error | null) => void) => { cb?.(null); return true }) }
  process.stdout = new EventEmitter()
  process.stderr = new EventEmitter()
  process.kill = vi.fn(() => true)
  return process
}

function fakeSession(over: Record<string, unknown> = {}, configOver: Record<string, unknown> = {}): any {
  return {
    id: 'session-1', process: fakeProcess(),
    config: { agentId: 'a', taskId: 't', workspaceDir: '/w', permissionMode: 'ask', suggestNextPrompt: true, ...configOver },
    status: 'idle', lastError: null, pending: new Map(), parts: [], allMessages: [], stdoutBuffer: '',
    stdoutDecoder: new StringDecoder('utf8'), textByBlock: new Map(), reasoningByBlock: new Map(), toolParts: new Map(),
    pendingUiRequests: new Map(), turn: 1, assistantMessageOrdinal: 0, pendingTurnError: null,
    pendingTurnErrorMonotonicTime: null, sawAgentActivity: true, promptMayBeCommandOnly: false, closing: false,
    ...over,
  }
}

const widget = (lines: unknown, key = PI_NEXT_PROMPT_KEY) => ({
  type: 'extension_ui_request', id: 'u1', method: 'setWidget', widgetKey: key, widgetLines: lines,
})

describe('PiAdapter next-prompt suggestions', () => {
  const settled = (aborted = false) => ({ type: 'agent_settled', aborted })
  const adapterWithSink = () => {
    const adapter = new PiAdapter({ getSetting: vi.fn() } as any)
    const got: any[] = []
    adapter.onPromptSuggestion = (s) => got.push(s)
    return { adapter: adapter as any, got }
  }

  it('maps a widget that arrives after agent_settled, keeping it out of the transcript', () => {
    const { adapter, got } = adapterWithSink()
    const session = fakeSession({ status: 'busy' })
    adapter.handleEvent(session, settled())
    adapter.handleEvent(session, widget(['  run the tests  ']))
    expect(got).toEqual([{ sessionId: 'session-1', text: 'run the tests' }])
    expect(session.parts).toEqual([])
    expect(session.pendingUiRequests.size).toBe(0)
  })

  it("handles Pi's real ordering: setWidget before agent_settled", () => {
    const { adapter, got } = adapterWithSink()
    const session = fakeSession({ status: 'busy' })
    adapter.handleEvent(session, { type: 'agent_start' })
    adapter.handleEvent(session, widget(['commit it']))
    expect(got).toEqual([])
    adapter.handleEvent(session, settled())
    expect(got).toEqual([{ sessionId: 'session-1', text: 'commit it' }])
  })

  it('produces nothing for aborted runs or when a new run starts before settling', () => {
    const { adapter, got } = adapterWithSink()
    const session = fakeSession({ status: 'busy' })
    adapter.handleEvent(session, { type: 'agent_start' })
    adapter.handleEvent(session, widget(['x']))
    adapter.handleEvent(session, settled(true))
    expect(got).toEqual([])

    adapter.handleEvent(session, { type: 'agent_start' })
    adapter.handleEvent(session, widget(['old']))
    adapter.handleEvent(session, { type: 'agent_start' })
    adapter.handleEvent(session, settled())
    expect(got).toEqual([])
    // A late widget from the aborted/old run's turn is not shown for the new settled turn
    adapter.handleEvent(session, { type: 'agent_start' })
    adapter.handleEvent(session, settled(true))
    adapter.handleEvent(session, widget(['late']))
    expect(got).toEqual([])
  })

  it('maps setStatus too, and ignores other keys', () => {
    const { adapter, got } = adapterWithSink()
    const session = fakeSession({ status: 'busy' })
    adapter.handleEvent(session, settled())
    adapter.handleEvent(session, { type: 'extension_ui_request', id: 'u', method: 'setStatus', statusKey: PI_NEXT_PROMPT_KEY, statusText: 'next' })
    adapter.handleEvent(session, widget(['other'], 'someone-else'))
    expect(got).toEqual([{ sessionId: 'session-1', text: 'next' }])
  })

  it('drops empty text and a disabled setting', () => {
    const { adapter, got } = adapterWithSink()
    const a = fakeSession({ status: 'busy' }); adapter.handleEvent(a, settled()); adapter.handleEvent(a, widget([])); adapter.handleEvent(a, widget(['   ']))
    const b = fakeSession({ status: 'busy' }, { suggestNextPrompt: false }); adapter.handleEvent(b, settled()); adapter.handleEvent(b, widget(['off']))
    expect(got).toEqual([])
  })

  it('does not cache a failed version check forever', async () => {
    const adapter = new PiAdapter({ getSetting: vi.fn() } as any) as any
    vi.spyOn(adapter, 'piInvocation').mockReturnValue({ command: 'x', args: [], env: {}, shell: false })
    const calls: string[] = []
    execFileMock.mockImplementation((_c: unknown, _a: unknown, _o: unknown, cb: any) => {
      calls.push('x')
      if (calls.length === 1) cb(new Error('boom'))
      else cb(null, { stdout: '1.9.0', stderr: '' })
    })
    expect(await adapter.supportsSuggestions('/pi')).toBe(false)
    expect(await adapter.supportsSuggestions('/pi')).toBe(true)
  })

  describe.skipIf(isWindows)('extension loading', () => {
    beforeEach(() => { vi.clearAllMocks() })

    async function spawnArgs(suggestNextPrompt: boolean, supported = true) {
      spawnMock.mockReturnValue(fakeProcess())
      const adapter = new PiAdapter({ getSetting: vi.fn(() => null) } as any)
      vi.spyOn(adapter as any, 'findPiExecutable').mockResolvedValue('/usr/local/bin/pi')
      vi.spyOn(adapter as any, 'installPeakfloGateway').mockReturnValue(null)
      vi.spyOn(adapter as any, 'buildMcpConfig').mockReturnValue(undefined)
      vi.spyOn(adapter as any, 'installPermissionExtension').mockReturnValue('/tmp/permissions.ts')
      vi.spyOn(adapter as any, 'installNextPromptExtension').mockReturnValue('/tmp/next-prompt.ts')
      vi.spyOn(adapter as any, 'supportsSuggestions').mockResolvedValue(supported)
      vi.spyOn(adapter as any, 'attachProcess').mockImplementation(() => undefined)
      vi.spyOn(adapter as any, 'command').mockResolvedValue({ type: 'response', command: 'get_state', success: true, data: { sessionFile: '/s.jsonl' } })
      await adapter.createSession({ agentId: 'a', taskId: 't', workspaceDir: '/w', permissionMode: 'ask', suggestNextPrompt } as any)
      return spawnMock.mock.calls[0][1] as string[]
    }

    it('loads the extension only when the setting is on and Pi is new enough', async () => {
      expect(await spawnArgs(true)).toContain('/tmp/next-prompt.ts')
      vi.clearAllMocks()
      expect(await spawnArgs(false)).not.toContain('/tmp/next-prompt.ts')
      vi.clearAllMocks()
      expect(await spawnArgs(true, false)).not.toContain('/tmp/next-prompt.ts')
    })
  })
})

describe('Pi next-prompt extension', () => {
  const assistantReply = (text: string, stopReason = 'stop') => ({ role: 'assistant', content: [{ type: 'text', text }], stopReason })

  function harness(opts: { reply?: unknown; messages?: any[]; complete?: (m: any, c: any, o: any) => Promise<any> } = {}) {
    const handlers: Record<string, (e: any, c: any) => unknown> = {}
    const pi = {
      on: (name: string, fn: (e: any, c: any) => unknown) => { handlers[name] = fn },
      getActiveTools: () => ['read', 'edit'],
      getAllTools: () => [
        { name: 'read', description: 'Read', parameters: { type: 'object' } },
        { name: 'edit', description: 'Edit', parameters: { type: 'object' } },
        { name: 'inactive', description: 'No', parameters: {} },
      ],
    }
    loadNextPromptExtension()(pi as any)
    const setWidget = vi.fn()
    const setEditorText = vi.fn()
    const complete = vi.fn(opts.complete ?? (async () => opts.reply ?? assistantReply('commit the changes')))
    const messages = opts.messages ?? [
      { role: 'user', content: 'fix the bug', timestamp: 1 },
      { role: 'assistant', content: [{ type: 'text', text: 'Fixed.' }, { type: 'toolCall', id: 'c1', name: 'edit', arguments: {} }], stopReason: 'toolUse', timestamp: 2 },
      { role: 'toolResult', toolCallId: 'c1', content: [{ type: 'text', text: 'ok' }], timestamp: 3 },
      { role: 'assistant', content: [{ type: 'text', text: 'Done.' }], stopReason: 'stop', timestamp: 4 },
      { role: 'bashExecution', command: 'ls' },
    ]
    const ctx = {
      model: { api: 'x', provider: 'p', id: 'm' },
      modelRegistry: { complete },
      sessionManager: { buildSessionProjection: () => ({ messages }), getSessionId: () => 'sess-9' },
      getSystemPrompt: () => 'SYSTEM PROMPT',
      thinkingLevel: 'medium',
      ui: { setWidget, setEditorText, setStatus: vi.fn() },
    }
    return { handlers, ctx, messages, setWidget, setEditorText, complete }
  }

  const settle = async (h: ReturnType<typeof harness>, event: unknown = { aborted: false }) => {
    const out = h.handlers.agent_settled(event, h.ctx)
    expect(out).toBeUndefined() // returns at once: Pi waits for settled handlers
    await new Promise((r) => setTimeout(r, 20))
  }

  it('returns immediately and does not block the end of the turn', () => {
    const h = harness({ complete: () => new Promise(() => {}) })
    expect(h.handlers.agent_settled({ aborted: false }, h.ctx)).toBeUndefined()
  })

  it('aborts the model call after a timeout and when a new run starts', async () => {
    vi.useFakeTimers()
    try {
      let signal: AbortSignal | undefined
      const h = harness({ complete: async (_m, _c, o) => { signal = o.signal; return new Promise(() => {}) } })
      h.handlers.agent_settled({ aborted: false }, h.ctx)
      await vi.advanceTimersByTimeAsync(5)
      expect(signal?.aborted).toBe(false)
      await vi.advanceTimersByTimeAsync(15_000)
      expect(signal?.aborted).toBe(true)

      const h2 = harness({ complete: async (_m, _c, o) => { signal = o.signal; return new Promise(() => {}) } })
      h2.handlers.agent_settled({ aborted: false }, h2.ctx)
      await vi.advanceTimersByTimeAsync(5)
      h2.handlers.agent_start({}, h2.ctx)
      expect(signal?.aborted).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('reuses the session prompt prefix: same system prompt, tools, session id and untouched history', async () => {
    const h = harness()
    await settle(h)
    const [model, context, options] = h.complete.mock.calls[0]
    expect(model).toBe(h.ctx.model)
    expect(context.systemPrompt).toBe('SYSTEM PROMPT')
    expect(context.tools.map((t: any) => t.name)).toEqual(['read', 'edit'])
    // History is passed through by reference-equal objects, in order, with only the question appended.
    const history = h.messages.filter((m: any) => ['user', 'assistant', 'toolResult'].includes(m.role))
    expect(context.messages.slice(0, -1)).toEqual(history)
    context.messages.slice(0, -1).forEach((m: any, i: number) => expect(m).toBe(history[i]))
    expect(context.messages.at(-1).role).toBe('user')
    expect(options.sessionId).toBe('sess-9')
    expect(options.reasoning).toBe('medium')
  })

  it('does nothing for a session with no assistant reply yet', async () => {
    const h = harness({ messages: [{ role: 'user', content: 'hi' }] })
    await settle(h)
    expect(h.complete).not.toHaveBeenCalled()
  })

  it('stops when the live flag file is gone', async () => {
    const { mkdtempSync, writeFileSync, rmSync } = await import('fs')
    const { tmpdir } = await import('os')
    const { join } = await import('path')
    const dir = mkdtempSync(join(tmpdir(), 'flag-'))
    const flag = join(dir, 'on.flag')
    process.env.TWENTYX_NEXT_PROMPT_FLAG = flag
    try {
      const off = harness()
      await settle(off)
      expect(off.complete).not.toHaveBeenCalled()
      writeFileSync(flag, '1')
      const on = harness()
      await settle(on)
      expect(on.complete).toHaveBeenCalledOnce()
      rmSync(flag)
      const off2 = harness()
      await settle(off2)
      expect(off2.complete).not.toHaveBeenCalled()
    } finally {
      delete process.env.TWENTYX_NEXT_PROMPT_FLAG
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('reports the prediction as a widget, never touching the editor', async () => {
    const h = harness()
    await settle(h)
    expect(h.setWidget).toHaveBeenCalledWith('20x-next-prompt', ['commit the changes'])
    expect(h.setEditorText).not.toHaveBeenCalled()
    const [, context] = h.complete.mock.calls[0]
    expect(context.messages.at(-1).content[0].text).toContain('Predict the next message')
  })

  it('does nothing for aborted runs', async () => {
    const h = harness()
    await settle(h, { aborted: true })
    expect(h.complete).not.toHaveBeenCalled()
    expect(h.setWidget).not.toHaveBeenCalled()
  })

  it('stays silent on failures, errors and empty replies', async () => {
    const boom = harness({ complete: async () => { throw new Error('no auth') } })
    await settle(boom)
    expect(boom.setWidget).not.toHaveBeenCalled()

    const errored = harness({ reply: assistantReply('x', 'error') })
    await settle(errored)
    const empty = harness({ reply: assistantReply('  ') })
    await settle(empty)
    expect(errored.setWidget).not.toHaveBeenCalled()
    expect(empty.setWidget).not.toHaveBeenCalled()

    const broken = harness()
    expect(broken.handlers.agent_settled({ aborted: false }, { ...broken.ctx, sessionManager: undefined })).toBeUndefined()
  })

  it('drops a prediction when a new run started meanwhile', async () => {
    let release: (v: unknown) => void = () => {}
    const h = harness({ complete: () => new Promise((r) => { release = r }) })
    h.handlers.agent_settled({ aborted: false }, h.ctx)
    await new Promise((r) => setTimeout(r, 10))
    h.handlers.agent_start({}, h.ctx)
    release(assistantReply('stale'))
    await new Promise((r) => setTimeout(r, 10))
    expect(h.setWidget).not.toHaveBeenCalled()
  })

  it('is plain JavaScript with no bundler helpers', () => {
    expect(PI_NEXT_PROMPT_EXTENSION_SOURCE).not.toContain('__name')
    expect(Object.keys(harness().handlers).sort()).toEqual(['agent_settled', 'agent_start'])
  })

  it('checks the minimum Pi version', () => {
    expect(piSupportsSuggestions('1.1.0')).toBe(true)
    expect(piSupportsSuggestions('pi 1.9.0\n')).toBe(true)
    expect(piSupportsSuggestions('1.0.9')).toBe(false)
    expect(piSupportsSuggestions('0.99.0')).toBe(false)
    expect(piSupportsSuggestions('')).toBe(false)
  })
})
