import { mcpSessionRegistry } from './mcp-session-registry'

/** Only authenticated tool calls pin the host watchdog; GET streams do not. */
class PendingMcpCalls {
  private calls = new Map<string, Map<() => void, { startTime: number; toolName: string; input?: Record<string, unknown>; remote?: boolean }>>()
  constructor() { mcpSessionRegistry.onRevoke(id => { for (const done of this.calls.get(id)?.keys() ?? []) done() }) }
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
  hasRemote(sessionId: string | undefined): boolean { return !!sessionId && [...(this.calls.get(sessionId)?.values() ?? [])].some(call => call.remote) }
  has(sessionId: string | undefined): boolean { return !!sessionId && !!this.calls.get(sessionId)?.size }
}
export const pendingMcpCalls = new PendingMcpCalls()
