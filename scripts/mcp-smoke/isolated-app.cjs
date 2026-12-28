// Test entry only. It does not ship in the application build.
const { app, safeStorage, ipcMain, BrowserWindow, session } = require('electron')
const fs = require('node:fs')
const path = require('node:path')
const cp = require('node:child_process')
const net = require('node:net')
const assert = require('node:assert/strict')
// Route the bridge fixture through its own authenticated host gateway entry.
const write = fs.writeFileSync.bind(fs)
fs.writeFileSync = function (file, data, options) {
  if (typeof file === 'string' && path.basename(file) === 'config.json' && path.basename(path.dirname(file)).startsWith('20x-mcp-')) {
    try {
      const upstream = JSON.parse(String(data)).mcpServers?.['synthetic-bridge-upstream']
      if (upstream) write(path.join(process.env.TWENTYX_MCP_SMOKE_ROOT, 'bridge.json'), JSON.stringify({ url: upstream.url, headers: upstream.headers }), { mode: 0o600 })
    } catch { /* not a fixture MCP configuration */ }
  }
  return write(file, data, options)
}
const root = process.env.TWENTYX_MCP_SMOKE_ROOT
assert(root && path.isAbsolute(root) && path.basename(root).startsWith('20x-mcp-live-'))
const profile = path.join(root, 'profile')
for (const directory of [profile, path.join(root, 'chromium'), path.join(root, 'home'), path.join(root, 'logs')]) fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
app.setName('20x MCP local test')
app.setPath('userData', profile)
app.setPath('sessionData', path.join(root, 'chromium'))
app.setPath('home', path.join(root, 'home'))
app.setAppLogsPath(path.join(root, 'logs'))
app.commandLine.appendSwitch('user-data-dir', profile)

// Keep the real mobile listener's code path, but allocate a separate test port.
const allowedPorts = new Set([Number(process.env.TWENTYX_MCP_SMOKE_OAUTH_PORT)])
const networkAttempts = []
function checkLocal(host, port) {
  if (['localhost', '127.0.0.1', '::1', '[::1]', '::ffff:127.0.0.1'].includes(host)) {
    const allowed = allowedPorts.has(Number(port))
    networkAttempts.push({ port: Number(port), allowed })
    if (!allowed) throw new Error('Isolated test refused an existing local service')
  }
}
const originalFetch = global.fetch
global.fetch = function (input, init) {
  const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url)
  checkLocal(url.hostname, url.port || (url.protocol === 'https:' ? 443 : 80))
  return originalFetch(input, init).catch(error => { console.log('SMOKE_FETCH_ERROR', error.name, error.cause?.code); throw error })
}
app.whenReady().then(() => session.defaultSession.webRequest.onBeforeRequest((details, done) => {
  try { const url = new URL(details.url); if (/^https?:$|^wss?:$/.test(url.protocol)) checkLocal(url.hostname, url.port || 80); done({}) }
  catch { done({ cancel: true }) }
}))
const serverEmit = require('node:http').Server.prototype.emit
require('node:http').Server.prototype.emit = function (event, ...args) {
  if (event === 'request') {
    const [request, response] = args
    response.once('finish', () => console.log('SMOKE_HTTP', request.method, request.url.split('?')[0], response.statusCode))
  }
  return serverEmit.call(this, event, ...args)
}
const connect = net.Socket.prototype.connect
net.Socket.prototype.connect = function (...args) {
  const first = Array.isArray(args[0]) ? args[0][0] : args[0]
  const options = typeof first === 'object' ? first : { port: args[0], host: typeof args[1] === 'string' ? args[1] : 'localhost' }
  const host = options.host ?? 'localhost'
  if (options.port) checkLocal(host, options.port)
  return connect.apply(this, args)
}
// The test covers task agents. Do not start the unrelated default Mastermind.
const handlers = new Map()
const handle = ipcMain.handle.bind(ipcMain)
ipcMain.handle = function (channel, listener) {
  handlers.set(channel, listener)
  if (channel === 'agentSession:start') return handle(channel, (event, ...args) => {
    if (args[1] === 'mastermind-session') throw new Error('Automatic Mastermind is disabled in the isolated MCP test')
    return listener(event, ...args)
  })
  return handle(channel, listener)
}
const listen = net.Server.prototype.listen
net.Server.prototype.listen = function (...args) {
  if (args[0] === 20620) args[0] = 0
  this.once('listening', () => { const address = this.address(); if (address && typeof address === 'object') allowedPorts.add(address.port) })
  return listen.apply(this, args)
}

