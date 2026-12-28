import { forwardRemoteMcpResponse, noteRemoteMcpData, watchRemoteMcpCall } from './mcp-remote-response'
import { pendingMcpCalls } from './mcp-pending-calls'
import { fetchMcp } from './mcp-http-fetch'
/**
 * Local MCP credential gateway. OAuth and static-header routing is adapted
 * from PR #644. Each registration now belongs to one authenticated session.
 * The last hop supplies real credentials. Harnesses receive only local URLs
 * and their session bearer. Revocation cancels open streams and removes routes.
 */

import { createServer, type Server as HttpServer, type IncomingMessage, type ServerResponse } from 'http'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { McpCommandRelay } from './mcp-command-relay'
import { McpCommandSupervisor } from './mcp-command-supervisor'
import type { McpCommandSpec } from './mcp-command-protocol'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { mcpSessionRegistry } from './mcp-session-registry'
import { isEnterpriseApiUrl } from './enterprise-url'
import { randomBytes } from 'crypto'
import { Notification } from 'electron'
import type { EnterpriseAuth } from './enterprise-auth'

let server: HttpServer | null = null
let port: number | null = null
let authRef: EnterpriseAuth | null = null

// Registration ID → target URL
const targets = new Map<string, string>()

// Registration ID → human-readable integration label (e.g. "[Workflo] Organisation Workspace")
const targetLabels = new Map<string, string>()

// Registration ID → per-target async token getter. Falls back to
// `authRef.getJwt()` when a target was registered without one (legacy
// enterprise-only call sites).
const tokenProviders = new Map<string, (rejectedToken?: string) => Promise<string | null | undefined>>()
const sessionOwners = new Map<string, string>()
const routePolicies = new Map<string, () => boolean>()
const enterpriseOrigins = new Map<string, string>()
const upstreamSessions = new Map<string, Set<string>>()
const commandRoutes = new Map<string, McpCommandRelay>()
const commandSupervisors = new Map<string, McpCommandSupervisor>()
const commandClosures = new Map<string, Promise<void>>()

const activeRequests = new Map<string, Set<AbortController>>()
let removeRevocationListener: (() => void) | undefined

// Registration ID → static extra headers (e.g. a user-typed `Authorization`
// or `X-API-Key` on a plain remote MCP server that has no OAuth/enterprise
// token refresh). These are injected server-side on every forwarded request
// so the value itself never has to appear in the mcpServers config object
// handed to a harness — which for at least one harness is serialized onto
// its spawned process's argv. Merged in before any dynamic `tokenProvider`
// result, so a dynamic Authorization (OAuth/enterprise JWT) still wins if
// both are present for the same registration.
const staticHeaders = new Map<string, Record<string, string>>()

// Reverse lookup: caller-supplied registration key → ID (deduplicates
// repeated registrations from the SAME mcpServer config row across
// polling/prompt cycles). Deliberately NOT keyed by target URL: two
// different server rows (e.g. the same shared endpoint added twice, once
// per account) can share a URL while needing separate tokens — keying by
// URL would silently hand one account's requests the other's token
// (whichever registered last), a cross-account access bug.
const targetsByKey = new Map<string, string>()

// ID → the registration key it was registered under (so unregister can
// clean up targetsByKey without the caller having to remember its own key).
const keyById = new Map<string, string>()

// Track integrations that have already shown a JWT-failure notification this app run.
// Prevents spamming the user with repeated notifications for the same integration.
const notifiedJwtFailures = new Set<string>()

export function getMcpAuthProxyPort(): number | null {
  return port
}

