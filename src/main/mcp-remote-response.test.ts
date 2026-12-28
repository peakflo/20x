/* eslint-disable @typescript-eslint/no-explicit-any */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createServer, request, type Server } from 'node:http'
import { once } from 'node:events'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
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
  const sdkClients: Client[] = []
  afterEach(async () => {
    vi.restoreAllMocks()
    for (const client of sdkClients.splice(0)) await client.close()
    for (const client of clients.splice(0)) client.destroy()
    mcpSessionRegistry.revokeAll()
    await stopMcpAuthProxy()
    if (upstream) { upstream.closeAllConnections(); await new Promise<void>(resolve => upstream!.close(() => resolve())); upstream = undefined }
  })

  async function setup(sdk = false) {
    let mode = 'ok'
    let seen!: () => void
    let arrived = new Promise<void>(resolve => { seen = resolve })
    upstream = createServer(async (req, res) => {
      let body = ''
      for await (const chunk of req) body += chunk
      const message = body ? JSON.parse(body) : undefined
      if (req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.write(sdk ? ': connected\n\n' : 'data: {"jsonrpc":"2.0","method":"notifications/progress","params":{"progressToken":0,"progress":1}}\n\n')
        return
      }
      if (message?.id === undefined) { res.writeHead(202); res.end(); return }
      if (mode === 'ok' || message.method === 'initialize') {
        res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'upstream-session' })
        res.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: message.method === 'initialize' ? { protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'synthetic', version: '1' } } : { content: [{ type: 'text', text: 'still usable' }] } }))
        return
      }
      if (mode === 'headers-only') { res.writeHead(200, { 'content-type': 'application/json' }); res.flushHeaders() }
      if (mode === 'sse-partial-data' || mode === 'sse-partial-event') {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.write((mode === 'sse-partial-event' ? 'event: message\n' : '') + `data: {"jsonrpc":"2.0","id":${JSON.stringify(message.id)},`)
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
    const post = (name = 'slow', headers = {}, onData?: (chunk: string) => void) => new Promise<{ status: number; text: string }>((resolve, reject) => {
      const client = request(route, { method: 'POST', headers: { authorization: credential.authorization, 'content-type': 'application/json', ...headers } }, res => {
        let text = ''; res.on('data', chunk => { text += chunk; onData?.(String(chunk)) }); res.on('end', () => resolve({ status: res.statusCode!, text })); res.on('error', reject)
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

  it.each(['hang', 'headers-only'])('ends only a %s call with a valid MCP tool error and accepts the next call', async mode => {
    const target = await setup()
    const deadlines = captureDeadlines()
    target.setMode(mode)
    const reply = target.post()
    await target.arrived()
    expect(pendingMcpCalls.has(target.credential.sessionId)).toBe(true)
    deadlines.at(-1)!()
    const result = await reply
    expect(result.status).toBe(200)
    const value = JSON.parse(result.text)
    expect(value).toMatchObject({ id: 1, result: { isError: true } })
    expect(JSON.stringify(value)).toContain('30 minutes')
    expect(pendingMcpCalls.has(target.credential.sessionId)).toBe(false)
    expect(mcpSessionRegistry.resolve(target.credential.authorization, target.credential.sessionId)).not.toBeNull()
    target.setMode('ok')
    expect(JSON.parse((await target.post('next')).text).result.content[0].text).toBe('still usable')
  })

  it.each(['partial-json', 'sse'])('streams %s before completion, then closes a stopped partial reply', async mode => {
    const target = await setup()
    const deadlines = captureDeadlines()
    target.setMode(mode)
    let received!: () => void
    const firstByte = new Promise<void>(resolve => { received = resolve })
    const outcome = target.post('slow', {}, () => received()).then(value => ({ value, error: undefined }), error => ({ error, value: undefined }))
    await target.arrived()
    await firstByte
    expect(pendingMcpCalls.has(target.credential.sessionId)).toBe(true)
    deadlines.at(-1)!()
    const observed = await outcome
    if (mode === 'sse') expect(observed.value?.text).toContain('30 minutes')
    else expect(observed.error).toBeDefined()
    target.setMode('ok')
    expect(JSON.parse((await target.post('next')).text).result.content[0].text).toBe('still usable')
  })

  it.each(['partial-json', 'sse-partial-data', 'sse-partial-event'])('SDK client fails %s promptly and can call again', async mode => {
    const target = await setup(true)
    const client = new Client({ name: 'synthetic-client', version: '1' })
    sdkClients.push(client)
    let received = (): void => undefined
    const firstByte = new Promise<void>(resolve => { received = resolve })
    await client.connect(new StreamableHTTPClientTransport(new URL(target.route), {
      requestInit: { headers: { Authorization: target.credential.authorization } },
      fetch: async (input, init) => {
        const response = await fetch(input, init)
        const toolCall = typeof init?.body === 'string' && JSON.parse(init.body).method === 'tools/call'
        if (!toolCall || !response.body) return response
        return new Response(response.body.pipeThrough(new TransformStream({ transform(chunk, controller) { received(); controller.enqueue(chunk) } })), { status: response.status, headers: response.headers })
      }
    }))
    const deadlines = captureDeadlines()
    target.setMode(mode)
    const outcome = client.callTool({ name: 'slow', arguments: {} }).then(value => ({ value, error: undefined }), error => ({ value: undefined, error }))
    await target.arrived()
    await firstByte
    deadlines.at(-1)!()
    const observed = await outcome
    expect(observed.error || observed.value?.isError).toBeTruthy()
    if (mode.startsWith('sse-')) expect(observed.value).toMatchObject({ isError: true })
    target.setMode('ok')
    expect(await client.callTool({ name: 'next', arguments: {} })).toMatchObject({ content: [{ type: 'text', text: 'still usable' }] })
  })

  it('keeps concurrent POST deadlines independent on the same route/session', async () => {
    const target = await setup()
    const deadlines = captureDeadlines()
    target.setMode('hang')
    const hung = target.post('hung')
    await target.arrived()
    const hungDeadline = deadlines.at(-1)!
    target.setMode('partial-json')
    const active = target.post('active').then(value => ({ value, error: undefined }), error => ({ value: undefined, error }))
    await target.arrived()
    await vi.waitFor(() => expect(deadlines.length).toBeGreaterThan(3))
    hungDeadline()
    expect(JSON.parse((await hung).text).result.isError).toBe(true)
    expect(pendingMcpCalls.has(target.credential.sessionId)).toBe(true)
    deadlines.at(-1)!()
    expect((await active).error).toBeDefined()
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
    expect(pendingMcpCalls.has(target.credential.sessionId)).toBe(true)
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
