import { afterEach, expect, it } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { claudeMcpEnvironment, claudeNeedsNativeMcp } from './claude-mcp-environment'

const directories: string[] = []
afterEach(() => { for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }) })

it('preserves functional variables and supplies the CLI session context, without forwarding CLI-only credentials or hooks', () => {
  expect(claudeMcpEnvironment({ HOME: '/synthetic/home', PATH: '/synthetic/bin', SYNTHETIC: 'value',
    NODE_OPTIONS: '--synthetic', CLAUDE_CODE_OAUTH_TOKEN: 'synthetic-token', OTEL_EXPORTER_OTLP_HEADERS: 'synthetic-header' },
  '/synthetic/workspace', 'synthetic-session')).toEqual({ HOME: '/synthetic/home', PATH: '/synthetic/bin', SYNTHETIC: 'value',
    CLAUDECODE: '1', CLAUDE_PROJECT_DIR: '/synthetic/workspace', CLAUDE_CODE_SESSION_ID: 'synthetic-session' })
})

it.each([{ env: { PATH: '/synthetic/custom' } }, { allowedMcpServers: [] }, { policyHelper: 'synthetic' }])('keeps native stdio when settings affect the child launch: %j', settings => {
  const directory = mkdtempSync(join(tmpdir(), '20x-claude-synthetic-'))
  directories.push(directory)
  const config = join(directory, 'config')
  mkdirSync(config)
  writeFileSync(join(config, 'settings.json'), JSON.stringify(settings))
  expect(claudeNeedsNativeMcp(directory, { HOME: directory, CLAUDE_CONFIG_DIR: config })).toBe(true)
})
