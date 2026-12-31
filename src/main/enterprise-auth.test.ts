import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
import { EnterpriseAuth } from './enterprise-auth'
import { brandSpacesEnabled, setSelectedCompanyBrand } from './brand'
import { readEnterpriseAiGatewayConfig, storeEnterpriseAiGatewayConfig } from './enterprise-ai-gateway'

const authMock = {
  signOut: vi.fn(async () => ({})),
  refreshSession: vi.fn(async (): Promise<{
    data: { session: { access_token: string; refresh_token: string } | null }
    error: { message: string; status?: number; code?: string; name?: string } | null
  }> => ({ data: { session: null }, error: null })),
  signInWithPassword: vi.fn(async () => ({ data: null, error: null }))
}

// Store an encrypted-at-rest value the way the mocked safeStorage (base64 utf8)
// expects it, so getStored*/decryptValue round-trips in tests.
const enc = (value: string): string => Buffer.from(value, 'utf8').toString('base64')

vi.mock('@supabase/supabase-js', () => ({
  createClient: vi.fn(() => ({
    auth: authMock
  }))
}))

class MockDb {
  private settings = new Map<string, string>()

  getSetting(key: string): string | null {
    return this.settings.get(key) ?? null
  }

  setSetting(key: string, value: string): void {
    this.settings.set(key, value)
  }

  deleteSetting(key: string): void {
    this.settings.delete(key)
  }
}

