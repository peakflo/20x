import { expect, it } from 'vitest'
import { codexMcpEnvironment, cursorMcpEnvironment, needsPiNativeExpansion } from './mcp-native-environment'
it.skipIf(process.platform === 'win32')('matches the Codex allowlist and keeps provider/agent secrets out of inherited command env', () => {
  const env = codexMcpEnvironment({ HOME: '/synthetic', PATH: '/bin', OPENAI_API_KEY: 'synthetic-provider',
    AGENT_SECRET: 'synthetic-agent', TWENTYX_MCP_SESSION_AUTHORIZATION: 'synthetic-session', LANG: 'en_US',
    SSL_CERT_FILE: 'ca.pem' }, '/workspace')
  expect(env).toMatchObject({ HOME: '/synthetic', PATH: '/bin', SSL_CERT_FILE: '/workspace/ca.pem' })
  expect(JSON.stringify(env)).not.toMatch(/synthetic-provider|synthetic-agent|synthetic-session/)
})
it('matches the Cursor SDK inherited environment', () => {
  expect(cursorMcpEnvironment({ HOME: '/synthetic', PATH: '/bin', API_KEY: 'synthetic-secret', CUSTOM: 'synthetic' }))
    .toEqual(process.platform === 'win32' ? { PATH: '/bin' } : { HOME: '/synthetic', PATH: '/bin' })
})
it('keeps Pi interpolation and secret expressions on its native launcher', () => {
  expect(needsPiNativeExpansion({ command: 'node', args: ['${HOME}/server.js'] })).toBe(true)
  expect(needsPiNativeExpansion({ command: 'node', env: { TOKEN: '!command' } })).toBe(true)
  expect(needsPiNativeExpansion({ command: 'node', args: ['server.js'] })).toBe(false)
  expect(needsPiNativeExpansion({ command: 'npx', args: ['synthetic-server'] })).toBe(true)
})
