/**
 * MCP Auth Proxy — local HTTP reverse proxy for transparent JWT refresh.
 *
 * Runs in the Electron main process, listens on 127.0.0.1:{random port}.
 * Agent MCP configs point to this proxy instead of the real remote MCP server.
 * On every forwarded request the proxy calls enterpriseAuth.getJwt() to inject
 * a fresh Authorization header, so tokens are never stale — even in sessions
 * that run for hours.
 *
 * Flow:
 *   1. Agent session starts → registerMcpProxyTarget(targetUrl)
 *   2. buildMcpServersForAdapter sets MCP url to http://127.0.0.1:<port>/<id>/…
 *   3. MCP client sends request → proxy gets fresh JWT → forwards to real server
 *   4. Real server response is piped back to MCP client unchanged
 *
 * Why:
 *   ACP, OpenCode, and Claude Code all bake MCP server headers at session start.
 *   None refresh them mid-session. A 1-hour JWT expires during long agent runs,
 *   causing persistent 401 errors on every MCP tool call with no recovery path.
 *   This proxy decouples token lifetime from session lifetime.
 */

import { createServer, request as httpRequest, type Server as HttpServer, type IncomingMessage, type ServerResponse } from 'http'
import { request as httpsRequest } from 'https'
import { randomBytes } from 'crypto'
import { Notification } from 'electron'
import type { EnterpriseAuth } from './enterprise-auth'
import { isEnterpriseApiUrl } from './enterprise-url'

let server: HttpServer | null = null
let port: number | null = null
let authRef: EnterpriseAuth | null = null

// Registration ID → target URL
const targets = new Map<string, string>()

// Registration ID → human-readable integration label (e.g. "[Workflo] Organisation Workspace")
const targetLabels = new Map<string, string>()

// Reverse lookup: target URL → ID (deduplicates repeated registrations)
const targetsByUrl = new Map<string, string>()

// Track integrations that have already shown a JWT-failure notification this app run.
// Prevents spamming the user with repeated notifications for the same integration.
const notifiedJwtFailures = new Set<string>()

export function getMcpAuthProxyPort(): number | null {
  return port
}

/**
 * Register a remote MCP server URL and return a localhost proxy URL
 * that transparently injects fresh enterprise JWT on every request.
 *
 * If the same targetUrl was already registered, returns the existing
 * proxy URL (prevents leaking IDs when buildMcpServersForAdapter is
 * called on every prompt for Claude Code adapter).
 *
 * Returns null if the proxy is not running.
 */
export function registerMcpProxyTarget(targetUrl: string, label?: string): string | null {
  if (!port) return null

  // The proxy attaches the user's enterprise JWT to every forwarded request, so
  // it must never be pointed at a host other than the enterprise API. Otherwise a
  // synced/imported MCP server entry could exfiltrate the token.
  if (!authRef || !isEnterpriseApiUrl(targetUrl, authRef.getApiUrl())) {
    console.warn('[McpAuthProxy] Refusing to register a target outside the enterprise API origin')
    return null
  }

  // Reuse existing registration for the same target URL
  const existingId = targetsByUrl.get(targetUrl)
  if (existingId) {
    // Update label if a new one is provided
    if (label) targetLabels.set(existingId, label)
    return `http://127.0.0.1:${port}/${existingId}`
  }

  // UNGUESSABLE, not a monotonic counter. Each agent/session gets its OWN link
  // to this one proxy, and that link is how the proxy tells sessions apart and
  // attaches the right credential. `String(nextId++)` made the link guessable —
  // one agent could reach another session's target (and its token) by requesting
  // /1, /2, /3. 16 random bytes makes a link a genuine per-session capability.
  const id = randomBytes(16).toString('hex')
  targets.set(id, targetUrl)
  targetsByUrl.set(targetUrl, id)
  if (label) targetLabels.set(id, label)
  console.log(`[McpAuthProxy] Registered target ${id} (${label || 'unnamed'}) → ${targetUrl}`)
  return `http://127.0.0.1:${port}/${id}`
}

/**
 * Remove a previously registered target (cleanup on session end).
 */
export function unregisterMcpProxyTarget(proxyUrl: string): void {
  // Extract ID from proxy URL: http://127.0.0.1:<port>/<id>
  try {
    const url = new URL(proxyUrl)
    const id = url.pathname.split('/')[1]
    if (id && targets.has(id)) {
      const targetUrl = targets.get(id)!
      targets.delete(id)
      targetsByUrl.delete(targetUrl)
      targetLabels.delete(id)
      console.log(`[McpAuthProxy] Unregistered target ${id}`)
    }
  } catch {
    // Ignore malformed URLs
  }
}

