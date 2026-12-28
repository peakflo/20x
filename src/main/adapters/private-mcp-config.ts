import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** A harness-readable secret document. Only its random path goes on argv. */
export function writePrivateMcpConfig(document: unknown): { path: string; dispose(): void } {
  const directory = mkdtempSync(join(tmpdir(), '20x-mcp-'))
  const path = join(directory, 'config.json')
  try {
    writeFileSync(path, JSON.stringify(document), { mode: 0o600, flag: 'wx' })
  } catch (error) {
    rmSync(directory, { recursive: true, force: true })
    throw error
  }
  return { path, dispose: () => rmSync(directory, { recursive: true, force: true }) }
}
