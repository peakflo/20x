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