/**
 * Register a remote MCP server and return a localhost proxy URL that
 * transparently injects a fresh Authorization header (from `getToken`, or
 * the enterprise JWT default when omitted) on every request.
 *
 * `registrationKey` identifies the MCP SERVER CONFIG ROW this registration
 * belongs to (callers pass the row's own id) — NOT the target URL. If the
 * same key was already registered, its existing proxy URL is reused
 * (prevents leaking IDs when buildMcpServersForAdapter is called on every
 * prompt). Two different rows that happen to share a target URL (the same
 * endpoint added twice under two different accounts, say) get two SEPARATE
 * registrations and tokens, never one shared one.
 *
 * Returns null if the proxy is not running.
 */
export function registerMcpProxyTarget(
  registrationKey: string,
  targetUrl: string,
  label?: string,
  getToken?: (rejectedToken?: string) => Promise<string | null | undefined>,
  headers?: Record<string, string>,
  sessionId?: string,
  enterpriseApiUrl?: string,
  isAllowed?: () => boolean
): string | null {
  if (!port || !sessionId) return null
  let target: URL
  try { target = new URL(targetUrl) } catch { return null }
  if (!['http:', 'https:'].includes(target.protocol) || target.username || target.password || target.hash) return null
  // Only an explicit provider can authorize a non-enterprise destination.
  const enterpriseOrigin = enterpriseApiUrl ?? (!getToken && headers === undefined ? authRef?.getApiUrl() : undefined)
  if (enterpriseOrigin && !isEnterpriseApiUrl(targetUrl, enterpriseOrigin)) return null
  if (!getToken && headers === undefined && !enterpriseOrigin) return null
  registrationKey = JSON.stringify([sessionId, registrationKey])

  // Reuse existing registration for the same caller-supplied key.
  const existingId = targetsByKey.get(registrationKey)
  if (existingId) {
    // Update url/label/token provider if they changed (e.g. the server's
    // URL or credential was edited, or the enterprise dev-server URL moved).
    if (targets.get(existingId) !== targetUrl) {
      for (const request of activeRequests.get(existingId) ?? []) request.abort()
      upstreamSessions.set(existingId, new Set())
    }
    targets.set(existingId, targetUrl)
    if (isAllowed) routePolicies.set(existingId, isAllowed)
    if (label) targetLabels.set(existingId, label)
    if (getToken) tokenProviders.set(existingId, getToken)
    else tokenProviders.delete(existingId)
    if (enterpriseOrigin) enterpriseOrigins.set(existingId, enterpriseOrigin)
    else enterpriseOrigins.delete(existingId)
    // Always set (even to {}) so a header that was removed by the caller is
    // actually cleared here too, not left stale from a previous registration.
    if (headers !== undefined) staticHeaders.set(existingId, headers)
    return `http://127.0.0.1:${port}/${existingId}`
  }

  // An independent address per session and server. Bearer validation is the access check.
  const id = randomBytes(16).toString('hex')
  targets.set(id, targetUrl)
  sessionOwners.set(id, sessionId)
  if (isAllowed) routePolicies.set(id, isAllowed)
  upstreamSessions.set(id, new Set())
  if (enterpriseOrigin) enterpriseOrigins.set(id, enterpriseOrigin)
  targetsByKey.set(registrationKey, id)
  keyById.set(id, registrationKey)
  if (label) targetLabels.set(id, label)
  if (getToken) tokenProviders.set(id, getToken)
  if (headers !== undefined) staticHeaders.set(id, headers)
  // Route IDs are addresses, not credentials. Do not log headers or target URLs.
  return `http://127.0.0.1:${port}/${id}`
}

