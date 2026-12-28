/* eslint-disable @typescript-eslint/no-explicit-any */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createServer, request, type Server } from 'node:http'
import { once } from 'node:events'
import { REMOTE_MCP_INACTIVITY_TIMEOUT_MS, noteRemoteMcpData, watchRemoteMcpCall } from './mcp-remote-response'
import { startMcpAuthProxy, stopMcpAuthProxy, registerMcpProxyTarget } from './mcp-auth-proxy'
import { mcpSessionRegistry } from './mcp-session-registry'
import { pendingMcpCalls } from './mcp-pending-calls'

it('uses one thirty-minute idle budget, renewed only within the same route/session', () => {
  vi.useFakeTimers()
  const expired = vi.fn()
  const watch = watchRemoteMcpCall('route/session', expired)
  try {
    expect(REMOTE_MCP_INACTIVITY_TIMEOUT_MS).toBe(30 * 60_000)
    vi.advanceTimersByTime(29 * 60_000)
    noteRemoteMcpData('route/session')
    vi.advanceTimersByTime(29 * 60_000)
    expect(expired).not.toHaveBeenCalled()
    noteRemoteMcpData('different-route/session')
    vi.advanceTimersByTime(60_000)
    expect(expired).toHaveBeenCalledOnce()
    watch.close()
    noteRemoteMcpData('route/session')
    vi.advanceTimersByTime(REMOTE_MCP_INACTIVITY_TIMEOUT_MS)
    expect(expired).toHaveBeenCalledOnce()
  } finally { watch.close(); vi.useRealTimers() }
})

it('does not renew a different POST call from response bytes on the same session', () => {
  vi.useFakeTimers()
  const a = vi.fn(), b = vi.fn()
  const first = watchRemoteMcpCall('shared', a), second = watchRemoteMcpCall('shared', b)
  try {
    vi.advanceTimersByTime(29 * 60_000)
    first.renew()
    vi.advanceTimersByTime(60_000)
    expect(a).not.toHaveBeenCalled()
    expect(b).toHaveBeenCalledOnce()
  } finally { first.close(); second.close(); vi.useRealTimers() }
})

