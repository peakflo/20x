/**
 * Secret Broker — local HTTP server for secure secret injection.
 *
 * Runs in the Electron main process, listens on 127.0.0.1:{random port}.
 * Agent shell wrappers call this to fetch decrypted secrets at command execution time.
 * Secrets never enter the agent process environment directly — only the broker
 * port and a per-session token are passed to the agent.
 *
 * Flow:
 *   1. Agent session starts → registerSecretSession(token, agentId, secretIds)
 *   2. Agent's SHELL is set to secret-shell.sh wrapper
 *   3. Wrapper calls GET /secrets/export?token=<token>
 *   4. Broker decrypts secrets from SQLite, returns export KEY='val' statements
 *   5. Wrapper evals exports, unsets broker vars, exec's real shell
 *   6. The real shell command runs with secrets in env — agent process never has them
 */

import { createServer, type Server as HttpServer } from 'http'
import { timingSafeEqual } from 'crypto'
import { isValidSecretEnvVarName } from './secret-env-name'
import { writeFileSync, chmodSync } from 'fs'
import { join } from 'path'
import { app } from 'electron'
import type { DatabaseManager } from './database'

let server: HttpServer | null = null
let port: number | null = null
let dbRef: DatabaseManager | null = null

// session token → { agentId, secretIds }
const activeSessions = new Map<string, { agentId: string; secretIds: string[] }>()

function findSession(token: string): { agentId: string; secretIds: string[] } | undefined {
  const given = Buffer.from(token)
  let match: { agentId: string; secretIds: string[] } | undefined
  for (const [known, session] of activeSessions) {
    const k = Buffer.from(known)
    if (k.length === given.length && timingSafeEqual(k, given)) match = session
  }
  return match
}

export function getSecretBrokerPort(): number | null {
  return port
}

export function registerSecretSession(token: string, agentId: string, secretIds: string[]): void {
  activeSessions.set(token, { agentId, secretIds })
  console.log(`[SecretBroker] Registered session for agent ${agentId} with ${secretIds.length} secret(s)`)
}

export function unregisterSecretSession(token: string): void {
  activeSessions.delete(token)
}