/** Register a lazy command transport on this same authenticated gateway. */
export function registerMcpCommandTarget(
  sessionId: string, serverKey: string, spec: McpCommandSpec,
  options: { workerPath?: string; idleMs?: number; maxConnections?: number; disconnectGraceMs?: number; isAllowed?: () => boolean } = {}
): string | null {
  if (!port) return null
  const signature = createHash('sha256').update(JSON.stringify({ ...spec, env: Object.fromEntries(Object.entries(spec.env).sort(([a], [b]) => a.localeCompare(b))) })).digest('hex')
  const key = JSON.stringify([sessionId, 'command', serverKey, signature])
  const existing = targetsByKey.get(key)
  if (existing) return `http://127.0.0.1:${port}/${existing}`
  let supervisor = commandSupervisors.get(sessionId)
  if (!supervisor) {
    supervisor = new McpCommandSupervisor(options.workerPath ?? join(__dirname, 'mcp-servers', 'command-worker.js'))
    commandSupervisors.set(sessionId, supervisor)
  }
  const id = randomBytes(16).toString('hex')
  targets.set(id, 'http://stdio.invalid/')
  targetsByKey.set(key, id)
  keyById.set(id, key)
  sessionOwners.set(id, sessionId)
  upstreamSessions.set(id, new Set())
  if (options.isAllowed) routePolicies.set(id, options.isAllowed)
  commandRoutes.set(id, new McpCommandRelay(supervisor, spec, options.idleMs, options.maxConnections, options.disconnectGraceMs))
  return `http://127.0.0.1:${port}/${id}`
}

/** A known harness exit ends its clients, without revoking the host session. */
export async function closeMcpCommandClients(sessionId: string): Promise<void> {
  await Promise.all([...commandRoutes.entries()].filter(([id]) => sessionOwners.get(id) === sessionId)
    .map(([, relay]) => relay.closeClients()))
}

/** Await process exit after the credential has already been revoked. */
export async function waitForMcpSessionCleanup(sessionId: string): Promise<void> {
  await commandClosures.get(sessionId)
  commandClosures.delete(sessionId)
}

function unregisterById(id: string): void {
  if (!targets.has(id)) return
  targets.delete(id)
  const command = commandRoutes.get(id)
  if (command) { void command.close(); commandRoutes.delete(id) }
  sessionOwners.delete(id)
  routePolicies.delete(id)
  upstreamSessions.delete(id)
  enterpriseOrigins.delete(id)
  for (const request of activeRequests.get(id) ?? []) request.abort()
  activeRequests.delete(id)
  const key = keyById.get(id)
  if (key) {
    targetsByKey.delete(key)
    keyById.delete(id)
  }
  targetLabels.delete(id)
  tokenProviders.delete(id)
  staticHeaders.delete(id)
  console.log(`[McpAuthProxy] Unregistered target ${id}`)
}

/**
 * Remove a previously registered target (cleanup on session end).
 */
export function unregisterMcpProxyTarget(proxyUrl: string): void {
  // Extract ID from proxy URL: http://127.0.0.1:<port>/<id>
  try {
    const url = new URL(proxyUrl)
    const id = url.pathname.split('/')[1]
    if (id) unregisterById(id)
  } catch {
    // Ignore malformed URLs
  }
}

/** Remove one session's server registration without affecting other sessions. */
export function unregisterMcpProxyTargetByKey(registrationKey: string, sessionId: string): void {
  const id = targetsByKey.get(JSON.stringify([sessionId, registrationKey]))
  if (id) unregisterById(id)
}

/**
 * Starts the proxy if it isn't already running. `auth`, when provided,
 * becomes the *default* token provider for targets registered without their
 * own `getToken` (legacy enterprise-only call sites). Safe to call more than
 * once — e.g. once unconditionally at app startup so OAuth-authenticated MCP
 * servers always have a proxy available, then again once enterprise auth
 * becomes available — a later call with `auth` still updates the default
 * provider even though the server is already running.
 */