describe('EnterpriseAuth logging', () => {
  let db: MockDb
  let warnSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    db = new MockDb()
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({})
    })))

    authMock.signOut.mockResolvedValue({})
    authMock.refreshSession.mockResolvedValue({ data: { session: null }, error: null })
  })

  afterEach(() => {
    setSelectedCompanyBrand(null)
    warnSpy.mockRestore()
    vi.unstubAllGlobals()
    vi.clearAllMocks()
  })

  it('logs reason for manual logout with domain', async () => {
    const auth = new EnterpriseAuth(db as never)
    await auth.logout()

    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('auth_logout_manual')
    )
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('auth_state_cleared')
    )
    // Domain should be included in log messages
    const logoutCall = warnSpy.mock.calls.find((c) => c[0].includes('auth_logout_manual'))
    expect(logoutCall?.[0]).toMatch(/\(domain: .+\)/)
  })

  it('logs reason when refresh token is missing and credentials are cleared', async () => {
    const auth = new EnterpriseAuth(db as never)

    await expect(auth.refreshToken()).rejects.toThrow('No refresh token available')

    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('auth_clear_missing_refresh_token')
    )
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('auth_state_cleared')
    )
  })

  it('logs reason when supabase refresh fails', async () => {
    db.setSetting('enterprise_supabase_refresh_token', Buffer.from('refresh-token', 'utf8').toString('base64'))
    authMock.refreshSession.mockResolvedValue({
      data: { session: null },
      error: { message: 'Invalid Refresh Token: Refresh Token Not Found', status: 400 }
    })

    const auth = new EnterpriseAuth(db as never)

    await expect(auth.refreshToken()).rejects.toThrow('Session expired')

    expect(
      warnSpy.mock.calls.some((call) => call[0].includes('auth_clear_supabase_refresh_failed'))
    ).toBe(true)
  })

  it('deduplicates concurrent refresh calls (prevents race condition)', async () => {
    // Seed a stored refresh token so refreshToken() gets past the guard
    db.setSetting('enterprise_supabase_refresh_token', Buffer.from('refresh-tok', 'utf8').toString('base64'))
    db.setSetting('enterprise_tenant_id', 'tenant-1')
    db.setSetting('enterprise_brand_spaces', 'true')

    let resolveRefresh: ((v: { data: unknown; error: null }) => void) | null = null
    authMock.refreshSession.mockImplementation(
      () => new Promise((r) => { resolveRefresh = r as never })
    )

    const fetchFn = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ token: 'jwt-new', expiresIn: 3600, brandSpaces: false })
    }))
    vi.stubGlobal('fetch', fetchFn)

    const auth = new EnterpriseAuth(db as never)

    // Fire two concurrent refreshes
    const p1 = auth.refreshToken()
    const p2 = auth.refreshToken()

    // Supabase should only have been called ONCE (dedup)
    expect(authMock.refreshSession).toHaveBeenCalledTimes(1)

    // Resolve the single in-flight refresh
    resolveRefresh!({
      data: {
        session: {
          access_token: 'new-access',
          refresh_token: 'new-refresh'
        }
      },
      error: null
    })

    const [r1, r2] = await Promise.all([p1, p2])
    expect(r1.token).toBe('jwt-new')
    expect(r2.token).toBe('jwt-new')
    expect(db.getSetting('enterprise_brand_spaces')).toBe('false')
    expect(brandSpacesEnabled()).toBe(false)

    // Still only one Supabase call
    expect(authMock.refreshSession).toHaveBeenCalledTimes(1)
  })

  it('allows a new refresh after the previous one completes', async () => {
    db.setSetting('enterprise_supabase_refresh_token', Buffer.from('refresh-tok', 'utf8').toString('base64'))
    db.setSetting('enterprise_tenant_id', 'tenant-1')

    authMock.refreshSession.mockResolvedValue({
      data: {
        session: {
          access_token: 'access-1',
          refresh_token: 'refresh-1'
        }
      },
      error: null
    })

    const fetchFn = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ token: 'jwt-tok', expiresIn: 3600 })
    }))
    vi.stubGlobal('fetch', fetchFn)

    const auth = new EnterpriseAuth(db as never)

    // First refresh completes
    await auth.refreshToken()
    expect(authMock.refreshSession).toHaveBeenCalledTimes(1)

    // Second refresh should start a NEW call (not reuse the completed promise)
    await auth.refreshToken()
    expect(authMock.refreshSession).toHaveBeenCalledTimes(2)
  })

  it('concurrent callers all receive the error when refresh fails', async () => {
    // No refresh token stored → immediate failure
    const auth = new EnterpriseAuth(db as never)

    const p1 = auth.refreshToken()
    const p2 = auth.refreshToken()

    await expect(p1).rejects.toThrow('No refresh token available')
    await expect(p2).rejects.toThrow('No refresh token available')
  })

  it('getDomain() returns hostname from configured API URL', () => {
    const auth = new EnterpriseAuth(db as never)
    const domain = auth.getDomain()
    // Returns a valid hostname (varies by env config: localhost, stage-api.peakflo.ai, etc.)
    expect(domain).toBeTruthy()
    expect(typeof domain).toBe('string')
    expect(domain.length).toBeGreaterThan(0)
  })

  it('includes domain in all logAuthEvent messages', async () => {
    const auth = new EnterpriseAuth(db as never)
    await auth.logout()

    // Every warn call should include "(domain: ...)"
    for (const call of warnSpy.mock.calls) {
      if (call[0].startsWith('[EnterpriseAuth]')) {
        expect(call[0]).toMatch(/\(domain: .+\)/)
      }
    }
  })

  it('fetches and stores AI gateway virtual key after tenant selection', async () => {
    db.setSetting('enterprise_supabase_access_token', Buffer.from('supabase-access', 'utf8').toString('base64'))

    const fetchFn = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/api/20x/auth/select-tenant')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            token: 'jwt-token',
            expiresIn: 3600,
            tenant: { id: 'tenant-1', name: 'Peakflo', brandSpaces: true }
          })
        }
      }

      if (url.includes('/api/20x/ai-gateway/virtual-key')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            apiKey: 'sk-virtual-123',
            baseUrl: 'https://litellm.example.com',
            keyName: 'peakflo-key',
            expiresAt: '2026-05-01T00:00:00.000Z'
          })
        }
      }

      if (url.endsWith('/models')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            data: [
              { id: 'gpt-4.1-mini', model_name: 'GPT 4.1 Mini' },
              { id: 'claude-3-7-sonnet', model_name: 'Claude 3.7 Sonnet' }
            ]
          })
        }
      }

      throw new Error(`Unexpected fetch URL: ${url}`)
    })
    vi.stubGlobal('fetch', fetchFn)

    const auth = new EnterpriseAuth(db as never)
    const result = await auth.selectTenant('tenant-1')

    expect(result).toEqual({
      token: 'jwt-token',
      tenant: { id: 'tenant-1', name: 'Peakflo', brandSpaces: true }
    })
    expect(db.getSetting('enterprise_brand_spaces')).toBe('true')
    expect(brandSpacesEnabled()).toBe(true)
    const virtualKeyCall = (
      fetchFn.mock.calls as Array<[RequestInfo | URL, RequestInit?]>
    ).find(([input]) => String(input).includes('/api/20x/ai-gateway/virtual-key'))
    const virtualKeyInit = virtualKeyCall?.[1]

    expect(virtualKeyInit).toMatchObject({
      method: 'GET',
      headers: {
        Authorization: 'Bearer jwt-token'
      }
    })
    expect((virtualKeyInit?.headers ?? {}) as Record<string, string>).not.toHaveProperty(
      'Content-Type'
    )
    expect(readEnterpriseAiGatewayConfig(db as never)).toEqual({
      apiKey: 'sk-virtual-123',
      baseUrl: 'https://litellm.example.com',
      keyName: 'peakflo-key',
      expiresAt: '2026-05-01T00:00:00.000Z',
      models: [
        { id: 'gpt-4.1-mini', name: 'GPT 4.1 Mini' },
        { id: 'claude-3-7-sonnet', name: 'Claude 3.7 Sonnet' }
      ]
    })
  })

  it('does not fail tenant selection when AI gateway fetch fails', async () => {
    db.setSetting('enterprise_supabase_access_token', Buffer.from('supabase-access', 'utf8').toString('base64'))
    storeEnterpriseAiGatewayConfig(db as never, {
      apiKey: 'existing-key',
      baseUrl: 'https://existing-litellm.example.com',
      keyName: 'existing-config',
      expiresAt: '2026-06-01T00:00:00.000Z',
      models: [{ id: 'existing-model', name: 'Existing Model' }]
    })

    const fetchFn = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/api/20x/auth/select-tenant')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            token: 'jwt-token',
            expiresIn: 3600,
            tenant: { id: 'tenant-1', name: 'Peakflo' }
          })
        }
      }

      if (url.includes('/api/20x/ai-gateway/virtual-key')) {
        throw new Error('AI gateway unavailable')
      }

      throw new Error(`Unexpected fetch URL: ${url}`)
    })
    vi.stubGlobal('fetch', fetchFn)

    const auth = new EnterpriseAuth(db as never)
    const result = await auth.selectTenant('tenant-1')

    expect(result).toEqual({
      token: 'jwt-token',
      tenant: { id: 'tenant-1', name: 'Peakflo' },
      warnings: ['AI Gateway models unavailable: AI gateway unavailable']
    })
    expect(readEnterpriseAiGatewayConfig(db as never)).toEqual({
      apiKey: 'existing-key',
      baseUrl: 'https://existing-litellm.example.com',
      keyName: 'existing-config',
      expiresAt: '2026-06-01T00:00:00.000Z',
      models: [{ id: 'existing-model', name: 'Existing Model' }]
    })
  })

  it('logs reason when API request 401 retry path ends in auth clear', async () => {
    db.setSetting('enterprise_jwt', Buffer.from('jwt-token', 'utf8').toString('base64'))
    // Keep JWT valid beyond the 5-minute early-refresh window so apiRequest()
    // uses it first, receives 401, and enters the retry/clear branch.
    db.setSetting('enterprise_jwt_expires_at', String(Date.now() + 10 * 60_000))
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: false,
      status: 401,
      json: async () => ({ message: 'Unauthorized' })
    })))

    const auth = new EnterpriseAuth(db as never)

    await expect(auth.apiRequest('GET', '/api/test')).rejects.toThrow('Session expired')

    expect(
      warnSpy.mock.calls.some((call) => call[0].includes('auth_clear_after_api_401_retry_failed'))
    ).toBe(true)
  })

  it('includes domain in API error logs for 403 responses', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    db.setSetting('enterprise_jwt', Buffer.from('jwt-token', 'utf8').toString('base64'))
    db.setSetting('enterprise_jwt_expires_at', String(Date.now() + 10 * 60_000))
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: false,
      status: 403,
      json: async () => ({ message: 'Forbidden', details: { role: 'viewer' } })
    })))

    const auth = new EnterpriseAuth(db as never)

    await expect(auth.apiRequest('GET', '/api/nodes')).rejects.toThrow('Forbidden')

    const errCall = errorSpy.mock.calls.find((c) =>
      c[0].includes('[EnterpriseAuth] Permission denied')
    )
    expect(errCall).toBeDefined()
    expect(errCall![0]).toMatch(/\(domain: .+\)/)

    errorSpy.mockRestore()
  })

  it('includes domain in API error logs for non-ok responses', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    db.setSetting('enterprise_jwt', Buffer.from('jwt-token', 'utf8').toString('base64'))
    db.setSetting('enterprise_jwt_expires_at', String(Date.now() + 10 * 60_000))
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: false,
      status: 500,
      json: async () => ({ message: 'Internal Server Error' })
    })))

    const auth = new EnterpriseAuth(db as never)

    await expect(auth.apiRequest('POST', '/api/skills')).rejects.toThrow('Internal Server Error')

    const errCall = errorSpy.mock.calls.find((c) =>
      c[0].includes('[EnterpriseAuth] API error')
    )
    expect(errCall).toBeDefined()
    expect(errCall![0]).toMatch(/\(domain: .+\)/)
    expect(errCall![0]).toContain('500')

    errorSpy.mockRestore()
  })
})

