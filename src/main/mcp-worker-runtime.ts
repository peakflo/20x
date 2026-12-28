import { execFileSync } from 'node:child_process'
import { delimiter, join } from 'node:path'
import { nodeWorkerRuntime } from './node-worker-runtime'

const nodes = new Map<string, string | null>()

/** Keep standalone workers outside Electron's disabled macOS RunAsNode fuse. */
export function selectMcpNode(path: string, probe: (file: string) => string): string | null {
  const candidates = [...new Set([...path.split(delimiter).filter(Boolean).map(dir => join(dir, 'node')),
    '/opt/homebrew/bin/node', '/usr/local/bin/node'])]
  for (const candidate of candidates) {
    try { if (Number.parseInt(probe(candidate), 10) >= 22) return candidate } catch { /* try next */ }
  }
  return null
}

export function mcpWorkerRuntime(env: NodeJS.ProcessEnv = process.env) {
  if (process.platform !== 'darwin') return nodeWorkerRuntime(process.platform, process.execPath, env)
  const runtime = nodeWorkerRuntime('darwin', process.execPath, env)
  const path = env.PATH ?? ''
  if (!nodes.has(path)) {
    const found = selectMcpNode(path, file => execFileSync(file,
      ['-p', 'process.versions.node'], { env: runtime.env, encoding: 'utf8', timeout: 1000,
        stdio: ['ignore', 'pipe', 'ignore'] }).trim())
    if (found) nodes.set(path, found)
  }
  const execPath = nodes.get(path)
  return execPath ? { execPath, env: runtime.env } : null
}

/** External Node cannot read Electron's virtual archive. */
export const unpackedMcpWorkerPath = (path: string): string => path.replace(/([/\\])app\.asar([/\\])/, '$1app.asar.unpacked$2')
