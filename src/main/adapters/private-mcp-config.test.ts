import { it, expect } from 'vitest'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { dirname } from 'node:path'
import { writePrivateMcpConfig } from './private-mcp-config'

it('delivers credentials in an owner-only file and removes the file and directory', () => {
  const document = { mcpServers: { synthetic: { headers: { Authorization: 'Bearer synthetic-secret' } } } }
  const file = writePrivateMcpConfig(document)
  try {
    expect(JSON.parse(readFileSync(file.path, 'utf8'))).toEqual(document)
    expect(statSync(file.path).mode & 0o777).toBe(0o600)
    expect(statSync(dirname(file.path)).mode & 0o777).toBe(0o700)
    expect(file.path).not.toContain('synthetic-secret')
  } finally { file.dispose() }
  expect(existsSync(dirname(file.path))).toBe(false)
})
