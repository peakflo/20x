import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
import { EnterpriseAuth } from './enterprise-auth'
import { brandSpacesEnabled, setSelectedCompanyBrand } from './brand'
import { readEnterpriseAiGatewayConfig, storeEnterpriseAiGatewayConfig } from './enterprise-ai-gateway'

const authMock = {
  signOut: vi.fn(async () => ({})),
  setSession: vi.fn(async () => ({ data: null, error: null })),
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

  it('does not clear or log when an unauthenticated background API request has no session', async () => {
    const auth = new EnterpriseAuth(db as never)

    await expect(auth.apiRequest('GET', '/api/20x/ai-gateway/usage')).rejects.toThrow('Not authenticated')

    expect(authMock.refreshSession).not.toHaveBeenCalled()
    expect(warnSpy.mock.calls.some((c) => String(c[0]).includes('auth_clear_missing_refresh_token'))).toBe(false)
    expect(warnSpy.mock.calls.some((c) => String(c[0]).includes('auth_state_cleared'))).toBe(false)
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
    expect(r1).toEqual({ status: 'ok', token: 'jwt-new' })
    expect(r2).toEqual({ status: 'ok', token: 'jwt-new' })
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
      status: 'ok',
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
      status: 'ok',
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

    expect(result).toMatchObject({ status: 'ok', tenant: { id: 'tenant-1', name: 'Peakflo' } })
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

    expect(result).toMatchObject({ status: 'ok', tenant: { id: 'tenant-1', name: 'Peakflo' } })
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

// ── In-window sign-in steps (2FA / setup / password) ───────────────
describe('EnterpriseAuth — in-window sign-in steps', () => {
  let db: MockDb
  let warnSpy: ReturnType<typeof vi.spyOn>

  const dec = (stored: string | null): string | null =>
    stored ? Buffer.from(stored, 'base64').toString('utf8') : null

  const seedPartialSession = (d: MockDb): void => {
    d.setSetting('enterprise_supabase_access_token', enc('aal1-access'))
    d.setSetting('enterprise_supabase_refresh_token', enc('aal1-refresh'))
    d.setSetting('enterprise_user_id', 'user-1')
    d.setSetting('enterprise_user_email', 'user@peakflo.co')
  }

  const seedFullSession = (d: MockDb): void => {
    seedPartialSession(d)
    d.setSetting('enterprise_jwt', enc('jwt-token'))
    d.setSetting('enterprise_jwt_expires_at', String(Date.now() + 10 * 60_000))
    d.setSetting('enterprise_tenant_id', 'tenant-1')
    d.setSetting('enterprise_tenant_name', 'Peakflo')
  }

  const response = (status: number, body: Record<string, unknown>) => ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body
  })

  const responseWithHeaders = (
    status: number,
    body: Record<string, unknown>,
    headers: Record<string, string>
  ) => ({
    ...response(status, body),
    headers: {
      get: (name: string) => headers[name.toLowerCase()] ?? null
    }
  })

  const mockAal1SignIn = () => {
    ;(authMock.signInWithPassword as unknown as { mockResolvedValue: (v: unknown) => void }).mockResolvedValue({
      data: {
        session: { access_token: 'aal1-access', refresh_token: 'aal1-refresh' },
        user: { id: 'user-1', email: 'user@peakflo.co' }
      },
      error: null
    })
  }

  it('new /verify MFA_REQUIRED returns the code step before companies; code → /verify → select-tenant with no second code', async () => {
    let verifyCalls = 0
    let selectCalls = 0
    const fetchFn = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.endsWith('/api/20x/auth/verify')) {
        verifyCalls++
        if (verifyCalls === 1) {
          return response(401, {
            code: 'MFA_REQUIRED',
            factors: [{ id: 'factor-1', friendlyName: 'Phone' }]
          })
        }
        return response(200, { companies: [{ id: 'tenant-1', name: 'Peakflo', isPrimary: true }] })
      }
      if (url.includes('/api/20x/auth/select-tenant')) {
        selectCalls++
        return response(200, {
          token: 'jwt-token',
          expiresIn: 3600,
          tenant: { id: 'tenant-1', name: 'Peakflo' }
        })
      }
      if (url.includes('/api/auth/mfa/verify')) {
        return response(200, {
          session: { accessToken: 'aal2-access', refreshToken: 'aal2-refresh', expiresIn: 3600 }
        })
      }
      if (url.includes('/api/20x/ai-gateway/virtual-key')) throw new Error('AI gateway unavailable')
      throw new Error(`Unexpected fetch URL: ${url}`)
    })
    vi.stubGlobal('fetch', fetchFn)
    mockAal1SignIn()

    const auth = new EnterpriseAuth(db as never)
    const outcome = await auth.login('user@peakflo.co', 'password')
    expect(outcome).toEqual({
      status: 'step_required',
      step: 'mfa_code',
      message: 'Enter the code from your authenticator app.',
      factors: [{ id: 'factor-1', friendlyName: 'Phone' }]
    })
    expect(selectCalls).toBe(0)
    expect(dec(db.getSetting('enterprise_supabase_access_token'))).toBe('aal1-access')
    expect(db.getSetting('enterprise_pending_sign_in')).not.toBeNull()
    expect((await auth.getSession()).isAuthenticated).toBe(false)
    expect(authMock.refreshSession).not.toHaveBeenCalled()

    expect(await auth.verifyMfaCode('123456', 'factor-1')).toEqual({ status: 'ok' })
    const verified = await auth.verifySignInSession()
    expect(verified).toEqual({
      userId: 'user-1',
      email: 'user@peakflo.co',
      companies: [{ id: 'tenant-1', name: 'Peakflo', isPrimary: true }]
    })
    expect(verifyCalls).toBe(2)
    expect(selectCalls).toBe(0)
    expect(db.getSetting('enterprise_pending_sign_in')).not.toBeNull()
    expect((await auth.getSession()).isAuthenticated).toBe(false)

    const verifyRequests = (fetchFn.mock.calls as Array<[RequestInfo | URL, RequestInit?]>).filter(
      ([input]) => String(input).endsWith('/api/20x/auth/verify')
    )
    expect((verifyRequests[1]?.[1]?.headers as Record<string, string>)?.Authorization).toBe(
      'Bearer aal2-access'
    )

    const selected = await auth.selectTenant('tenant-1')
    expect(selected).toMatchObject({
      status: 'ok',
      tenant: { id: 'tenant-1', name: 'Peakflo' }
    })
    expect(selectCalls).toBe(1)
    const selectCall = (fetchFn.mock.calls as Array<[RequestInfo | URL, RequestInit?]>).find(
      ([input]) => String(input).includes('/api/20x/auth/select-tenant')
    )
    expect((selectCall?.[1]?.headers as Record<string, string>)?.Authorization).toBe(
      'Bearer aal2-access'
    )
    expect(db.getSetting('enterprise_pending_sign_in')).toBeNull()
    expect((await auth.getSession()).isAuthenticated).toBe(true)
  })

  it('new /verify MFA_SETUP_REQUIRED recovery_code starts setup with no tenant; setup → /verify loads companies', async () => {
    let verifyCalls = 0
    let selectCalls = 0
    const fetchFn = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.endsWith('/api/20x/auth/verify')) {
        verifyCalls++
        if (verifyCalls === 1) {
          return response(403, {
            code: 'MFA_SETUP_REQUIRED',
            reason: 'recovery_code'
          })
        }
        return response(200, { companies: [{ id: 'tenant-1', name: 'Peakflo', isPrimary: true }] })
      }
      if (url.includes('/api/auth/mfa/enroll/verify')) {
        return response(200, {
          session: { accessToken: 'aal2-access', refreshToken: 'aal2-refresh', expiresIn: 3600 },
          recoveryCodes: ['AAAA-1111', 'BBBB-2222']
        })
      }
      if (url.includes('/api/auth/mfa/enroll')) {
        return response(200, {
          factorId: 'factor-new',
          qrCode: 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=',
          secret: 'FAKE-SECRET-ABCD',
          uri: 'otpauth://totp/Workflo:user@peakflo.co?secret=FAKE-SECRET-ABCD&issuer=Workflo'
        })
      }
      if (url.includes('/api/20x/auth/select-tenant')) {
        selectCalls++
        return response(200, {
          token: 'jwt-token',
          expiresIn: 3600,
          tenant: { id: 'tenant-1', name: 'Peakflo' }
        })
      }
      if (url.includes('/api/20x/ai-gateway/virtual-key')) throw new Error('AI gateway unavailable')
      throw new Error(`Unexpected fetch URL: ${url}`)
    })
    vi.stubGlobal('fetch', fetchFn)
    mockAal1SignIn()

    const auth = new EnterpriseAuth(db as never)
    const outcome = await auth.login('user@peakflo.co', 'password')
    expect(outcome).toEqual({
      status: 'step_required',
      step: 'mfa_setup',
      message: 'Set up two-factor authentication with an authenticator app to continue.',
      reason: 'recovery_code'
    })
    expect(db.getSetting('enterprise_tenant_id')).toBeNull()
    expect(db.getSetting('enterprise_jwt')).toBeNull()
    expect(dec(db.getSetting('enterprise_supabase_access_token'))).toBe('aal1-access')
    expect((await auth.getSession()).isAuthenticated).toBe(false)

    const enrollment = await auth.enrollMfa('Authenticator app')
    if (enrollment.status !== 'ok') throw new Error('expected enrollment')
    const verified = await auth.verifyMfaEnrollment(enrollment.factorId, '222222')
    expect(verified).toEqual({ status: 'ok', recoveryCodes: ['AAAA-1111', 'BBBB-2222'] })

    const loaded = await auth.verifySignInSession()
    expect(loaded).toEqual({
      userId: 'user-1',
      email: 'user@peakflo.co',
      companies: [{ id: 'tenant-1', name: 'Peakflo', isPrimary: true }]
    })
    expect(verifyCalls).toBe(2)
    const verifyRequests = (fetchFn.mock.calls as Array<[RequestInfo | URL, RequestInit?]>).filter(
      ([input]) => String(input).endsWith('/api/20x/auth/verify')
    )
    expect((verifyRequests[1]?.[1]?.headers as Record<string, string>)?.Authorization).toBe(
      'Bearer aal2-access'
    )
    expect((await auth.getSession()).isAuthenticated).toBe(false)

    const selected = await auth.selectTenant('tenant-1')
    expect(selected).toMatchObject({ status: 'ok', tenant: { id: 'tenant-1', name: 'Peakflo' } })
    expect(selectCalls).toBe(1)
    expect((await auth.getSession()).isAuthenticated).toBe(true)
  })

  it('new /verify 503 SIGN_IN_POLICY_UNAVAILABLE keeps the session and retries without asking for the password again', async () => {
    let verifyCalls = 0
    const fetchFn = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.endsWith('/api/20x/auth/verify')) {
        verifyCalls++
        if (verifyCalls === 1) {
          return responseWithHeaders(
            503,
            { code: 'SIGN_IN_POLICY_UNAVAILABLE' },
            { 'retry-after': '5' }
          )
        }
        return response(200, { companies: [{ id: 'tenant-1', name: 'Peakflo', isPrimary: true }] })
      }
      if (url.includes('/api/20x/auth/select-tenant')) {
        return response(200, {
          token: 'jwt-token',
          expiresIn: 3600,
          tenant: { id: 'tenant-1', name: 'Peakflo' }
        })
      }
      if (url.includes('/api/20x/ai-gateway/virtual-key')) throw new Error('AI gateway unavailable')
      throw new Error(`Unexpected fetch URL: ${url}`)
    })
    vi.stubGlobal('fetch', fetchFn)
    mockAal1SignIn()

    const auth = new EnterpriseAuth(db as never)
    const outcome = await auth.login('user@peakflo.co', 'password')
    expect(outcome).toEqual({
      status: 'unavailable',
      message: 'Sign-in checks are temporarily unavailable. Try again.',
      retryAfterSeconds: 5
    })
    expect(authMock.signInWithPassword).toHaveBeenCalledTimes(1)
    expect(authMock.refreshSession).not.toHaveBeenCalled()
    expect(dec(db.getSetting('enterprise_supabase_access_token'))).toBe('aal1-access')
    expect(dec(db.getSetting('enterprise_supabase_refresh_token'))).toBe('aal1-refresh')
    expect(db.getSetting('enterprise_pending_sign_in')).not.toBeNull()
    expect((await auth.getSession()).isAuthenticated).toBe(false)
    expect(db.getSetting('enterprise_tenant_id')).toBeNull()

    const retried = await auth.verifySignInSession()
    expect(retried).toEqual({
      userId: 'user-1',
      email: 'user@peakflo.co',
      companies: [{ id: 'tenant-1', name: 'Peakflo', isPrimary: true }]
    })
    expect(authMock.signInWithPassword).toHaveBeenCalledTimes(1)
    expect(authMock.refreshSession).not.toHaveBeenCalled()
    expect((await auth.getSession()).isAuthenticated).toBe(false)

    const selected = await auth.selectTenant('tenant-1')
    expect(selected).toMatchObject({ status: 'ok', tenant: { id: 'tenant-1', name: 'Peakflo' } })
    expect((await auth.getSession()).isAuthenticated).toBe(true)
  })

  it('old server /verify still returns companies and asks for 2FA only at select-tenant', async () => {
    let selectCalls = 0
    const fetchFn = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.endsWith('/api/20x/auth/verify')) {
        return response(200, { companies: [{ id: 'tenant-1', name: 'Peakflo', isPrimary: true }] })
      }
      if (url.includes('/api/20x/auth/select-tenant')) {
        selectCalls++
        if (selectCalls === 1) {
          return response(401, {
            code: 'MFA_REQUIRED',
            factors: [{ id: 'factor-1', friendlyName: 'Phone' }]
          })
        }
        return response(200, {
          token: 'jwt-token',
          expiresIn: 3600,
          tenant: { id: 'tenant-1', name: 'Peakflo' }
        })
      }
      if (url.includes('/api/auth/mfa/verify')) {
        return response(200, {
          session: { accessToken: 'aal2-access', refreshToken: 'aal2-refresh', expiresIn: 3600 }
        })
      }
      if (url.includes('/api/20x/ai-gateway/virtual-key')) throw new Error('AI gateway unavailable')
      throw new Error(`Unexpected fetch URL: ${url}`)
    })
    vi.stubGlobal('fetch', fetchFn)
    mockAal1SignIn()

    const auth = new EnterpriseAuth(db as never)
    const outcome = await auth.login('user@peakflo.co', 'password')
    expect(outcome).toEqual({
      userId: 'user-1',
      email: 'user@peakflo.co',
      companies: [{ id: 'tenant-1', name: 'Peakflo', isPrimary: true }]
    })
    expect(db.getSetting('enterprise_pending_sign_in')).not.toBeNull()
    expect((await auth.getSession()).isAuthenticated).toBe(false)

    const refusal = await auth.selectTenant('tenant-1')
    expect(refusal).toEqual({
      status: 'step_required',
      step: 'mfa_code',
      message: 'Enter the code from your authenticator app.',
      factors: [{ id: 'factor-1', friendlyName: 'Phone' }]
    })
    expect(selectCalls).toBe(1)

    expect(await auth.verifyMfaCode('123456', 'factor-1')).toEqual({ status: 'ok' })
    const selected = await auth.selectTenant('tenant-1')
    expect(selected).toMatchObject({ status: 'ok', tenant: { id: 'tenant-1', name: 'Peakflo' } })
    expect(selectCalls).toBe(2)
    expect(
      (fetchFn.mock.calls as Array<[RequestInfo | URL]>).filter(([input]) =>
        String(input).endsWith('/api/20x/auth/verify')
      )
    ).toHaveLength(1)
    expect((await auth.getSession()).isAuthenticated).toBe(true)
  })

  it('listCompanies returns a /verify step refusal for an established session without clearing the current company', async () => {
    let verifyCalls = 0
    const fetchFn = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.endsWith('/api/20x/auth/verify')) {
        verifyCalls++
        if (verifyCalls === 1) {
          return response(401, {
            code: 'MFA_REQUIRED',
            factors: [{ id: 'factor-1', friendlyName: 'Phone' }]
          })
        }
        return response(200, { companies: [{ id: 'tenant-2', name: 'Other Co', isPrimary: false }] })
      }
      if (url.includes('/api/auth/mfa/verify')) {
        return response(200, {
          session: { accessToken: 'aal2-access', refreshToken: 'aal2-refresh', expiresIn: 3600 }
        })
      }
      throw new Error(`Unexpected fetch URL: ${url}`)
    })
    vi.stubGlobal('fetch', fetchFn)
    seedFullSession(db)

    const auth = new EnterpriseAuth(db as never)
    const first = await auth.listCompanies()
    expect(first).toEqual({
      status: 'step_required',
      step: 'mfa_code',
      message: 'Enter the code from your authenticator app.',
      factors: [{ id: 'factor-1', friendlyName: 'Phone' }]
    })
    expect(db.getSetting('enterprise_pending_sign_in')).toBeNull()
    expect(await auth.getSession()).toEqual({
      isAuthenticated: true,
      userEmail: 'user@peakflo.co',
      userId: 'user-1',
      currentTenant: { id: 'tenant-1', name: 'Peakflo' }
    })

    expect(await auth.verifyMfaCode('123456', 'factor-1')).toEqual({ status: 'ok' })
    const second = await auth.listCompanies()
    expect(second).toEqual([{ id: 'tenant-2', name: 'Other Co', isPrimary: false }])
    expect(verifyCalls).toBe(2)
    expect((await auth.getSession()).currentTenant).toEqual({ id: 'tenant-1', name: 'Peakflo' })
  })

  beforeEach(() => {
    db = new MockDb()
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    authMock.signOut.mockResolvedValue({})
    authMock.refreshSession.mockResolvedValue({ data: { session: null }, error: null })
    authMock.signInWithPassword.mockResolvedValue({ data: null, error: null })
    vi.stubGlobal('fetch', vi.fn(async () => response(200, {})))
  })

  afterEach(() => {
    setSelectedCompanyBrand(null)
    warnSpy.mockRestore()
    vi.unstubAllGlobals()
    vi.clearAllMocks()
  })

  it('MFA_REQUIRED on select-tenant does not refresh or clear; verify → select succeeds', async () => {
    let selectCalls = 0
    const fetchFn = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.endsWith('/api/20x/auth/verify')) {
        return response(200, { companies: [{ id: 'tenant-1', name: 'Peakflo', isPrimary: true }] })
      }
      if (url.includes('/api/20x/auth/select-tenant')) {
        selectCalls++
        if (selectCalls === 1) {
          return response(401, {
            code: 'MFA_REQUIRED',
            message: 'Enter the code from your authenticator app.',
            factors: [
              { id: 'factor-1', friendlyName: 'Phone' },
              { id: 'factor-2', friendlyName: null }
            ]
          })
        }
        return response(200, {
          token: 'jwt-token',
          expiresIn: 3600,
          tenant: { id: 'tenant-1', name: 'Peakflo' }
        })
      }
      if (url.includes('/api/auth/mfa/verify')) {
        return response(200, {
          session: { accessToken: 'aal2-access', refreshToken: 'aal2-refresh', expiresIn: 3600 }
        })
      }
      if (url.includes('/api/20x/ai-gateway/virtual-key')) {
        throw new Error('AI gateway unavailable')
      }
      throw new Error(`Unexpected fetch URL: ${url}`)
    })
    vi.stubGlobal('fetch', fetchFn)

    ;(authMock.signInWithPassword as unknown as { mockResolvedValue: (v: unknown) => void }).mockResolvedValue({
      data: {
        session: { access_token: 'aal1-access', refresh_token: 'aal1-refresh' },
        user: { id: 'user-1', email: 'user@peakflo.co' }
      },
      error: null
    })

    const auth = new EnterpriseAuth(db as never)
    await auth.login('user@peakflo.co', 'password')
    expect(db.getSetting('enterprise_pending_sign_in')).not.toBeNull()
    expect((await auth.getSession()).isAuthenticated).toBe(false)

    const refusal = await auth.selectTenant('tenant-1')
    expect(refusal).toEqual({
      status: 'step_required',
      step: 'mfa_code',
      message: 'Enter the code from your authenticator app.',
      factors: [
        { id: 'factor-1', friendlyName: 'Phone' },
        { id: 'factor-2', friendlyName: null }
      ]
    })
    // 401 MFA_REQUIRED is a policy refusal — no Supabase refresh, no credential clear.
    expect(authMock.refreshSession).not.toHaveBeenCalled()
    expect(dec(db.getSetting('enterprise_supabase_access_token'))).toBe('aal1-access')
    expect(dec(db.getSetting('enterprise_supabase_refresh_token'))).toBe('aal1-refresh')
    expect(
      warnSpy.mock.calls.some((c) => String(c[0]).includes('auth_state_cleared'))
    ).toBe(false)
    expect((await auth.getSession()).isAuthenticated).toBe(false)

    const verified = await auth.verifyMfaCode('123456', 'factor-1')
    expect(verified).toEqual({ status: 'ok' })
    expect(dec(db.getSetting('enterprise_supabase_access_token'))).toBe('aal2-access')
    expect(dec(db.getSetting('enterprise_supabase_refresh_token'))).toBe('aal2-refresh')
    expect((await auth.getSession()).isAuthenticated).toBe(false)

    const selected = await auth.selectTenant('tenant-1')
    expect(selected).toMatchObject({
      status: 'ok',
      tenant: { id: 'tenant-1', name: 'Peakflo' }
    })
    expect(db.getSetting('enterprise_pending_sign_in')).toBeNull()
    const session = await auth.getSession()
    expect(session.isAuthenticated).toBe(true)
    expect(session.userEmail).toBe('user@peakflo.co')
    expect(session.currentTenant).toEqual({ id: 'tenant-1', name: 'Peakflo' })

    // Verify request carried the aal1 bearer and the selected factor.
    const verifyCall = (fetchFn.mock.calls as Array<[RequestInfo | URL, RequestInit?]>).find(
      ([input]) => String(input).includes('/api/auth/mfa/verify')
    )
    expect((verifyCall?.[1]?.headers as Record<string, string>)?.Authorization).toBe(
      'Bearer aal1-access'
    )
    expect(JSON.parse(String(verifyCall?.[1]?.body))).toEqual({
      code: '123456',
      factorId: 'factor-1'
    })
  })

  it('other select-tenant 401 still refreshes and retries once', async () => {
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
        if (selectCalls === 1) return response(401, { message: 'Token expired' })
        return response(200, {
          token: 'jwt-token',
          expiresIn: 3600,
          tenant: { id: 'tenant-1', name: 'Peakflo' }
        })
      }
      if (url.includes('/api/20x/ai-gateway/virtual-key')) throw new Error('AI gateway unavailable')
      throw new Error(`Unexpected fetch URL: ${url}`)
    })
    vi.stubGlobal('fetch', fetchFn)

    const auth = new EnterpriseAuth(db as never)
    const result = await auth.selectTenant('tenant-1')
    expect(result).toMatchObject({ status: 'ok', tenant: { id: 'tenant-1', name: 'Peakflo' } })
    expect(authMock.refreshSession).toHaveBeenCalledTimes(1)
    expect(selectCalls).toBe(2)
  })

  it('wrong code returns attemptsRemaining without logging the code', async () => {
    seedPartialSession(db)
    vi.stubGlobal('fetch', vi.fn(async () =>
      response(400, {
        code: 'INVALID_CODE',
        message: 'That code is incorrect.',
        attemptsRemaining: 3
      })
    ))

    const auth = new EnterpriseAuth(db as never)
    const result = await auth.verifyMfaCode('654321')

    expect(result).toEqual({
      status: 'error',
      code: 'INVALID_CODE',
      message: 'That code is incorrect.',
      attemptsRemaining: 3
    })
    expect(JSON.stringify(warnSpy.mock.calls)).not.toContain('654321')
  })

  it('lockout returns MFA_LOCKED and lockedUntil', async () => {
    seedPartialSession(db)
    vi.stubGlobal('fetch', vi.fn(async () =>
      response(429, {
        code: 'MFA_LOCKED',
        message: 'Too many attempts. Try again later.',
        lockedUntil: '2026-12-27T07:00:00.000Z'
      })
    ))

    const auth = new EnterpriseAuth(db as never)
    const result = await auth.verifyMfaCode('111111')

    expect(result).toEqual({
      status: 'error',
      code: 'MFA_LOCKED',
      message: 'Too many attempts. Try again later.',
      lockedUntil: '2026-12-27T07:00:00.000Z'
    })
  })

  it('refreshes the Supabase session once and retries on 401 without a security code', async () => {
    seedPartialSession(db)
    authMock.refreshSession.mockResolvedValue({
      data: { session: { access_token: 'fresh-access', refresh_token: 'fresh-refresh' } },
      error: null
    })

    let verifyCalls = 0
    const fetchFn = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes('/api/auth/mfa/verify')) {
        verifyCalls++
        if (verifyCalls === 1) return response(401, { message: 'Token expired' })
        return response(200, {
          session: { accessToken: 'aal2-access', refreshToken: 'aal2-refresh', expiresIn: 3600 }
        })
      }
      throw new Error(`Unexpected fetch URL: ${String(input)}`)
    })
    vi.stubGlobal('fetch', fetchFn)

    const auth = new EnterpriseAuth(db as never)
    const result = await auth.verifyMfaCode('123456')

    expect(result).toEqual({ status: 'ok' })
    expect(authMock.refreshSession).toHaveBeenCalledTimes(1)
    expect(verifyCalls).toBe(2)
    const verifyRequests = (fetchFn.mock.calls as Array<[RequestInfo | URL, RequestInit?]>).filter(
      ([input]) => String(input).includes('/api/auth/mfa/verify')
    )
    expect((verifyRequests[1]?.[1]?.headers as Record<string, string>)?.Authorization).toBe(
      'Bearer fresh-access'
    )
    expect(JSON.parse(String(verifyRequests[1]?.[1]?.body))).toEqual({ code: '123456' })
    expect(dec(db.getSetting('enterprise_supabase_access_token'))).toBe('aal2-access')
  })

  it.each(['INVALID_CODE', 'MFA_REQUIRED'])(
    'does not refresh or resend a 401 carrying a security code (%s)',
    async (code) => {
      seedPartialSession(db)
      authMock.refreshSession.mockResolvedValue({
        data: { session: { access_token: 'fresh-access', refresh_token: 'fresh-refresh' } },
        error: null
      })
      const fetchFn = vi.fn(async () =>
        response(401, {
          code,
          message: 'Security step or invalid code.',
          ...(code === 'INVALID_CODE' ? { attemptsRemaining: 4 } : { factors: [] })
        })
      )
      vi.stubGlobal('fetch', fetchFn)

      const auth = new EnterpriseAuth(db as never)
      const result = await auth.verifyMfaCode('654321')

      expect(result).toMatchObject({ status: 'error', code })
      expect(fetchFn).toHaveBeenCalledTimes(1)
      expect(authMock.refreshSession).not.toHaveBeenCalled()
    }
  )

  it('does not refresh or retry again when the retried request still returns 401 without a security code', async () => {
    seedPartialSession(db)
    authMock.refreshSession.mockResolvedValue({
      data: { session: { access_token: 'fresh-access', refresh_token: 'fresh-refresh' } },
      error: null
    })
    const fetchFn = vi.fn(async () => response(401, { message: 'Token expired' }))
    vi.stubGlobal('fetch', fetchFn)

    const auth = new EnterpriseAuth(db as never)
    const result = await auth.verifyMfaCode('123456')

    expect(result).toMatchObject({ status: 'error', code: null, message: 'Token expired' })
    expect(authMock.refreshSession).toHaveBeenCalledTimes(1)
    expect(fetchFn).toHaveBeenCalledTimes(2)
  })

  it('recovery code → enroll → enroll/verify returns recovery codes and stores new session', async () => {
    seedPartialSession(db)
    const fetchFn = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/api/auth/mfa/recovery')) {
        return response(200, {
          ok: true,
          code: 'MFA_SETUP_REQUIRED',
          message: 'Recovery code accepted. Set up your authenticator app again.',
          reason: 'recovery_code',
          recoveryCodesRemaining: 4,
          factorsDeleted: 1,
          grantsRevoked: true,
          emailSent: true
        })
      }
      if (url.includes('/api/auth/mfa/enroll/verify')) {
        return response(200, {
          session: { accessToken: 'aal2-access', refreshToken: 'aal2-refresh', expiresIn: 3600 },
          recoveryCodes: ['AAAA-1111', 'BBBB-2222']
        })
      }
      if (url.includes('/api/auth/mfa/enroll')) {
        return response(200, {
          factorId: 'factor-new',
          qrCode: 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=',
          secret: 'FAKE-SECRET-ABCD',
          uri: 'otpauth://totp/Workflo:user@peakflo.co?secret=FAKE-SECRET-ABCD&issuer=Workflo'
        })
      }
      throw new Error(`Unexpected fetch URL: ${url}`)
    })
    vi.stubGlobal('fetch', fetchFn)

    const auth = new EnterpriseAuth(db as never)

    const recovered = await auth.verifyRecoveryCode('RECOV-1234')
    expect(recovered).toEqual({
      status: 'ok',
      recoveryCodesRemaining: 4,
      factorsDeleted: 1,
      grantsRevoked: true,
      emailSent: true
    })

    const enrollment = await auth.enrollMfa('Authenticator app')
    expect(enrollment).toMatchObject({
      status: 'ok',
      factorId: 'factor-new',
      qrCode: 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=',
      secret: 'FAKE-SECRET-ABCD'
    })
    if (enrollment.status !== 'ok') throw new Error('expected enrollment')

    const verified = await auth.verifyMfaEnrollment(enrollment.factorId, '222222')
    expect(verified).toEqual({ status: 'ok', recoveryCodes: ['AAAA-1111', 'BBBB-2222'] })
    expect(dec(db.getSetting('enterprise_supabase_access_token'))).toBe('aal2-access')
    expect(dec(db.getSetting('enterprise_supabase_refresh_token'))).toBe('aal2-refresh')

    // Secrets, codes and one-time recovery codes never reach logs.
    const logs = JSON.stringify(warnSpy.mock.calls)
    expect(logs).not.toContain('FAKE-SECRET-ABCD')
    expect(logs).not.toContain('AAAA-1111')
    expect(logs).not.toContain('RECOV-1234')
    expect(logs).not.toContain('222222')
  })

  it('password change reports changed and unconfirmed without logging passwords', async () => {
    seedPartialSession(db)
    let calls = 0
    vi.stubGlobal('fetch', vi.fn(async () => {
      calls++
      if (calls === 1) {
        return response(200, { ok: true, status: 'changed', revoked: true })
      }
      return response(200, {
        ok: true,
        status: 'unconfirmed',
        message: 'We could not confirm the change. Sign in with your new password.'
      })
    }))

    const auth = new EnterpriseAuth(db as never)
    const changed = await auth.changePassword('old-password-fake', 'new-password-fake')
    expect(changed).toEqual({
      status: 'ok',
      passwordStatus: 'changed',
      revoked: true
    })

    const unconfirmed = await auth.changePassword('old-password-fake', 'new-password-fake')
    expect(unconfirmed).toEqual({
      status: 'ok',
      passwordStatus: 'unconfirmed',
      message: 'We could not confirm the change. Sign in with your new password.'
    })

    const logs = JSON.stringify(warnSpy.mock.calls)
    expect(logs).not.toContain('old-password-fake')
    expect(logs).not.toContain('new-password-fake')
  })

  it('503 on select-tenant keeps partial session but reports signed out until retry succeeds', async () => {
    db.setSetting('enterprise_supabase_access_token', enc('aal1-access'))
    db.setSetting('enterprise_supabase_refresh_token', enc('aal1-refresh'))
    ;(authMock.signInWithPassword as unknown as { mockResolvedValue: (v: unknown) => void }).mockResolvedValue({
      data: {
        session: { access_token: 'aal1-access', refresh_token: 'aal1-refresh' },
        user: { id: 'user-1', email: 'user@peakflo.co' }
      },
      error: null
    })
    let selectCalls = 0
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.endsWith('/api/20x/auth/verify')) {
        return response(200, { companies: [{ id: 'tenant-1', name: 'Peakflo', isPrimary: true }] })
      }
      if (url.includes('/api/20x/auth/select-tenant')) {
        selectCalls++
        if (selectCalls === 1) {
          return response(503, {
            error: 'Service Unavailable',
            code: 'SIGN_IN_POLICY_UNAVAILABLE',
            message: 'Sign-in checks are temporarily unavailable. Try again.'
          })
        }
        return response(200, {
          token: 'jwt-token',
          expiresIn: 3600,
          tenant: { id: 'tenant-1', name: 'Peakflo' }
        })
      }
      if (url.includes('/api/20x/ai-gateway/virtual-key')) throw new Error('AI gateway unavailable')
      throw new Error(`Unexpected fetch URL: ${url}`)
    }))

    const auth = new EnterpriseAuth(db as never)
    await auth.login('user@peakflo.co', 'password')

    const unavailable = await auth.selectTenant('tenant-1')
    expect(unavailable).toEqual({
      status: 'unavailable',
      message: 'Sign-in checks are temporarily unavailable. Try again.'
    })
    expect(dec(db.getSetting('enterprise_supabase_access_token'))).toBe('aal1-access')
    expect((await auth.getSession()).isAuthenticated).toBe(false)

    const ok = await auth.selectTenant('tenant-1')
    expect(ok).toMatchObject({ status: 'ok', tenant: { id: 'tenant-1', name: 'Peakflo' } })
    expect((await auth.getSession()).isAuthenticated).toBe(true)
  })

  it('refresh refusal keeps session, prompts once, then works after step completion', async () => {
    seedFullSession(db)
    authMock.refreshSession.mockResolvedValue({
      data: { session: { access_token: 'aal1-access-2', refresh_token: 'aal1-refresh-2' } },
      error: null
    })

    let refreshShouldRefuse = true
    const fetchFn = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/api/20x/auth/refresh')) {
        if (refreshShouldRefuse) {
          return response(401, {
            code: 'MFA_REQUIRED',
            message: 'Enter the code from your authenticator app.',
            factors: [{ id: 'factor-1', friendlyName: 'Phone' }]
          })
        }
        return response(200, { token: 'jwt-new', expiresIn: 3600 })
      }
      if (url.includes('/api/auth/mfa/verify')) {
        return response(200, {
          session: { accessToken: 'aal2-access', refreshToken: 'aal2-refresh', expiresIn: 3600 }
        })
      }
      throw new Error(`Unexpected fetch URL: ${url}`)
    })
    vi.stubGlobal('fetch', fetchFn)

    const prompts: unknown[] = []
    const auth = new EnterpriseAuth(db as never, (event) => {
      prompts.push(event)
      return true
    })

    const first = await auth.refreshToken()
    expect(first).toEqual({
      status: 'step_required',
      step: 'mfa_code',
      message: 'Enter the code from your authenticator app.',
      factors: [{ id: 'factor-1', friendlyName: 'Phone' }]
    })
    expect(prompts).toHaveLength(1)
    // Session kept and still reported signed in (established session, not fresh login).
    expect(dec(db.getSetting('enterprise_supabase_refresh_token'))).toBe('aal1-refresh-2')
    expect(db.getSetting('enterprise_tenant_id')).toBe('tenant-1')
    expect(db.getSetting('enterprise_jwt')).not.toBeNull()
    expect((await auth.getSession()).isAuthenticated).toBe(true)

    // A second refresh refusal while the prompt is active does not re-prompt.
    await auth.refreshToken()
    expect(prompts).toHaveLength(1)

    // Complete the step, then refresh works again. Supabase now refreshes the
    // upgraded aal2 session.
    expect(await auth.verifyMfaCode('333333')).toEqual({ status: 'ok' })
    authMock.refreshSession.mockResolvedValue({
      data: { session: { access_token: 'aal2-access', refresh_token: 'aal2-refresh' } },
      error: null
    })
    refreshShouldRefuse = false
    const refreshed = await auth.refreshToken()
    expect(refreshed).toEqual({ status: 'ok', token: 'jwt-new' })
    expect(dec(db.getSetting('enterprise_supabase_access_token'))).toBe('aal2-access')
  })

  it('refresh 503 keeps session without prompting; later MFA_REQUIRED prompts once', async () => {
    seedFullSession(db)
    authMock.refreshSession.mockResolvedValue({
      data: { session: { access_token: 'aal1-access-2', refresh_token: 'aal1-refresh-2' } },
      error: null
    })
    let refreshCalls = 0
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes('/api/20x/auth/refresh')) {
        refreshCalls++
        if (refreshCalls === 1) {
          return response(503, {
            error: 'Service Unavailable',
            code: 'SIGN_IN_POLICY_UNAVAILABLE',
            message: 'Sign-in checks are temporarily unavailable. Try again.'
          })
        }
        return response(401, {
          code: 'MFA_REQUIRED',
          message: 'Enter the code from your authenticator app.',
          factors: [{ id: 'factor-1', friendlyName: 'Phone' }]
        })
      }
      throw new Error(`Unexpected fetch URL: ${String(input)}`)
    }))

    const prompts: unknown[] = []
    const auth = new EnterpriseAuth(db as never, (event) => {
      prompts.push(event)
      return true
    })

    const unavailable = await auth.refreshToken()
    expect(unavailable).toEqual({
      status: 'unavailable',
      message: 'Sign-in checks are temporarily unavailable. Try again.'
    })
    // The renderer ignores 'unavailable', so it must never set the prompt flag.
    expect(prompts).toHaveLength(0)
    expect(db.getSetting('enterprise_supabase_refresh_token')).not.toBeNull()
    expect(db.getSetting('enterprise_tenant_id')).toBe('tenant-1')
    expect((await auth.getSession()).isAuthenticated).toBe(true)

    const required = await auth.refreshToken()
    expect(required).toMatchObject({ status: 'step_required', step: 'mfa_code' })
    expect(prompts).toHaveLength(1)

    // Duplicate refusal while the prompt is open does not re-prompt.
    await auth.refreshToken()
    expect(prompts).toHaveLength(1)

    auth.dismissRefreshPrompt()
    await auth.refreshToken()
    expect(prompts).toHaveLength(2)
  })

  it('does not suppress a later prompt when the event could not be delivered (no window)', async () => {
    seedFullSession(db)
    authMock.refreshSession.mockResolvedValue({
      data: { session: { access_token: 'aal1-access-2', refresh_token: 'aal1-refresh-2' } },
      error: null
    })
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes('/api/20x/auth/refresh')) {
        return response(401, {
          code: 'MFA_REQUIRED',
          message: 'Enter the code from your authenticator app.',
          factors: [{ id: 'factor-1', friendlyName: 'Phone' }]
        })
      }
      throw new Error(`Unexpected fetch URL: ${String(input)}`)
    }))

    const prompts: unknown[] = []
    const auth = new EnterpriseAuth(db as never, (event) => {
      prompts.push(event)
      return false
    })

    await auth.refreshToken()
    expect(prompts).toHaveLength(1)
    // The renderer never received the first event, so the next refusal must prompt again.
    await auth.refreshToken()
    expect(prompts).toHaveLength(2)
  })

  it('existing signed-in user keeps session when tenant selection returns a step', async () => {
    seedFullSession(db)
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/api/20x/auth/select-tenant')) {
        return response(403, {
          code: 'MFA_SETUP_REQUIRED',
          message: 'Acme requires two-factor authentication. Set it up to continue.'
        })
      }
      throw new Error(`Unexpected fetch URL: ${url}`)
    }))

    const auth = new EnterpriseAuth(db as never)
    const result = await auth.selectTenant('tenant-1')
    expect(result).toEqual({
      status: 'step_required',
      step: 'mfa_setup',
      message: 'Acme requires two-factor authentication. Set it up to continue.'
    })
    // Established session stays signed in and is not hidden by a pending marker.
    expect(db.getSetting('enterprise_pending_sign_in')).toBeNull()
    expect((await auth.getSession()).isAuthenticated).toBe(true)
    expect(db.getSetting('enterprise_jwt')).not.toBeNull()
  })

  it('skips background refresh and API calls while sign-in is pending', async () => {
    seedPartialSession(db)
    db.setSetting('enterprise_pending_sign_in', JSON.stringify({ stage: 'tenant_selection' }))
    const fetchFn = vi.fn(async () => response(200, {}))
    vi.stubGlobal('fetch', fetchFn)
    authMock.refreshSession.mockResolvedValue({
      data: { session: { access_token: 'wrong-access', refresh_token: 'wrong-refresh' } },
      error: null
    })

    const auth = new EnterpriseAuth(db as never)

    await expect(auth.refreshToken()).rejects.toThrow(/Sign-in in progress/)
    await expect(auth.apiRequest('GET', '/api/20x/ai-gateway/usage')).rejects.toThrow(/Sign-in in progress/)

    expect(authMock.refreshSession).not.toHaveBeenCalled()
    expect(fetchFn).not.toHaveBeenCalled()
    expect(dec(db.getSetting('enterprise_supabase_access_token'))).toBe('aal1-access')
    expect(dec(db.getSetting('enterprise_supabase_refresh_token'))).toBe('aal1-refresh')
    expect(
      warnSpy.mock.calls.some((c) => String(c[0]).includes('auth_state_cleared'))
    ).toBe(false)
  })

  it('a rejected in-flight refresh for an older generation does not clear a newer login session', async () => {
    seedPartialSession(db)
    let releaseRefresh!: () => void
    const refreshGate = new Promise<void>((resolve) => {
      releaseRefresh = resolve
    })
    authMock.refreshSession.mockImplementation(async () => {
      await refreshGate
      return {
        data: { session: null },
        error: {
          message: 'Invalid Refresh Token: Already Used',
          status: 400,
          code: 'refresh_token_already_used'
        }
      }
    })
    ;(authMock.signInWithPassword as unknown as { mockResolvedValue: (v: unknown) => void }).mockResolvedValue({
      data: {
        session: { access_token: 'new-login-access', refresh_token: 'new-login-refresh' },
        user: { id: 'user-2', email: 'new@peakflo.co' }
      },
      error: null
    })
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).endsWith('/api/20x/auth/verify')) {
        return response(200, { companies: [] })
      }
      throw new Error(`Unexpected fetch URL: ${String(input)}`)
    }))

    const auth = new EnterpriseAuth(db as never)
    const refreshPromise = auth.refreshToken()
    expect(authMock.refreshSession).toHaveBeenCalledTimes(1)
    const loginPromise = auth.login('new@peakflo.co', 'password')
    releaseRefresh()

    await expect(refreshPromise).rejects.toThrow(/Session changed/)
    await expect(loginPromise).resolves.toEqual({
      userId: 'user-2',
      email: 'new@peakflo.co',
      companies: []
    })
    expect(dec(db.getSetting('enterprise_supabase_access_token'))).toBe('new-login-access')
    expect(dec(db.getSetting('enterprise_supabase_refresh_token'))).toBe('new-login-refresh')
    expect(
      warnSpy.mock.calls.some((c) => String(c[0]).includes('auth_state_cleared'))
    ).toBe(false)
    expect(
      warnSpy.mock.calls.some((c) => String(c[0]).includes('auth_refresh_stale_rejection_ignored'))
    ).toBe(true)
  })

  it('a late in-flight refresh success for an older generation does not overwrite a newer login session', async () => {
    seedPartialSession(db)
    let releaseRefresh!: () => void
    const refreshGate = new Promise<void>((resolve) => {
      releaseRefresh = resolve
    })
    authMock.refreshSession.mockImplementation(async () => {
      await refreshGate
      return {
        data: { session: { access_token: 'aal1-access-old', refresh_token: 'aal1-refresh-old' } },
        error: null
      }
    })
    ;(authMock.signInWithPassword as unknown as { mockResolvedValue: (v: unknown) => void }).mockResolvedValue({
      data: {
        session: { access_token: 'new-login-access', refresh_token: 'new-login-refresh' },
        user: { id: 'user-2', email: 'new@peakflo.co' }
      },
      error: null
    })
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).endsWith('/api/20x/auth/verify')) {
        return response(200, { companies: [] })
      }
      throw new Error(`Unexpected fetch URL: ${String(input)}`)
    }))

    const auth = new EnterpriseAuth(db as never)
    const refreshPromise = auth.refreshToken()
    expect(authMock.refreshSession).toHaveBeenCalledTimes(1)
    const loginPromise = auth.login('new@peakflo.co', 'password')
    releaseRefresh()

    await expect(refreshPromise).rejects.toThrow(/Session changed/)
    await expect(loginPromise).resolves.toEqual({
      userId: 'user-2',
      email: 'new@peakflo.co',
      companies: []
    })
    expect(dec(db.getSetting('enterprise_supabase_access_token'))).toBe('new-login-access')
    expect(dec(db.getSetting('enterprise_supabase_refresh_token'))).toBe('new-login-refresh')
    expect(
      warnSpy.mock.calls.some((c) => String(c[0]).includes('auth_refresh_stale_success_ignored'))
    ).toBe(true)
  })
})

