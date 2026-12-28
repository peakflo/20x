import { afterEach, describe, expect, it, vi } from 'vitest'
import { McpDiscovery } from './mcp-discovery'

afterEach(() => vi.unstubAllGlobals())

describe('MCP authentication probe', () => {
  it('recognises the Cloudflare OAuth challenge', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, {
      status: 401,
      headers: { 'WWW-Authenticate': 'Bearer realm="OAuth", resource_metadata="https://mcp.cloudflare.com/.well-known/oauth-protected-resource/mcp", scope="user:read account:read"' }
    })))
    await expect(McpDiscovery.probeForAuth('https://mcp.cloudflare.com/mcp')).resolves.toMatchObject({
      requiresAuth: true,
      resourceMetadataUrl: 'https://mcp.cloudflare.com/.well-known/oauth-protected-resource/mcp',
      scope: 'user:read account:read'
    })
  })

  it('returns false for a successful unauthenticated response', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('{}')))
    await expect(McpDiscovery.probeForAuth('https://example.com/mcp')).resolves.toEqual({ requiresAuth: false })
  })

  it.each([403, 429, 500])('reports HTTP %s as a failed probe', async (status) => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, { status })))
    await expect(McpDiscovery.probeForAuth('https://example.com/mcp')).rejects.toThrow('Could not check MCP server authentication')
  })

  it('reports network failures instead of treating them as no authentication', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('timeout')))
    await expect(McpDiscovery.probeForAuth('https://example.com/mcp')).rejects.toThrow('Could not check MCP server authentication')
  })
})
