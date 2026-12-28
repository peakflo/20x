import { fetchMcp } from '../mcp-http-fetch'
/** Raw stdio ↔ HTTP transport bridge for ACP agents without HTTP MCP support. */
import { readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio'

type Message = Parameters<StdioServerTransport['send']>[0]
const document = JSON.parse(readFileSync(process.argv[2], 'utf8')) as { url: string; headers?: Record<string, string> }
const stdio = new StdioServerTransport()
class SessionExpired extends Error {}
let stopped = false
let initialize: Message | undefined
let initializeId: string | number | undefined
let recoveryId: string | undefined
let recoveryResolve: (() => void) | undefined
let recoveryReject: (() => void) | undefined
let recovering: Promise<void> | undefined

function makeHttp(): StreamableHTTPClientTransport {
  const transport = new StreamableHTTPClientTransport(new URL(document.url), {
    requestInit: { headers: document.headers },
    fetch: async (input, init) => {
      const response = await fetchMcp(input, { ...init, redirect: 'error' })
      if (response.status === 404 && transport.sessionId) { await response.body?.cancel(); throw new SessionExpired() }
      return response
    }
  })
  transport.onmessage = message => {
    if ('id' in message && 'result' in message && (message.id === initializeId || message.id === recoveryId)) {
      const version = (message.result as { protocolVersion?: string }).protocolVersion
      if (version) transport.setProtocolVersion(version)
    }
    if ('id' in message && message.id === recoveryId) {
      if ('result' in message) recoveryResolve?.()
      else if ('error' in message) recoveryReject?.()
      return
    }
    void stdio.send(message).catch(() => { void close() })
  }
  // send() reports errors to its caller. Never log an error's signed URL or headers.
  transport.onerror = () => undefined
  return transport
}
let http = makeHttp()

async function close(): Promise<void> {
  if (stopped) return
  stopped = true
  try { await http.terminateSession() } catch { /* host may have revoked it already */ }
  await http.close()
  await stdio.close()
}

async function recover(failed: StreamableHTTPClientTransport): Promise<void> {
  if (recovering) return recovering
  if (http !== failed) return
  if (!initialize) throw new Error('MCP initialize is required')
  recovering = (async () => {
    await http.close()
    http = makeHttp()
    await http.start()
    recoveryId = `20x-reconnect-${randomUUID()}`
    const ready = new Promise<void>((resolve, reject) => {
      recoveryResolve = resolve
      recoveryReject = () => reject(new Error('MCP reconnect failed'))
    })
    const timer = setTimeout(() => recoveryReject?.(), 30_000)
    try {
      await http.send({ ...initialize!, id: recoveryId } as Message)
      await ready
      await http.send({ jsonrpc: '2.0', method: 'notifications/initialized' })
    } finally {
      clearTimeout(timer)
      recoveryId = undefined
      recoveryResolve = undefined
      recoveryReject = undefined
    }
  })().finally(() => { recovering = undefined })
  return recovering
}

stdio.onmessage = message => {
  if ('method' in message && message.method === 'initialize' && 'id' in message) {
    initialize = message
    initializeId = message.id
  }
  void (async () => {
    await recovering
    const transport = http
    try { await transport.send(message) } catch (error) {
      // A 404 proves the call did not run. Never replay a network failure or a lost reply.
      if (!(error instanceof SessionExpired)) throw error
      await recover(transport)
      await http.send(message)
    }
  })().catch(() => {
    if ('method' in message && 'id' in message) void stdio.send({ jsonrpc: '2.0', id: message.id,
      error: { code: -32000, message: '20x MCP connection failed. Check Settings → Tools, then try again.' }
    }).catch(() => { void close() })
  })
}
stdio.onerror = () => { void close() }
stdio.onclose = () => { void close() }
process.on('SIGTERM', () => { void close().finally(() => process.exit(0)) })
process.on('SIGINT', () => { void close().finally(() => process.exit(0)) })

async function main(): Promise<void> { await http.start(); await stdio.start() }
void main().catch(() => { console.error('20x MCP bridge could not start'); process.exit(1) })