export function startSecretBroker(db: DatabaseManager): Promise<number> {
  if (server && port) return Promise.resolve(port)
  dbRef = db

  return new Promise((resolve, reject) => {
    server = createServer((req, res) => {
      // Only the loopback wrapper talks to this server. A browser (or a DNS
      // rebinding page) sends a foreign Host and/or an Origin header.
      const host = String(req.headers.host || '')
      if (req.headers.origin || (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`)) {
        res.writeHead(403, { 'Content-Type': 'text/plain' })
        res.end('')
        return
      }
      const url = new URL(req.url || '/', 'http://localhost')

      if (url.pathname === '/secrets/export' && req.method === 'GET') {
        // The token travels in a header, never in the URL, so it does not land
        // in access logs, process listings or browser history.
        const header = req.headers['x-20x-secret-token']
        const token = typeof header === 'string' ? header : null
        const session = token ? findSession(token) : undefined
        if (!token || !session) {
          console.log('[SecretBroker] 403 — invalid/missing token')
          res.writeHead(403, { 'Content-Type': 'text/plain' })
          res.end('')
          return
        }

        if (!dbRef) {
          console.log('[SecretBroker] 500 — dbRef is null')
          res.writeHead(500, { 'Content-Type': 'text/plain' })
          res.end('')
          return
        }

        const secrets = dbRef.getSecretsWithValues(session.secretIds)
        console.log(`[SecretBroker] Serving ${secrets.length} secret(s) to agent ${session.agentId}`)

        // One `NAME=<base64(value)>` line per secret. The wrapper decodes the
        // value and exports it directly, so no secret data is ever evaluated as
        // shell code. NAME is validated so it cannot carry syntax either.
        const exports = secrets
          .filter((s) => {
            if (isValidSecretEnvVarName(s.env_var_name)) return true
            console.warn(`[SecretBroker] Refusing secret ${s.id}: unsafe env var name`)
            return false
          })
          .map((s) => `${s.env_var_name}=${Buffer.from(s.value, 'utf8').toString('base64')}`)
          .join('\n')

        res.writeHead(200, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' })
        res.end(exports)
        return
      }

      res.writeHead(404, { 'Content-Type': 'text/plain' })
      res.end('')
    })

    // Listen on random available port, loopback only
    server.listen(0, '127.0.0.1', () => {
      const addr = server!.address()
      if (typeof addr === 'object' && addr) {
        port = addr.port
        console.log(`[SecretBroker] Started on port ${port}`)
        resolve(port)
      } else {
        reject(new Error('Failed to get secret broker address'))
      }
    })

    server.on('error', reject)
  })
}

export function stopSecretBroker(): void {
  if (server) {
    server.close()
    server = null
    port = null
  }
  activeSessions.clear()
}

/**
 * Writes the secret shell wrapper script to the app's userData directory.
 * This script is set as $SHELL for agent processes — it transparently fetches
 * secrets from the broker before executing the real shell.
 *
 * Returns the absolute path to the wrapper script.
 */
export function writeSecretShellWrapper(): string {
  const isWin = process.platform === 'win32'

  if (isWin) {
    return writeWindowsSecretShellWrapper()
  }

  const shellPath = join(app.getPath('userData'), 'secret-shell.sh')

  const script = `#!/bin/bash
# 20x Secret Shell Wrapper
# Fetches secrets from the local broker and injects them into the command environment.
# The agent process has _20X_SB_PORT and _20X_SB_TOKEN but NOT the actual secret values.

_real_shell="\${_20X_REAL_SHELL:-/bin/bash}"

# Fetch secrets from broker and export them.
# - The token goes in a header read from stdin (-K -), so it never appears in
#   argv / process listings or in a URL.
# - The response is held in memory; no file is written, so nothing readable by
#   other local users is left in a shared temp directory.
# - Nothing is eval'd: the broker returns NAME=<base64 value> lines, which are
#   decoded and exported with \`export "NAME=value"\`.
if [ -n "\$_20X_SB_PORT" ] && [ -n "\$_20X_SB_TOKEN" ]; then
  _20x_secrets=\$(printf 'header = "X-20x-Secret-Token: %s"\\n' "\$_20X_SB_TOKEN" | curl -sf --max-time 5 -K - "http://127.0.0.1:\${_20X_SB_PORT}/secrets/export" 2>/dev/null)
  if [ -n "\$_20x_secrets" ]; then
    while IFS= read -r _20x_line; do
      _20x_name="\${_20x_line%%=*}"
      _20x_b64="\${_20x_line#*=}"
      case "\$_20x_name" in ''|[0-9]*|*[!A-Za-z0-9_]*) continue ;; esac
      _20x_val=\$(printf '%s' "\$_20x_b64" | base64 -d 2>/dev/null || printf '%s' "\$_20x_b64" | base64 -D 2>/dev/null) || continue
      export "\$_20x_name=\$_20x_val"
    done <<< "\$_20x_secrets"
  fi
  # Clean up broker vars so they don't leak into command output
  unset _20X_SB_PORT _20X_SB_TOKEN _20X_REAL_SHELL _20x_secrets _20x_line _20x_name _20x_b64 _20x_val
fi

# Execute the real shell with original arguments
exec "\$_real_shell" "\$@"
`

  writeFileSync(shellPath, script, 'utf-8')
  chmodSync(shellPath, 0o755)
  console.log(`[SecretBroker] Wrote shell wrapper to ${shellPath}`)
  return shellPath
}

/**
 * Windows equivalent of the secret shell wrapper using PowerShell.
 * Fetches secrets from the broker and injects them as environment variables
 * before executing the real command.
 */
function writeWindowsSecretShellWrapper(): string {
  const shellPath = join(app.getPath('userData'), 'secret-shell.ps1')
  const debugLog = join(app.getPath('userData'), 'secret-shell-debug.log').replace(/\\/g, '\\\\')

  const script = `# 20x Secret Shell Wrapper (Windows PowerShell)
# Fetches secrets from the local broker and injects them into the command environment.

$ErrorActionPreference = "SilentlyContinue"

if ($env:_20X_SB_PORT -and $env:_20X_SB_TOKEN) {
    try {
        $response = Invoke-WebRequest -Uri "http://127.0.0.1:$($env:_20X_SB_PORT)/secrets/export" -Headers @{ "X-20x-Secret-Token" = $env:_20X_SB_TOKEN } -UseBasicParsing -TimeoutSec 5
        $secrets = $response.Content

        if ($secrets) {
            # Parse NAME=<base64 value> lines and set as environment variables
            $secrets -split "\\n" | ForEach-Object {
                if ($_ -match "^([A-Za-z_][A-Za-z0-9_]*)=(.+)$") {
                    $key = $Matches[1]
                    $val = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($Matches[2].Trim()))
                    [Environment]::SetEnvironmentVariable($key, $val, "Process")
                }
            }
        }
    } catch {
        Add-Content -Path "${debugLog}" -Value "[secret-shell $(Get-Date -Format 'HH:mm:ss')] ERROR fetching secrets"
    }

    # Clean up broker vars
    Remove-Item Env:\\_20X_SB_PORT -ErrorAction SilentlyContinue
    Remove-Item Env:\\_20X_SB_TOKEN -ErrorAction SilentlyContinue
    Remove-Item Env:\\_20X_REAL_SHELL -ErrorAction SilentlyContinue
}

# Execute the real command with original arguments
if ($args.Count -gt 0) {
    & $args[0] $args[1..($args.Count-1)]
} else {
    cmd.exe /c
}
`

  writeFileSync(shellPath, script, 'utf-8')
  console.log(`[SecretBroker] Wrote shell wrapper to ${shellPath}`)
  return shellPath
}
