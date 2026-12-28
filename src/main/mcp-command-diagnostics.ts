/** Retain diagnostic lines only; discard an oversized partial line. Never log raw bytes. */
export class McpStderrTail {
  private text = ''
  private dropping = false
  constructor(private secrets: string[], private limit = 4096) {}
  append(chunk: string): void {
    if (this.dropping) {
      const newline = chunk.indexOf('\n')
      if (newline < 0) return
      chunk = chunk.slice(newline + 1); this.dropping = false
    }
    this.text += chunk
    if (this.text.length > 65536) {
      const newline = this.text.indexOf('\n', this.text.length - 65536)
      if (newline < 0) { this.text = ''; this.dropping = true }
      else this.text = this.text.slice(newline + 1)
    }
  }
  read(): string {
    let text = this.text
    const values = this.secrets.flatMap(secret => [secret, ...secret.split(/[\r\n]+/)]).filter(secret => secret.length > 0).sort((a, b) => b.length - a.length)
    for (const secret of values) text = text.split(secret).join('[redacted]')
    return text.slice(-this.limit)
  }
}

/** Include explicit values and structured configuration, not just secret-looking names. */
export function mcpDiagnosticSecrets(env: NodeJS.ProcessEnv, args: string[], extra: string[] = []): string[] {
  const secrets = [...extra, ...Object.values(env).filter((value): value is string => !!value), ...args]
  for (const value of [...secrets]) {
    const equal = value.indexOf('=')
    if (equal >= 0) secrets.push(value.slice(equal + 1))
    try {
      const pending: unknown[] = [JSON.parse(value)]
      let remaining = 10000
      while (pending.length && remaining-- > 0) {
        const item = pending.pop()
        if (typeof item === 'string') secrets.push(item)
        else if (item && typeof item === 'object') pending.push(...Object.values(item))
      }
    } catch { /* ordinary environment value */ }
    try {
      const url = new URL(value)
      secrets.push(url.username, url.password, ...url.searchParams.values())
    } catch { /* not a URL */ }
  }
  return [...new Set(secrets.filter(Boolean))]
}
