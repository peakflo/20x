import { McpStderrTail, mcpDiagnosticSecrets } from '../mcp-command-diagnostics'
/** One guardian per agent session. IPC disconnect also runs cleanup after a host crash. */
import { spawn, type ChildProcessByStdio } from 'node:child_process'
import type { Readable, Writable } from 'node:stream'
import { StringDecoder } from 'node:string_decoder'
import type { McpCommandHostMessage, McpCommandWorkerMessage } from '../mcp-command-protocol'

type Entry = { child: ChildProcessByStdio<Writable, Readable, Readable>; tail: McpStderrTail; closing?: Promise<void> }
const children = new Map<string, Entry>()
let shuttingDown = false

function reply(message: McpCommandWorkerMessage): void {
  if (process.connected) process.send?.(message, () => undefined)
}

function signalGroup(pid: number | undefined, signal: NodeJS.Signals): void {
  if (!pid) return
  try { process.kill(-pid, signal) } catch { /* already gone */ }
}

function groupExists(pid: number | undefined): boolean {
  if (!pid) return false
  try { process.kill(-pid, 0); return true } catch { return false }
}

function stopChild(key: string): Promise<void> {
  const entry = children.get(key)
  if (!entry) return Promise.resolve()
  if (entry.closing) return entry.closing
  entry.closing = (async () => {
    signalGroup(entry.child.pid, 'SIGTERM')
    // A server can leave descendants after its own exit. Keep the group until
    // every member has stopped; escalate even if the original parent exited.
    const deadline = Date.now() + 500
    while (groupExists(entry.child.pid) && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    if (groupExists(entry.child.pid)) signalGroup(entry.child.pid, 'SIGKILL')
    await new Promise<void>(resolve => setImmediate(resolve))
    children.delete(key)
    reply({ kind: 'closed', key, diagnostic: entry.tail.read() })
  })()
  return entry.closing
}

async function shutdown(): Promise<void> {
  if (shuttingDown) return
  shuttingDown = true
  await Promise.all([...children.keys()].map(stopChild))
  process.exit(0)
}

process.on('disconnect', () => { void shutdown() })
process.on('SIGTERM', () => { void shutdown() })
process.on('SIGINT', () => { void shutdown() })
process.on('message', (input: McpCommandHostMessage) => {
  if (shuttingDown || !input || typeof input.key !== 'string') return
  if (input.kind === 'stop') { void stopChild(input.key); return }
  if (input.kind === 'send') {
    const entry = children.get(input.key)
    if (entry && !entry.closing) entry.child.stdin.write(JSON.stringify(input.message) + '\n', error => {
      if (error) void stopChild(input.key)
    })
    return
  }
  if (input.kind !== 'start' || children.has(input.key)) return
  const { spec, key } = input
  const child = spawn(spec.command, spec.args, {
    cwd: spec.cwd, env: spec.env, detached: true,
    stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true
  })
  const secrets = mcpDiagnosticSecrets(spec.env, spec.args, spec.redactions)
  const tail = new McpStderrTail(secrets)
  children.set(key, { child, tail })
  const stderrDecoder = new StringDecoder('utf8')
  child.stderr.on('data', (chunk: Buffer) => tail.append(stderrDecoder.write(chunk)))
  child.stderr.on('error', () => undefined)
  child.stdin.on('error', () => { void stopChild(key) })
  child.stdout.on('error', () => { void stopChild(key) })
  child.once('spawn', () => { if (child.pid) reply({ kind: 'started', key, pid: child.pid }) })
  child.once('error', () => { reply({ kind: 'error', key }); void stopChild(key) })
  child.once('exit', () => { void stopChild(key) })
  const decoder = new StringDecoder('utf8')
  let pending = ''
  child.stdout.on('data', (chunk: Buffer) => {
    if (children.get(key)?.closing) return
    pending += decoder.write(chunk)
    if (Buffer.byteLength(pending) > 25 * 1024 * 1024) {
      reply({ kind: 'error', key }); void stopChild(key); return
    }
    let newline: number
    while ((newline = pending.indexOf('\n')) >= 0) {
      const line = pending.slice(0, newline).trim()
      pending = pending.slice(newline + 1)
      if (!line) continue
      try {
        const message = JSON.parse(line) as { jsonrpc?: string; method?: unknown; id?: unknown; result?: unknown; error?: unknown }
        if (!message || Array.isArray(message) || message.jsonrpc !== '2.0' || !(typeof message.method === 'string' || ('id' in message && ('result' in message || 'error' in message)))) throw new Error('Invalid MCP message')
        reply({ kind: 'message', key, message })
      } catch { tail.append('Ignored non-RPC stdout: ' + line + '\n') }
    }
  })
})
