import { primeMcpWorkerRuntime } from './mcp-worker-runtime'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, existsSync, rmSync, copyFileSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fork } from 'node:child_process'
import { once } from 'node:events'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { mcpSessionRegistry } from './mcp-session-registry'
import { registerMcpCommandTarget, startMcpAuthProxy, stopMcpAuthProxy, waitForMcpSessionCleanup } from './mcp-auth-proxy'
import { writePrivateMcpConfig } from './adapters/private-mcp-config'

const fixture = resolve('test/fixtures/mcp/command-server.mjs')
const worker = resolve('out/main/mcp-servers/command-worker.js')
const bridge = resolve('out/main/mcp-servers/http-bridge.js')
const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true } catch { return false } }
async function until(check: () => boolean): Promise<void> {
  const deadline = Date.now() + 4000
  while (!check()) {
    if (Date.now() > deadline) throw new Error('Synthetic process or message did not reach the expected state')
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}

describe.skipIf(process.platform === 'win32')('lazy command gateway with real child processes', () => {
  let directory: string
  let marker: string
  const clients: Client[] = []
  const privateFiles: Array<ReturnType<typeof writePrivateMcpConfig>> = []
  beforeEach(async () => {
    if (![worker, bridge].every(path => existsSync(path))) throw new Error('MCP worker output is missing. Run pnpm build before this test.')
    if (statSync(worker).mtimeMs < statSync(resolve('src/main/mcp-servers/command-worker.ts')).mtimeMs) throw new Error('MCP command worker output is stale. Run pnpm build before this test.')
    if (statSync(bridge).mtimeMs < statSync(resolve('src/main/mcp-servers/http-bridge.ts')).mtimeMs) throw new Error('MCP bridge output is stale. Run pnpm build before this test.')
    directory = mkdtempSync(join(tmpdir(), '20x-mcp-synthetic-'))
    marker = join(directory, 'processes.jsonl')
    if (process.env.TWENTYX_MCP_TEST_NODE) expect((await primeMcpWorkerRuntime())?.execPath).toBe(process.env.TWENTYX_MCP_TEST_NODE)
    await startMcpAuthProxy()
  })
  afterEach(async () => {
    for (const client of clients.splice(0)) await client.close()
    mcpSessionRegistry.revokeAll()
    await stopMcpAuthProxy()
    for (const file of privateFiles.splice(0)) file.dispose()
    if (directory) rmSync(directory, { recursive: true, force: true })
  })
  const records = (): Array<{ kind: string; pid?: number; ppid?: number; name?: string }> => existsSync(marker)
    ? readFileSync(marker, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : []
  function register(task = 'synthetic-task', idleMs?: number, maxConnections?: number, disconnectGraceMs?: number) {
    const credential = mcpSessionRegistry.issue({ agentId: 'synthetic', taskId: task,
      scope: { taskId: task, parentTaskId: null, artifactTaskId: task } })
    const url = registerMcpCommandTarget(credential.sessionId, 'synthetic-command', { command: process.execPath,
      args: [fixture, marker], cwd: directory,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', SYNTHETIC_MCP_ENV: 'synthetic-env', SYNTHETIC_SECRET_KEY: 'synthetic-secret' }
    }, { workerPath: worker, idleMs, maxConnections, disconnectGraceMs })!
    return { credential, url }
  }
  async function connect(url: string, authorization: string, useBridge = false, noGet = false): Promise<Client> {
    const client = new Client({ name: 'synthetic-client', version: '1' }, { capabilities: {
      roots: {}, sampling: {}, elicitation: { form: {} }
    } })
    client.onerror = () => undefined
    client.setRequestHandler('roots/list', async () => ({ roots: [{ uri: 'file:///synthetic' }] }))
    client.setRequestHandler('sampling/createMessage', async () => ({ role: 'assistant', model: 'synthetic', content: { type: 'text', text: 'synthetic sample' } }))
    client.setRequestHandler('elicitation/create', async () => ({ action: 'accept', content: { answer: 'synthetic answer' } }))
    if (useBridge) {
      const file = writePrivateMcpConfig({ url, headers: { Authorization: authorization } })
      privateFiles.push(file)
      const runtime = (await primeMcpWorkerRuntime())!
      const standalone = join(directory, 'standalone-bridge.cjs')
      copyFileSync(bridge, standalone)
      await client.connect(new StdioClientTransport({ command: runtime.execPath, args: [standalone, file.path],
        env: runtime.env as Record<string, string> }))
    } else {
      await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { Authorization: authorization } }, ...(noGet ? { fetch: async (input: Parameters<typeof fetch>[0], init?: RequestInit) => init?.method === 'GET' ? new Response(null, { status: 405 }) : fetch(input, init) } : {}) }))
    }
    clients.push(client)
    return client
  }

  it('ignores banners, non-RPC JSON and batch lines without killing its server', async () => {
    const { credential, url } = register()
    const client = await connect(url, credential.authorization)
    expect(JSON.stringify(await client.callTool({ name: 'stdout-noise', arguments: {} }))).toContain('noise survived')
    expect(JSON.stringify(await client.callTool({ name: 'echo', arguments: {} }))).toContain('synthetic-env')
    expect(records().filter(row => row.kind === 'start')).toHaveLength(1)
  })

  it('starts nothing at registration, starts once on first MCP use, and stops descendants at session end', async () => {
    const { credential, url } = register()
    expect(existsSync(marker)).toBe(false)
    const refused = await fetch(url, { method: 'POST', body: '{}' })
    expect(refused.status).toBe(401)
    expect(existsSync(marker)).toBe(false)
    const client = await connect(url, credential.authorization)
    const results = await Promise.all(Array.from({ length: 8 }, () => client.callTool({ name: 'echo', arguments: { message: 'synthetic' } })))
    expect(results.every(result => JSON.stringify(result).includes('synthetic-env'))).toBe(true)
    expect(records().filter(row => row.kind === 'start')).toHaveLength(1)
    await client.callTool({ name: 'orphan', arguments: {} })
    const pids = records().flatMap(row => row.pid ? [row.pid] : [])
    expect(pids.every(alive)).toBe(true)
    mcpSessionRegistry.revoke(credential.sessionId)
    await waitForMcpSessionCleanup(credential.sessionId)
    await until(() => pids.every(pid => !alive(pid)))
  })

  it.each([false, true])('passes roots, sampling, elicitation, progress, and cancellation (stdio bridge=%s)', async useBridge => {
    const { credential, url } = register()
    const client = await connect(url, credential.authorization, useBridge)
    const roundtrip = await client.callTool({ name: 'roundtrip', arguments: {} })
    expect(JSON.stringify(roundtrip)).toContain('synthetic sample')
    expect(JSON.stringify(roundtrip)).toContain('synthetic answer')
    expect(JSON.stringify(roundtrip)).toContain('file:///synthetic')
    const progress: number[] = []
    const wire: string[] = []
    const transport = client.transport!
    const dispatch = transport.onmessage!
    let incoming = Promise.resolve()
    // The pinned SDK defers notification handlers but handles replies inline.
    // Keep a coalesced stdio read from removing the callback before it runs.
    // The separate wire assertion still detects dropped or reordered progress.
    transport.onmessage = (message, extra) => {
      if ('method' in message && message.method === 'notifications/progress') wire.push('progress')
      else if ('result' in message) wire.push('result')
      incoming = incoming.then(() => { dispatch(message, extra) })
    }
    await client.callTool({ name: 'progress', arguments: {} }, { onprogress: value => progress.push(value.progress) })
    expect(wire.indexOf('progress')).toBeGreaterThanOrEqual(0)
    expect(wire.indexOf('progress')).toBeLessThan(wire.indexOf('result'))
    expect(progress).toContain(1)
    let notifications = 0
    client.setNotificationHandler('notifications/tools/list_changed', () => { notifications++ })
    await client.callTool({ name: 'notify', arguments: {} })
    await until(() => notifications > 0)
    const controller = new AbortController()
    const slow = client.callTool({ name: 'slow', arguments: {} }, { signal: controller.signal })
    const rejected = expect(slow).rejects.toBeDefined()
    await until(() => records().some(row => row.kind === 'request' && row.name === 'slow'))
    controller.abort()
    await rejected
    await until(() => records().some(row => row.kind === 'cancelled'))
  })

  it('keeps processes separate between sessions; stopping one leaves the other usable', async () => {
    const a = register('synthetic-a')
    const b = register('synthetic-b')
    const first = await connect(a.url, a.credential.authorization)
    const second = await connect(b.url, b.credential.authorization)
    expect(records().filter(row => row.kind === 'start')).toHaveLength(2)
    mcpSessionRegistry.revoke(a.credential.sessionId)
    await waitForMcpSessionCleanup(a.credential.sessionId)
    expect(JSON.stringify(await second.callTool({ name: 'echo', arguments: {} }))).toContain('synthetic-env')
    await first.close()
  })

  it('stops idle commands and lets the ACP bridge make a new connection on its next call', async () => {
    const { credential, url } = register('synthetic-idle', 150)
    const client = await connect(url, credential.authorization, true)
    await client.listTools()
    const oldPid = records().find(row => row.kind === 'start')!.pid!
    await until(() => !alive(oldPid))
    expect(JSON.stringify(await client.callTool({ name: 'echo', arguments: {} }))).toContain('synthetic-env')
    expect(records().filter(row => row.kind === 'start')).toHaveLength(2)
  }, 15000)

  it('keeps a server alive while an out-of-band request waits for its client', async () => {
    const { credential, url } = register('synthetic-wait', 150)
    const client = await connect(url, credential.authorization)
    client.setRequestHandler('roots/list', async () => {
      await new Promise(resolve => setTimeout(resolve, 300))
      return { roots: [] }
    })
    await client.callTool({ name: 'asynchronous-request', arguments: {} })
    await until(() => records().some(row => row.kind === 'client-answered'))
    expect(records().filter(row => row.kind === 'start')).toHaveLength(1)
    const pid = records().find(row => row.kind === 'start')!.pid!
    await new Promise(resolve => setTimeout(resolve, 200))
    expect(alive(pid)).toBe(true)
  })

  it.each([false, true])('reaps a disconnected client with an unanswered server request (cap=%s)', async atCap => {
    const { credential, url } = register('synthetic-unanswered', 1000, atCap ? 1 : 16, 100)
    const client = await connect(url, credential.authorization)
    let requested = false
    client.setRequestHandler('roots/list', () => { requested = true; return new Promise(() => undefined) })
    await client.callTool({ name: 'asynchronous-request', arguments: {} })
    await until(() => requested)
    const pid = records().find(row => row.kind === 'start')!.pid!
    await client.transport!.close()
    if (atCap) {
      await new Promise(resolve => setTimeout(resolve, 20))
      const next = await connect(url, credential.authorization)
      expect(JSON.stringify(await next.callTool({ name: 'echo', arguments: {} }))).toContain('synthetic-env')
    }
    await until(() => !alive(pid))
  })

  it.each([false, true])('isolates a second client while the first is active=%s, with a cap', async busy => {
    const { credential, url } = register('synthetic-subagents', 1000, 2)
    const first = await connect(url, credential.authorization)
    const firstController = new AbortController()
    const initialSlow = busy ? first.callTool({ name: 'slow', arguments: {} }, { signal: firstController.signal }) : undefined
    const initialRejected = initialSlow ? expect(initialSlow).rejects.toBeDefined() : undefined
    if (busy) await until(() => records().some(row => row.name === 'slow'))
    const second = await connect(url, credential.authorization)
    if (busy) { firstController.abort(); await initialRejected }
    const firstEcho = await first.callTool({ name: 'echo', arguments: {} })
    const secondEcho = await second.callTool({ name: 'echo', arguments: {} })
    expect(JSON.stringify(firstEcho)).not.toBe(JSON.stringify(secondEcho))
    const controller = new AbortController()
    const slow = first.callTool({ name: 'slow', arguments: {} }, { signal: controller.signal })
    const rejected = expect(slow).rejects.toBeDefined()
    await until(() => records().some(row => row.name === 'slow'))
    expect(JSON.stringify(await second.callTool({ name: 'echo', arguments: {} }))).toContain('synthetic-env')
    const extra = new Client({ name: 'synthetic-extra', version: '1' })
    await expect(extra.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { Authorization: credential.authorization } } }))).rejects.toBeDefined()
    await extra.close()
    controller.abort(); await rejected
    expect(records().filter(row => row.kind === 'start')).toHaveLength(2)
    const session = (first.transport as StreamableHTTPClientTransport).sessionId!
    expect((await fetch(url, { method: 'DELETE', headers: { Authorization: credential.authorization, 'mcp-session-id': session } })).ok).toBe(true)
    const replacement = await connect(url, credential.authorization)
    expect(JSON.stringify(await replacement.callTool({ name: 'echo', arguments: {} }))).toContain('synthetic-env')
    expect(JSON.stringify(await second.callTool({ name: 'echo', arguments: {} }))).toContain('synthetic-env')
  })

  it('reaps a used client closed without DELETE after the GET grace period', async () => {
    const { credential, url } = register('synthetic-abandoned', 1000, 16, 100)
    const client = await connect(url, credential.authorization)
    await client.callTool({ name: 'echo', arguments: {} })
    const pid = records().find(row => row.kind === 'start')!.pid!
    await client.transport!.close()
    await until(() => !alive(pid))
  })

  it('keeps state across a short GET reconnect and never idles a connected used client', async () => {
    const { credential, url } = register('synthetic-reconnect', 60, 16, 2000)
    const client = await connect(url, credential.authorization)
    await client.callTool({ name: 'echo', arguments: {} })
    const session = (client.transport as StreamableHTTPClientTransport).sessionId!
    const pid = records().find(row => row.kind === 'start')!.pid!
    await client.transport!.close()
    const controller = new AbortController()
    const headers = { Authorization: credential.authorization, 'mcp-session-id': session, Accept: 'application/json, text/event-stream' }
    await new Promise(resolve => setTimeout(resolve, 30))
    const events = await fetch(url, { headers, signal: controller.signal })
    expect(events.status).toBe(200)
    try {
      await new Promise(resolve => setTimeout(resolve, 300))
      expect(alive(pid)).toBe(true)
      const reply = await fetch(url, { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 900, method: 'tools/call', params: { name: 'echo', arguments: {} } }) })
      expect(await reply.text()).toContain(String(pid))
      expect(records().filter(row => row.kind === 'start')).toHaveLength(1)
    } finally { controller.abort(); await events.body?.cancel().catch(() => undefined) }
    await until(() => !alive(pid))
  })

  it('pins a long request for a client that never opens GET, then expires its request lease', async () => {
    const { credential, url } = register('synthetic-no-get', 1000, 16, 100)
    const client = await connect(url, credential.authorization, false, true)
    const controller = new AbortController()
    const call = client.callTool({ name: 'slow', arguments: {} }, { signal: controller.signal })
    const rejected = expect(call).rejects.toBeDefined()
    await until(() => records().some(row => row.name === 'slow'))
    const pid = records().find(row => row.kind === 'start')!.pid!
    await new Promise(resolve => setTimeout(resolve, 250))
    expect(alive(pid)).toBe(true)
    controller.abort(); await rejected
    await until(() => !alive(pid))
  })

  it('reclaims the oldest disconnected client at the cap without waiting for its grace timer', async () => {
    const { credential, url } = register('synthetic-cap-reclaim', 1000, 1, 5000)
    const client = await connect(url, credential.authorization)
    await client.callTool({ name: 'echo', arguments: {} })
    const pid = records().find(row => row.kind === 'start')!.pid!
    await client.transport!.close()
    await new Promise(resolve => setTimeout(resolve, 30))
    const replacement = await connect(url, credential.authorization)
    expect(JSON.stringify(await replacement.callTool({ name: 'echo', arguments: {} }))).toContain('synthetic-env')
    expect(alive(pid)).toBe(false)
  })

  it('coalesces concurrent cold-client launches onto one guardian', async () => {
    const { credential, url } = register('synthetic-cold')
    const [first, second] = await Promise.all([connect(url, credential.authorization), connect(url, credential.authorization)])
    await Promise.all([first.callTool({ name: 'echo', arguments: {} }), second.callTool({ name: 'echo', arguments: {} })])
    const starts = records().filter(row => row.kind === 'start')
    expect(starts).toHaveLength(2)
    expect(starts[0].ppid).toBe(starts[1].ppid)
  })

  it('keeps a tool-used process alive past the discovery idle limit', async () => {
    const { credential, url } = register('synthetic-retained', 100)
    const client = await connect(url, credential.authorization)
    await client.callTool({ name: 'echo', arguments: {} })
    const pid = records().find(row => row.kind === 'start')!.pid!
    await new Promise(resolve => setTimeout(resolve, 250))
    expect(alive(pid)).toBe(true)
    await client.callTool({ name: 'echo', arguments: {} })
    expect(records().filter(row => row.kind === 'start')).toHaveLength(1)
  })

  it('does not treat a resource read as discovery-only activity', async () => {
    const { credential, url } = register('synthetic-resource', 100)
    const client = await connect(url, credential.authorization)
    await client.readResource({ uri: 'synthetic://resource' })
    const pid = records().find(row => row.kind === 'start')!.pid!
    await new Promise(resolve => setTimeout(resolve, 250))
    expect(alive(pid)).toBe(true)
  })

  it('returns bounded, redacted stderr after a command crash', async () => {
    const { credential, url } = register()
    const client = await connect(url, credential.authorization)
    try {
      await client.callTool({ name: 'diagnostic-crash', arguments: {} })
      throw new Error('Expected a command failure')
    } catch (error) {
      expect(String(error)).toContain('synthetic startup failed')
      expect(String(error)).toContain('[redacted]')
      expect(String(error)).not.toContain('synthetic-secret')
    }
  })

  it('reports a crash without replaying the call, then accepts a new MCP connection', async () => {
    const { credential, url } = register()
    const client = await connect(url, credential.authorization)
    await expect(client.callTool({ name: 'crash', arguments: {} })).rejects.toBeDefined()
    const next = await connect(url, credential.authorization)
    expect(JSON.stringify(await next.callTool({ name: 'echo', arguments: {} }))).toContain('synthetic-env')
    expect(records().filter(row => row.kind === 'start')).toHaveLength(2)
  })

  it('cleans up the guardian and server tree if its host is killed', async () => {
    const host = fork(resolve('test/fixtures/mcp/guardian-host.mjs'), [worker, fixture, marker, directory], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, stdio: ['ignore', 'ignore', 'ignore', 'ipc']
    })
    try {
    const [pids] = await once(host, 'message') as [{ worker: number; server: number }]
    await until(() => records().some(row => row.kind === 'grandchild'))
    const grandchild = records().find(row => row.kind === 'grandchild')!.pid!
    host.kill('SIGKILL')
    await once(host, 'exit')
    await until(() => !alive(pids.worker) && !alive(pids.server) && !alive(grandchild))
    } finally { if (host.exitCode === null && host.signalCode === null) host.kill('SIGKILL') }
  })
})
