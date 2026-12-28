import { mcpSessionRegistry } from './mcp-session-registry'

const REMOTE_RESULT_DELIVERY_GRACE_MS = 30_000

/** Only authenticated tool calls pin the host watchdog; GET streams do not. */
class PendingMcpCalls {
  private remoteDeliveries = new Map<string, number>()
  private calls = new Map<string, Map<() => void, { startTime: number; toolName: string; input?: Record<string, unknown>; remote?: boolean }>>()
  constructor() { mcpSessionRegistry.onRevoke(id => { for (const done of this.calls.get(id)?.keys() ?? []) done(); this.remoteDeliveries.delete(id) }) }
  begin(authorization: string | undefined, sessionId: string | null | undefined, body: string | undefined, remote = false): () => void {
    const identity = mcpSessionRegistry.resolve(authorization, sessionId ?? null)
    if (!identity) return () => undefined
    let message
    try {
      message = JSON.parse(body ?? '')
      if (message.method !== 'tools/call' || message.id === undefined) return () => undefined
    } catch { return () => undefined }
    const calls = this.calls.get(identity.sessionId) ?? new Map<() => void, { startTime: number; toolName: string; input?: Record<string, unknown>; remote?: boolean }>()
    let finished = false
    const done = (): void => {
      if (finished) return
      finished = true
      if (remote) this.remoteDeliveries.set(identity.sessionId, Date.now())
      calls.delete(done)
      if (!calls.size && this.calls.get(identity.sessionId) === calls) this.calls.delete(identity.sessionId)
    }
    calls.set(done, { startTime: Date.now(), remote, toolName: message.params?.name ?? 'MCP call', input: message.params?.arguments }); this.calls.set(identity.sessionId, calls)
    return done
  }
  running(sessionId: string | undefined) {
    return [...(sessionId ? this.calls.get(sessionId)?.values() ?? [] : [])].map(value => ({ ...value, partId: 'local-mcp', foreground: true }))
  }
  oldest(sessionId: string | undefined): number | undefined {
    const values = sessionId ? this.calls.get(sessionId) : undefined
    return values?.size ? Math.min(...[...values.values()].map(value => value.startTime)) : undefined
  }
  /** The HTTP reply can finish before the harness publishes its tool result. */
  hasRemoteDelivery(sessionId: string | undefined): boolean {
    if (!sessionId) return false
    const at = this.remoteDeliveries.get(sessionId)
    if (at !== undefined && Date.now() - at < REMOTE_RESULT_DELIVERY_GRACE_MS) return true
    this.remoteDeliveries.delete(sessionId)
    return false
  }
  hasRemote(sessionId: string | undefined): boolean { return !!sessionId && [...(this.calls.get(sessionId)?.values() ?? [])].some(call => call.remote) }
  has(sessionId: string | undefined): boolean { return !!sessionId && !!this.calls.get(sessionId)?.size }
}
export const pendingMcpCalls = new PendingMcpCalls()
