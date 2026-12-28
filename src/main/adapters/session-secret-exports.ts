import { Notification } from 'electron'
import { secretShellExports } from '../secret-env-name'
import type { SessionConfig } from './coding-agent-adapter'

/** Invalid legacy names must not prevent safe secrets or the agent from running. */
export class SessionSecretExports {
  private warned = new Map<string, Set<string>>()
  private key(config: SessionConfig): string {
    let session = ''
    try { session = new URL(config.mcpServers?.['task-management']?.url ?? '').searchParams.get('session') ?? '' } catch { /* native configuration */ }
    return JSON.stringify([config.agentId, config.taskId, session])
  }
  build(config: SessionConfig): string {
    const key = this.key(config)
    const warned = this.warned.get(key) ?? new Set<string>()
    this.warned.set(key, warned)
    return secretShellExports(config.secretEnvVars ?? {}, name => {
      if (warned.has(name)) return
      warned.add(name)
      const body = `Secret ${JSON.stringify(name)} was skipped because its environment variable name is unsafe. Change the name in Settings → Secrets.`
      console.warn(body)
      try { if (Notification.isSupported()) new Notification({ title: 'Secret not attached', body }).show() } catch { /* headless */ }
    })
  }
  clear(config: SessionConfig): void { this.warned.delete(this.key(config)) }
}