// ── Regression: premature logout on transient refresh failures ──────
// Problem 1 from parent task u92mprhpqojofy42nmicvfa7: the user was signed out
// after a successful enterprise login because ANY refresh failure (including
// flaky network / 5xx) wiped stored credentials. These tests lock in the rule
// that only DEFINITIVE auth errors clear the session.
describe('EnterpriseAuth — transient vs. definitive refresh failures', () => {
  let db: MockDb
  let warnSpy: ReturnType<typeof vi.spyOn>

  const seedSession = (d: MockDb): void => {
    d.setSetting('enterprise_supabase_access_token', enc('access-token'))
    d.setSetting('enterprise_supabase_refresh_token', enc('refresh-token'))
    d.setSetting('enterprise_tenant_id', 'tenant-1')
    d.setSetting('enterprise_tenant_name', 'Peakflo')
    d.setSetting('enterprise_user_id', 'user-1')
    d.setSetting('enterprise_user_email', 'user@peakflo.co')
  }

  const wasCleared = (spy: ReturnType<typeof vi.spyOn>): boolean =>
    spy.mock.calls.some((c) => String(c[0]).includes('auth_state_cleared'))

  beforeEach(() => {
    db = new MockDb()
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, json: async () => ({}) })))
    authMock.signOut.mockResolvedValue({})
    authMock.refreshSession.mockResolvedValue({ data: { session: null }, error: null })
  })

  afterEach(() => {
    warnSpy.mockRestore()
    vi.unstubAllGlobals()
    vi.clearAllMocks()
  })

  it('does NOT clear credentials on a transient 5xx refresh failure', async () => {
    seedSession(db)
    authMock.refreshSession.mockResolvedValue({
      data: { session: null },
      error: { message: 'Service Unavailable', status: 503 }
    })

    const auth = new EnterpriseAuth(db as never)

    await expect(auth.refreshToken()).rejects.toThrow(/Unable to reach 20x Cloud/)

    // Session must be preserved so a later retry can succeed
    expect(db.getSetting('enterprise_supabase_refresh_token')).not.toBeNull()
    expect(db.getSetting('enterprise_supabase_access_token')).not.toBeNull()
    expect(db.getSetting('enterprise_tenant_id')).toBe('tenant-1')
    expect(wasCleared(warnSpy)).toBe(false)
    expect(
      warnSpy.mock.calls.some((c) => String(c[0]).includes('auth_refresh_transient_skip_clear'))
    ).toBe(true)
  })

  it('does NOT clear credentials when refreshSession throws a network error', async () => {
    seedSession(db)
    authMock.refreshSession.mockRejectedValue(new Error('fetch failed'))

    const auth = new EnterpriseAuth(db as never)

    await expect(auth.refreshToken()).rejects.toThrow(/Unable to reach 20x Cloud/)

    expect(db.getSetting('enterprise_supabase_refresh_token')).not.toBeNull()
    expect(wasCleared(warnSpy)).toBe(false)
  })

  it('DOES clear credentials when the refresh token is definitively invalid (invalid_grant)', async () => {
    seedSession(db)
    authMock.refreshSession.mockResolvedValue({
      data: { session: null },
      error: { message: 'Invalid Refresh Token', status: 400, code: 'invalid_grant' }
    })

    const auth = new EnterpriseAuth(db as never)

    await expect(auth.refreshToken()).rejects.toThrow('Session expired')

    expect(db.getSetting('enterprise_supabase_refresh_token')).toBeNull()
    expect(db.getSetting('enterprise_supabase_access_token')).toBeNull()
    expect(wasCleared(warnSpy)).toBe(true)
    expect(
      warnSpy.mock.calls.some((c) => String(c[0]).includes('auth_clear_supabase_refresh_failed'))
    ).toBe(true)
  })

  it('apiRequest 401 → transient refresh failure keeps the session (no clear)', async () => {
    db.setSetting('enterprise_jwt', enc('jwt-token'))
    db.setSetting('enterprise_jwt_expires_at', String(Date.now() + 10 * 60_000))
    db.setSetting('enterprise_supabase_refresh_token', enc('refresh-token'))
    db.setSetting('enterprise_tenant_id', 'tenant-1')

    authMock.refreshSession.mockResolvedValue({
      data: { session: null },
      error: { message: 'Bad Gateway', status: 502 }
    })
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: false,
      status: 401,
      json: async () => ({ message: 'Unauthorized' })
    })))

    const auth = new EnterpriseAuth(db as never)

    await expect(auth.apiRequest('GET', '/api/test')).rejects.toThrow(/Unable to reach 20x Cloud/)

    // JWT + refresh token preserved; not signed out on a transient failure
    expect(db.getSetting('enterprise_jwt')).not.toBeNull()
    expect(db.getSetting('enterprise_supabase_refresh_token')).not.toBeNull()
    expect(wasCleared(warnSpy)).toBe(false)
    expect(
      warnSpy.mock.calls.some((c) => String(c[0]).includes('auth_api_401_retry_no_clear'))
    ).toBe(true)
  })

  it('does NOT clear the session when a resource endpoint keeps returning 401 after a valid refresh', async () => {
    // Reproduces the PRIMARY root cause: an optional post-auth resource fetch
    // (e.g. AI-gateway virtual key) 401s, the token refreshes successfully, but
    // the resource STILL 401s. That must surface a resource error, never wipe
    // the freshly-established enterprise session.
    db.setSetting('enterprise_jwt', enc('jwt-token'))
    db.setSetting('enterprise_jwt_expires_at', String(Date.now() + 10 * 60_000))
    db.setSetting('enterprise_supabase_access_token', enc('access-token'))
    db.setSetting('enterprise_supabase_refresh_token', enc('refresh-token'))
    db.setSetting('enterprise_tenant_id', 'tenant-1')
    db.setSetting('enterprise_tenant_name', 'Peakflo')

    // Refresh succeeds → session is proven valid
    authMock.refreshSession.mockResolvedValue({
      data: { session: { access_token: 'fresh-access', refresh_token: 'rotated-refresh' } },
      error: null
    })
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      // The pf-workflo JWT refresh endpoint succeeds
      if (url.includes('/api/20x/auth/refresh')) {
        return { ok: true, status: 200, json: async () => ({ token: 'new-jwt', expiresIn: 3600 }) }
      }
      // The resource endpoint always 401s (e.g. AI gateway not provisioned)
      return { ok: false, status: 401, json: async () => ({ message: 'Virtual key not provisioned' }) }
    }))

    const auth = new EnterpriseAuth(db as never)

    await expect(auth.apiRequest('GET', '/api/20x/ai-gateway/virtual-key')).rejects.toThrow(
      'Virtual key not provisioned'
    )

    // The session survives the resource-level 401
    expect(db.getSetting('enterprise_supabase_refresh_token')).not.toBeNull()
    expect(db.getSetting('enterprise_tenant_id')).toBe('tenant-1')
    expect(wasCleared(warnSpy)).toBe(false)
    expect(
      warnSpy.mock.calls.some((c) => String(c[0]).includes('auth_api_401_retry_resource_error'))
    ).toBe(true)
  })
})