export function startMcpAuthProxy(auth: EnterpriseAuth): Promise<number> {
  if (server && port) return Promise.resolve(port)
  authRef = auth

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

export function stopMcpAuthProxy(): void {
  if (server) {
    server.close()
    server = null
    port = null
  }
  targets.clear()
  targetsByUrl.clear()
  targetLabels.clear()
  notifiedJwtFailures.clear()
  authRef = null
}

// ── Request handler ───────────────────────────────────────────────

async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
  try {
    // Parse: /<id>/optional/sub/path
    const reqUrl = new URL(req.url || '/', 'http://localhost')
    const pathParts = reqUrl.pathname.split('/').filter(Boolean)
    const id = pathParts[0]

    if (!id || !targets.has(id)) {
      console.warn(`[McpAuthProxy] 404 — unknown target ID "${id}"`)

      // A TERMINAL routing failure, as VALID JSON. The bare text `Unknown proxy
      // target` made the MCP client (which treats a non-2xx during connect as a
      // possible OAuth challenge and JSON.parses the body) throw
      // `SyntaxError: Unexpected identifier "Unknown"`, reported as an
      // "Invalid OAuth error response". Valid JSON removes that misdirection and
      // marks the failure non-retryable — this link is not registered with this
      // proxy, which no amount of retrying resolves.
      res.writeHead(404, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
      res.end(
        JSON.stringify({
          error: 'unknown_proxy_target',
          reason: 'unknown_proxy_target',
          terminal: true,
          retryable: false,
          message:
            'MCP loopback proxy: no target is registered for this id, so this ' +
            'server is not routable for this session. Terminal routing failure ' +
            '(not authentication) — do not retry.'
        })
      )
      return
    }

    // Build the target URL: base + remaining sub-path + query string
    const targetBase = targets.get(id)!
    const subPathParts = pathParts.slice(1)
    const targetUrl = new URL(targetBase)
    if (subPathParts.length > 0) {
      // Append sub-path: /<id>/sse → targetBase + /sse
      targetUrl.pathname = targetUrl.pathname.replace(/\/$/, '') + '/' + subPathParts.join('/')
    }
    // else: no sub-path — use targetBase as-is (no trailing slash added)
    targetUrl.search = reqUrl.search

    // Dot-segments in the sub-path must not climb out of the registered target.
    if (!isEnterpriseApiUrl(targetUrl.toString(), authRef?.getApiUrl())
        || !targetUrl.pathname.startsWith(new URL(targetBase).pathname.replace(/\/$/, ''))) {
      res.writeHead(400, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'invalid_proxy_path' }))
      return
    }

    // Get fresh JWT
    if (!authRef) {
      res.writeHead(503, { 'Content-Type': 'text/plain' })
      res.end('Auth not available')
      return
    }

    const integrationLabel = targetLabels.get(id) || `target ${id}`

    let jwt: string
    try {
      jwt = await authRef.getJwt()
    } catch (err) {
      console.error(`[McpAuthProxy] Failed to get JWT for "${integrationLabel}":`, err)

      // Notify the user once per integration per app run
      if (!notifiedJwtFailures.has(integrationLabel)) {
        notifiedJwtFailures.add(integrationLabel)
        try {
          new Notification({
            title: 'MCP Auth Failed',
            body: `Could not authenticate "${integrationLabel}" — please sign in again.`
          }).show()
        } catch {
          // Notification may fail in headless / test environments — ignore
        }
      }

      res.writeHead(502, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: `Failed to obtain auth token for "${integrationLabel}"` }))
      return
    }

    // Build forwarded headers — copy everything except host
    const forwardHeaders: Record<string, string | string[] | undefined> = {}
    for (const [key, value] of Object.entries(req.headers)) {
      if (key.toLowerCase() === 'host') continue
      // Skip connection-specific headers
      if (key.toLowerCase() === 'connection') continue
      forwardHeaders[key] = value
    }
    forwardHeaders['authorization'] = `Bearer ${jwt}`
    forwardHeaders['host'] = targetUrl.host

    // Choose http or https
    const isHttps = targetUrl.protocol === 'https:'
    const targetString = targetUrl.toString()
    const reqOptions = { method: req.method, headers: forwardHeaders }

    const callback = (proxyRes: IncomingMessage) => {
      // Forward status + headers back to MCP client
      const responseHeaders = { ...proxyRes.headers }
      // Remove transfer-encoding — Node handles chunking on the proxy→client leg.
      // But preserve it for SSE (text/event-stream) responses so events flush immediately.
      const contentType = String(proxyRes.headers['content-type'] || '')
      const isSSE = contentType.includes('text/event-stream')
      if (!isSSE) {
        delete responseHeaders['transfer-encoding']
      }

      res.writeHead(proxyRes.statusCode || 502, responseHeaders)

      if (isSSE) {
        // For SSE, flush each chunk immediately so events aren't buffered
        proxyRes.on('data', (chunk: Buffer) => {
          res.write(chunk)
        })
        proxyRes.on('end', () => res.end())
        proxyRes.on('error', () => res.end())
      } else {
        proxyRes.pipe(res)
      }
    }

    const proxyReq = isHttps
      ? httpsRequest(targetString, reqOptions, callback)
      : httpRequest(targetString, reqOptions, callback)

    proxyReq.on('error', (err) => {
      console.error(`[McpAuthProxy] Upstream error for "${integrationLabel}":`, err.message)
      if (!res.headersSent) {
        res.writeHead(502, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: `Upstream error: ${err.message}` }))
      }
    })

    // Pipe request body to upstream
    req.pipe(proxyReq)
  } catch (err) {
    console.error('[McpAuthProxy] Unexpected error:', err)
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'text/plain' })
      res.end('Internal proxy error')
    }
  }
}
