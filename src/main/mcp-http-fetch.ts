import { Agent } from 'undici'

/** MCP tools can wait without sending headers or body bytes for many minutes. */
export const mcpHttpDispatcher = new Agent({ headersTimeout: 0, bodyTimeout: 0, connect: { timeout: 10_000 } })
export function fetchMcp(input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> {
  const options = { ...init, dispatcher: mcpHttpDispatcher }
  return fetch(input, options)
}
