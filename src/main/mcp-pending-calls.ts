import { mcpSessionRegistry } from './mcp-session-registry'

/** Only authenticated tool calls pin the host watchdog; GET streams do not. */
class PendingMcpCalls {
  private calls = new Map<string, Set<() => void>>()
  constructor() { mcpSessionRegistry.onRevoke(id => { for (const done of this.calls.get(id) ?? []) done() }) }
  begin(authorization: string | undefined, sessionId: string | null | undefined, body: string | undefined): () => void {
    const identity = mcpSessionRegistry.resolve(authorization, sessionId ?? null)
    if (!identity) return () => undefined
    try {
      const message = JSON.parse(body ?? '')
      if (message.method !== 'tools/call' || message.id === undefined) return () => undefined
    } catch { return () => undefined }
    const calls = this.calls.get(identity.sessionId) ?? new Set<() => void>()
    const done = (): void => { calls.delete(done); if (!calls.size) this.calls.delete(identity.sessionId) }
    calls.add(done); this.calls.set(identity.sessionId, calls)
    return done
  }
  has(sessionId: string | undefined): boolean { return !!sessionId && !!this.calls.get(sessionId)?.size }
}
export const pendingMcpCalls = new PendingMcpCalls()
