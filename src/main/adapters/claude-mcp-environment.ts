import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, isAbsolute } from 'node:path'

const policyKeys = ['allowedMcpServers', 'deniedMcpServers', 'allowManagedMcpServersOnly', 'managedMcpServers', 'policyHelper']

/** Fall back to Claude's launcher whenever its settings must decide the child environment. */
export function claudeNeedsNativeMcp(cwd: string, env: NodeJS.ProcessEnv): boolean {
  if (!env.HOME || !isAbsolute(env.HOME) || (env.CLAUDE_CONFIG_DIR && !isAbsolute(env.CLAUDE_CONFIG_DIR))) return true
  const config = env.CLAUDE_CONFIG_DIR ?? join(env.HOME, '.claude')
  const files = [join(config, 'settings.json'), join(config, 'remote-settings.json'),
    '/Library/Application Support/ClaudeCode/managed-settings.json', '/Library/Application Support/ClaudeCode/managed-mcp.json',
    '/etc/claude-code/managed-settings.json', '/etc/claude-code/managed-mcp.json']
  for (let directory = cwd;; directory = dirname(directory)) {
    if (existsSync(join(directory, '.mcp.json'))) return true
    files.push(join(directory, '.claude', 'settings.json'), join(directory, '.claude', 'settings.local.json'))
    if (dirname(directory) === directory) break
  }
  for (const file of files) {
    if (!existsSync(file)) continue
    if (file.endsWith('managed-mcp.json')) return true
    try {
      const settings = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
      if (settings.env || policyKeys.some(key => settings[key] !== undefined)) return true
    } catch { return true }
  }
  return false
}

/** Match the CLI's known MCP child variables; explicit server env is added later. */
export function claudeMcpEnvironment(env: NodeJS.ProcessEnv, cwd: string, sessionId: string): NodeJS.ProcessEnv {
  const result = { ...env, CLAUDECODE: '1', CLAUDE_PROJECT_DIR: cwd, CLAUDE_CODE_SESSION_ID: sessionId }
  for (const key of Object.keys(result)) {
    if (key.startsWith('OTEL_') || ['NODE_OPTIONS', 'CLAUDE_TRUSTED_DEVICE_TOKEN', 'CLAUDE_CODE_CHILD_SESSION',
      'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR', 'CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR',
      'CLAUDE_CODE_WEBSOCKET_AUTH_FILE_DESCRIPTOR'].includes(key)) delete result[key as keyof typeof result]
  }
  return result
}
