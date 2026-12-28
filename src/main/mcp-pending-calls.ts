import { mcpSessionRegistry } from './mcp-session-registry'

/** Only authenticated tool calls suppress the five-minute session abort; GET streams do not. */
class PendingMcpCalls {
  private calls = new Map<string, Map<() => void, number>>()
  constructor() { mcpSessionRegistry.onRevoke(id => { for (const done of this.calls.get(id)?.keys() ?? []) done() }) }
  begin(authorization: string | undefined, sessionId: string | null | undefined, body: string | undefined): () => void {
    const identity = mcpSessionRegistry.resolve(authorization, sessionId ?? null)
    if (!identity) return () => undefined
    try {
      const message = JSON.parse(body ?? '')
      if (message.method !== 'tools/call' || message.id === undefined) return () => undefined
    } catch { return () => undefined }
    const calls = this.calls.get(identity.sessionId) ?? new Map<() => void, number>()
    let finished = false
    const done = (): void => {
      if (finished) return
      finished = true
      calls.delete(done)
      if (!calls.size && this.calls.get(identity.sessionId) === calls) this.calls.delete(identity.sessionId)
    }
    calls.set(done, Date.now()); this.calls.set(identity.sessionId, calls)
    return done
  }
  oldest(sessionId: string | undefined): number | undefined {
    const values = sessionId ? this.calls.get(sessionId) : undefined
    return values?.size ? Math.min(...values.values()) : undefined
  }
  has(sessionId: string | undefined): boolean { return !!sessionId && !!this.calls.get(sessionId)?.size }
}
export const pendingMcpCalls = new PendingMcpCalls()
