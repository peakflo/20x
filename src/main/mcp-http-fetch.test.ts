import { expect, it, vi } from 'vitest'
import { fetchMcp, mcpHttpDispatcher } from './mcp-http-fetch'
import { startMcpGatewaySafely } from './mcp-gateway-startup'

it('uses an unlimited MCP dispatcher and preserves the caller cancellation signal', async () => {
  const controller = new AbortController()
  const mock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('synthetic'))
  try {
    await fetchMcp('http://127.0.0.1/synthetic', { signal: controller.signal, redirect: 'manual' })
    expect(mock).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ dispatcher: mcpHttpDispatcher, signal: controller.signal, redirect: 'manual' }))
    const key = Object.getOwnPropertySymbols(mcpHttpDispatcher).find(key => key.description === 'options')!
    expect(Reflect.get(mcpHttpDispatcher, key)).toMatchObject({ headersTimeout: 0, bodyTimeout: 0, connect: { timeout: 10_000 } })
  } finally { mock.mockRestore() }
})
it('continues startup and warns if the gateway cannot bind', async () => {
  const warn = vi.fn()
  await expect(startMcpGatewaySafely(async () => { throw new Error('synthetic bind failure') }, warn)).resolves.toBeUndefined()
  expect(warn).toHaveBeenCalledWith(expect.stringContaining('other app features can continue'))
})
