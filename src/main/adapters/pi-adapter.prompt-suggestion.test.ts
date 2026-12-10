/* eslint-disable @typescript-eslint/no-explicit-any */
import { EventEmitter } from 'events'
import { StringDecoder } from 'string_decoder'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { spawnMock } = vi.hoisted(() => ({ spawnMock: vi.fn() }))
vi.mock('child_process', () => ({ spawn: spawnMock, execFile: vi.fn() }))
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
  it('maps the extension widget request to a suggestion and keeps it out of the transcript', () => {
    const adapter = new PiAdapter({ getSetting: vi.fn() } as any)
    const got: any[] = []
    adapter.onPromptSuggestion = (s) => got.push(s)
    const session = fakeSession()
    ;(adapter as any).handleEvent(session, widget(['  run the tests  ']))
    expect(got).toEqual([{ sessionId: 'session-1', text: 'run the tests' }])
    expect(session.parts).toEqual([])
    expect(session.pendingUiRequests.size).toBe(0)
  })

  it('maps setStatus too, and ignores other keys', () => {
    const adapter = new PiAdapter({ getSetting: vi.fn() } as any)
    const got: any[] = []
    adapter.onPromptSuggestion = (s) => got.push(s)
    const session = fakeSession()
    ;(adapter as any).handleEvent(session, { type: 'extension_ui_request', id: 'u', method: 'setStatus', statusKey: PI_NEXT_PROMPT_KEY, statusText: 'next' })
    ;(adapter as any).handleEvent(session, widget(['other'], 'someone-else'))
    expect(got).toEqual([{ sessionId: 'session-1', text: 'next' }])
  })

  it('drops empty text, a busy session, and a disabled setting', () => {
    const adapter = new PiAdapter({ getSetting: vi.fn() } as any)
    const got: any[] = []
    adapter.onPromptSuggestion = (s) => got.push(s)
    ;(adapter as any).handleEvent(fakeSession(), widget([]))
    ;(adapter as any).handleEvent(fakeSession(), widget(['   ']))
    ;(adapter as any).handleEvent(fakeSession({ status: 'busy' }), widget(['late']))
    ;(adapter as any).handleEvent(fakeSession({}, { suggestNextPrompt: false }), widget(['off']))
    expect(got).toEqual([])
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

  function harness(opts: { reply?: unknown; entries?: any[]; complete?: (m: any, c: any, o: any) => Promise<any> } = {}) {
    const handlers: Record<string, (e: any, c: any) => unknown> = {}
    const pi = { on: (name: string, fn: (e: any, c: any) => unknown) => { handlers[name] = fn } }
    loadNextPromptExtension()(pi as any)
    const setWidget = vi.fn()
    const setEditorText = vi.fn()
    const complete = vi.fn(opts.complete ?? (async () => opts.reply ?? assistantReply('commit the changes')))
    const entries = opts.entries ?? [
      { type: 'message', message: { role: 'user', content: 'fix the bug' } },
      { type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: 'Fixed.' }, { type: 'toolCall', name: 'edit' }] } },
    ]
    const ctx = {
      model: { api: 'x', provider: 'p', id: 'm' },
      modelRegistry: { complete },
      sessionManager: { getBranch: () => entries },
      ui: { setWidget, setEditorText, setStatus: vi.fn() },
    }
    return { handlers, ctx, setWidget, setEditorText, complete }
  }

  it('reports the prediction as a widget, never touching the editor', async () => {
    const h = harness()
    await h.handlers.agent_settled({ aborted: false }, h.ctx)
    expect(h.setWidget).toHaveBeenCalledWith('20x-next-prompt', ['commit the changes'])
    expect(h.setEditorText).not.toHaveBeenCalled()
    const [, context, options] = h.complete.mock.calls[0]
    expect(options.reasoning).toBe('low')
    expect(context.messages.at(-1).content[0].text).toContain('Predict the next message')
    expect(context.messages[0].role).toBe('user')
  })

  it('does nothing for aborted runs', async () => {
    const h = harness()
    await h.handlers.agent_settled({ aborted: true }, h.ctx)
    expect(h.complete).not.toHaveBeenCalled()
    expect(h.setWidget).not.toHaveBeenCalled()
  })

  it('keeps only the last few turns', async () => {
    const entries = Array.from({ length: 30 }, (_, i) => ({
      type: 'message', message: { role: i % 2 === 0 ? 'user' : 'assistant', content: `m${i}` },
    }))
    const h = harness({ entries })
    await h.handlers.agent_settled({ aborted: false }, h.ctx)
    const messages = h.complete.mock.calls[0][1].messages
    expect(messages.length).toBeLessThanOrEqual(7)
  })

  it('stays silent on failures, errors and empty replies', async () => {
    const boom = harness({ complete: async () => { throw new Error('no auth') } })
    await expect(boom.handlers.agent_settled({ aborted: false }, boom.ctx)).resolves.toBeUndefined()
    expect(boom.setWidget).not.toHaveBeenCalled()

    const errored = harness({ reply: assistantReply('x', 'error') })
    await errored.handlers.agent_settled({ aborted: false }, errored.ctx)
    const empty = harness({ reply: assistantReply('  ') })
    await empty.handlers.agent_settled({ aborted: false }, empty.ctx)
    expect(errored.setWidget).not.toHaveBeenCalled()
    expect(empty.setWidget).not.toHaveBeenCalled()

    const broken = harness()
    await expect(broken.handlers.agent_settled({ aborted: false }, { ...broken.ctx, sessionManager: undefined })).resolves.toBeUndefined()
  })

  it('drops a prediction when a new run started meanwhile', async () => {
    let release: (v: unknown) => void = () => {}
    const h = harness({ complete: () => new Promise((r) => { release = r }) })
    const pending = h.handlers.agent_settled({ aborted: false }, h.ctx) as Promise<void>
    h.handlers.agent_start({}, h.ctx)
    release(assistantReply('stale'))
    await pending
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