describe('EnterpriseAuth — session lock and generation', () => {
  let db: MockDb
  let warnSpy: ReturnType<typeof vi.spyOn>

  const dec = (stored: string | null): string | null =>
    stored ? Buffer.from(stored, 'base64').toString('utf8') : null

  const seedPartialSession = (d: MockDb): void => {
    d.setSetting('enterprise_supabase_access_token', enc('aal1-access'))
    d.setSetting('enterprise_supabase_refresh_token', enc('aal1-refresh'))
    d.setSetting('enterprise_user_id', 'user-1')
    d.setSetting('enterprise_user_email', 'user@peakflo.co')
  }

  const seedFullSession = (d: MockDb): void => {
    seedPartialSession(d)
    d.setSetting('enterprise_jwt', enc('jwt-token'))
    d.setSetting('enterprise_jwt_expires_at', String(Date.now() + 10 * 60_000))
    d.setSetting('enterprise_tenant_id', 'tenant-1')
    d.setSetting('enterprise_tenant_name', 'Peakflo')
  }

  const response = (status: number, body: Record<string, unknown>) => ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body
  })

  const deferred = <T,>() => {
    let resolve!: (value: T) => void
    let reject!: (reason?: unknown) => void
    const promise = new Promise<T>((res, rej) => {
      resolve = res
      reject = rej
    })
    return { promise, resolve, reject }
  }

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

  it('a step waits for a running refresh before sending the code', async () => {
    seedFullSession(db)
    const refreshGate = deferred<{ data: { session: { access_token: string; refresh_token: string } }; error: null }>()
    authMock.refreshSession.mockImplementation(() => refreshGate.promise)
    const refreshFetchGate = deferred<ReturnType<typeof response>>()
    const verifyStarted = deferred<void>()
    let verifyAuthHeader: string | null = null
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.endsWith('/api/20x/auth/refresh')) return refreshFetchGate.promise
      if (url.includes('/api/auth/mfa/verify')) {
        verifyAuthHeader = (init?.headers as Record<string, string>)?.Authorization ?? null
        verifyStarted.resolve()
        return response(200, {
          session: { accessToken: 'aal2-access', refreshToken: 'aal2-refresh', expiresIn: 3600 }
        })
      }
      throw new Error(`Unexpected fetch URL: ${url}`)
    }))

    const auth = new EnterpriseAuth(db as never)
    const refreshPromise = auth.refreshToken()
    const verifyPromise = auth.verifyMfaCode('123456')
    // The code must not be sent while the refresh still owns the session lock.
    expect(authMock.refreshSession).toHaveBeenCalledTimes(1)
    expect(warnSpy.mock.calls.some((c) => String(c[0]).includes('auth_mfa_verify_start'))).toBe(false)

    refreshGate.resolve({
      data: { session: { access_token: 'rotated-access', refresh_token: 'rotated-refresh' } },
      error: null
    })
    await verifyStarted.promise
    await expect(verifyPromise).resolves.toEqual({ status: 'ok' })
    expect(verifyAuthHeader).toBe('Bearer rotated-access')
    expect(dec(db.getSetting('enterprise_supabase_access_token'))).toBe('aal2-access')

    refreshFetchGate.resolve(response(200, { token: 'jwt-new', expiresIn: 3600 }))
    await expect(refreshPromise).rejects.toThrow(/Session changed/)
    expect(dec(db.getSetting('enterprise_supabase_refresh_token'))).toBe('aal2-refresh')
  })

  it('a refresh waits for a running step before rotating the Supabase token', async () => {
    seedFullSession(db)
    const verifyGate = deferred<ReturnType<typeof response>>()
    const verifyStarted = deferred<void>()
    let refreshArg: { refresh_token: string } | null = null
    ;(authMock.refreshSession as unknown as {
      mockImplementation: (fn: (arg: { refresh_token: string }) => Promise<unknown>) => void
    }).mockImplementation(async (arg: { refresh_token: string }) => {
      refreshArg = arg
      return {
        data: { session: { access_token: 'aal2-access-2', refresh_token: 'aal2-refresh-2' } },
        error: null
      }
    })
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/api/auth/mfa/verify')) {
        verifyStarted.resolve()
        return verifyGate.promise
      }
      if (url.endsWith('/api/20x/auth/refresh')) {
        return response(200, { token: 'jwt-new', expiresIn: 3600 })
      }
      throw new Error(`Unexpected fetch URL: ${url}`)
    }))

    const auth = new EnterpriseAuth(db as never)
    const verifyPromise = auth.verifyMfaCode('123456')
    await verifyStarted.promise
    const refreshPromise = auth.refreshToken()
    expect(authMock.refreshSession).not.toHaveBeenCalled()

    verifyGate.resolve(response(200, {
      session: { accessToken: 'aal2-access', refreshToken: 'aal2-refresh', expiresIn: 3600 }
    }))
    await expect(verifyPromise).resolves.toEqual({ status: 'ok' })
    await expect(refreshPromise).resolves.toEqual({ status: 'ok', token: 'jwt-new' })
    expect(refreshArg).toEqual({ refresh_token: 'aal2-refresh' })
    expect(dec(db.getSetting('enterprise_supabase_access_token'))).toBe('aal2-access-2')
  })

  it('a refresh refusal for an old token does not open a second prompt after verify stores aal2', async () => {
    seedFullSession(db)
    authMock.refreshSession.mockResolvedValue({
      data: { session: { access_token: 'aal1-access-new', refresh_token: 'aal1-refresh-new' } },
      error: null
    })
    const refreshFetchGate = deferred<ReturnType<typeof response>>()
    const refreshFetchStarted = deferred<void>()
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/api/auth/mfa/verify')) {
        return response(200, {
          session: { accessToken: 'aal2-access', refreshToken: 'aal2-refresh', expiresIn: 3600 }
        })
      }
      if (url.endsWith('/api/20x/auth/refresh')) {
        refreshFetchStarted.resolve()
        return refreshFetchGate.promise
      }
      throw new Error(`Unexpected fetch URL: ${url}`)
    }))

    const prompts: unknown[] = []
    const auth = new EnterpriseAuth(db as never, (event) => {
      prompts.push(event)
      return true
    })
    const refreshPromise = auth.refreshToken()
    await refreshFetchStarted.promise
    await expect(auth.verifyMfaCode('123456')).resolves.toEqual({ status: 'ok' })
    expect(dec(db.getSetting('enterprise_supabase_access_token'))).toBe('aal2-access')

    refreshFetchGate.resolve(response(401, {
      code: 'MFA_REQUIRED',
      message: 'Enter the code from your authenticator app.',
      factors: [{ id: 'factor-1', friendlyName: 'Phone' }]
    }))
    await expect(refreshPromise).rejects.toThrow(/Session changed/)
    expect(prompts).toHaveLength(0)
    expect(dec(db.getSetting('enterprise_supabase_access_token'))).toBe('aal2-access')
    expect(dec(db.getSetting('enterprise_supabase_refresh_token'))).toBe('aal2-refresh')
  })

  it('stores a new session without a refresh token by removing the old refresh token', async () => {
    seedFullSession(db)
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes('/api/auth/mfa/verify')) {
        return response(200, {
          session: { accessToken: 'aal2-access', refreshToken: null, expiresIn: 3600 }
        })
      }
      throw new Error(`Unexpected fetch URL: ${String(input)}`)
    }))
    const auth = new EnterpriseAuth(db as never)
    await expect(auth.verifyMfaCode('123456')).resolves.toEqual({ status: 'ok' })
    expect(dec(db.getSetting('enterprise_supabase_access_token'))).toBe('aal2-access')
    expect(db.getSetting('enterprise_supabase_refresh_token')).toBeNull()
  })

  it('logout during verify is immediate and a late verify answer does not store tokens', async () => {
    seedPartialSession(db)
    const verifyGate = deferred<ReturnType<typeof response>>()
    const verifyStarted = deferred<void>()
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes('/api/auth/mfa/verify')) {
        verifyStarted.resolve()
        return verifyGate.promise
      }
      throw new Error(`Unexpected fetch URL: ${String(input)}`)
    }))
    const auth = new EnterpriseAuth(db as never)
    const verifyPromise = auth.verifyMfaCode('123456')
    await verifyStarted.promise
    await auth.logout()
    verifyGate.resolve(response(200, {
      session: { accessToken: 'aal2-access', refreshToken: 'aal2-refresh', expiresIn: 3600 }
    }))
    const result = await verifyPromise
    expect(result.status).toBe('error')
    if (result.status === 'error') {
      expect(result.message).toMatch(/Session expired|sign in again/)
    }
    expect(db.getSetting('enterprise_supabase_access_token')).toBeNull()
    expect(db.getSetting('enterprise_supabase_refresh_token')).toBeNull()
    expect(db.getSetting('enterprise_pending_sign_in')).toBeNull()
  })

  it('a late select-tenant refusal after logout does not persist a pending sign-in', async () => {
    seedFullSession(db)
    db.setSetting('enterprise_pending_sign_in', JSON.stringify({ stage: 'tenant_selection' }))
    const selectGate = deferred<ReturnType<typeof response>>()
    const selectStarted = deferred<void>()
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes('/api/20x/auth/select-tenant')) {
        selectStarted.resolve()
        return selectGate.promise
      }
      throw new Error(`Unexpected fetch URL: ${String(input)}`)
    }))
    const auth = new EnterpriseAuth(db as never)
    const selectPromise = auth.selectTenant('tenant-1')
    await selectStarted.promise
    await auth.logout()
    selectGate.resolve(response(401, {
      code: 'MFA_REQUIRED',
      message: 'Enter the code from your authenticator app.',
      factors: [{ id: 'factor-1', friendlyName: 'Phone' }]
    }))
    await expect(selectPromise).rejects.toThrow(/Session expired|sign in again/)
    expect(db.getSetting('enterprise_pending_sign_in')).toBeNull()
  })

  it('logout while Supabase sign-in is pending leaves nothing stored when the answer arrives late', async () => {
    const signInGate = deferred<{ data: unknown; error: unknown }>()
    ;(authMock.signInWithPassword as unknown as {
      mockImplementation: (fn: () => Promise<unknown>) => void
    }).mockImplementation(() => signInGate.promise)
    vi.stubGlobal('fetch', vi.fn(async () => {
      throw new Error('fetch must not run after logout')
    }))

    const auth = new EnterpriseAuth(db as never)
    const loginPromise = auth.login('user@peakflo.co', 'password')
    await Promise.resolve()
    await auth.logout()
    signInGate.resolve({
      data: {
        session: { access_token: 'late-access', refresh_token: 'late-refresh' },
        user: { id: 'user-1', email: 'user@peakflo.co' }
      },
      error: null
    })

    await expect(loginPromise).rejects.toThrow(/Session expired|sign in again/)
    expect(db.getSetting('enterprise_supabase_access_token')).toBeNull()
    expect(db.getSetting('enterprise_supabase_refresh_token')).toBeNull()
    expect(db.getSetting('enterprise_user_id')).toBeNull()
    expect(db.getSetting('enterprise_pending_sign_in')).toBeNull()
    expect((await auth.getSession()).isAuthenticated).toBe(false)
    expect(authMock.signOut).toHaveBeenCalledWith({ scope: 'local' })
  })

  it('logout while Supabase setSession is pending leaves nothing stored when the answer arrives late', async () => {
    const setSessionGate = deferred<{ data: unknown; error: unknown }>()
    ;(authMock.setSession as unknown as {
      mockImplementation: (fn: () => Promise<unknown>) => void
    }).mockImplementation(() => setSessionGate.promise)
    vi.stubGlobal('fetch', vi.fn(async () => {
      throw new Error('fetch must not run after logout')
    }))

    const auth = new EnterpriseAuth(db as never)
    const loginPromise = auth.loginWithTokens('late-access', 'late-refresh')
    await Promise.resolve()
    await auth.logout()
    setSessionGate.resolve({
      data: {
        session: { access_token: 'late-access', refresh_token: 'late-refresh' },
        user: { id: 'user-1', email: 'user@peakflo.co' }
      },
      error: null
    })

    await expect(loginPromise).rejects.toThrow(/Session expired|sign in again/)
    expect(db.getSetting('enterprise_supabase_access_token')).toBeNull()
    expect(db.getSetting('enterprise_supabase_refresh_token')).toBeNull()
    expect(db.getSetting('enterprise_user_id')).toBeNull()
    expect(db.getSetting('enterprise_pending_sign_in')).toBeNull()
    expect((await auth.getSession()).isAuthenticated).toBe(false)
    expect(authMock.signOut).toHaveBeenCalledWith({ scope: 'local' })
  })

  it('two overlapping logins store the newer session and discard the older late answer', async () => {
    const firstGate = deferred<{ data: unknown; error: unknown }>()
    const secondGate = deferred<{ data: unknown; error: unknown }>()
    let call = 0
    ;(authMock.signInWithPassword as unknown as {
      mockImplementation: (fn: () => Promise<unknown>) => void
    }).mockImplementation(() => {
      call += 1
      return call === 1 ? firstGate.promise : secondGate.promise
    })
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).endsWith('/api/20x/auth/verify')) {
        return response(200, {
          companies: [{ id: 'tenant-1', name: 'Peakflo', isPrimary: true }]
        })
      }
      throw new Error(`Unexpected fetch URL: ${String(input)}`)
    }))

    const auth = new EnterpriseAuth(db as never)
    const firstLogin = auth.login('first@peakflo.co', 'password')
    const secondLogin = auth.login('second@peakflo.co', 'password')
    firstGate.resolve({
      data: {
        session: { access_token: 'first-access', refresh_token: 'first-refresh' },
        user: { id: 'user-1', email: 'first@peakflo.co' }
      },
      error: null
    })
    await expect(firstLogin).rejects.toThrow(/Session expired|sign in again/)
    secondGate.resolve({
      data: {
        session: { access_token: 'second-access', refresh_token: 'second-refresh' },
        user: { id: 'user-2', email: 'second@peakflo.co' }
      },
      error: null
    })

    const outcome = await secondLogin
    expect(outcome).toEqual({
      userId: 'user-2',
      email: 'second@peakflo.co',
      companies: [{ id: 'tenant-1', name: 'Peakflo', isPrimary: true }]
    })
    expect(dec(db.getSetting('enterprise_supabase_access_token'))).toBe('second-access')
    expect(dec(db.getSetting('enterprise_supabase_refresh_token'))).toBe('second-refresh')
    expect(db.getSetting('enterprise_user_id')).toBe('user-2')
    expect(db.getSetting('enterprise_user_email')).toBe('second@peakflo.co')
  })

  it('two overlapping token logins store the newer session and discard the older late answer', async () => {
    const firstGate = deferred<{ data: unknown; error: unknown }>()
    const secondGate = deferred<{ data: unknown; error: unknown }>()
    let call = 0
    ;(authMock.setSession as unknown as {
      mockImplementation: (fn: () => Promise<unknown>) => void
    }).mockImplementation(() => {
      call += 1
      return call === 1 ? firstGate.promise : secondGate.promise
    })
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).endsWith('/api/20x/auth/verify')) {
        return response(200, {
          companies: [{ id: 'tenant-1', name: 'Peakflo', isPrimary: true }]
        })
      }
      throw new Error(`Unexpected fetch URL: ${String(input)}`)
    }))

    const auth = new EnterpriseAuth(db as never)
    const firstLogin = auth.loginWithTokens('first-access', 'first-refresh')
    const secondLogin = auth.loginWithTokens('second-access', 'second-refresh')
    firstGate.resolve({
      data: {
        session: { access_token: 'first-access', refresh_token: 'first-refresh' },
        user: { id: 'user-1', email: 'first@peakflo.co' }
      },
      error: null
    })
    await expect(firstLogin).rejects.toThrow(/Session expired|sign in again/)
    secondGate.resolve({
      data: {
        session: { access_token: 'second-access', refresh_token: 'second-refresh' },
        user: { id: 'user-2', email: 'second@peakflo.co' }
      },
      error: null
    })

    const outcome = await secondLogin
    expect(outcome).toEqual({
      userId: 'user-2',
      email: 'second@peakflo.co',
      companies: [{ id: 'tenant-1', name: 'Peakflo', isPrimary: true }]
    })
    expect(dec(db.getSetting('enterprise_supabase_access_token'))).toBe('second-access')
    expect(dec(db.getSetting('enterprise_supabase_refresh_token'))).toBe('second-refresh')
    expect(db.getSetting('enterprise_user_id')).toBe('user-2')
    expect(db.getSetting('enterprise_user_email')).toBe('second@peakflo.co')
  })

  it('a stuck request cannot block sign-in beyond the lock timeout', async () => {
    seedPartialSession(db)
    const stuck = deferred<{ data: { session: null }; error: { message: string; status: number; code: string } }>()
    authMock.refreshSession.mockImplementation(() => stuck.promise)
    vi.stubGlobal('fetch', vi.fn(async () => response(200, {})))
    const auth = new EnterpriseAuth(db as never, undefined, { sessionLockTimeoutMs: 20 })
    const refreshPromise = auth.refreshToken()
    expect(authMock.refreshSession).toHaveBeenCalledTimes(1)
    await expect(auth.verifyMfaCode('123456')).rejects.toThrow(/still running|taking too long/)
    stuck.resolve({
      data: { session: null },
      error: { message: 'Invalid Refresh Token', status: 400, code: 'invalid_grant' }
    })
    await expect(refreshPromise).rejects.toThrow(/Session expired/)
  })

  it('a rejected rotated refresh token clears the stored session and signs out', async () => {
    seedFullSession(db)
    authMock.refreshSession.mockResolvedValue({
      data: { session: null },
      error: { message: 'Invalid Refresh Token: Refresh Token Not Found', status: 400, code: 'invalid_grant' }
    })
    const auth = new EnterpriseAuth(db as never)
    await expect(auth.refreshToken()).rejects.toThrow(/Session expired/)
    expect(db.getSetting('enterprise_supabase_access_token')).toBeNull()
    expect(db.getSetting('enterprise_supabase_refresh_token')).toBeNull()
    expect(db.getSetting('enterprise_jwt')).toBeNull()
    expect(warnSpy.mock.calls.some((c) => String(c[0]).includes('auth_clear_supabase_refresh_failed'))).toBe(true)
  })

  it('postSecurity refreshes an expired access token inside the lock without deadlocking', async () => {
    seedPartialSession(db)
    let verifyCalls = 0
    authMock.refreshSession.mockResolvedValue({
      data: { session: { access_token: 'fresh-access', refresh_token: 'fresh-refresh' } },
      error: null
    })
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes('/api/auth/mfa/verify')) {
        verifyCalls++
        if (verifyCalls === 1) return response(401, { message: 'JWT expired' })
        return response(200, {
          session: { accessToken: 'aal2-access', refreshToken: 'aal2-refresh', expiresIn: 3600 }
        })
      }
      throw new Error(`Unexpected fetch URL: ${String(input)}`)
    }))
    const auth = new EnterpriseAuth(db as never, undefined, { sessionLockTimeoutMs: 50 })
    await expect(auth.verifyMfaCode('123456')).resolves.toEqual({ status: 'ok' })
    expect(authMock.refreshSession).toHaveBeenCalledTimes(1)
    expect(verifyCalls).toBe(2)
    expect(dec(db.getSetting('enterprise_supabase_access_token'))).toBe('aal2-access')
  })
})
