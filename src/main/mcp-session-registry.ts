import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import type { TaskMcpScope } from './mcp-servers/task-management-core'

export interface McpSessionIdentity {
  /** Local session generation, independent of a harness's thread ID. */
  sessionId: string
  agentId: string
  taskId: string
  scope: TaskMcpScope
}

export interface McpSessionCredential extends McpSessionIdentity {
  /** Client-side delivery only. The authentication registry never retains this. */
  authorization: string
}

type Entry = McpSessionIdentity & { hash: Buffer; touchedAt: number; active?: () => boolean }
const digest = (token: string): Buffer => createHash('sha256').update(token).digest()

/** In-memory authority. Restart invalidates old credentials; resume issues new ones. */
export class McpSessionRegistry {
  private entries = new Map<string, Entry>()
  private revocationListeners = new Set<(sessionId: string) => void>()

  constructor(private readonly now = Date.now, private readonly idleMs = 24 * 60 * 60 * 1000) {}

  issue(input: Omit<McpSessionIdentity, 'sessionId'>): McpSessionCredential {
    const sessionId = randomUUID()
    const token = randomBytes(32).toString('base64url')
    const identity = { ...input, scope: { ...input.scope }, sessionId }
    this.entries.set(sessionId, { ...identity, hash: digest(token), touchedAt: this.now() })
    return { ...identity, scope: { ...identity.scope }, authorization: `Bearer ${token}` }
  }

  resolve(authorization: string | undefined, sessionId: string | null): McpSessionIdentity | null {
    if (!sessionId || !authorization?.startsWith('Bearer ')) return null
    const entry = this.entries.get(sessionId)
    if (!entry || this.now() - entry.touchedAt > this.idleMs && !entry.active?.()) return null
    if (!timingSafeEqual(entry.hash, digest(authorization.slice(7)))) return null
    entry.touchedAt = this.now()
    return { sessionId, agentId: entry.agentId, taskId: entry.taskId, scope: { ...entry.scope } }
  }

  setActivityCheck(sessionId: string, active: () => boolean): void {
    const entry = this.entries.get(sessionId)
    if (entry) entry.active = active
  }

  /** Only trusted host activity extends liveness, never an unauthenticated request. */
  touch(sessionId: string): void {
    const entry = this.entries.get(sessionId)
    if (entry) entry.touchedAt = this.now()
  }

  onRevoke(listener: (sessionId: string) => void): () => void {
    this.revocationListeners.add(listener)
    return () => this.revocationListeners.delete(listener)
  }

  revoke(sessionId: string): void {
    if (!this.entries.delete(sessionId)) return
    for (const listener of this.revocationListeners) listener(sessionId)
  }
  revokeAll(): void { for (const sessionId of this.entries.keys()) this.revoke(sessionId) }
}

export const mcpSessionRegistry = new McpSessionRegistry()

/** URL scope is optional diagnostic data, never authority. Refuse a conflicting address. */
export function matchesMcpSessionUrl(identity: McpSessionIdentity, url: URL): boolean {
  const expected = {
    task: identity.scope.taskId,
    parent: identity.scope.parentTaskId,
    artifact: identity.scope.artifactTaskId
  }
  return Object.entries(expected).every(([key, value]) =>
    !url.searchParams.has(key) || url.searchParams.get(key) === value
  )
}
