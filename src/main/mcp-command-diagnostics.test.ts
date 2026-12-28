import { expect, it } from 'vitest'
import { McpStderrTail, mcpDiagnosticSecrets } from './mcp-command-diagnostics'
it('keeps a bounded diagnostic tail and removes known secrets across writes', () => {
  const tail = new McpStderrTail(['synthetic-token-value'])
  tail.append('context\nsynthetic-tok'); tail.append('en-value\nuseful error\n')
  expect(tail.read()).toContain('useful error')
  expect(tail.read()).toContain('[redacted]')
  expect(tail.read()).not.toContain('synthetic-token-value')
  tail.append('x'.repeat(100000))
  tail.append('\nlast useful error\n')
  expect(tail.read().length).toBeLessThanOrEqual(4096)
  expect(tail.read()).toContain('last useful error')
})

it('removes values in structured environment config and short command credentials', () => {
  const secrets = mcpDiagnosticSecrets({ OPENCODE_CONFIG_CONTENT: JSON.stringify({ provider: { options: { apiKey: 'synthetic-json-secret' } } }) }, ['--password=abc'])
  const tail = new McpStderrTail(secrets)
  tail.append('failure abc synthetic-json-secret; diagnostic remains')
  expect(tail.read()).toContain('diagnostic remains')
  expect(tail.read()).not.toMatch(/abc|synthetic-json-secret/)
})

it('keeps harmless paths, switches and short values readable while hiding secrets', () => {
  const tail = new McpStderrTail(mcpDiagnosticSecrets({ NODE_NO_WARNINGS: '1', HOME: '/synthetic/home', PATH: '/bin', CUSTOM: '1', API_KEY: 'synthetic-real-secret' }, ['--verbose', '1', '--password=abc', '--api-key', 'xyz']))
  tail.append('Error 1 in /synthetic/home /bin --verbose: abc xyz synthetic-real-secret')
  expect(tail.read()).toContain('Error 1 in /synthetic/home /bin --verbose')
  expect(tail.read()).not.toMatch(/abc|xyz|synthetic-real-secret/)
})
