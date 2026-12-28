import type { McpServerConfig } from './coding-agent-adapter'
import { mcpCredentialForServers } from './mcp-command-config'

// Match the CLI's overall native tool budget when HTTP adds shorter request and
// idle timers. A user-supplied overall budget still takes precedence.
export function claudeMcpTimeouts(servers: Record<string, McpServerConfig>, env: NodeJS.ProcessEnv): Record<string, McpServerConfig & { timeout?: number }> {
  const credential = mcpCredentialForServers(servers)
  if (!credential) return servers
  const configured = Number(env.MCP_TOOL_TIMEOUT)
  const timeout = Number.isFinite(configured) && configured > 0 ? configured : 100_000_000
  return Object.fromEntries(Object.entries(servers).map(([name, server]) => [name,
    server.type !== 'stdio' && Object.entries(server.headers ?? {}).some(([key, value]) => key.toLowerCase() === 'authorization' && value === credential.authorization)
      ? { ...server, timeout } : server
  ]))
}
