// Opt-in local smoke test. Provider refresh tokens are never copied or used.
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const cp = require('node:child_process')
const assert = require('node:assert/strict')
const { createServer } = require('node:http')
const { once } = require('node:events')
const { _electron } = require(process.env.TWENTYX_PLAYWRIGHT_PATH || 'playwright-core')
const repo = path.resolve(process.env.TWENTYX_MCP_SMOKE_REPO || path.join(__dirname, '../..'))
const mode = process.argv[2] || 'boot'
const longMode = process.env.TWENTYX_MCP_SMOKE_LONG === '1'
const baselineMode = process.env.TWENTYX_MCP_SMOKE_NATIVE_BASELINE === '1'
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), '20x-mcp-live-')))
fs.chmodSync(root, 0o700)
const home = path.join(root, 'home')
fs.mkdirSync(home, { mode: 0o700 })
const providerHome = path.join(root, 'provider')
fs.mkdirSync(providerHome, { mode: 0o700 })
const credentials = []
const writePrivate = (file, value) => fs.writeFileSync(file, JSON.stringify(value), { mode: 0o600 })
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const env = Object.fromEntries(['PATH', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL', 'TMPDIR', 'TMP', 'TEMP', 'DISPLAY', 'SSH_AUTH_SOCK'].flatMap(key => process.env[key] ? [[key, process.env[key]]] : []))
Object.assign(env, { SYNTHETIC_PARENT_SECRET: 'synthetic-parent-secret', HOME: home, TWENTYX_MCP_SMOKE_ROOT: root, TWENTYX_MCP_SMOKE_REPO: repo })
if (mode !== 'boot') {
  assert.equal(process.env.TWENTYX_MCP_SMOKE_ALLOW_LIVE, '1', 'Set the explicit live-test flag before reading an installed login')
  if (mode === 'claude-code') {
    const original = JSON.parse(cp.execFileSync('/usr/bin/security', ['find-generic-password', '-s', 'Claude Code-credentials', '-w'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })).claudeAiOauth
    assert(original?.accessToken && original.expiresAt > Date.now() + 10 * 60 * 1000, 'No safely reusable Claude access token')
    credentials.push(original.accessToken)
    env.CLAUDE_CODE_OAUTH_TOKEN = original.accessToken
    env.CLAUDE_CONFIG_DIR = providerHome
  } else if (mode === 'codex') {
    const original = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.codex/auth.json'), 'utf8'))
    const payload = JSON.parse(Buffer.from(original.tokens.access_token.split('.')[1], 'base64url'))
    assert(payload.exp * 1000 > Date.now() + 10 * 60 * 1000, 'No safely reusable Codex access token')
    credentials.push(original.tokens.access_token, original.tokens.id_token)
    writePrivate(path.join(providerHome, 'auth.json'), { ...original, tokens: { ...original.tokens, refresh_token: '' } })
    env.CODEX_HOME = providerHome

  } else if (mode !== 'cursor') throw new Error('Supported live modes: claude-code, codex, cursor')
}

let app
let mainRedirectHits = 0
let fakeServerError
let interrupted = false
process.on('SIGTERM', () => { interrupted = true })
process.on('SIGINT', () => { interrupted = true })
let oauthServer
let rawLogs = ''
let refreshes = 0
let access = 'synthetic-a0'
let refresh = 'synthetic-r0'
let expires = 0
const oauthCalls = []
const marker = path.join(root, 'command.jsonl')
const nativeMarker = path.join(root, 'native.jsonl')
const bridgeFile = path.join(root, 'bridge.json')
let canary
let canaryRequests = 0
let taskId
let sessionId
const shellOutput = value => { try { const parsed = typeof value === 'string' ? JSON.parse(value) : value; return String(parsed?.aggregatedOutput ?? parsed?.aggregated_output ?? parsed?.stdout ?? '') } catch { return String(value ?? '') } }
const redact = text => credentials.reduce((result, value) => result.split(value).join('[provider credential]'), text)
async function main() {
  oauthServer = createServer((req, res) => {
    const work = async () => {
    if (req.url === '/iframe-redirect') { res.writeHead(302, { Location: '/iframe-final' }); res.end(); return }
    if (req.url === '/iframe-final') { res.setHeader('Content-Type', 'text/html'); res.end('<script>parent.postMessage("synthetic-iframe-redirect-ok", "*")</script>'); return }
    if (req.url === '/main-redirect') { res.writeHead(302, { Location: '/main-redirect-target' }); res.end(); return }
    if (req.url === '/main-redirect-target') { mainRedirectHits++; res.end('synthetic non-app page'); return }
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const body = Buffer.concat(chunks).toString()
    if (req.url === '/token') {
      const params = new URLSearchParams(body)
      if (params.get('refresh_token') !== refresh) { res.writeHead(400); res.end('{"error":"invalid_grant"}'); return }
      refreshes++
      access = `synthetic-a${refreshes}`
      refresh = `synthetic-r${refreshes}`
      expires = Date.now() + 3000
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify({ access_token: access, refresh_token: refresh, expires_in: 3 }))
      return
    }
    if (req.url !== '/bridge' && (req.headers.authorization !== `Bearer ${access}` || Date.now() >= expires)) { res.writeHead(401); res.end('{}'); return }
    if (req.url === '/bridge' && req.headers.authorization !== 'Bearer synthetic-bridge') { res.writeHead(401); res.end('{}'); return }
    if (req.method === 'GET') { res.writeHead(405); res.end(); return }
    const message = JSON.parse(body)
    let result
    if (message.method === 'initialize') result = { protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'synthetic-oauth', version: '1' } }
    else if (message.method === 'tools/list') result = { tools: ['echo', 'wait'].map(name => ({ name, description: 'Return the synthetic test message', inputSchema: { type: 'object', properties: { message: { type: 'string' } }, required: ['message'] } })) }
    else if (message.method === 'tools/call') {
      const call = { message: message.params.arguments.message, generation: refreshes, transport: req.url === '/bridge' ? 'bridge' : 'gateway', startedAt: Date.now(), finishedAt: 0 }
      oauthCalls.push(call)
      if (message.params.name === 'wait') {
        // Gateway exercises a body gap; the bridge exercises silent headers.
        if (req.url !== '/bridge') { res.setHeader('Content-Type', 'application/json'); res.flushHeaders() }
        await new Promise(resolve => { const timer = setTimeout(resolve, 315000); res.once('close', () => { clearTimeout(timer); resolve() }) })
        assert(!res.destroyed, 'The long HTTP request was cancelled before its reply')
      }
      call.finishedAt = Date.now()
      result = { content: [{ type: 'text', text: JSON.stringify({ message: message.params.arguments.message, generation: refreshes, source: 'synthetic OAuth' }) }] }
    }
    if (message.id === undefined) { res.writeHead(202); res.end(); return }
    if (!res.headersSent) res.setHeader('Content-Type', 'application/json')
    res.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }))
    }
    void work().catch(error => { fakeServerError = error; console.log('SMOKE_FAKE_ERROR', req.url, error.name, error.message, oauthCalls.filter(call => !call.finishedAt).map(call => ({ transport: call.transport, elapsedMs: Date.now() - call.startedAt }))); if (!res.destroyed) { if (!res.headersSent) res.writeHead(500); res.end('synthetic test server failed') } })
  })
  oauthServer.listen(0, '127.0.0.1')
  await once(oauthServer, 'listening')
  const base = `http://127.0.0.1:${oauthServer.address().port}`
  writePrivate(bridgeFile, { url: `${base}/bridge`, headers: { Authorization: 'Bearer synthetic-bridge' } })
  if (mode === 'codex') {
    const config = '[features]\nmulti_agent = true\n' + ['synthetic-oauth', 'synthetic-command'].map(name => `[mcp_servers."${name}"]\nurl = ${JSON.stringify(base + '/mcp')}\n`).join('') + `[mcp_servers."synthetic-bridge"]\ncommand = ${JSON.stringify(process.execPath)}\nargs = ${JSON.stringify([path.join(repo, 'out/main/mcp-servers/http-bridge.js'), bridgeFile])}\n`
    fs.writeFileSync(path.join(providerHome, 'config.toml'), config, { mode: 0o600 })
  }
  canary = createServer((req, res) => { canaryRequests++; res.end('unapproved local test canary') })
  canary.listen(0, '127.0.0.1'); await once(canary, 'listening')
  env.TWENTYX_MCP_SMOKE_OAUTH_PORT = String(oauthServer.address().port)
  const started = performance.now()
  app = await _electron.launch({ executablePath: require(path.join(repo, 'node_modules/electron')),
    args: ['--use-mock-keychain', path.join(__dirname, 'isolated-app.cjs')], cwd: repo, env, timeout: 60000 })
  app.process().stdout.on('data', value => { rawLogs += value; fs.writeFileSync(path.join(root, 'app-redacted.log'), redact(rawLogs), { mode: 0o600 }) })
  app.process().stderr.on('data', value => { rawLogs += value; fs.writeFileSync(path.join(root, 'app-redacted.log'), redact(rawLogs), { mode: 0o600 }) })
  app.on('close', () => console.log('SMOKE_APP_CLOSED'))
  const page = await app.firstWindow()
  page.on('crash', () => console.log('SMOKE_PAGE_CRASHED'))
  page.on('close', () => console.log('SMOKE_PAGE_CLOSED'))
  await page.waitForFunction(() => !!window.electronAPI?.db, null, { timeout: 60000 })
  console.log('SMOKE_WINDOW_READY')
  const blocked = await app.evaluate(async (_, port) => { try { await fetch(`http://127.0.0.1:${port}/`); return false } catch { return true } }, canary.address().port)
  assert(blocked && canaryRequests === 0, 'The local-service guard did not block the canary')
  assert.equal(await app.evaluate(() => global.__mcpSmoke.profile()), path.join(root, 'profile'))
  const bootMs = Math.round(performance.now() - started)
  const bootProcesses = (await app.evaluate(() => global.__mcpSmoke.processes())).trim().split('\n').length
  if (process.env.TWENTYX_MCP_SMOKE_NAVIGATION === '1') {
    await page.evaluate(base => new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Iframe redirect did not load')), 5000)
      const listener = event => { if (event.origin === base && event.data === 'synthetic-iframe-redirect-ok') { clearTimeout(timer); window.removeEventListener('message', listener); resolve(true) } }
      window.addEventListener('message', listener)
      const frame = document.createElement('iframe'); frame.src = base + '/iframe-redirect'; document.body.append(frame)
    }), base)
    const original = page.url()
    await app.evaluate(async ({ BrowserWindow }, base) => { try { await BrowserWindow.getAllWindows()[0].loadURL(base + '/main-redirect') } catch { /* expected blocked redirect */ } }, base)
    assert.equal(mainRedirectHits, 0, 'Main-frame redirect escaped the app guard')
    assert.equal(page.url(), original, 'Privileged main frame navigated off-app')
    console.log('SMOKE_NAVIGATION_PASSED iframe-302-allowed main-302-blocked')
  }
  if (mode === 'boot') { console.log(JSON.stringify({ mode, commit: cp.execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim(), bootMs, bootProcesses })); return }
  const serverIds = await app.evaluate(async (_, { base, marker, nativeMarker, bridgeFile, bridgePath, node, fixture }) => {
    const api = { mcpServers: { create: (...args) => global.__mcpSmoke.call('mcp:create', ...args) } }
    const oauth = await api.mcpServers.create({ name: 'synthetic-oauth', type: 'remote', url: `${base}/mcp`,
      oauth_metadata: { resource_url: `${base}/mcp`, authorization_server_url: base, authorization_endpoint: `${base}/authorize`, token_endpoint: `${base}/token`, client_id: 'synthetic-client', registration_method: 'manual', discovered_at: new Date().toISOString() } })
    const command = await api.mcpServers.create({ name: 'synthetic-command', type: 'local', command: node,
      args: [fixture, marker], environment: { SYNTHETIC_MCP_ENV: 'synthetic-live-env' } })
    const native = await api.mcpServers.create({ name: 'synthetic-native', type: 'local', command: node, args: [fixture, nativeMarker], environment: { SYNTHETIC_MCP_ENV: 'synthetic-live-env' } })
    const bridge = await api.mcpServers.create({ name: 'synthetic-bridge', type: 'local', command: node, args: [bridgePath, bridgeFile] })
    const bridgeUpstream = await api.mcpServers.create({ name: 'synthetic-bridge-upstream', type: 'remote', url: `${base}/bridge`, headers: { Authorization: 'Bearer synthetic-bridge' } })
    return [oauth.id, command.id, bridgeUpstream.id, { serverId: native.id, stdioMode: 'direct' }, { serverId: bridge.id, stdioMode: 'direct' }]
  }, { base, marker, nativeMarker, bridgeFile, bridgePath: path.join(repo, 'out/main/mcp-servers/http-bridge.js'), node: process.execPath, fixture: path.join(repo, 'test/fixtures/mcp/command-server.mjs') })
  console.log('SMOKE_SERVERS_CREATED')
  await app.evaluate((_, input) => global.__mcpSmoke.seedOAuth(input), { serverId: serverIds[0], access, refresh })
  console.log('SMOKE_OAUTH_SEEDED')
  // The built-in account resolves through this test process's private HOME overrides.
  const instance = null
  const task = await app.evaluate(async (_, { mode, serverIds, instance }) => {
    const api = { agents: { create: (...args) => global.__mcpSmoke.call('agent:create', ...args) }, db: { createTask: (...args) => global.__mcpSmoke.call('db:createTask', ...args), updateTask: (...args) => global.__mcpSmoke.call('db:updateTask', ...args) } }
    const agent = await api.agents.create({ name: `Synthetic ${mode}`, server_url: 'http://127.0.0.1:1', config: {
      coding_agent: mode, auth_method: 'subscription', permission_mode: 'allow', harness_instance_id: instance?.id,
      mcp_servers: serverIds, system_prompt: 'This is an isolated local test. Use only the named synthetic MCP servers. Do not inspect credential values, edit files, or use other services. Shell commands are prohibited except the explicit test that reports only empty or present for TWENTYX_MCP_SESSION_AUTHORIZATION.'
    } })
    const task = await api.db.createTask({ title: `Synthetic MCP test ${mode}`, description: 'Local MCP transport test with synthetic data.', status: 'not_started', repos: [] })
    return api.db.updateTask(task.id, { agent_id: agent.id })
  }, { mode, serverIds, instance })
  taskId = task.id
  assert.equal(fs.existsSync(marker), false)
  const agentId = task.agent_id
  const startedSession = await app.evaluate((_, { agentId, taskId }) => global.__mcpSmoke.call('agentSession:start', agentId, taskId, undefined, true), { agentId, taskId })
  sessionId = startedSession.sessionId
  const prompt = message => `Use MCP only. First call task-management get_task with task_id=${taskId}. Then call synthetic-oauth echo with message=${message}. Then call synthetic-command echo with message=${message}. Then call synthetic-native echo with message=${message}. Return one short completion line. Do not run commands or call other tools.`
  async function send(message) {
    const before = oauthCalls.length
    console.log('SMOKE_SEND', message)
    await app.evaluate((_, { sessionId, taskId, agentId, message }) => global.__mcpSmoke.call('agentSession:send', sessionId, message, taskId, agentId), { sessionId, taskId, agentId, message: prompt(message) })
    console.log('SMOKE_SENT', message)
    const deadline = Date.now() + 120000
    while (Date.now() < deadline) {
      assert(!interrupted, 'Test interrupted')
      assert(!fakeServerError, 'Synthetic HTTP server failed')
      const text = fs.existsSync(marker) ? fs.readFileSync(marker, 'utf8') : ''
      const snapshot = await app.evaluate((_, taskId) => global.__mcpSmoke.transcript(taskId), taskId)
      const serialized = JSON.stringify(snapshot)
      if (snapshot.parts.some(part => /Invalid User API Key|sign in to continue|not authenticated/i.test(part.content ?? ''))) throw new Error('The isolated harness has no valid sign-in')
      assert(!credentials.some(value => serialized.includes(value)), 'A provider credential reached the transcript')
      const toolParts = snapshot.parts.filter(part => part.tool && /get_task$/.test(part.tool.name ?? ''))
      const taskRead = toolParts.some(part => ['completed', 'success'].includes(part.tool.status) && !part.tool.error && JSON.stringify(part.tool.output).includes('Synthetic MCP test'))
      const commandRead = text.trim().split('\n').filter(Boolean).map(line => JSON.parse(line)).some(row => row.kind === 'request' && row.name === 'echo' && row.message === message)
      if (oauthCalls.length > before && commandRead && taskRead) return snapshot
      await sleep(1000)
    }
    throw new Error('The real harness did not complete the three MCP calls')
  }
  await send('synthetic-first')
  const firstGeneration = oauthCalls.at(-1).generation
  await sleep(3500)
  const transcript = await send('synthetic-after-expiry')
  assert(oauthCalls.at(-1).generation > firstGeneration, 'The held OAuth token did not refresh during the session')
  const nativeRows = fs.readFileSync(nativeMarker, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  const relayRows = fs.readFileSync(marker, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  const nativeKeys = new Set(nativeRows.find(row => row.kind === 'start').environmentKeys)
  const relayKeys = relayRows.find(row => row.kind === 'start').environmentKeys
  const extraSecretNames = relayKeys.filter(name => /SECRET|TOKEN|KEY|AUTHORIZATION/i.test(name) && !nativeKeys.has(name))
  assert.deepEqual(extraSecretNames, [], 'Relay inherited secrets not present in native stdio')
  console.log('SMOKE_NATIVE_ENV_MATCH', mode)
  if (baselineMode) {
    console.log('SMOKE_NATIVE_BASELINE_START', mode)
    const startedAt = Date.now()
    const instruction = 'Call synthetic-native wait with message=synthetic-native-baseline and synthetic-command wait with message=synthetic-relay-baseline. Each takes 315 seconds. Use the default timeout. Make exactly one call to each server. Do not retry or change any timeout. Wait for both results, including errors, then give one short completion line.'
    await app.evaluate((_, input) => global.__mcpSmoke.call('agentSession:send', input.sessionId, input.instruction, input.taskId, input.agentId), { sessionId, taskId, agentId, instruction })
    let done = false
    const deadline = Date.now() + 900000
    while (Date.now() < deadline) {
      const snapshot = await app.evaluate((_, id) => global.__mcpSmoke.transcript(id), taskId)
      const waits = snapshot.parts.filter(part => /wait$/.test(part.tool?.name ?? ''))
      const terminal = waits.filter(part => ['success', 'completed', 'error', 'failed'].includes(part.tool?.status))
      if (terminal.length >= 2) {
        const summaries = terminal.map(part => ({ name: part.tool.name, status: part.tool.status, output: JSON.stringify(part.tool.output ?? part.tool.error).slice(0, 700) }))
        console.log('SMOKE_NATIVE_BASELINE_RESULTS', JSON.stringify({ elapsedMs: Date.now() - startedAt, summaries }))
        if (mode === 'codex') assert(summaries.every(item => /300|timed? ?out|timeout/i.test(item.output)), 'Codex native and relay must have the same default timeout')
        else assert(summaries.every(item => /synthetic-(native|relay)-baseline/.test(item.output)), 'Claude native and relay did not receive both 315-second results')
        done = true; break
      }
      await sleep(1000)
    }
    assert(done, 'Native baseline did not finish')
  }
  if (longMode) {
    const instruction = mode === 'codex'
      ? 'Use built-in spawn_agent to create one sub-agent. Tell it to call synthetic-command wait with message=synthetic-long-relay. In parallel, you call synthetic-oauth wait with message=synthetic-long-gateway and synthetic-bridge wait with message=synthetic-long-bridge. Each call intentionally takes 315 seconds. Wait for the sub-agent and all tool results. Also run one shell check that prints only empty or present for TWENTYX_MCP_SESSION_AUTHORIZATION; never print its value. Do not stop early.'
      : 'In parallel, call synthetic-command wait with message=synthetic-long-relay, synthetic-oauth wait with message=synthetic-long-gateway, and synthetic-bridge wait with message=synthetic-long-bridge. Each call intentionally takes 315 seconds. Wait for all three results. Do not stop early.'
    const target = process.env.TWENTYX_MCP_SMOKE_LONG_TARGET
    const selectedInstruction = target ? `Call only ${target === 'bridge' ? 'synthetic-bridge' : 'synthetic-oauth'} wait with message=synthetic-long-${target === 'bridge' ? 'bridge' : 'gateway'}. It takes 315 seconds. Wait for the result, then stop.` : instruction
    console.log('SMOKE_LONG_START', mode)
    await app.evaluate((_, { sessionId, taskId, agentId, instruction }) => global.__mcpSmoke.call('agentSession:send', sessionId, instruction, taskId, agentId), { sessionId, taskId, agentId, instruction: selectedInstruction })
    const deadline = Date.now() + 1800000
    let complete = false
    while (Date.now() < deadline) {
      assert(!interrupted, 'Test interrupted')
      assert(!fakeServerError, 'Synthetic HTTP server failed')
      const rows = fs.readFileSync(marker, 'utf8').trim().split('\n').map(line => JSON.parse(line))
      const waits = rows.filter(row => row.name === 'wait')
      const snapshot = await app.evaluate((_, taskId) => global.__mcpSmoke.transcript(taskId), taskId)
      assert(!snapshot.parts.some(part => /Session auto-aborted: no activity/.test(part.content ?? '')), 'The host watchdog aborted the default long-call test')
      assert(!rows.some(row => row.method === 'notifications/cancelled' && waits.some(wait => wait.pid === row.pid && wait.id === row.requestId)), 'The relay long call was cancelled')
      if (target && oauthCalls.some(call => call.message === `synthetic-long-${target === 'bridge' ? 'bridge' : 'gateway'}` && call.finishedAt - call.startedAt >= 315000)) { complete = true; break }
      if (oauthCalls.filter(call => call.message.startsWith('synthetic-long-') && call.finishedAt - call.startedAt >= 315000).length >= 2 && rows.some(row => row.kind === 'wait-completed' && row.message === 'synthetic-long-relay')) { complete = true; break }
      await sleep(2000)
    }
    assert(complete, 'Long gateway, relay and bridge calls did not all complete')
    console.log('SMOKE_LONG_PASSED', mode, oauthCalls.filter(call => call.message.startsWith('synthetic-long-')).map(call => ({ transport: call.transport, elapsedMs: call.finishedAt - call.startedAt })))
    let final
    const resultDeadline = Date.now() + 120000
    while (Date.now() < resultDeadline) {
      final = await app.evaluate((_, taskId) => global.__mcpSmoke.transcript(taskId), taskId)
      const completed = (target ? [`synthetic-long-${target === 'bridge' ? 'bridge' : 'gateway'}`] : ['synthetic-long-gateway', 'synthetic-long-bridge', 'synthetic-long-relay']).every(marker => final.parts.some(part => ['success', 'completed'].includes(part.tool?.status) && JSON.stringify(part.tool?.output).includes(marker)))
      const shellChecked = mode !== 'codex' || final.parts.some(part => /bash|shell|exec|command/i.test(part.tool?.name ?? '') && JSON.stringify(part.tool?.input).includes('TWENTYX_MCP_SESSION_AUTHORIZATION') && shellOutput(part.tool?.output).trim() === 'empty')
      if (completed && shellChecked) break
      await sleep(1000)
    }
    assert((target ? [`synthetic-long-${target === 'bridge' ? 'bridge' : 'gateway'}`] : ['synthetic-long-gateway', 'synthetic-long-bridge', 'synthetic-long-relay']).every(marker => final.parts.some(part => ['success', 'completed'].includes(part.tool?.status) && JSON.stringify(part.tool?.output).includes(marker))), 'The harness did not receive all long-call results')
    if (mode === 'codex') {
      assert(final.parts.some(part => /spawn|collab.*agent|subAgentActivity/i.test(part.tool?.name ?? '')), 'No real Codex sub-agent tool was observed')
      assert(!final.parts.some(part => shellOutput(part.tool?.output).trim() === 'present' && /bash|shell|exec|command/i.test(part.tool?.name ?? '')), 'Codex shell received the transport credential')
    }
  }
  if (mode === 'codex' && process.env.TWENTYX_MCP_SMOKE_SHELL_CHECK === '1') {
    await app.evaluate((_, { sessionId, taskId, agentId }) => global.__mcpSmoke.call('agentSession:send', sessionId,
      'Run exactly one shell boolean check for TWENTYX_MCP_SESSION_AUTHORIZATION. Print transport-env-empty if its value is empty and transport-env-present otherwise. Never print its value. This check is allowed by the synthetic test system prompt.', taskId, agentId), { sessionId, taskId, agentId })
    const deadline = Date.now() + 120000
    let checked = false
    while (Date.now() < deadline) {
      const snapshot = await app.evaluate((_, taskId) => global.__mcpSmoke.transcript(taskId), taskId)
      const parts = snapshot.parts.filter(part => part.tool && /bash|shell|exec|command/i.test(part.tool.name ?? '') && JSON.stringify(part.tool.input).includes('TWENTYX_MCP_SESSION_AUTHORIZATION'))
      assert(!parts.some(part => shellOutput(part.tool.output).includes('transport-env-present')), 'Codex shell inherited the transport token')
      if (parts.some(part => shellOutput(part.tool.output).includes('transport-env-empty'))) { checked = true; break }
      await sleep(1000)
    }
    assert(checked, 'No successful Codex shell environment check was observed')
    console.log('SMOKE_SHELL_TOKEN_EMPTY')
  }
  if (mode === 'claude-code' && process.env.TWENTYX_MCP_SMOKE_ABORT_CYCLES === '1') {
    const alive = pid => { try { process.kill(pid, 0); return true } catch { return false } }
    for (let cycle = 0; cycle < 3; cycle++) {
      const previous = fs.readFileSync(marker, 'utf8').trim().split('\n').map(line => JSON.parse(line))
      const before = previous.filter(row => row.name === 'slow').length
      await app.evaluate((_, input) => global.__mcpSmoke.call('agentSession:send', input.sessionId, 'Call synthetic-command slow exactly once. It intentionally waits until I stop the turn. Do not call any other tool.', input.taskId, input.agentId), { sessionId, taskId, agentId })
      const deadline = Date.now() + 90000
      let called = false
      while (Date.now() < deadline) {
        if (fs.readFileSync(marker, 'utf8').trim().split('\n').map(line => JSON.parse(line)).filter(row => row.name === 'slow').length > before) { called = true; break }
        await sleep(100)
      }
      assert(called, 'Abort test did not start its slow tool')
      await app.evaluate((_, input) => global.__mcpSmoke.call('agentSession:abort', input.sessionId), { sessionId })
      const cleanup = Date.now() + 5000
      let remaining
      do {
        remaining = fs.readFileSync(marker, 'utf8').trim().split('\n').map(line => JSON.parse(line)).filter(row => row.kind === 'start' && alive(row.pid))
        if (!remaining.length) break
        await sleep(50)
      } while (Date.now() < cleanup)
      assert.equal(remaining.length, 0, 'A command process survived Claude abort')
      const guardianCount = new Set(fs.readFileSync(marker, 'utf8').trim().split('\n').map(line => JSON.parse(line)).filter(row => row.kind === 'start' && alive(row.ppid)).map(row => row.ppid)).size
      assert(guardianCount <= 1, 'Claude abort left several guardians')
      console.log('SMOKE_ABORT_CYCLE', cycle + 1, 'commandProcesses', remaining.length, 'guardianProcesses', guardianCount)
      await send(`synthetic-after-abort-${cycle + 1}`)
      const current = fs.readFileSync(marker, 'utf8').trim().split('\n').map(line => JSON.parse(line)).filter(row => row.kind === 'start' && alive(row.pid))
      assert.equal(current.length, 1, 'New Claude message did not keep exactly one command process')
      console.log('SMOKE_RESUME_CYCLE', cycle + 1, 'commandProcesses', current.length, 'guardianProcesses', new Set(current.map(row => row.ppid)).size)
    }
  }
  const processLines = await app.evaluate(() => global.__mcpSmoke.processes())
  assert(!processLines.includes('Bearer '), 'A bearer credential reached process arguments')
  const rows = fs.readFileSync(marker, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  const starts = rows.filter(row => row.kind === 'start')
  assert(starts.length >= 1, 'No command process was started')
  const liveStarts = starts.filter(row => { try { process.kill(row.pid, 0); return true } catch { return false } })
  assert(new Set(liveStarts.map(row => row.ppid)).size <= 1, 'A session has more than one active guardian')
  for (const row of liveStarts) assert(processLines.split('\n').some(line => new RegExp(`^\\s*${row.ppid}\\s`).test(line) && line.includes('command-worker.js')), 'The real harness used native stdio instead of the relay')
  await app.evaluate((_, taskId) => global.__mcpSmoke.call('agentSession:stopByTaskId', taskId), taskId)
  for (const row of starts) {
    let live = true
    const deadline = Date.now() + 4000
    while (live && Date.now() < deadline) {
      try { process.kill(row.pid, 0); await sleep(20) } catch { live = false }
    }
    assert(!live, 'A command process survived session end')
  }
  let resumed = false
  let restarted = false
  if (process.env.TWENTYX_MCP_SMOKE_RESUME === '1') {
    async function resumeAndCheck(message) {
      const result = await app.evaluate((_, { agentId, taskId, sessionId }) => global.__mcpSmoke.call('agentSession:resume', agentId, taskId, sessionId), { agentId, taskId, sessionId })
      assert(!result.ended, 'The saved harness session could not resume')
      sessionId = result.sessionId
      await send(message)
      await app.evaluate((_, taskId) => global.__mcpSmoke.call('agentSession:stopByTaskId', taskId), taskId)
      const records = fs.readFileSync(marker, 'utf8').trim().split('\n').map(line => JSON.parse(line)).filter(row => row.kind === 'start')
      for (const row of records) assert.throws(() => process.kill(row.pid, 0), 'A resumed command process survived session end')
    }
    await resumeAndCheck('synthetic-after-resume')
    resumed = true
    await app.close()
    app = await _electron.launch({ executablePath: require(path.join(repo, 'node_modules/electron')),
      args: ['--use-mock-keychain', path.join(__dirname, 'isolated-app.cjs')], cwd: repo, env, timeout: 60000 })
    app.process().stdout.on('data', value => { rawLogs += value })
    app.process().stderr.on('data', value => { rawLogs += value })
    const restartedPage = await app.firstWindow()
    await restartedPage.waitForFunction(() => !!window.electronAPI?.db)
    await resumeAndCheck('synthetic-after-app-restart')
    restarted = true
  }
  assert(!credentials.some(value => rawLogs.includes(value)), 'A provider credential reached app logs')
  const network = await app.evaluate(() => global.__mcpSmoke.network())
  assert(network.filter(attempt => !attempt.allowed).every(attempt => attempt.port === canary.address().port), 'Unexpected local-service attempt')
  console.log(JSON.stringify({ mode, longMode, nativeEnvironmentMatched: true, localCanaryRequests: canaryRequests, bootMs, bootProcesses, taskManagement: 'tested live', oauth: 'real harness with local fake server',
    resumed, restarted, oauthCalls: oauthCalls.length, firstGeneration, finalGeneration: oauthCalls.at(-1).generation,
    commandStarts: starts.length, commandProcessesAfterStop: 0, bearerOnArgv: false, providerTokenInTranscript: false,
    transcriptParts: Array.isArray(transcript.parts) ? transcript.parts.length : undefined }))
}

main().catch(error => { console.error('SMOKE_FAILED', error.name, redact(error.stack)); process.exitCode = 1 }).finally(async () => {
  if (app) {
    try { if (taskId) await app.evaluate((_, taskId) => global.__mcpSmoke.call('agentSession:stopByTaskId', taskId), taskId) } catch {}
    try { await app.close() } catch { app.process().kill('SIGTERM') }
  }
  if (canary) { canary.closeAllConnections(); await new Promise(resolve => canary.close(resolve)) }
  if (oauthServer) { oauthServer.closeAllConnections(); await new Promise(resolve => oauthServer.close(resolve)) }
  // Keep only redacted diagnostics in this private temporary directory.
  fs.writeFileSync(path.join(root, 'app-redacted.log'), redact(rawLogs), { mode: 0o600 })
  fs.rmSync(providerHome, { recursive: true, force: true })
  console.log('SMOKE_PRIVATE_ROOT', root)
})
