import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createServer, request, type Server } from 'node:http'
import { once } from 'node:events'
import { createTestDb } from '../../test/helpers/db-test-helper'
import { OAuthManager } from './oauth/oauth-manager'
import { mcpSessionRegistry, type McpSessionCredential } from './mcp-session-registry'
import { registerMcpProxyTarget, startMcpAuthProxy, stopMcpAuthProxy } from './mcp-auth-proxy'

describe('credential gateway with a rotating local OAuth server', () => {
  let server: Server
  let oauth: OAuthManager
  let database: ReturnType<typeof createTestDb>
  let credential: McpSessionCredential
  let rowId: string
  let base: string
  let route: string
  let refreshes: number
  let validRefresh: string
  let validAccess: string
  let validUntil: number
  let rejectAccess: boolean
  let alwaysUnauthorized: boolean
  let mcpRequests: number
  let transientRefresh: boolean
  let omitExpiry: boolean
  let failRefresh: boolean
  let redirect: boolean
  let capturedBody: string
  let streamClosed: Promise<unknown>

  const call = (url: string, auth: string | undefined, body = '{}', headers: Record<string, string> = {}) => fetch(url, {
    method: 'POST', headers: { ...(auth ? { Authorization: auth } : {}), ...headers }, body
  })

  beforeEach(async () => {
    refreshes = 0
    validRefresh = 'synthetic-r0'
    validAccess = 'synthetic-a0'
    validUntil = Date.now() - 1
    rejectAccess = false
    alwaysUnauthorized = false
    mcpRequests = 0
    transientRefresh = false
    omitExpiry = false
    failRefresh = false
    redirect = false
    capturedBody = ''
    database = createTestDb()
    server = createServer(async (req, res) => {
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(Buffer.from(chunk))
      const body = Buffer.concat(chunks).toString()
      if (req.url === '/token') {
        refreshes++
        const input = new URLSearchParams(body)
        if (transientRefresh) { res.writeHead(503); res.end('temporary'); return }
        if (failRefresh || input.get('refresh_token') !== validRefresh) {
          res.writeHead(400, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: 'invalid_grant', detail: validRefresh }))
          return
        }
        await new Promise(resolve => setTimeout(resolve, 20))
        validRefresh = `synthetic-r${refreshes}`
        validAccess = `synthetic-a${refreshes}`
        validUntil = Date.now() + 2000
        rejectAccess = false
        res.setHeader('Content-Type', 'application/json')
        res.end(JSON.stringify({ access_token: validAccess, refresh_token: validRefresh, ...(omitExpiry ? {} : { expires_in: 2 }) }))
        return
      }
      mcpRequests++
      if (redirect) { res.writeHead(307, { Location: `${base}/trap` }); res.end(); return }
      if (alwaysUnauthorized || rejectAccess || Date.now() >= validUntil || req.headers.authorization !== `Bearer ${validAccess}`) { res.writeHead(401); res.end(); return }
      if (req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        res.write('data: {"jsonrpc":"2.0","method":"notifications/tools/list_changed"}\n\n')
        streamClosed = once(res, 'close')
        return
      }
      capturedBody = body
      res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': 'synthetic-upstream-session' })
      res.end(JSON.stringify({ ok: true }))
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`
    const row = database.db.createMcpServer({ name: 'Synthetic OAuth', type: 'remote', url: `${base}/mcp`, oauth_metadata: {
      resource_url: `${base}/mcp`, authorization_server_url: base, authorization_endpoint: `${base}/authorize`,
      token_endpoint: `${base}/token`, client_id: 'synthetic-client', registration_method: 'manual', discovered_at: new Date().toISOString()
    } })!
    rowId = row.id
    database.db.createOAuthToken({ provider: 'mcp-server', mcp_server_id: rowId, access_token: validAccess,
      refresh_token: validRefresh, expires_in: -1, scope: null })
    oauth = new OAuthManager(database.db)
    credential = mcpSessionRegistry.issue({ agentId: 'synthetic-agent', taskId: 'synthetic-task', scope: {
      taskId: 'synthetic-task', parentTaskId: null, artifactTaskId: 'synthetic-task'
    } })
    await startMcpAuthProxy()
    route = registerMcpProxyTarget(rowId, `${base}/mcp`, 'Synthetic OAuth',
      rejected => oauth.getValidMcpServerToken(rowId, rejected), {}, credential.sessionId)!
  })

  afterEach(async () => {
    stopMcpAuthProxy()
    oauth.destroy()
    mcpSessionRegistry.revokeAll()
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
  })

  it('ends a still-connected request with 401 when the server is unassigned during its reply', async () => {
    let allowed = true
    let entered!: () => void
    let release!: () => void
    const arrived = new Promise<void>(resolve => { entered = resolve })
    const gate = new Promise<void>(resolve => { release = resolve })
    server.removeAllListeners('request')
    server.on('request', (req, res) => { req.resume(); entered(); void gate.then(() => { res.setHeader('Content-Type', 'application/json'); res.end('{}') }) })
    const url = registerMcpProxyTarget('synthetic-policy', base + '/mcp', 'Synthetic policy', undefined, {}, credential.sessionId, undefined, () => allowed)!
    const response = fetch(url, { method: 'POST', headers: { Authorization: credential.authorization }, body: '{}', signal: AbortSignal.timeout(2000) })
    await arrived
    allowed = false
    release()
    const result = await response
    expect(result.status).toBe(401)
    expect(await result.json()).toMatchObject({ error: 'invalid_mcp_credential' })
  })

  it('refreshes once for concurrent requests, saves rotation, and refreshes again after real expiry', async () => {
    const responses = await Promise.all(Array.from({ length: 16 }, () => call(route, credential.authorization)))
    expect(responses.every(response => response.ok)).toBe(true)
    expect(refreshes).toBe(1)
    expect(database.db.getOAuthTokenByMcpServer(rowId)?.refresh_token).toBe('synthetic-r1')
    await new Promise(resolve => setTimeout(resolve, 2100))
    expect((await call(route, credential.authorization)).status).toBe(200)
    expect(refreshes).toBe(2)
    expect(database.db.getOAuthTokenByMcpServer(rowId)?.refresh_token).toBe('synthetic-r2')
  })

  it('keeps a still-valid access token on a temporary early-refresh failure', async () => {
    await call(route, credential.authorization)
    const old = database.db.getOAuthTokenByMcpServer(rowId)!.access_token
    database.rawDb.prepare('UPDATE oauth_tokens SET expires_at = ?, updated_at = ? WHERE mcp_server_id = ?')
      .run(new Date(Date.now() + 5000).toISOString(), new Date(Date.now() - 600000).toISOString(), rowId)
    transientRefresh = true
    expect(await oauth.getValidMcpServerToken(rowId)).toBe(old)
    expect(await oauth.getValidMcpServerToken(rowId, old)).toBeNull()
  })

  it('saves rotated credentials even when expires_in is absent', async () => {
    omitExpiry = true
    expect((await call(route, credential.authorization)).ok).toBe(true)
    expect(database.db.getOAuthTokenByMcpServer(rowId)).toMatchObject({ access_token: 'synthetic-a1', refresh_token: 'synthetic-r1' })
  })

  it('refreshes before expiry without waiting for an upstream 401', async () => {
    await call(route, credential.authorization)
    database.rawDb.prepare('UPDATE oauth_tokens SET expires_at = ? WHERE mcp_server_id = ?')
      .run(new Date(Date.now() + 80).toISOString(), rowId)
    expect((await call(route, credential.authorization)).status).toBe(200)
    expect(refreshes).toBe(2)
    expect(mcpRequests).toBe(2)
  })

  it('forces one shared refresh on concurrent 401s and retries each call once', async () => {
    await call(route, credential.authorization)
    rejectAccess = true
    const responses = await Promise.all(Array.from({ length: 12 }, () => call(route, credential.authorization)))
    expect(responses.every(response => response.ok)).toBe(true)
    expect(refreshes).toBe(2)
  })

  it('stops after one retry when the refreshed token also gets a 401', async () => {
    alwaysUnauthorized = true
    const response = await call(route, credential.authorization)
    expect(response.status).toBe(401)
    expect(mcpRequests).toBe(2)
    expect(refreshes).toBe(2) // One expired-token refresh, then one forced refresh.
    expect(await response.json()).toMatchObject({ error: 'mcp_sign_in_required' })
  })

  it('returns a clear sign-in error and removes a rejected refresh credential', async () => {
    failRefresh = true
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const response = await call(route, credential.authorization)
    expect(response.status).toBe(401)
    expect(await response.json()).toMatchObject({ error: 'mcp_sign_in_required', message: expect.stringContaining('Settings') })
    expect(database.db.getOAuthTokenByMcpServer(rowId)).toBeUndefined()
    expect(JSON.stringify(errors.mock.calls)).not.toContain('synthetic-r0')
    errors.mockRestore()
  })

  it('refuses redirects before another request can receive a credential', async () => {
    redirect = true
    const response = await call(route, credential.authorization)
    expect(response.status).toBe(502)
    expect(await response.json()).toMatchObject({ error: 'mcp_upstream_redirect' })
  })

  it('streams events, keeps MCP session headers, and cancels the upstream stream', async () => {
    const init = await call(route, credential.authorization)
    expect(init.headers.get('mcp-session-id')).toBe('synthetic-upstream-session')
    const controller = new AbortController()
    const response = await fetch(route, { headers: { Authorization: credential.authorization,
      'Mcp-Session-Id': 'synthetic-upstream-session', 'Mcp-Protocol-Version': '2025-11-25' }, signal: controller.signal })
    const reader = response.body!.getReader()
    expect(new TextDecoder().decode((await reader.read()).value)).toContain('notifications/tools/list_changed')
    controller.abort()
    await streamClosed
  })

  it('ends an open upstream event stream when its local session is revoked', async () => {
    await call(route, credential.authorization)
    const response = await fetch(route, { headers: { Authorization: credential.authorization, 'Mcp-Session-Id': 'synthetic-upstream-session' } })
    const reader = response.body!.getReader()
    await reader.read()
    mcpSessionRegistry.revoke(credential.sessionId)
    await streamClosed
    await reader.read().catch(() => undefined)
  })

  it('does not share upstream MCP session IDs or gateway access between sessions', async () => {
    await call(route, credential.authorization)
    const b = mcpSessionRegistry.issue({ agentId: 'other-agent', taskId: 'other-task', scope: {
      taskId: 'other-task', parentTaskId: null, artifactTaskId: 'other-task'
    } })
    const otherRoute = registerMcpProxyTarget(rowId, `${base}/mcp`, 'Other',
      rejected => oauth.getValidMcpServerToken(rowId, rejected), {}, b.sessionId)!
    expect((await call(route, undefined)).status).toBe(401)
    expect((await call(route, 'Bearer wrong')).status).toBe(401)
    expect((await call(route, b.authorization)).status).toBe(401)
    expect((await call(otherRoute, b.authorization, '{}', { 'Mcp-Session-Id': 'synthetic-upstream-session' })).status).toBe(404)
    mcpSessionRegistry.revoke(credential.sessionId)
    expect((await call(route, credential.authorization)).status).toBe(401)
    expect((await call(otherRoute, b.authorization)).status).toBe(200)
  })

  it('keeps the enterprise origin guard and refuses oversized bodies', async () => {
    expect(registerMcpProxyTarget('wrong-origin', `${base}/mcp`, 'Synthetic enterprise',
      async () => 'synthetic', {}, credential.sessionId, 'https://example.invalid')).toBeNull()
    expect((await call(route, credential.authorization, 'x'.repeat(25 * 1024 * 1024 + 1))).status).toBe(413)
    expect(mcpRequests).toBe(0)
  })

  it('preserves a large UTF-8 body and refuses Host, Origin, and encoded path escapes', async () => {
    const body = JSON.stringify({ synthetic: '界'.repeat(1024 * 1024) })
    expect((await call(route, credential.authorization, body)).status).toBe(200)
    expect(capturedBody).toBe(body)
    expect((await call(route, credential.authorization, '{}', { Origin: 'https://example.invalid' })).status).toBe(403)
    const status = await new Promise<number | undefined>((resolve, reject) => {
      const req = request(route, { method: 'POST', headers: { Host: 'example.invalid', Authorization: credential.authorization } }, res => {
        res.resume(); resolve(res.statusCode)
      })
      req.on('error', reject); req.end('{}')
    })
    expect(status).toBe(403)
    expect((await call(`${route}/%2f..`, credential.authorization)).status).toBe(400)
  })
})