// ── Regression: selectTenant session restoration ────────────────────
// Problem 2 from parent task: selectTenant threw "Not authenticated — please
// sign in first" even though the user still had a valid refresh token.
describe('EnterpriseAuth — selectTenant session restoration', () => {
  let db: MockDb
  let warnSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    db = new MockDb()
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    authMock.signOut.mockResolvedValue({})
    authMock.refreshSession.mockResolvedValue({ data: { session: null }, error: null })
  })

  afterEach(() => {
    warnSpy.mockRestore()
    vi.unstubAllGlobals()
    vi.clearAllMocks()
  })

  it('restores the access token from the refresh token when none is stored', async () => {
    // No access token stored, but we DO hold a valid refresh token
    db.setSetting('enterprise_supabase_refresh_token', enc('refresh-token'))
    authMock.refreshSession.mockResolvedValue({
      data: { session: { access_token: 'restored-access', refresh_token: 'rotated-refresh' } },
      error: null
    })

    const fetchFn = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/api/20x/auth/select-tenant')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            token: 'jwt-token',
            expiresIn: 3600,
            tenant: { id: 'tenant-1', name: 'Peakflo' }
          })
        }
      }
      if (url.includes('/api/20x/ai-gateway/virtual-key')) {
        throw new Error('AI gateway unavailable')
      }
      throw new Error(`Unexpected fetch URL: ${url}`)
    })
    vi.stubGlobal('fetch', fetchFn)

    const auth = new EnterpriseAuth(db as never)
    const result = await auth.selectTenant('tenant-1')

    expect(result.tenant).toEqual({ id: 'tenant-1', name: 'Peakflo' })
    // select-tenant must have been called with the RESTORED access token
    const selectCall = (fetchFn.mock.calls as Array<[RequestInfo | URL, RequestInit?]>).find(
      ([input]) => String(input).includes('/api/20x/auth/select-tenant')
    )
    expect((selectCall?.[1]?.headers as Record<string, string>)?.Authorization).toBe(
      'Bearer restored-access'
    )
    expect(authMock.refreshSession).toHaveBeenCalledTimes(1)
  })

  it('refreshes the Supabase session and retries once when select-tenant returns 401', async () => {
    db.setSetting('enterprise_supabase_access_token', enc('stale-access'))
    db.setSetting('enterprise_supabase_refresh_token', enc('refresh-token'))
    authMock.refreshSession.mockResolvedValue({
      data: { session: { access_token: 'fresh-access', refresh_token: 'rotated-refresh' } },
      error: null
    })

    let selectCalls = 0
    const fetchFn = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/api/20x/auth/select-tenant')) {
        selectCalls++
        if (selectCalls === 1) {
          return { ok: false, status: 401, json: async () => ({ message: 'Token expired' }) }
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            token: 'jwt-token',
            expiresIn: 3600,
            tenant: { id: 'tenant-1', name: 'Peakflo' }
          })
        }
      }
      if (url.includes('/api/20x/ai-gateway/virtual-key')) {
        throw new Error('AI gateway unavailable')
      }
      throw new Error(`Unexpected fetch URL: ${url}`)
    })
    vi.stubGlobal('fetch', fetchFn)

    const auth = new EnterpriseAuth(db as never)
    const result = await auth.selectTenant('tenant-1')

    expect(result.tenant).toEqual({ id: 'tenant-1', name: 'Peakflo' })
    expect(selectCalls).toBe(2)
    const secondSelect = (fetchFn.mock.calls as Array<[RequestInfo | URL, RequestInit?]>).filter(
      ([input]) => String(input).includes('/api/20x/auth/select-tenant')
    )[1]
    expect((secondSelect?.[1]?.headers as Record<string, string>)?.Authorization).toBe(
      'Bearer fresh-access'
    )
  })

  it('throws "Not authenticated" only when no tokens exist at all', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, json: async () => ({}) })))
    const auth = new EnterpriseAuth(db as never)

    await expect(auth.selectTenant('tenant-1')).rejects.toThrow('Not authenticated — please sign in first')
    expect(
      warnSpy.mock.calls.some((c) => String(c[0]).includes('auth_select_tenant_not_authenticated'))
    ).toBe(true)
  })
})

