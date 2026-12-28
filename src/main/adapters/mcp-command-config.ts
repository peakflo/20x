import { mcpWorkerRuntime } from '../mcp-worker-runtime'
import { mcpSessionRegistry } from '../mcp-session-registry'
import { registerMcpCommandTarget, closeMcpCommandClients } from '../mcp-auth-proxy'
import type { McpServerConfig } from './coding-agent-adapter'

/** Extract client delivery data only from the host-issued task-management entry. */
export function mcpCredentialForServers(servers: Record<string, McpServerConfig> | undefined) {
  const task = servers?.['task-management']
  if (!task?.url) return null
  try {
    const sessionId = new URL(task.url).searchParams.get('session')
    const authorization = Object.entries(task.headers ?? {}).find(([name]) => name.toLowerCase() === 'authorization')?.[1]
    const identity = mcpSessionRegistry.resolve(authorization, sessionId)
    return identity && authorization ? { ...identity, authorization } : null
  } catch { return null }
}

/** Only use after this harness process is gone, never at a normal turn end. */
export async function closeMcpClientsForServers(servers: Record<string, McpServerConfig> | undefined): Promise<void> {
  const credential = mcpCredentialForServers(servers)
  if (credential) await closeMcpCommandClients(credential.sessionId)
}

/** Called by each adapter with the same environment and cwd it gives its harness. */
export function routeMcpCommands(
  servers: Record<string, McpServerConfig> | undefined,
  env: NodeJS.ProcessEnv,
  cwd: string
): Record<string, McpServerConfig> | undefined {
  if (!servers) return servers
  const credential = mcpCredentialForServers(servers)
  const taskUrl = servers['task-management']?.url
  if (taskUrl && new URL(taskUrl).searchParams.has('session') && !credential) throw new Error('MCP session has ended')
  return Object.fromEntries(Object.entries(servers).map(([name, original]) => {
    const server = { ...original }
    delete server.stdioMode
    delete server.isAllowed
    // Windows keeps the harness's own launcher and process-tree management.
    if (!credential || process.platform === 'win32' || original.stdioMode === 'direct'
      || original.type !== 'stdio' || !original.command || !mcpWorkerRuntime()) return [name, server]
    const url = registerMcpCommandTarget(credential.sessionId, name, {
      command: original.command, args: original.args ?? [], cwd,
      env: { ...env, ...original.env },
      redactions: [credential.authorization, credential.authorization.slice(7)]
    }, { isAllowed: original.isAllowed })
    if (!url) return [name, server]
    return [name, { type: 'http', url, headers: { Authorization: credential.authorization } }]
  }))
}