export function startMcpAuthProxy(auth?: EnterpriseAuth): Promise<number> {
  if (auth) authRef = auth
  if (server && port) return Promise.resolve(port)

  removeRevocationListener ??= mcpSessionRegistry.onRevoke(sessionId => {
    for (const [id, owner] of sessionOwners) if (owner === sessionId) unregisterById(id)
    const supervisor = commandSupervisors.get(sessionId)
    if (supervisor) {
      commandSupervisors.delete(sessionId)
      commandClosures.set(sessionId, supervisor.close())
    }
  })
  return new Promise((resolve, reject) => {
    server = createServer(handleRequest)

    // Listen on random available port, loopback only
    server.listen(0, '127.0.0.1', () => {
      const addr = server!.address()
      if (typeof addr === 'object' && addr) {
        port = addr.port
        console.log(`[McpAuthProxy] Started on port ${port}`)
        resolve(port)
      } else {
        reject(new Error('Failed to get MCP auth proxy address'))
      }
    })

    server.on('error', reject)
  })
}

export async function stopMcpAuthProxy(): Promise<void> {
  for (const id of [...targets.keys()]) unregisterById(id)
  removeRevocationListener?.()
  removeRevocationListener = undefined
  if (server) {
    server.close()
    server = null
    port = null
  }
  targets.clear()
  targetsByKey.clear()
  keyById.clear()
  targetLabels.clear()
  tokenProviders.clear()
  staticHeaders.clear()
  notifiedJwtFailures.clear()
  authRef = null
  await Promise.all([...commandSupervisors.values()].map(supervisor => supervisor.close()))
  commandSupervisors.clear()
  await Promise.all(commandClosures.values())
  commandClosures.clear()
}

// ── Request handler ───────────────────────────────────────────────

const MAX_REQUEST_BYTES = 25 * 1024 * 1024
const hopHeaders = new Set(['host', 'authorization', 'connection', 'keep-alive', 'transfer-encoding',
  'upgrade', 'proxy-authorization', 'proxy-authenticate', 'te', 'trailer', 'origin', 'cookie'])

function refuse(res: ServerResponse, status: number, error: string, message = error): void {
  if (res.headersSent || res.destroyed) return
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
  res.end(JSON.stringify({ error, message }))
}

