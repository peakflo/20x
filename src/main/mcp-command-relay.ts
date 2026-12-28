import { randomUUID } from 'node:crypto'
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/server'
import type { McpCommandSpec } from './mcp-command-protocol'
import type { McpCommandSupervisor } from './mcp-command-supervisor'

type RpcMessage = Parameters<WebStandardStreamableHTTPServerTransport['send']>[0]
type RpcId = string | number

/** A transparent MCP transport. It does not interpret or combine tool catalogs. */
class McpCommandConnection {
  private transport?: WebStandardStreamableHTTPServerTransport
  private key?: string
  private used = false
  private pending = new Set<RpcId>()
  private clientPending = new Set<RpcId>()
  private progress = new Map<string | number, RpcId>()
  private idleTimer?: ReturnType<typeof setTimeout>
  private ended = false
  private eventSignal?: AbortSignal
  private queued: RpcMessage[] = []
  private queuedBytes = 0
  private resetting?: Promise<void>
  private lastActivity = Date.now()
  private disconnectedSince = Date.now()

  constructor(
    private readonly supervisor: McpCommandSupervisor,
    private readonly spec: McpCommandSpec,
    private readonly idleMs = 5 * 60 * 1000,
    private readonly onClosed: () => void = () => undefined,
    private readonly disconnectGraceMs = 60_000
  ) {}

  /** A missing GET is a lease, not proof of a dead client. Pending work pins it. */
  disconnectedAt(): number | undefined {
    if (this.eventSignal && !this.eventSignal.aborted || this.pending.size || this.clientPending.size) return undefined
    return Math.max(this.disconnectedSince, this.lastActivity)
  }

  private armIdle(): void {
    clearTimeout(this.idleTimer)
    if (!this.transport || this.pending.size || this.clientPending.size) return
    const disconnected = this.disconnectedAt()
    if (disconnected !== undefined) {
      this.idleTimer = setTimeout(() => { void this.reset() }, Math.max(1, this.disconnectGraceMs - (Date.now() - disconnected)))
    } else if (!this.used) {
      this.idleTimer = setTimeout(() => { void this.reset() }, this.idleMs)
    }
    this.idleTimer?.unref()
  }

  private reset(failed = false, diagnostic = ''): Promise<void> {
    if (this.resetting) return this.resetting
    this.resetting = this.performReset(failed, diagnostic).finally(() => { this.resetting = undefined })
    return this.resetting
  }

  private async performReset(failed: boolean, diagnostic = ''): Promise<void> {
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
        error: { code: -32000, message: 'MCP command stopped. Start a new MCP connection before trying again.' + (diagnostic ? `\nServer stderr:\n${diagnostic}` : '') }
      }).catch(() => undefined)))
    }
    const stopped = key ? this.supervisor.stop(key) : undefined
    await transport?.close()
    await stopped
    this.onClosed()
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
      if ('id' in message && 'method' in message && !['initialize', 'ping', 'tools/list', 'resources/list', 'resources/templates/list', 'prompts/list'].includes(message.method)) this.used = true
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
      this.lastActivity = Date.now()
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
          this.lastActivity = Date.now()
          this.armIdle()
        },
        closed: diagnostic => { if (this.transport === transport) void this.reset(true, diagnostic) }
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
      this.lastActivity = Date.now()
      this.armIdle()
      request.signal.addEventListener('abort', () => {
        if (this.eventSignal === request.signal) {
          this.eventSignal = undefined
          this.disconnectedSince = Date.now()
          this.armIdle()
        }
      }, { once: true })
      const queued = this.queued
      this.queued = []
      this.queuedBytes = 0
      for (const message of queued) await transport.send(message)
    }
    return response
  }
}

/** A route can have several clients, for example a harness and its sub-agents. */
export class McpCommandRelay {
  private sessions = new Map<string, McpCommandConnection>()
  private opening = new Set<McpCommandConnection>()
  private ended = false
  constructor(private supervisor: McpCommandSupervisor, private spec: McpCommandSpec,
    private idleMs = 5 * 60 * 1000, private cap = 16, private disconnectGraceMs = 60_000) {}
  sessionIds(): Set<string> { return new Set(this.sessions.keys()) }
  async close(): Promise<void> {
    this.ended = true
    await this.closeClients()
  }
  async closeClients(): Promise<void> {
    const clients = [...new Set([...this.sessions.values(), ...this.opening])]
    this.sessions.clear()
    this.opening.clear()
    await Promise.all(clients.map(connection => connection.close()))
  }
  async handle(request: Request, body?: Buffer): Promise<Response> {
    if (this.ended) return Response.json({ error: 'mcp_session_ended' }, { status: 401 })
    const id = request.headers.get('mcp-session-id')
    if (id) {
      const connection = this.sessions.get(id)
      if (!connection) return Response.json({ error: 'mcp_session_expired' }, { status: 404 })
      const response = await connection.handle(request, body)
      if (request.method === 'DELETE' && response.ok) { this.sessions.delete(id); await connection.close() }
      return response
    }
    let method: string | undefined
    try { method = body?.length ? JSON.parse(body.toString()).method : undefined } catch { /* invalid */ }
    if (method !== 'initialize') return Response.json({ error: 'mcp_initialize_required' }, { status: 404 })
    if (this.sessions.size + this.opening.size >= this.cap) {
      const oldest = [...this.sessions.values()].filter(client => client.disconnectedAt() !== undefined)
        .sort((a, b) => a.disconnectedAt()! - b.disconnectedAt()!)[0]
      if (oldest) await oldest.close()
      if (this.sessions.size + this.opening.size >= this.cap) return Response.json({ error: 'mcp_connection_limit' }, { status: 429 })
    }
    const connection: McpCommandConnection = new McpCommandConnection(this.supervisor, this.spec, this.idleMs, () => {
      for (const [key, value] of this.sessions) if (value === connection) this.sessions.delete(key)
      this.opening.delete(connection)
    }, this.disconnectGraceMs)
    this.opening.add(connection)
    try {
      const response = await connection.handle(request, body)
      const session = response.headers.get('mcp-session-id')
      if (response.ok && session && !this.ended) this.sessions.set(session, connection)
      else await connection.close()
      return response
    } finally { this.opening.delete(connection) }
  }
}