describe('remote-only call deadline through the real HTTP gateway', () => {
  let upstream: Server | undefined
  const clients: ReturnType<typeof request>[] = []
  afterEach(async () => {
    vi.restoreAllMocks()
    for (const client of clients.splice(0)) client.destroy()
    mcpSessionRegistry.revokeAll()
    await stopMcpAuthProxy()
    if (upstream) { upstream.closeAllConnections(); await new Promise<void>(resolve => upstream!.close(() => resolve())); upstream = undefined }
  })

  async function setup() {
    let mode = 'ok'
    let seen!: () => void
    let arrived = new Promise<void>(resolve => { seen = resolve })
    upstream = createServer(async (req, res) => {
      for await (const _chunk of req) { /* read request */ }
      if (req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.write('data: {"jsonrpc":"2.0","method":"notifications/progress","params":{"progress":1}}\n\n')
        return
      }
      if (mode === 'ok') {
        res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'upstream-session' })
        res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: 'still usable' }] } }))
        return
      }
      if (mode === 'partial-json') { res.writeHead(200, { 'content-type': 'application/json' }); res.write('{"jsonrpc":"2.0","id":1,') }
      if (mode === 'sse') { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write(': remote connected\n\n') }
      seen()
    })
    upstream.listen(0, '127.0.0.1'); await once(upstream, 'listening')
    const address = upstream.address() as { port: number }
    const credential = mcpSessionRegistry.issue({ agentId: 'a', taskId: 't', scope: { taskId: 't', parentTaskId: null, artifactTaskId: null } })
    await startMcpAuthProxy()
    const route = registerMcpProxyTarget('remote-test', `http://127.0.0.1:${address.port}/mcp`, 'Synthetic remote', undefined, {}, credential.sessionId)!
    const post = (name = 'slow', headers = {}) => new Promise<{ status: number; text: string }>((resolve, reject) => {
      const client = request(route, { method: 'POST', headers: { authorization: credential.authorization, 'content-type': 'application/json', ...headers } }, res => {
        let text = ''; res.on('data', chunk => { text += chunk }); res.on('end', () => resolve({ status: res.statusCode!, text })); res.on('error', reject)
      })
      clients.push(client); client.on('error', reject)
      client.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name } }))
    })
    return { credential, route, post, setMode: (value: string) => { mode = value; arrived = new Promise<void>(resolve => { seen = resolve }) }, arrived: () => arrived }
  }

  function captureDeadlines() {
    const original = global.setTimeout
    const callbacks: Array<() => void> = []
    vi.spyOn(global, 'setTimeout').mockImplementation(((callback: (...args: any[]) => void, delay?: number, ...args: any[]) => {
      if (delay === REMOTE_MCP_INACTIVITY_TIMEOUT_MS) callbacks.push(() => callback(...args))
      return original(callback, delay, ...args)
    }) as typeof setTimeout)
    return callbacks
  }

  it.each(['hang', 'partial-json', 'sse'])('ends only a %s call with a valid MCP tool error and accepts the next call', async mode => {
    const target = await setup()
    const deadlines = captureDeadlines()
    target.setMode(mode)
    const reply = target.post()
    await target.arrived()
    if (mode !== 'hang') await vi.waitFor(() => expect(deadlines.length).toBeGreaterThan(2))
    expect(pendingMcpCalls.hasRemote(target.credential.sessionId)).toBe(true)
    deadlines.at(-1)!()
    const result = await reply
    expect(result.status).toBe(200)
    const value = mode === 'sse' ? JSON.parse(result.text.split('data: ').at(-1)!) : JSON.parse(result.text)
    expect(value).toMatchObject({ id: 1, result: { isError: true } })
    expect(JSON.stringify(value)).toContain('30 minutes')
    expect(pendingMcpCalls.hasRemote(target.credential.sessionId)).toBe(false)
    expect(mcpSessionRegistry.resolve(target.credential.authorization, target.credential.sessionId)).not.toBeNull()
    target.setMode('ok')
    expect(JSON.parse((await target.post('next')).text).result.content[0].text).toBe('still usable')
  })

  it('keeps concurrent POST deadlines independent on the same route/session', async () => {
    const target = await setup()
    const deadlines = captureDeadlines()
    target.setMode('hang')
    const hung = target.post('hung')
    await target.arrived()
    const hungDeadline = deadlines.at(-1)!
    target.setMode('partial-json')
    const active = target.post('active')
    await target.arrived()
    await vi.waitFor(() => expect(deadlines.length).toBeGreaterThan(3))
    hungDeadline()
    expect(JSON.parse((await hung).text).result.isError).toBe(true)
    expect(pendingMcpCalls.hasRemote(target.credential.sessionId)).toBe(true)
    deadlines.at(-1)!()
    expect(JSON.parse((await active).text).result.isError).toBe(true)
  })

  it('renews a pending POST from GET progress on the same upstream session', async () => {
    const target = await setup()
    await target.post('initialize-session')
    const deadlines = captureDeadlines()
    target.setMode('hang')
    const reply = target.post('slow', { 'mcp-session-id': 'upstream-session' })
    await target.arrived()
    const first = deadlines.at(-1)!
    await new Promise<void>((resolve, reject) => {
      const client = request(target.route, { headers: { authorization: target.credential.authorization, 'mcp-session-id': 'upstream-session' } }, res => { res.once('data', () => resolve()); res.on('error', reject) })
      clients.push(client); client.on('error', reject); client.end()
    })
    expect(deadlines.length).toBeGreaterThan(2)
    first()
    expect(pendingMcpCalls.hasRemote(target.credential.sessionId)).toBe(true)
    deadlines.at(-1)!()
    expect(JSON.parse((await reply).text).result.isError).toBe(true)
    target.setMode('ok')
    expect(JSON.parse((await target.post('next', { 'mcp-session-id': 'upstream-session' })).text).result.content[0].text).toBe('still usable')
  })

  it.each(['wait_for_subtasks', 'wait_for_sibling_subtasks'])('does not put a gateway deadline on %s', async name => {
    const target = await setup()
    const deadlines = captureDeadlines()
    expect((await target.post(name)).status).toBe(200)
    expect(deadlines).toHaveLength(0)
  })
})
