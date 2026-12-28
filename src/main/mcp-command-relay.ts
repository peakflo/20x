import { randomUUID } from 'node:crypto'
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/server'
import type { McpCommandSpec } from './mcp-command-protocol'
import type { McpCommandSupervisor } from './mcp-command-supervisor'

type RpcMessage = Parameters<WebStandardStreamableHTTPServerTransport['send']>[0]
type RpcId = string | number

/** A transparent MCP transport. It does not interpret or combine tool catalogs. */
export class McpCommandRelay {
  private transport?: WebStandardStreamableHTTPServerTransport
  private key?: string
  private pending = new Set<RpcId>()
  private clientPending = new Set<RpcId>()
  private progress = new Map<string | number, RpcId>()
  private idleTimer?: ReturnType<typeof setTimeout>
  private ended = false
  private eventSignal?: AbortSignal
  private queued: RpcMessage[] = []
  private queuedBytes = 0
  private resetting?: Promise<void>

  constructor(
    private readonly supervisor: McpCommandSupervisor,
    private readonly spec: McpCommandSpec,
    private readonly idleMs = 5 * 60 * 1000
  ) {}

  private armIdle(): void {
    clearTimeout(this.idleTimer)
    if (!this.pending.size && !this.clientPending.size && this.transport) {
      this.idleTimer = setTimeout(() => { void this.reset() }, this.idleMs)
      this.idleTimer.unref()
    }
  }

  private reset(failed = false): Promise<void> {
    if (this.resetting) return this.resetting
    this.resetting = this.performReset(failed).finally(() => { this.resetting = undefined })
    return this.resetting
  }

  private async performReset(failed: boolean): Promise<void> {
    clearTimeout(this.idleTimer)
    const transport = this.transport
    const key = this.key
    this.transport = undefined
    this.key = undefined
    const pending = [...this.pending]
    this.pending.clear()
    this.clientPending.clear()
    this.progress.clear()
    this.queued = []
    this.queuedBytes = 0
    this.eventSignal = undefined
    if (failed && transport) {
      await Promise.all(pending.map(id => transport.send({ jsonrpc: '2.0', id,
        error: { code: -32000, message: 'MCP command stopped. Start a new MCP connection before trying again.' }
      }).catch(() => undefined)))
    }
    const stopped = key ? this.supervisor.stop(key) : undefined
    await transport?.close()
    await stopped
  }

  close(): Promise<void> { this.ended = true; return this.reset() }

  private open(): WebStandardStreamableHTTPServerTransport {
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: randomUUID,
      // SSE is needed for progress, notifications and server-to-client requests.
      enableJsonResponse: false,
      maxRequestBodySize: 25 * 1024 * 1024
    })
    const key = randomUUID()
    this.transport = transport
    this.key = key
    transport.onmessage = (message) => {
      if ('id' in message && !('method' in message)) this.clientPending.delete(message.id!)
      if ('id' in message && 'method' in message) {
        this.pending.add(message.id)
        const token = (message.params?._meta as { progressToken?: string | number } | undefined)?.progressToken
        if (token !== undefined) this.progress.set(token, message.id)
      }
      if ('method' in message && message.method === 'notifications/cancelled') {
        const id = message.params?.requestId
        if (typeof id === 'string' || typeof id === 'number') this.pending.delete(id)
      }
      clearTimeout(this.idleTimer)
      void this.supervisor.start(key, this.spec, {
        message: (raw) => {
          if (this.transport !== transport) return
          const outgoing = raw as RpcMessage
          let relatedRequestId: RpcId | undefined
          if ('method' in outgoing) {
            if ('id' in outgoing) this.clientPending.add(outgoing.id)
            const token = outgoing.method === 'notifications/progress' ? outgoing.params?.progressToken : undefined
            if (typeof token === 'string' || typeof token === 'number') relatedRequestId = this.progress.get(token)
            // Requests during initialize must reach its POST stream; no GET
            // stream exists yet. The request and response IDs remain unchanged.
            if ('id' in outgoing) relatedRequestId ??= this.pending.values().next().value
          } else if ('id' in outgoing) {
            if (typeof outgoing.id === 'string' || typeof outgoing.id === 'number') this.pending.delete(outgoing.id)
            for (const [token, id] of this.progress) if (id === outgoing.id) this.progress.delete(token)
          }
          if ('method' in outgoing && relatedRequestId === undefined && !this.eventSignal) {
            this.queued.push(outgoing)
            this.queuedBytes += Buffer.byteLength(JSON.stringify(outgoing))
            if (this.queuedBytes > 10 * 1024 * 1024) void this.reset(true)
          } else {
            void transport.send(outgoing, { relatedRequestId }).catch(() => undefined)
          }
          this.armIdle()
        },
        closed: () => { if (this.transport === transport) void this.reset(true) }
      }).then(() => {
        if (this.transport === transport) { this.supervisor.send(key, message); this.armIdle() }
      }).catch(() => { if (this.transport === transport) void this.reset(true) })
    }
    return transport
  }

  async handle(request: Request, body?: Buffer): Promise<Response> {
    if (this.ended) return Response.json({ error: 'mcp_session_ended' }, { status: 401 })
    await this.resetting
    const sessionId = request.headers.get('mcp-session-id')
    let message: { id?: RpcId; method?: string } | undefined
    if (body?.length) {
      try { message = JSON.parse(body.toString()) } catch { return Response.json({ error: 'invalid_json' }, { status: 400 }) }
    }
    if (sessionId && sessionId !== this.transport?.sessionId) {
      return Response.json({ error: 'mcp_session_expired' }, { status: 404 })
    }
    if (!sessionId && message?.method === 'initialize' && this.transport && !this.pending.size) await this.reset()
    if (!this.transport && message?.method !== 'initialize') {
      return Response.json({ error: 'mcp_initialize_required' }, { status: 404 })
    }
    const transport = this.transport ?? this.open()
    const key = this.key!
    const cancel = (): void => {
      if (this.transport !== transport || message?.id === undefined || !this.pending.delete(message.id)) return
      try { this.supervisor.send(key, { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: message.id } }) } catch { /* child stopped */ }
      this.armIdle()
    }
    request.signal.addEventListener('abort', cancel, { once: true })
    // Keep this listener until the response's stream ends; the gateway aborts
    // the signal on disconnect. Pending IDs are removed before normal replies.
    const response = await transport.handleRequest(request)
    if (request.method === 'GET' && response.ok) {
      this.eventSignal = request.signal
      request.signal.addEventListener('abort', () => {
        if (this.eventSignal === request.signal) this.eventSignal = undefined
      }, { once: true })
      const queued = this.queued
      this.queued = []
      this.queuedBytes = 0
      for (const message of queued) await transport.send(message)
    }
    return response
  }
}
