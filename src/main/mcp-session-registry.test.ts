import { describe, it, expect } from 'vitest'
import { McpSessionRegistry, matchesMcpSessionUrl } from './mcp-session-registry'

const input = {
  agentId: 'agent-synthetic', taskId: 'child',
  scope: { taskId: 'child', parentTaskId: 'parent', artifactTaskId: 'child' }
}

describe('MCP session credentials', () => {
  it('issues independent 256-bit credentials; stores only hashes; binds the session', () => {
    const registry = new McpSessionRegistry()
    const a = registry.issue(input)
    const b = registry.issue(input)
    expect(Buffer.from(a.authorization.slice(7), 'base64url')).toHaveLength(32)
    expect(a.authorization).not.toBe(b.authorization)
    expect(registry.resolve(a.authorization, a.sessionId)?.taskId).toBe('child')
    expect(registry.resolve(a.authorization, b.sessionId)).toBeNull()
    expect(registry.resolve(undefined, a.sessionId)).toBeNull()
    expect(registry.resolve('Bearer wrong', a.sessionId)).toBeNull()
    const stored = [...(registry as unknown as { entries: Map<string, unknown> }).entries.values()]
    expect(JSON.stringify(stored)).not.toContain(a.authorization.slice(7))
    expect((stored[0] as { hash: Buffer }).hash).toHaveLength(32)
    registry.revoke(a.sessionId)
    expect(registry.resolve(a.authorization, a.sessionId)).toBeNull()
    expect(registry.resolve(b.authorization, b.sessionId)).not.toBeNull()
    registry.revokeAll()
    expect(registry.resolve(b.authorization, b.sessionId)).toBeNull()
  })

  it('expires idle credentials and restores liveness only through trusted host activity', () => {
    let now = 0
    const registry = new McpSessionRegistry(() => now, 100)
    const a = registry.issue(input)
    now = 90
    expect(registry.resolve(a.authorization, a.sessionId)).not.toBeNull()
    now = 191
    expect(registry.resolve(a.authorization, a.sessionId)).toBeNull()
    // An expired idle credential cannot be revived by an unauthenticated call.
    expect(registry.resolve('Bearer wrong', a.sessionId)).toBeNull()
    expect(new McpSessionRegistry().resolve(a.authorization, a.sessionId)).toBeNull()
  })

  it('refuses scope changes in task, parent and artifact URL parameters', () => {
    const a = new McpSessionRegistry().issue(input)
    for (const key of ['task', 'parent', 'artifact']) {
      expect(matchesMcpSessionUrl(a, new URL(`http://localhost/mcp?${key}=other`))).toBe(false)
    }
    expect(matchesMcpSessionUrl(a, new URL('http://localhost/mcp?task=child&parent=parent&artifact=child'))).toBe(true)
    expect(matchesMcpSessionUrl(a, new URL('http://localhost/mcp'))).toBe(true)
  })
  it('keeps a running turn alive beyond the idle life and renews authenticated use', () => {
    let now = 0
    let active = true
    const registry = new McpSessionRegistry(() => now, 100)
    const a = registry.issue(input)
    registry.setActivityCheck(a.sessionId, () => active)
    now = 1000
    expect(registry.resolve(a.authorization, a.sessionId)).not.toBeNull()
    active = false
    now = 1090
    expect(registry.resolve(a.authorization, a.sessionId)).not.toBeNull()
    now = 1180
    expect(registry.resolve(a.authorization, a.sessionId)).not.toBeNull()
    now = 1281
    expect(registry.resolve(a.authorization, a.sessionId)).toBeNull()
  })

})
