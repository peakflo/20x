import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { delimiter, join } from 'node:path'
import { nodeWorkerRuntime } from './node-worker-runtime'

const execAsync = promisify(execFile)
export async function selectMcpNode(path: string, probe: (file: string) => Promise<string>): Promise<string | null> {
  const candidates = [...new Set([...path.split(delimiter).filter(Boolean).map(dir => join(dir, 'node')),
    '/opt/homebrew/bin/node', '/usr/local/bin/node'])]
  for (const candidate of candidates) {
    try {
      const [major, minor] = (await probe(candidate)).split('.').map(Number)
      if (major > 23 || major === 23 && minor >= 4 || major === 22 && minor >= 13) return candidate
    } catch { /* next */ }
  }
  return null
}

/** Join searches and cache absence briefly, without synchronous child processes. */
export class McpNodeResolver {
  private cache = new Map<string, { value: string | null; until: number }>()
  private pending = new Map<string, Promise<string | null>>()
  constructor(private probe: (file: string) => Promise<string>, private now = Date.now) {}
  peek(path: string): string | null { const entry = this.cache.get(path); return entry && entry.until > this.now() ? entry.value : null }
  async resolve(path: string): Promise<string | null> {
    const entry = this.cache.get(path)
    if (entry && entry.until > this.now()) return entry.value
    const running = this.pending.get(path)
    if (running) return running
    const search = selectMcpNode(path, this.probe).then(value => {
      this.cache.set(path, { value, until: value ? Infinity : this.now() + 60_000 })
      return value
    }).finally(() => { this.pending.delete(path) })
    this.pending.set(path, search)
    return search
  }
}
const resolver = new McpNodeResolver(async file => {
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR, SystemRoot: process.env.SystemRoot }
  return (await execAsync(file, ['-p', 'process.versions.node'], { env, encoding: 'utf8', timeout: 1000 })).stdout.trim()
})
export async function primeMcpWorkerRuntime(env: NodeJS.ProcessEnv = process.env) {
  if (process.platform === 'darwin') await resolver.resolve(env.PATH ?? '')
  return mcpWorkerRuntime(env)
}
export function mcpWorkerRuntime(env: NodeJS.ProcessEnv = process.env) {
  const runtime = nodeWorkerRuntime(process.platform, process.execPath, env)
  if (process.platform !== 'darwin') return runtime
  const execPath = resolver.peek(env.PATH ?? '')
  return execPath ? { execPath, env: runtime.env } : null
}
export const unpackedMcpWorkerPath = (path: string): string => path.replace(/([/\\])app\.asar([/\\])/, '$1app.asar.unpacked$2')