async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const host = req.headers.host
  if (req.headers.origin || (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`)) {
    refuse(res, 403, 'invalid_proxy_origin')
    req.resume()
    return
  }
  let requestUrl: URL
  try { requestUrl = new URL(req.url || '/', 'http://localhost') } catch {
    refuse(res, 400, 'invalid_proxy_path'); return
  }
  const [id, ...subpath] = requestUrl.pathname.split('/').filter(Boolean)
  const owner = sessionOwners.get(id)
  const authorized = (): boolean => !!owner && !!mcpSessionRegistry.resolve(req.headers.authorization, owner)
    && (routePolicies.get(id)?.() ?? true)
  if (!authorized()) { refuse(res, 401, 'invalid_mcp_credential'); req.resume(); return }
  const base = targets.get(id)
  if (!base) { refuse(res, 404, 'unknown_proxy_target'); return }
  if (!['GET', 'POST', 'DELETE'].includes(req.method || '')) { refuse(res, 405, 'unsupported_method'); return }
  const controller = new AbortController()
  const requests = activeRequests.get(id) ?? new Set<AbortController>()
  activeRequests.set(id, requests)
  requests.add(controller)
  let releaseDeadline = (): void => undefined
  let finishCall = (): void => undefined
  const cancel = (): void => { controller.abort(); finishCall() }
  req.once('aborted', cancel)
  res.once('close', cancel)
  try {
    const targetUrl = new URL(base)
    const basePath = targetUrl.pathname.replace(/\/$/, '')
    for (const segment of subpath) {
      const decoded = decodeURIComponent(segment)
      if (decoded === '.' || decoded === '..' || /[\\/]/.test(decoded)) {
        refuse(res, 400, 'invalid_proxy_path'); return
      }
    }
    if (subpath.length) targetUrl.pathname = basePath + '/' + subpath.join('/')
    for (const [key, value] of requestUrl.searchParams) targetUrl.searchParams.append(key, value)
    const enterpriseOrigin = enterpriseOrigins.get(id)
    if ((targetUrl.pathname !== basePath && !targetUrl.pathname.startsWith(basePath + '/'))
      || (enterpriseOrigin && !isEnterpriseApiUrl(targetUrl.toString(), enterpriseOrigin))) {
      refuse(res, 400, 'invalid_proxy_path'); return
    }
    const sessionHeader = req.headers['mcp-session-id']
    const ownedSessions = upstreamSessions.get(id)!
    if (sessionHeader && (typeof sessionHeader !== 'string' || !ownedSessions.has(sessionHeader))) {
      refuse(res, 404, 'unknown_mcp_session'); return
    }
    const chunks: Buffer[] = []
    let bytes = 0
    if (Number(req.headers['content-length']) > MAX_REQUEST_BYTES) {
      refuse(res, 413, 'request_too_large'); req.resume(); return
    }
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      bytes += Buffer.byteLength(chunk)
      if (bytes > MAX_REQUEST_BYTES) { refuse(res, 413, 'request_too_large'); req.resume(); return }
      chunks.push(Buffer.from(chunk))
    }
    const body = bytes ? Buffer.concat(chunks, bytes) : undefined
    const command = commandRoutes.get(id)
    finishCall = pendingMcpCalls.begin(req.headers.authorization, owner, body?.toString())
    if (controller.signal.aborted) finishCall()
    let commandResponse: Response | undefined
    if (command) {
      if (subpath.length) { refuse(res, 400, 'invalid_proxy_path'); return }
      const headers = new Headers()
      for (const [key, value] of Object.entries(req.headers)) {
        if (value !== undefined) headers.set(key, Array.isArray(value) ? value.join(', ') : value)
      }
      if (!authorized()) { refuse(res, 401, 'invalid_mcp_credential'); return }
      commandResponse = await command.handle(new Request(`http://${host}${req.url}`, {
        method: req.method, headers, signal: controller.signal,
        body: body as BodyInit | undefined
      }), body)
    }
    const forwarded: Record<string, string> = {}
    if (command) for (const key of ownedSessions) if (!command.sessionIds().has(key)) ownedSessions.delete(key)
    for (const [key, value] of Object.entries(req.headers)) {
      if (!hopHeaders.has(key) && value !== undefined) forwarded[key] = Array.isArray(value) ? value.join(', ') : value
    }
    // Adopted from #644: static headers first, refreshed Authorization last.
    for (const [key, value] of Object.entries(staticHeaders.get(id) ?? {})) forwarded[key.toLowerCase()] = value
    delete forwarded.host
    delete forwarded.connection
    delete forwarded['content-length']
    const label = targetLabels.get(id) || 'MCP server'
    const tokenProvider = tokenProviders.get(id) ?? (enterpriseOrigin && authRef ? async (rejected?: string) => {
      const current = await authRef!.getJwt()
      return rejected === current ? (await authRef!.refreshToken()).token : current
    } : undefined)
    const signInRequired = (): void => {
      if (!notifiedJwtFailures.has(id)) {
        notifiedJwtFailures.add(id)
        try { new Notification({ title: 'MCP sign-in required', body: `Sign in to "${label}" in Settings → Tools.` }).show() } catch { /* headless */ }
      }
      refuse(res, 401, 'mcp_sign_in_required', `Sign in to "${label}" in Settings → Tools, then try again.`)
    }
    const send = (token?: string | null) => fetchMcp(targetUrl, {
      method: req.method,
      headers: token ? { ...forwarded, authorization: `Bearer ${token}` } : forwarded,
      body: body as BodyInit | undefined, redirect: 'manual', signal: controller.signal
    })
    let token: string | null | undefined
    if (tokenProvider) {
      try { token = await tokenProvider() } catch { signInRequired(); return }
      if (!token) { signInRequired(); return }
    }
    if (!authorized() || targets.get(id) !== base || controller.signal.aborted) { refuse(res, 401, 'invalid_mcp_credential'); return }
    const activityKey = JSON.stringify([id, sessionHeader ?? ''])
    let rpc: { id?: unknown; method?: string; params?: { name?: string } } | undefined
    try { rpc = JSON.parse(body?.toString() ?? '') } catch { /* non-RPC request */ }
    const watched = !command && rpc?.id !== undefined && rpc?.id !== null
      && !/wait_for_(sibling_)?subtasks$/.test(rpc?.params?.name ?? '')
    let responseContentType = ''
    const remoteWatch = watched ? watchRemoteMcpCall(activityKey, () => {
      const message = 'Remote MCP server sent no response data or progress for 30 minutes. Try this tool again.'
      const result = rpc?.method === 'tools/call'
        ? { result: { isError: true, content: [{ type: 'text', text: message }] } }
        : { error: { code: -32000, message } }
      const reply = JSON.stringify({ jsonrpc: '2.0', id: rpc!.id, ...result })
      if (!res.destroyed && !res.writableEnded) {
        if (res.headersSent) {
          if (/text\/event-stream/i.test(responseContentType)) res.end(`\n\ndata: ${reply}\n\n`)
          else res.destroy()
        }
        else { res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(reply) }
      }
      finishCall()
      controller.abort()
    }) : undefined
    releaseDeadline = () => remoteWatch?.close()
    const responseActivity = (): void => {
      if (req.method === 'GET') noteRemoteMcpData(activityKey)
      else remoteWatch?.renew()
    }
    let response = commandResponse ?? await send(token)
    if (!command) responseActivity()
    if (response.status === 401 && tokenProvider) {
      await response.body?.cancel()
      let refreshed: string | null | undefined
      try { refreshed = await tokenProvider(token!) } catch { signInRequired(); return }
      if (!refreshed || refreshed === token) { signInRequired(); return }
      if (!authorized() || targets.get(id) !== base || controller.signal.aborted) { refuse(res, 401, 'invalid_mcp_credential'); return }
      response = await send(refreshed)
      responseActivity()
      if (response.status === 401) { await response.body?.cancel(); signInRequired(); return }
    }
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel()
      refuse(res, 502, 'mcp_upstream_redirect'); return
    }
    if (!authorized() || controller.signal.aborted) {
      await response.body?.cancel()
      if (!controller.signal.aborted) refuse(res, 401, 'invalid_mcp_credential')
      return
    }
    if (response.ok) {
      notifiedJwtFailures.delete(id)
      const issued = response.headers.get('mcp-session-id')
      if (issued) ownedSessions.add(issued)
      if (req.method === 'DELETE' && typeof sessionHeader === 'string') ownedSessions.delete(sessionHeader)
    }
    responseContentType = response.headers.get('content-type') ?? ''
    const responseHeaders: Record<string, string> = { 'cache-control': 'no-store, no-transform' }
    response.headers.forEach((value, key) => {
      if (!hopHeaders.has(key) && !['content-encoding', 'content-length', 'set-cookie', 'www-authenticate', 'cache-control'].includes(key)) responseHeaders[key] = value
    })
    if (!command) {
      await forwardRemoteMcpResponse(response, res, controller.signal, responseHeaders, releaseDeadline, responseActivity)
      return
    }
    res.writeHead(response.status, responseHeaders)
    if (command && req.method === 'GET' && response.ok) res.flushHeaders()
    if (response.body) await pipeline(Readable.fromWeb(response.body as never), res, { signal: controller.signal })
    else res.end()
  } catch {
    // Provider and network errors can contain credentials or signed URLs.
    if (!controller.signal.aborted) refuse(res, 502, 'mcp_upstream_unreachable')
    else if (!res.destroyed) refuse(res, 401, 'invalid_mcp_credential')
    if (res.headersSent && !res.writableEnded) res.destroy()
  } finally {
    releaseDeadline()
    requests.delete(controller)
    if (!requests.size) activeRequests.delete(id)
    finishCall()
    req.off('aborted', cancel)
    res.off('close', cancel)
  }
}
