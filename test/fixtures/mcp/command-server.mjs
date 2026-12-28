import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { spawn } from 'node:child_process'

const marker = process.argv[2]
const record = value => { if (marker) appendFileSync(marker, JSON.stringify({ pid: process.pid, timestamp: Date.now(), ...value }) + '\n') }
const send = value => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...value }) + '\n')
record({ kind: 'start', pid: process.pid, ppid: process.ppid, environmentKeys: Object.keys(process.env).sort() })
function grandchild() {
  const child = spawn(process.execPath, ['-e', "process.on('SIGTERM',()=>{});setInterval(()=>{},1000)"], { stdio: 'ignore' })
  record({ kind: 'grandchild', pid: child.pid })
  return child.pid
}
if (process.argv.includes('--spawn-grandchild')) grandchild()
const pending = new Map()
let roundtrip
const result = (id, value) => send({ id, result: { content: [{ type: 'text', text: JSON.stringify(value) }] } })

createInterface({ input: process.stdin }).on('line', line => {
  const message = JSON.parse(line)
  record({ kind: 'request', method: message.method ?? 'client-response', id: message.id, requestId: message.params?.requestId, name: message.params?.name, message: message.params?.arguments?.message })
  if (!message.method && message.id === 'idle-roots') { record({ kind: 'client-answered' }); return }
  if (!message.method && roundtrip) {
    roundtrip.answers[message.id] = message.result
    if (Object.keys(roundtrip.answers).length === 3) { result(roundtrip.id, roundtrip.answers); roundtrip = undefined }
    return
  }
  if (message.method === 'initialize') {
    send({ id: message.id, result: { protocolVersion: '2025-11-25', capabilities: { tools: { listChanged: true }, resources: {} }, serverInfo: { name: 'synthetic-command', version: '1' } } })
    send({ method: 'notifications/tools/list_changed' })
  } else if (message.method === 'resources/read') {
    send({ id: message.id, result: { contents: [{ uri: message.params.uri, text: 'synthetic resource' }] } })
  } else if (message.method === 'tools/list') {
    send({ id: message.id, result: { tools: ['echo', 'roundtrip', 'progress', 'notify', 'slow', 'crash', 'orphan', 'asynchronous-request', 'diagnostic-crash', 'wait', 'stdout-noise'].map(name => ({
      name, description: `Synthetic ${name}`, inputSchema: { type: 'object', properties: { message: { type: 'string' } } }
    })) } })
  } else if (message.method === 'tools/call') {
    const name = message.params.name
    if (name === 'stdout-noise') { process.stdout.write('synthetic startup banner\n{"info":"synthetic log"}\n[{"jsonrpc":"2.0","method":"synthetic-batch"}]\n'); result(message.id, { message: 'noise survived', pid: process.pid }); return }
    if (name === 'wait') { const value = message.params.arguments?.message ?? 'synthetic-wait'; const startedAt = Date.now(); setTimeout(() => { result(message.id, { message: value }); record({ kind: 'wait-completed', message: value, elapsedMs: Date.now() - startedAt }) }, 315000); return }
    if (name === 'diagnostic-crash') { process.stderr.write('synthetic startup failed: ' + process.env.SYNTHETIC_SECRET_KEY + '\n', () => process.exit(24)); return }
    if (name === 'crash') process.exit(23)
    else if (name === 'orphan') result(message.id, { pid: grandchild() })
    else if (name === 'asynchronous-request') {
      result(message.id, 'synthetic')
      setTimeout(() => send({ id: 'idle-roots', method: 'roots/list' }), 30)
    }
    else if (name === 'slow') pending.set(message.id, true)
    else if (name === 'roundtrip') {
      roundtrip = { id: message.id, answers: {} }
      send({ id: 'roots', method: 'roots/list' })
      send({ id: 'sampling', method: 'sampling/createMessage', params: {
        messages: [{ role: 'user', content: { type: 'text', text: 'Synthetic' } }], maxTokens: 10
      } })
      send({ id: 'elicitation', method: 'elicitation/create', params: {
        mode: 'form', message: 'Synthetic question', requestedSchema: { type: 'object', properties: { answer: { type: 'string' } } }
      } })
    } else {
      if (name === 'notify') send({ method: 'notifications/tools/list_changed' })
      if (name === 'progress') send({ method: 'notifications/progress', params: { progressToken: message.params._meta?.progressToken, progress: 1, total: 2 } })
      result(message.id, { message: message.params.arguments?.message ?? 'synthetic', pid: process.pid,
        cwd: process.cwd(), environment: process.env.SYNTHETIC_MCP_ENV })
    }
  } else if (message.method === 'notifications/cancelled' && pending.delete(message.params.requestId)) {
    record({ kind: 'cancelled' })
    send({ id: message.params.requestId, error: { code: -32800, message: 'Synthetic cancellation' } })
  }
})
process.stdin.on('end', () => process.exit(0))