describe('desktop usage polling after key retirement', () => {
  const retired = { active: true, usage: null, keyStatus: 'retired' }
  const key = { tenantId: 'a', apiKey: 'new-secret', baseUrl: 'https://gateway.example' }
  let db: MockDb
  let auth: EnterpriseAuth

  beforeEach(() => {
    db = new MockDb()
    db.setSetting('enterprise_tenant_id', 'a')
    db.setSetting('enterprise_user_id', 'user')
    auth = new EnterpriseAuth(db as never)
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ data: [{ id: 'model' }] })))
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('joins an in-flight usage poll before the next chat message', async () => {
    const api = vi.spyOn(auth, 'apiRequest').mockResolvedValueOnce(retired)
      .mockResolvedValueOnce(key).mockResolvedValueOnce({ active: true, usage: {} })
    await Promise.all([auth.getAiGatewayUsage(), auth.prepareGatewayMessage(), auth.prepareGatewayMessage()])
    expect(api.mock.calls.map(([, path]) => path)).toEqual([
      '/api/20x/ai-gateway/usage', '/api/20x/ai-gateway/virtual-key', '/api/20x/ai-gateway/usage'
    ])
    expect(readEnterpriseAiGatewayConfig(db as never)?.apiKey).toBe(key.apiKey)
  })

  it('never replaces a security block on send', async () => {
    const api = vi.spyOn(auth, 'apiRequest').mockResolvedValueOnce({ active: true, keyStatus: 'blocked' })
    await expect(auth.prepareGatewayMessage()).rejects.toThrow('blocked')
    expect(api).toHaveBeenCalledOnce()
  })

  it('stops the send if renewal is denied or the account changes', async () => {
    const api = vi.spyOn(auth, 'apiRequest').mockResolvedValueOnce(retired)
      .mockRejectedValueOnce(new Error('Forbidden'))
    await expect(auth.prepareGatewayMessage()).rejects.toThrow('retired')
    api.mockImplementationOnce(async () => {
      db.setSetting('enterprise_tenant_id', 'other')
      return retired
    })
    await expect(auth.prepareGatewayMessage()).rejects.toThrow('account changed')
    expect(fetch).not.toHaveBeenCalled()
  })

  it('coalesces concurrent polls, stores the replacement and only returns usage', async () => {
    const fresh = { active: true, usage: { percentUsed: 5 } }
    const api = vi.spyOn(auth, 'apiRequest').mockResolvedValueOnce(retired)
      .mockResolvedValueOnce(key).mockResolvedValueOnce(fresh)
    expect(await Promise.all([auth.getAiGatewayUsage(), auth.getAiGatewayUsage()])).toEqual([fresh, fresh])
    expect(api.mock.calls.map(([, path]) => path)).toEqual([
      '/api/20x/ai-gateway/usage', '/api/20x/ai-gateway/virtual-key', '/api/20x/ai-gateway/usage'
    ])
    expect(readEnterpriseAiGatewayConfig(db as never)?.apiKey).toBe(key.apiKey)
  })

  it.each([
    { active: true, usage: null },
    { ...retired, active: false },
    { ...retired, keyStatus: 'blocked' },
    { ...retired, keyStatus: 'unavailable' }
  ])('does not request a key for %j', async (usage) => {
    const api = vi.spyOn(auth, 'apiRequest').mockResolvedValue(usage)
    expect(await auth.getAiGatewayUsage()).toEqual(usage)
    expect(api).toHaveBeenCalledTimes(1)
    expect(fetch).not.toHaveBeenCalled()
  })

  it('respects a refusal and does not loop on a stale retirement notice', async () => {
    const api = vi.spyOn(auth, 'apiRequest').mockResolvedValueOnce(retired)
      .mockRejectedValueOnce(new Error('Forbidden'))
    expect(await auth.getAiGatewayUsage()).toEqual(retired)
    expect(api).toHaveBeenCalledTimes(2)
    expect(readEnterpriseAiGatewayConfig(db as never)).toBeNull()
  })

  it('rejects a key for another company before fetching models', async () => {
    vi.spyOn(auth, 'apiRequest').mockResolvedValueOnce(retired).mockResolvedValueOnce({ ...key, tenantId: 'b' })
    await auth.getAiGatewayUsage()
    expect(fetch).not.toHaveBeenCalled()
    expect(readEnterpriseAiGatewayConfig(db as never)).toBeNull()
  })

  it('discards late models if the account changed', async () => {
    vi.spyOn(auth, 'apiRequest').mockResolvedValueOnce(retired).mockResolvedValueOnce(key)
    vi.mocked(fetch).mockImplementationOnce(async () => {
      db.setSetting('enterprise_user_id', 'another-user')
      return Response.json({ data: [] })
    })
    expect(await auth.getAiGatewayUsage()).toBeNull()
    expect(readEnterpriseAiGatewayConfig(db as never)).toBeNull()
  })
})