const originalExecSync = cp.execSync
const originalKill = process.kill.bind(process)
const owned = new Set([process.pid])
function ownedProcessLines() {
  // Read only process IDs globally; read arguments only for this test's tree.
  const lines = cp.execFileSync('ps', ['-eo', 'pid=,ppid='], { encoding: 'utf8', maxBuffer: 1024 * 1024 }).trim().split('\n')
  const rows = lines.map(line => { const match = /^\s*(\d+)\s+(\d+)(?:\s|$)/.exec(line); return { line, pid: Number(match?.[1]), parent: Number(match?.[2]) } })
  const current = new Set([process.pid])
  let changed = true
  while (changed) {
    changed = false
    for (const row of rows) if (current.has(row.parent) && !current.has(row.pid)) { current.add(row.pid); changed = true }
  }
  for (const pid of current) owned.add(pid)
  return cp.execFileSync('ps', ['-p', [...current].join(','), '-o', 'pid=,ppid=,command='], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 }).trim()
}
cp.execSync = function (command, options) {
  if (command === 'ps -eo pid=,ppid=,command=') return ownedProcessLines()
  return originalExecSync(command, options)
}
process.kill = function (pid, signal) {
  ownedProcessLines()
  if (!owned.has(Math.abs(pid))) throw new Error('Isolated test refused a signal outside its process tree')
  return originalKill(pid, signal)
}

global.__mcpSmoke = {
  call: (channel, ...args) => {
    assert(!args.includes('mastermind-session'))
    return handlers.get(channel)({ sender: BrowserWindow.getAllWindows()[0].webContents }, ...args)
  },
  network: () => networkAttempts,
  profile: () => app.getPath('userData'),
  processes: ownedProcessLines,
  transcript(taskId) {
    const Database = require(path.join(process.env.TWENTYX_MCP_SMOKE_REPO, 'node_modules/better-sqlite3'))
    const db = new Database(path.join(profile, 'pf-desktop.db'), { readonly: true, fileMustExist: true })
    try { return { parts: db.prepare('SELECT content, tool FROM transcript_parts WHERE task_id = ? ORDER BY seq').all(taskId).map(row => ({ ...row, tool: row.tool ? JSON.parse(row.tool) : null })) } }
    finally { db.close() }
  },
  seedOAuth(input) {
    assert.equal(app.getPath('userData'), profile)
    assert(input.access.startsWith('synthetic-') && input.refresh.startsWith('synthetic-'))
    const Database = require(path.join(process.env.TWENTYX_MCP_SMOKE_REPO, 'node_modules/better-sqlite3'))
    const db = new Database(path.join(profile, 'pf-desktop.db'), { fileMustExist: true })
    try {
      const row = db.prepare('SELECT url FROM mcp_servers WHERE id = ?').get(input.serverId)
      assert(row && new URL(row.url).hostname === '127.0.0.1')
      const now = new Date().toISOString()
      const encrypt = value => safeStorage.isEncryptionAvailable() ? safeStorage.encryptString(value) : Buffer.from(value)
      db.prepare('INSERT INTO oauth_tokens (id, provider, source_id, mcp_server_id, access_token, refresh_token, expires_at, scope, token_type, created_at, updated_at) VALUES (?, ?, NULL, ?, ?, ?, ?, NULL, ?, ?, ?)')
        .run(`synthetic-${input.serverId}`, 'mcp-server', input.serverId, encrypt(input.access), encrypt(input.refresh), new Date(Date.now() - 1000).toISOString(), 'Bearer', now, now)
    } finally { db.close() }
  }
}
require(path.join(process.env.TWENTYX_MCP_SMOKE_REPO, 'out/main/index.js'))
