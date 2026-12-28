import { app, safeStorage, Notification } from 'electron'
import { createClient, SupabaseClient, Session } from '@supabase/supabase-js'
import type { DatabaseManager } from './database'
import { setSelectedCompanyBrand } from './brand'
import {
  clearEnterpriseAiGatewayConfig,
  storeEnterpriseAiGatewayConfig
} from './enterprise-ai-gateway'
import type {
  EnterpriseAuthStep,
  EnterpriseEnrollResult,
  EnterpriseListCompaniesOutcome,
  EnterpriseLoginOutcome,
  EnterpriseLoginSuccess,
  EnterpriseEnrollVerifyResult,
  EnterpriseMfaEnrollment,
  EnterpriseMfaFactor,
  EnterpriseMfaVerifyResult,
  EnterprisePasswordChangeResult,
  EnterprisePasswordSuccess,
  EnterpriseRecoveryResult,
  EnterpriseRecoverySuccess,
  EnterpriseRefusal,
  EnterpriseRefreshOutcome,
  EnterpriseSecurityError,
  EnterpriseSelectTenantOutcome
} from '../shared/enterprise-auth'

// ── Enterprise environment configs ────────────────────────────────
// Supabase anon keys are public (designed for client-side use).
// They only allow access scoped by Row Level Security policies.

interface EnterpriseEnvConfig {
  supabaseUrl: string
  supabaseAnonKey: string
  apiUrl: string
}

const ENV_CONFIGS: Record<string, EnterpriseEnvConfig> = {
  local: {
    supabaseUrl: 'https://zelvgltpjmxrafmwuhjx.supabase.co',
    supabaseAnonKey: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InplbHZnbHRwam14cmFmbXd1aGp4Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3NDM3NzI1NDMsImV4cCI6MjA1OTM0ODU0M30.4HML8dzr3f_tDgA3Ej1AgS2Ne9BUsGm2gwGqfN7I_zM',
    apiUrl: 'http://localhost:2000'
  },
  stage: {
    supabaseUrl: 'https://bavjdtdcaujyynvbmhsk.supabase.co',
    supabaseAnonKey: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImJhdmpkdGRjYXVqeXludmJtaHNrIiwicm9sZSI6ImFub24iLCJpYXQiOjE3MzcyNTAxNTEsImV4cCI6MjA1MjgyNjE1MX0.2TKaaK66GoHkaiKrnBDT5GVlVBtgz6RLYUhN3o0fp4o',
    apiUrl: 'https://stage-api.peakflo.ai'
  },
  production: {
    supabaseUrl: 'https://ohoqjpdecvktoawiggiv.supabase.co',
    supabaseAnonKey: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Im9ob3FqcGRlY3ZrdG9hd2lnZ2l2Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3NDUxMTg0NTYsImV4cCI6MjA2MDY5NDQ1Nn0.yIPkJnLnf6dQkV8yR5xberRPjoizMxVCH0M4S2ajenM',
    apiUrl: 'https://api.peakflo.ai'
  }
}

function getEnterpriseConfig(): EnterpriseEnvConfig {
  // Allow explicit override via env var (useful for development)
  const envOverride = process.env.ENTERPRISE_ENV
  if (envOverride && ENV_CONFIGS[envOverride]) {
    return ENV_CONFIGS[envOverride]
  }

  // Packaged app → production, dev mode → local
  return app.isPackaged ? ENV_CONFIGS.production : ENV_CONFIGS.local
}

// ── Settings keys (stored in local SQLite) ────────────────────────
const KEYS = {
  SUPABASE_ACCESS_TOKEN: 'enterprise_supabase_access_token',
  SUPABASE_REFRESH_TOKEN: 'enterprise_supabase_refresh_token',
  JWT: 'enterprise_jwt',
  JWT_EXPIRES_AT: 'enterprise_jwt_expires_at',
  USER_EMAIL: 'enterprise_user_email',
  USER_ID: 'enterprise_user_id',
  TENANT_ID: 'enterprise_tenant_id',
  TENANT_NAME: 'enterprise_tenant_name',
  BRAND_SPACES: 'enterprise_brand_spaces',
  // Set while a fresh sign-in is waiting on organization selection or an auth
  // step (2FA / setup / password). getSession() reports signed out until it clears.
  PENDING_SIGN_IN: 'enterprise_pending_sign_in'
} as const

interface PendingSignInState {
  stage: 'tenant_selection' | EnterpriseAuthStep | 'unavailable'
  message?: string
  reason?: string
  factors?: EnterpriseMfaFactor[]
  passwordExpiredAt?: string
  retryAfterSeconds?: number
}

// ── Types ──────────────────────────────────────────────────────────

export interface EnterpriseCompany {
  id: string
  name: string
  isPrimary: boolean
}

export type EnterpriseLoginResult = EnterpriseLoginSuccess

export interface EnterpriseSelectTenantResult {
  token: string
  tenant: { id: string; name: string; brandSpaces?: boolean }
  /** Non-fatal warnings from post-auth setup (e.g. AI gateway key fetch failure). */
  warnings?: string[]
}

export interface EnterpriseSession {
  isAuthenticated: boolean
  userEmail: string | null
  userId: string | null
  currentTenant: { id: string; name: string } | null
}

/**
 * Thrown when the enterprise session is *definitively* invalid and the user
 * must sign in again (e.g. the Supabase refresh token was rejected with
 * invalid_grant / refresh_token_not_found). Distinct from transient
 * network/5xx failures, which must NOT invalidate the stored session.
 *
 * When this error is thrown, stored credentials have already been cleared.
 */
export class EnterpriseAuthInvalidError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'EnterpriseAuthInvalidError'
  }
}

/** Minimal shape of a Supabase refresh error we inspect for classification. */
type RefreshErrorLike = { message?: string; status?: number; code?: string; name?: string } | null

interface EnterpriseAiGatewayVirtualKeyResponse {
  apiKey: string
  baseUrl: string
  keyName?: string | null
  expiresAt?: string | null
}

interface EnterpriseAiGatewayModelsResponse {
  data?: Array<{
    id?: string
    model_name?: string
  }>
}

// ── Helpers for encrypted storage ──────────────────────────────────

function encryptValue(value: string): string {
  if (safeStorage.isEncryptionAvailable()) {
    return safeStorage.encryptString(value).toString('base64')
  }
  return Buffer.from(value, 'utf8').toString('base64')
}

function decryptValue(stored: string): string {
  const buf = Buffer.from(stored, 'base64')
  if (safeStorage.isEncryptionAvailable()) {
    return safeStorage.decryptString(buf)
  }
  return buf.toString('utf8')
}

function asNonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

function asNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

// Security-policy errors returned by /api/auth/*. A 401 carrying one of these
// is a policy/attempt outcome, not an expired Supabase token; never refresh or
// resend it (wrong codes count toward the lockout).
const SECURITY_ERROR_CODES = new Set([
  'MFA_REQUIRED',
  'MFA_SETUP_REQUIRED',
  'PASSWORD_CHANGE_REQUIRED',
  'SIGN_IN_POLICY_UNAVAILABLE',
  'INVALID_CODE',
  'MFA_LOCKED',
  'PROOF_REQUIRED',
  'MFA_NOT_ENABLED',
  'PASSWORD_TOO_SHORT',
  'PASSWORD_TOO_LONG',
  'PASSWORD_REUSED',
  'CURRENT_PASSWORD_INVALID',
  'CURRENT_PASSWORD_REQUIRED',
  'AUTH_PROVIDER_UNAVAILABLE',
  'AUTH_PROVIDER_REJECTED',
  'MFA_ALREADY_ENABLED',
  'RECOVERY_CODES_NOT_SAVED',
  'RECOVERY_CODES_UNAVAILABLE'
])

function isSecurityErrorCode(code: string | null): boolean {
  return code !== null && SECURITY_ERROR_CODES.has(code.toUpperCase())
}

interface SessionOperation {
  /** Session generation this operation is allowed to act on. */
  generation: number
}

// ── Enterprise Auth Manager ────────────────────────────────────────

export class EnterpriseAuth {
  private db: DatabaseManager
  private supabase: SupabaseClient
  private apiUrl: string
  private config: EnterpriseEnvConfig

  // Cached JWT to avoid DB reads on every request
  private cachedJwt: string | null = null
  private cachedJwtExpiresAt: number = 0

  // Mutex: in-flight refresh promise to prevent concurrent refresh races
  private refreshInFlight: Promise<EnterpriseRefreshOutcome> | null = null

  // One lock guards every read/replace of the Supabase session. A sign-in step
  // and a background refresh cannot rotate tokens under each other. Logout
  // deliberately bypasses the lock and invalidates late answers via generation.
  private sessionGeneration = 0
  private sessionLocked = false
  private sessionLockWaiters: Array<{ resolve: () => void; timer: ReturnType<typeof setTimeout> }> = []
  private sessionLockTimeoutMs = 20_000

  // Dedup: only notify user once per app run when session expires involuntarily
  private notifiedSessionExpired = false

  // True between a successful Supabase sign-in and tenant selection success.
  // Only this fresh sign-in flow persists a pending-step marker; background
  // refresh refusals and switch-org flows keep an established session signed in.
  private signInInProgress = false

  // Dedup refresh-step prompts: don't re-emit while the renderer prompt is open.
  // The callback returns false when the event could not be delivered (e.g. no
  // window), so the flag is only held for a delivered step_required event.
  private refreshPromptActive = false
  private onStepRequired?: (event: EnterpriseRefusal) => boolean | void

  constructor(
    db: DatabaseManager,
    onStepRequired?: (event: EnterpriseRefusal) => boolean | void,
    options?: { sessionLockTimeoutMs?: number }
  ) {
    this.db = db
    this.onStepRequired = onStepRequired
    if (options?.sessionLockTimeoutMs !== undefined) {
      this.sessionLockTimeoutMs = options.sessionLockTimeoutMs
    }
    const savedBrand = db.getSetting(KEYS.BRAND_SPACES)
    setSelectedCompanyBrand(savedBrand === 'true' ? true : savedBrand === 'false' ? false : null)

    this.config = getEnterpriseConfig()
    this.apiUrl = this.config.apiUrl

    console.log(`[Enterprise] Using ${app.isPackaged ? 'production' : process.env.ENTERPRISE_ENV || 'local'} config → ${this.config.apiUrl}`)

    this.supabase = createClient(this.config.supabaseUrl, this.config.supabaseAnonKey, {
      auth: {
        autoRefreshToken: false,
        persistSession: false
      }
    })
  }

  getApiUrl(): string {
    return this.apiUrl
  }

  /**
   * Extract the domain (hostname) from the configured API URL.
   * Used in error/warning logs so operators can identify which
   * enterprise cloud instance produced the error.
   */
  getDomain(): string {
    try {
      return new URL(this.apiUrl).hostname
    } catch {
      return this.apiUrl
    }
  }

  async getJwt(): Promise<string> {
    return this.getValidJwt()
  }

  private tryAcquireSessionLock(): (() => void) | null {
    if (this.sessionLocked) return null
    this.sessionLocked = true
    return this.makeSessionLockRelease()
  }

  private makeSessionLockRelease(): () => void {
    let released = false
    return () => {
      if (released) return
      released = true
      const next = this.sessionLockWaiters.shift()
      if (next) {
        next.resolve()
      } else {
        this.sessionLocked = false
      }
    }
  }

  private async acquireSessionLock(): Promise<() => void> {
    const immediate = this.tryAcquireSessionLock()
    if (immediate) return immediate
    return new Promise<() => void>((resolve, reject) => {
      const waiter = {
        resolve: () => {
          clearTimeout(waiter.timer)
          resolve(this.makeSessionLockRelease())
        },
        timer: undefined as unknown as ReturnType<typeof setTimeout>
      }
      waiter.timer = setTimeout(() => {
        const index = this.sessionLockWaiters.indexOf(waiter)
        if (index >= 0) this.sessionLockWaiters.splice(index, 1)
        reject(new Error('Another sign-in request is still running — please try again.'))
      }, this.sessionLockTimeoutMs)
      this.sessionLockWaiters.push(waiter)
    })
  }

  private async runSessionLocked<T>(fn: (op: SessionOperation) => Promise<T>): Promise<T> {
    const release = this.tryAcquireSessionLock() ?? await this.acquireSessionLock()
    const op: SessionOperation = { generation: this.sessionGeneration }
    try {
      return await fn(op)
    } finally {
      release()
    }
  }

  // ── Login with raw Supabase tokens (from browser signup/login callback) ───

  async loginWithTokens(accessToken: string, refreshToken: string): Promise<EnterpriseLoginOutcome> {
    // A new login invalidates any in-flight refresh's late answer.
    this.sessionGeneration += 1
    return this.runSessionLocked(async (op) => {
      // Set the session in Supabase client so it can be used for refresh later
      const { data, error } = await this.supabase.auth.setSession({
        access_token: accessToken,
        refresh_token: refreshToken
      })

      if (op.generation !== this.sessionGeneration) {
        await this.discardLateSupabaseSession()
        throw new Error('Session expired — please sign in again')
      }

      if (error) {
        throw new Error(error.message)
      }

      if (!data.session || !data.user) {
        throw new Error('Authentication failed — invalid tokens')
      }

      // Store Supabase tokens (encrypted)
      this.storeSupabaseSession(data.session)
      op.generation = this.sessionGeneration

      // Store basic user info
      this.db.setSetting(KEYS.USER_EMAIL, data.user.email || '')
      this.db.setSetting(KEYS.USER_ID, data.user.id)

      // Sign-in is not complete until a tenant is selected; hide it from
      // getSession() if the app closes or restarts before then.
      this.signInInProgress = true
      this.markPendingSignIn({ stage: 'tenant_selection' })

      // Verify the new session. New servers can require 2FA/setup/retry here;
      // old servers return companies directly and ask for 2FA at select-tenant.
      const outcome = await this.verifySignInAccessToken(
        data.session.access_token,
        data.user.id,
        data.user.email || ''
      )
      if (op.generation !== this.sessionGeneration) {
        throw new Error('Session expired — please sign in again')
      }
      if ('status' in outcome) {
        this.markPendingSignIn(this.pendingStateFromRefusal(outcome))
      }
      return outcome
    })
  }

  // ── Login (email/password via Supabase) ───────────────────────────

  async login(email: string, password: string): Promise<EnterpriseLoginOutcome> {
    if (!email || !password) {
      throw new Error('Email and password are required')
    }

    // A new login invalidates any in-flight refresh's late answer.
    this.sessionGeneration += 1
    return this.runSessionLocked(async (op) => {
      // Sign in with Supabase
      const { data, error } = await this.supabase.auth.signInWithPassword({
        email,
        password
      })

      if (op.generation !== this.sessionGeneration) {
        await this.discardLateSupabaseSession()
        throw new Error('Session expired — please sign in again')
      }

      if (error) {
        throw new Error(error.message)
      }

      if (!data.session || !data.user) {
        throw new Error('Authentication failed — no session returned')
      }

      // Store Supabase tokens (encrypted)
      this.storeSupabaseSession(data.session)
      op.generation = this.sessionGeneration

      // Store basic user info
      this.db.setSetting(KEYS.USER_EMAIL, data.user.email || email)
      this.db.setSetting(KEYS.USER_ID, data.user.id)

      // Sign-in is not complete until a tenant is selected; hide it from
      // getSession() if the app closes or restarts before then.
      this.signInInProgress = true
      this.markPendingSignIn({ stage: 'tenant_selection' })

      // Verify the new session. New servers can require 2FA/setup/retry here;
      // old servers return companies directly and ask for 2FA at select-tenant.
      const outcome = await this.verifySignInAccessToken(
        data.session.access_token,
        data.user.id,
        data.user.email || email
      )
      if (op.generation !== this.sessionGeneration) {
        throw new Error('Session expired — please sign in again')
      }
      if ('status' in outcome) {
        this.markPendingSignIn(this.pendingStateFromRefusal(outcome))
      }
      return outcome
    })
  }

  // ── Re-verify the sign-in session after a /verify-sourced step ────

  /**
   * Called after a 2FA / setup / password step that was requested by
   * /verify. Re-checks the upgraded session with /verify, then returns the
   * company list (or another refusal). Never calls select-tenant here so a
   * second code is not requested at tenant selection.
   */
  async verifySignInSession(): Promise<EnterpriseLoginOutcome> {
    return this.runSessionLocked(async (op) => {
      const accessToken = this.getStoredSupabaseAccessToken()
      if (!accessToken) {
        throw new Error('Not authenticated — please sign in first')
      }
      const userId = this.db.getSetting(KEYS.USER_ID) || ''
      const email = this.db.getSetting(KEYS.USER_EMAIL) || ''
      const outcome = await this.verifySignInAccessToken(accessToken, userId, email)
      if (op.generation !== this.sessionGeneration) {
        throw new Error('Session expired — please sign in again')
      }
      if ('status' in outcome) {
        this.signInInProgress = true
        this.markPendingSignIn(this.pendingStateFromRefusal(outcome))
        return outcome
      }
      // Keep the fresh sign-in pending until an organization is selected.
      this.signInInProgress = true
      this.markPendingSignIn({ stage: 'tenant_selection' })
      return outcome
    })
  }

  // ── Select Tenant ────────────────────────────────────────────────

  async selectTenant(tenantId: string): Promise<EnterpriseSelectTenantOutcome> {
    if (!tenantId) {
      throw new Error('Tenant ID is required')
    }

    this.logAuthEvent('auth_select_tenant_start', { tenantId })

    const selected = await this.runSessionLocked(async (op) => {
      // Prefer the stored Supabase access token. If it's missing (e.g. it was
      // rotated/expired since login), attempt to restore it from the refresh
      // token before giving up — this prevents the spurious
      // "Not authenticated — please sign in first" error when the user actually
      // still holds a valid refresh token.
      let accessToken = this.getStoredSupabaseAccessToken()
      if (!accessToken) {
        accessToken = await this.tryRefreshSupabaseAccessToken(op)
      }
      if (!accessToken) {
        this.logAuthEvent('auth_select_tenant_not_authenticated')
        throw new Error('Not authenticated — please sign in first')
      }

      const doSelect = (token: string): Promise<Response> =>
        fetch(`${this.apiUrl}/api/20x/auth/select-tenant`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${token}`
          },
          body: JSON.stringify({ tenantId })
        })

      let response = await doSelect(accessToken)
      let responseBody: Record<string, unknown> | null = null

      // The stored access token may have expired between login and selection.
      // Refresh the Supabase session once and retry before surfacing an error.
      // Exception: 401 MFA_REQUIRED is a sign-in-policy refusal, not an expired
      // token — refreshing/retrying would be wrong and must never clear the session.
      if (response.status === 401) {
        responseBody = await this.readJsonBody(response)
        const refusal = this.parseRefusal(response.status, responseBody, response.headers)
        if (refusal) {
          if (op.generation !== this.sessionGeneration) {
            throw new Error('Session expired — please sign in again')
          }
          this.logAuthEvent('auth_select_tenant_step_required', this.describeRefusal(refusal))
          this.persistPendingRefusal(refusal)
          return refusal
        }

        this.logAuthEvent('auth_select_tenant_access_token_expired')
        const refreshed = await this.tryRefreshSupabaseAccessToken(op)
        if (refreshed) {
          accessToken = refreshed
          response = await doSelect(accessToken)
          responseBody = null
        }
      }

      if (!response.ok) {
        responseBody ??= await this.readJsonBody(response)
        this.logAuthEvent('auth_select_tenant_failed', {
          status: response.status,
          message: responseBody.message ?? null,
          code: responseBody.code ?? null
        })

        const refusal = this.parseRefusal(response.status, responseBody, response.headers)
        if (refusal) {
          if (op.generation !== this.sessionGeneration) {
            throw new Error('Session expired — please sign in again')
          }
          this.logAuthEvent('auth_select_tenant_step_required', this.describeRefusal(refusal))
          this.persistPendingRefusal(refusal)
          return refusal
        }

        throw new Error(this.bodyMessage(responseBody) || `Failed to select tenant (${response.status})`)
      }

      const result = await response.json()
      if (op.generation !== this.sessionGeneration) {
        throw new Error('Session expired — please sign in again')
      }

      // Store JWT (encrypted) and tenant info
      this.storeJwt(result.token, result.expiresIn)
      this.db.setSetting(KEYS.TENANT_ID, result.tenant.id)
      this.db.setSetting(KEYS.TENANT_NAME, result.tenant.name)
      this.saveCompanyBrand(result.tenant.brandSpaces, true)
      this.logAuthEvent('auth_select_tenant_success', {
        tenantId: result.tenant.id,
        tenantName: result.tenant.name
      })

      // Sign-in / step flow is complete. Clear the unfinished-sign-in marker and
      // allow future background refreshes to prompt again if a new refusal occurs.
      this.signInInProgress = false
      this.refreshPromptActive = false
      this.db.deleteSetting(KEYS.PENDING_SIGN_IN)

      return { token: result.token as string, tenant: result.tenant as { id: string; name: string; brandSpaces?: boolean } }
    })

    if ('status' in selected) {
      return selected
    }

    const warnings: string[] = []
    try {
      this.logAuthEvent('ai_gateway_virtual_key_fetch_start')
      await this.fetchAndStoreAiGatewayVirtualKey()
    } catch (err) {
      this.logAuthEvent('ai_gateway_virtual_key_fetch_error', this.describeError(err))
      const msg = err instanceof Error ? err.message : String(err)
      warnings.push(`AI Gateway models unavailable: ${msg}`)
    }

    return {
      status: 'ok',
      token: selected.token,
      tenant: selected.tenant,
      ...(warnings.length > 0 ? { warnings } : {})
    }
  }

  // ── Logout ───────────────────────────────────────────────────────

  async logout(): Promise<void> {
    this.logAuthEvent('auth_logout_manual')

    // Clear local state immediately and invalidate every in-flight operation.
    // Logout must never wait for a slow verify/refresh request to finish.
    this.clearStoredData()

    // Sign out from Supabase (best-effort — token may already be invalid)
    try {
      await this.supabase.auth.signOut()
    } catch {
      // Ignore — local state is already cleared
    }
  }

  // ── Get Session ──────────────────────────────────────────────────

  async getSession(): Promise<EnterpriseSession> {
    const userId = this.db.getSetting(KEYS.USER_ID)
    const userEmail = this.db.getSetting(KEYS.USER_EMAIL)
    const tenantId = this.db.getSetting(KEYS.TENANT_ID)
    const tenantName = this.db.getSetting(KEYS.TENANT_NAME)
    const hasAccessToken = !!this.db.getSetting(KEYS.SUPABASE_ACCESS_TOKEN)

    // A fresh sign-in that has not completed organization selection or a
    // required 2FA/setup/password step must not report as signed in — even
    // though the partial Supabase session is kept so the step can continue.
    if (this.db.getSetting(KEYS.PENDING_SIGN_IN)) {
      return {
        isAuthenticated: false,
        userEmail: null,
        userId: null,
        currentTenant: null
      }
    }

    if (!userId || !userEmail || !hasAccessToken) {
      return {
        isAuthenticated: false,
        userEmail: null,
        userId: null,
        currentTenant: null
      }
    }

    return {
      isAuthenticated: true,
      userEmail,
      userId,
      currentTenant: tenantId && tenantName ? { id: tenantId, name: tenantName } : null
    }
  }

  // ── Get Auth Tokens (for deep-linking into workflow-builder) ─────

  async getAuthTokens(): Promise<{
    accessToken: string
    refreshToken: string
    tenantId: string | null
  }> {
    const accessToken = this.getStoredSupabaseAccessToken()
    const refreshToken = this.getStoredSupabaseRefreshToken()
    if (!accessToken || !refreshToken) {
      throw new Error('Not authenticated — please sign in first')
    }
    const tenantId = this.db.getSetting(KEYS.TENANT_ID) ?? null
    return { accessToken, refreshToken, tenantId }
  }

  // ── Refresh Token ────────────────────────────────────────────────

  private isSignInPending(): boolean {
    return this.signInInProgress || !!this.db.getSetting(KEYS.PENDING_SIGN_IN)
  }

  async refreshToken(): Promise<EnterpriseRefreshOutcome> {
    // While a sign-in step (2FA / setup / password change / org selection) is
    // pending, background callers must not rotate the partial aal1 session.
    // Doing so can race with /auth/mfa/verify and consume the aal1 refresh
    // token, which would otherwise wipe the newly upgraded aal2 session.
    if (this.isSignInPending()) {
      throw new Error('Sign-in in progress — please finish signing in first')
    }

    // Deduplicate concurrent refresh calls: if a refresh is already
    // in-flight, all callers share the same promise instead of racing
    // and accidentally rotating the Supabase refresh token out from
    // under each other (which causes auth_clear_missing_refresh_token).
    if (this.refreshInFlight) {
      return this.refreshInFlight
    }

    this.refreshInFlight = this.executeRefresh().finally(() => {
      this.refreshInFlight = null
    })

    return this.refreshInFlight
  }

  /**
   * Renderer closed/cancelled the background-refresh step prompt. Allows a
   * later refresh refusal to prompt again.
   */
  dismissRefreshPrompt(): void {
    this.refreshPromptActive = false
  }

  private async executeRefresh(): Promise<EnterpriseRefreshOutcome> {
    if (this.isSignInPending()) {
      throw new Error('Sign-in in progress — please finish signing in first')
    }

    // Hold the session lock only for the Supabase refresh + token store. The
    // /auth/refresh call below can overlap a step that upgrades the session to
    // aal2; generation checks make sure its late answer is ignored.
    let release = this.tryAcquireSessionLock()
    if (!release) release = await this.acquireSessionLock()
    const op: SessionOperation = { generation: this.sessionGeneration }
    let accessToken: string
    let tokenGeneration: number
    try {
      if (this.isSignInPending()) {
        throw new Error('Sign-in in progress — please finish signing in first')
      }
      // First refresh the Supabase session. This clears stored data ONLY when
      // the refresh token is definitively invalid — transient network/5xx
      // failures throw without wiping the session so the user stays signed in.
      accessToken = await this.refreshSupabaseSession(op)
      tokenGeneration = this.sessionGeneration
    } finally {
      release()
    }

    // Now refresh the pf-workflo JWT
    const tenantId = this.db.getSetting(KEYS.TENANT_ID)
    if (!tenantId) {
      throw new Error('No tenant selected — please select an organization')
    }

    const response = await fetch(`${this.apiUrl}/api/20x/auth/refresh`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${accessToken}`
      },
      body: JSON.stringify({ tenantId })
    })

    if (!response.ok) {
      if (this.sessionGeneration !== tokenGeneration) {
        this.logAuthEvent('auth_refresh_stale_refusal_ignored', {
          status: response.status
        })
        throw new Error('Session changed while refreshing — please retry')
      }
      const body = await this.readJsonBody(response)
      const refusal = this.parseRefusal(response.status, body, response.headers)
      if (refusal) {
        // Keep the stored session (do not clear) and surface the required step.
        // Prompt the renderer once while its prompt is open.
        this.logAuthEvent('auth_refresh_step_required', {
          status: response.status,
          ...this.describeRefusal(refusal)
        })
        // Only a real sign-in step should prompt. A temporary 503 is ignored
        // by the renderer, so it must not leave the prompt flag stuck on.
        if (refusal.status === 'step_required' && !this.refreshPromptActive) {
          let delivered = false
          try {
            delivered = this.onStepRequired ? this.onStepRequired(refusal) !== false : false
          } catch (err) {
            this.logAuthEvent('auth_refresh_step_prompt_error', this.describeError(err))
          }
          this.refreshPromptActive = delivered
        }
        return refusal
      }
      throw new Error(this.bodyMessage(body) || `Failed to refresh token (${response.status})`)
    }

    const result = await response.json()
    if (this.sessionGeneration !== tokenGeneration) {
      this.logAuthEvent('auth_refresh_stale_success_ignored')
      throw new Error('Session changed while refreshing — please retry')
    }
    this.storeJwt(result.token, result.expiresIn)
    this.saveCompanyBrand(result.brandSpaces)

    // Refresh succeeded (e.g. after the user completed the required step).
    this.refreshPromptActive = false
    return { status: 'ok', token: result.token }
  }

  // ── In-window security steps (2FA / setup / password change) ─────
  //
  // These use the stored aal1 Supabase access token as Bearer against
  // /api/auth/*. On success they store the upgraded Supabase session in the
  // same encrypted storage as login and return only non-token data to the
  // renderer. Codes, recovery codes, secrets, and passwords are never logged
  // or persisted here.

  async verifyMfaCode(code: string, factorId?: string): Promise<EnterpriseMfaVerifyResult> {
    return this.runSessionLocked(async (op) => {
      this.logAuthEvent('auth_mfa_verify_start', { hasFactorId: !!factorId })
      const response = await this.postSecurity(op, '/api/auth/mfa/verify', {
        code,
        ...(factorId ? { factorId } : {})
      })
      if (op.generation !== this.sessionGeneration) {
        this.logAuthEvent('auth_mfa_verify_stale_answer_ignored')
        return {
          status: 'error',
          code: null,
          message: 'Session expired — please sign in again'
        }
      }
      if (!response.ok) {
        this.logAuthEvent('auth_mfa_verify_failed', { code: response.error.code })
        return response.error
      }

      const session = this.asRecord(response.body.session)
      const accessToken = asNonEmptyString(session?.accessToken)
      const refreshToken = asNonEmptyString(session?.refreshToken)
      if (!accessToken) {
        this.logAuthEvent('auth_mfa_verify_missing_session')
        return {
          status: 'error',
          code: null,
          message: 'Authentication failed — no session returned'
        }
      }

      this.storeSupabaseTokens(accessToken, refreshToken)
      this.logAuthEvent('auth_mfa_verify_success')
      return { status: 'ok' }
    })
  }

  async verifyRecoveryCode(code: string): Promise<EnterpriseRecoveryResult> {
    return this.runSessionLocked(async (op) => {
      this.logAuthEvent('auth_mfa_recovery_start')
      const response = await this.postSecurity(op, '/api/auth/mfa/recovery', { code })
      if (op.generation !== this.sessionGeneration) {
        this.logAuthEvent('auth_mfa_recovery_stale_answer_ignored')
        return {
          status: 'error',
          code: null,
          message: 'Session expired — please sign in again'
        }
      }
      if (!response.ok) {
        this.logAuthEvent('auth_mfa_recovery_failed', { code: response.error.code })
        return response.error
      }

      const success: EnterpriseRecoverySuccess = {
        recoveryCodesRemaining: asNumber(response.body.recoveryCodesRemaining) ?? 0
      }
      const factorsDeleted = asNumber(response.body.factorsDeleted)
      if (factorsDeleted !== null) success.factorsDeleted = factorsDeleted
      if (typeof response.body.grantsRevoked === 'boolean') {
        success.grantsRevoked = response.body.grantsRevoked
      }
      if (typeof response.body.emailSent === 'boolean') {
        success.emailSent = response.body.emailSent
      }

      this.logAuthEvent('auth_mfa_recovery_success', {
        recoveryCodesRemaining: success.recoveryCodesRemaining,
        factorsDeleted: success.factorsDeleted ?? 0,
        grantsRevoked: success.grantsRevoked ?? false,
        emailSent: success.emailSent ?? false
      })
      return { status: 'ok', ...success }
    })
  }

  async enrollMfa(friendlyName?: string): Promise<EnterpriseEnrollResult> {
    return this.runSessionLocked(async (op) => {
      this.logAuthEvent('auth_mfa_enroll_start')
      const response = await this.postSecurity(
        op,
        '/api/auth/mfa/enroll',
        friendlyName ? { friendlyName } : {}
      )
      if (op.generation !== this.sessionGeneration) {
        this.logAuthEvent('auth_mfa_enroll_stale_answer_ignored')
        return {
          status: 'error',
          code: null,
          message: 'Session expired — please sign in again'
        }
      }
      if (!response.ok) {
        this.logAuthEvent('auth_mfa_enroll_failed', { code: response.error.code })
        return response.error
      }

      const factorId = asNonEmptyString(response.body.factorId)
      const qrCode = asNonEmptyString(response.body.qrCode)
      const secret = asNonEmptyString(response.body.secret)
      const uri = asNonEmptyString(response.body.uri)
      if (!factorId || !qrCode || !secret || !uri) {
        this.logAuthEvent('auth_mfa_enroll_incomplete')
        return {
          status: 'error',
          code: null,
          message: 'Could not start authenticator setup — incomplete data returned'
        }
      }

      const enrollment: EnterpriseMfaEnrollment = { factorId, qrCode, secret, uri }
      this.logAuthEvent('auth_mfa_enroll_success', { factorId, hasQrCode: true })
      return { status: 'ok', ...enrollment }
    })
  }

  async verifyMfaEnrollment(factorId: string, code: string): Promise<EnterpriseEnrollVerifyResult> {
    return this.runSessionLocked(async (op) => {
      this.logAuthEvent('auth_mfa_enroll_verify_start', { factorId })
      const response = await this.postSecurity(op, '/api/auth/mfa/enroll/verify', { factorId, code })
      if (op.generation !== this.sessionGeneration) {
        this.logAuthEvent('auth_mfa_enroll_verify_stale_answer_ignored')
        return {
          status: 'error',
          code: null,
          message: 'Session expired — please sign in again'
        }
      }
      if (!response.ok) {
        this.logAuthEvent('auth_mfa_enroll_verify_failed', { code: response.error.code })
        return response.error
      }

      const session = this.asRecord(response.body.session)
      const accessToken = asNonEmptyString(session?.accessToken)
      const refreshToken = asNonEmptyString(session?.refreshToken)
      const rawRecoveryCodes = response.body.recoveryCodes
      const recoveryCodes =
        Array.isArray(rawRecoveryCodes) && rawRecoveryCodes.every((item) => typeof item === 'string')
          ? (rawRecoveryCodes as string[])
          : null

      if (!accessToken || !recoveryCodes) {
        this.logAuthEvent('auth_mfa_enroll_verify_incomplete')
        return {
          status: 'error',
          code: 'RECOVERY_CODES_UNAVAILABLE',
          message: 'Authenticator setup could not be completed — recovery codes were not returned. Please try again.'
        }
      }

      this.storeSupabaseTokens(accessToken, refreshToken)
      this.logAuthEvent('auth_mfa_enroll_verify_success', { recoveryCodeCount: recoveryCodes.length })
      return { status: 'ok', recoveryCodes }
    })
  }

  async changePassword(
    currentPassword: string,
    newPassword: string
  ): Promise<EnterprisePasswordChangeResult> {
    return this.runSessionLocked(async (op) => {
      this.logAuthEvent('auth_password_change_start')
      const response = await this.postSecurity(op, '/api/auth/password', {
        currentPassword,
        newPassword
      })
      if (op.generation !== this.sessionGeneration) {
        this.logAuthEvent('auth_password_change_stale_answer_ignored')
        return {
          status: 'error',
          code: null,
          message: 'Session expired — please sign in again'
        }
      }
      if (!response.ok) {
        this.logAuthEvent('auth_password_change_failed', { code: response.error.code })
        return response.error
      }

      const passwordStatus =
        response.body.status === 'unconfirmed' ? 'unconfirmed' : 'changed'
      const success: EnterprisePasswordSuccess = { passwordStatus }
      const message = asNonEmptyString(response.body.message)
      if (message) success.message = message
      if (typeof response.body.revoked === 'boolean') success.revoked = response.body.revoked
      const passwordChangedAt = asNonEmptyString(response.body.passwordChangedAt)
      if (passwordChangedAt) success.passwordChangedAt = passwordChangedAt

      this.logAuthEvent('auth_password_change_success', { passwordStatus })
      return { status: 'ok', ...success }
    })
  }

  private async postSecurity(
    op: SessionOperation,
    path: string,
    payload: Record<string, unknown>
  ): Promise<
    | { ok: true; body: Record<string, unknown> }
    | { ok: false; error: EnterpriseSecurityError }
  > {
    let accessToken = this.getStoredSupabaseAccessToken()
    if (!accessToken) {
      accessToken = await this.tryRefreshSupabaseAccessToken(op)
    }
    if (!accessToken) {
      return {
        ok: false,
        error: {
          status: 'error',
          code: null,
          message: 'Not authenticated — please sign in first'
        }
      }
    }

    const connectionError = (): EnterpriseSecurityError => ({
      status: 'error',
      code: null,
      message: 'Unable to reach 20x Cloud. Check your connection and try again.'
    })

    const send = async (token: string): Promise<Response | null> => {
      try {
        return await fetch(`${this.apiUrl}${path}`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${token}`
          },
          body: JSON.stringify(payload)
        })
      } catch {
        return null
      }
    }

    let response = await send(accessToken)
    if (!response) return { ok: false, error: connectionError() }
    let body = await this.readJsonBody(response)

    // An expired Supabase access token returns 401 without a security-policy
    // code. Refresh once and resend the same payload once. Never resend a 401
    // carrying a security code: wrong codes count toward the lockout.
    if (response.status === 401 && !isSecurityErrorCode(asNonEmptyString(body.code))) {
      const refreshedAccessToken = await this.tryRefreshSupabaseAccessToken(op)
      if (refreshedAccessToken) {
        const retry = await send(refreshedAccessToken)
        if (!retry) return { ok: false, error: connectionError() }
        response = retry
        body = await this.readJsonBody(response)
      }
    }

    if (!response.ok) {
      return { ok: false, error: this.securityErrorFromBody(response.status, body) }
    }
    return { ok: true, body }
  }

  private securityErrorFromBody(
    httpStatus: number,
    body: Record<string, unknown>
  ): EnterpriseSecurityError {
    const error: EnterpriseSecurityError = {
      status: 'error',
      code: asNonEmptyString(body.code),
      message: this.bodyMessage(body) || `Request failed (${httpStatus})`
    }
    const attemptsRemaining = asNumber(body.attemptsRemaining)
    if (attemptsRemaining !== null) error.attemptsRemaining = attemptsRemaining
    const lockedUntil = asNonEmptyString(body.lockedUntil)
    if (lockedUntil) error.lockedUntil = lockedUntil
    return error
  }

  private parseRetryAfter(headers?: Pick<Headers, 'get'>): number | undefined {
    if (!headers) return undefined
    let raw: string | null = null
    try {
      raw = headers.get('retry-after')
    } catch {
      return undefined
    }
    if (!raw) return undefined
    const trimmed = raw.trim()
    if (!/^\d+$/.test(trimmed)) return undefined
    const seconds = Number(trimmed)
    return Number.isFinite(seconds) ? seconds : undefined
  }

  private parseRefusal(
    httpStatus: number,
    body: Record<string, unknown>,
    headers?: Pick<Headers, 'get'>
  ): EnterpriseRefusal | null {
    const code = asNonEmptyString(body.code)
    const reason = asNonEmptyString(body.reason) ?? undefined

    if (code === 'MFA_REQUIRED') {
      const factors: EnterpriseMfaFactor[] = []
      if (Array.isArray(body.factors)) {
        for (const raw of body.factors) {
          const factor = this.asRecord(raw)
          const id = asNonEmptyString(factor?.id)
          if (!id) continue
          const friendlyName = typeof factor?.friendlyName === 'string' ? factor.friendlyName : null
          factors.push({ id, friendlyName })
        }
      }
      return {
        status: 'step_required',
        step: 'mfa_code',
        message: this.bodyMessage(body) || 'Enter the code from your authenticator app.',
        ...(reason ? { reason } : {}),
        factors
      }
    }

    if (code === 'MFA_SETUP_REQUIRED') {
      return {
        status: 'step_required',
        step: 'mfa_setup',
        message:
          this.bodyMessage(body) ||
          'Set up two-factor authentication with an authenticator app to continue.',
        ...(reason ? { reason } : {})
      }
    }

    if (code === 'PASSWORD_CHANGE_REQUIRED') {
      const passwordExpiredAt = asNonEmptyString(body.passwordExpiredAt) ?? undefined
      return {
        status: 'step_required',
        step: 'password_change',
        message: this.bodyMessage(body) || 'Your password has expired. Choose a new password to continue.',
        ...(passwordExpiredAt ? { passwordExpiredAt } : {})
      }
    }

    if (code === 'SIGN_IN_POLICY_UNAVAILABLE' || (httpStatus === 503 && code === 'SIGN_IN_POLICY_UNAVAILABLE')) {
      const retryAfterSeconds = this.parseRetryAfter(headers)
      return {
        status: 'unavailable',
        message:
          this.bodyMessage(body) ||
          'Sign-in checks are temporarily unavailable. Try again.',
        ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {})
      }
    }

    return null
  }

  private persistPendingRefusal(refusal: EnterpriseRefusal): void {
    // Only a fresh sign-in (or an already-pending fresh sign-in) is hidden
    // from getSession(). Background refresh and switch-org refusals keep an
    // established session authenticated.
    if (!this.signInInProgress && !this.db.getSetting(KEYS.PENDING_SIGN_IN)) return
    this.markPendingSignIn(this.pendingStateFromRefusal(refusal))
  }

  private pendingStateFromRefusal(refusal: EnterpriseRefusal): PendingSignInState {
    if (refusal.status === 'unavailable') {
      return {
        stage: 'unavailable',
        message: refusal.message,
        ...(refusal.retryAfterSeconds !== undefined
          ? { retryAfterSeconds: refusal.retryAfterSeconds }
          : {})
      }
    }
    if (refusal.step === 'mfa_code') {
      return {
        stage: 'mfa_code',
        message: refusal.message,
        ...(refusal.reason ? { reason: refusal.reason } : {}),
        factors: refusal.factors
      }
    }
    if (refusal.step === 'mfa_setup') {
      return {
        stage: 'mfa_setup',
        message: refusal.message,
        ...(refusal.reason ? { reason: refusal.reason } : {})
      }
    }
    return {
      stage: 'password_change',
      message: refusal.message,
      ...(refusal.passwordExpiredAt ? { passwordExpiredAt: refusal.passwordExpiredAt } : {})
    }
  }

  private markPendingSignIn(state: PendingSignInState): void {
    this.db.setSetting(KEYS.PENDING_SIGN_IN, JSON.stringify(state))
  }

  private describeRefusal(refusal: EnterpriseRefusal): Record<string, unknown> {
    if (refusal.status === 'unavailable') {
      return { status: refusal.status, message: refusal.message }
    }
    if (refusal.step === 'mfa_code') {
      return {
        status: refusal.status,
        step: refusal.step,
        reason: refusal.reason ?? null,
        factorCount: refusal.factors.length
      }
    }
    return {
      status: refusal.status,
      step: refusal.step,
      reason: 'reason' in refusal ? refusal.reason ?? null : null
    }
  }

  private async readJsonBody(response: Response): Promise<Record<string, unknown>> {
    try {
      const parsed = await response.json()
      return this.asRecord(parsed) ?? {}
    } catch {
      return {}
    }
  }

  private asRecord(value: unknown): Record<string, unknown> | null {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null
  }

  private bodyMessage(body: Record<string, unknown>): string | null {
    return asNonEmptyString(body.message) ?? asNonEmptyString(body.error)
  }

  /**
   * Refresh the underlying Supabase session using the stored refresh token and
   * return the fresh access token.
   *
   * Credential-clearing policy:
   * - Missing refresh token          → clear + throw EnterpriseAuthInvalidError
   * - Refresh rejected (invalid_grant / 400/401 / refresh token not found)
   *                                   → clear + throw EnterpriseAuthInvalidError
   * - Transient failure (network / timeout / 5xx / 408 / 429 / unknown)
   *                                   → KEEP session, throw plain Error
   *
   * This is the single choke-point that decides whether an involuntary
   * sign-out happens, which is what prevented premature logouts on flaky
   * networks.
   */
  private async refreshSupabaseSession(op: SessionOperation): Promise<string> {
    const refreshToken = this.getStoredSupabaseRefreshToken()
    if (!refreshToken) {
      if (op.generation !== this.sessionGeneration) {
        this.logAuthEvent('auth_refresh_stale_missing_token_ignored')
        throw new Error('Session changed while refreshing — please retry')
      }
      this.logAuthEvent('auth_clear_missing_refresh_token')
      this.clearStoredData()
      this.notifySessionExpired('No refresh token — please sign in to 20x Cloud again.')
      throw new EnterpriseAuthInvalidError('No refresh token available — please sign in again')
    }

    let session: Session | null = null
    let error: RefreshErrorLike = null
    try {
      const result = await this.supabase.auth.refreshSession({ refresh_token: refreshToken })
      session = result.data.session
      error = result.error as RefreshErrorLike
    } catch (err) {
      // A thrown error (rather than a returned { error }) is almost always a
      // network/transport failure — treat as transient, do NOT clear.
      this.logAuthEvent('auth_refresh_transient_skip_clear', {
        reason: 'refresh_session_threw',
        ...this.describeError(err)
      })
      throw new Error('Unable to reach 20x Cloud to refresh the session — please try again')
    }

    if (error || !session) {
      const classification = this.classifyRefreshError(error)
      if (classification === 'invalid') {
        // Only clear when the operation is still for the current session
        // generation and the rejected token is still stored. A late rejection
        // from an older generation must never wipe a newer session.
        const storedRefreshToken = this.getStoredSupabaseRefreshToken()
        if (
          op.generation !== this.sessionGeneration ||
          storedRefreshToken !== refreshToken ||
          this.isSignInPending()
        ) {
          this.logAuthEvent('auth_refresh_stale_rejection_ignored', {
            message: error?.message || 'No session returned',
            status: error?.status,
            code: error?.code
          })
          throw new Error('Session changed while refreshing — please retry')
        }

        this.logAuthEvent('auth_clear_supabase_refresh_failed', {
          message: error?.message || 'No session returned',
          status: error?.status,
          code: error?.code
        })
        this.clearStoredData()
        this.notifySessionExpired('Session expired — please sign in to 20x Cloud again.')
        throw new EnterpriseAuthInvalidError('Session expired — please sign in again')
      }

      // Transient: keep the stored session intact so a later retry can succeed.
      this.logAuthEvent('auth_refresh_transient_skip_clear', {
        message: error?.message || 'No session returned',
        status: error?.status,
        code: error?.code
      })
      throw new Error('Unable to reach 20x Cloud to refresh the session — please try again')
    }

    // Do not overwrite a newer session that was stored while this refresh was
    // in flight (e.g. verifyMfaCode storing the upgraded aal2 tokens).
    if (
      op.generation !== this.sessionGeneration ||
      this.getStoredSupabaseRefreshToken() !== refreshToken
    ) {
      this.logAuthEvent('auth_refresh_stale_success_ignored')
      throw new Error('Session changed while refreshing — please retry')
    }

    // Store updated Supabase tokens
    this.storeSupabaseSession(session)
    op.generation = this.sessionGeneration
    return session.access_token
  }

  /**
   * Best-effort variant of refreshSupabaseSession used by selectTenant and
   * postSecurity while they already hold the session lock.
   */
  private async tryRefreshSupabaseAccessToken(op: SessionOperation): Promise<string | null> {
    try {
      return await this.refreshSupabaseSession(op)
    } catch (err) {
      this.logAuthEvent('auth_supabase_restore_failed', this.describeError(err))
      return null
    }
  }

  /**
   * Classify a Supabase refresh error as a definitive auth failure ('invalid',
   * requiring re-login) or a recoverable/transient one ('transient', keep the
   * session). The default for ambiguous cases is 'transient' so we never sign a
   * user out on an error we don't positively recognise as auth-invalid.
   */
  private classifyRefreshError(error: RefreshErrorLike): 'invalid' | 'transient' {
    // No structured error but no session either — ambiguous; don't clear.
    if (!error) return 'transient'

    const status = typeof error.status === 'number' ? error.status : undefined
    const code = (error.code || '').toLowerCase()
    const message = (error.message || '').toLowerCase()
    const name = (error.name || '').toLowerCase()

    // Definitive auth-invalid signals: the refresh token itself is bad.
    const invalidCodes = [
      'invalid_grant',
      'refresh_token_not_found',
      'refresh_token_already_used',
      'session_not_found',
      'session_expired',
      'bad_jwt'
    ]
    if (invalidCodes.includes(code)) return 'invalid'
    if (
      /invalid refresh token|refresh token not found|already used|invalid_grant|invalid token|session (?:not found|expired)|jwt expired/.test(
        message
      )
    ) {
      return 'invalid'
    }

    // Transient signals: network / server errors → keep the session.
    if (name.includes('retryable') || name.includes('fetch')) return 'transient'
    if (
      /fetch failed|failed to fetch|network|timeout|timed out|econn|enotfound|eai_again|socket|temporar|unavailable|502|503|504/.test(
        message
      )
    ) {
      return 'transient'
    }
    if (status !== undefined) {
      if (status >= 500 || status === 408 || status === 429 || status === 0) return 'transient'
      // Explicit auth-rejection status codes from the refresh endpoint.
      if (status === 400 || status === 401 || status === 403 || status === 422) return 'invalid'
    }

    // Unknown shape → be conservative and keep the session.
    return 'transient'
  }

  // ── API Request Proxy ────────────────────────────────────────────

  async apiRequest(method: string, path: string, body?: unknown, requestHeaders?: Record<string, string>): Promise<unknown> {
    const jwt = await this.getValidJwt()

    const url = `${this.apiUrl}${path.startsWith('/') ? path : `/${path}`}`
    const normalizedMethod = method.toUpperCase()

    const headers: Record<string, string> = {
      ...requestHeaders,
      'Authorization': `Bearer ${jwt}`
    }

    const fetchOptions: RequestInit = {
      method: normalizedMethod,
      headers
    }

    if (body !== undefined && normalizedMethod !== 'GET') {
      headers['Content-Type'] = 'application/json'
      fetchOptions.body = JSON.stringify(body)
    }

    const response = await fetch(url, fetchOptions)

    if (response.status === 401) {
      // Try refreshing the token once
      try {
        const refreshOutcome = await this.refreshToken()
        if (refreshOutcome.status !== 'ok') {
          // Step required or temporary policy outage: keep the session and
          // surface the refusal message without clearing credentials.
          throw new Error(refreshOutcome.message)
        }
        const retryJwt = await this.getValidJwt()
        headers['Authorization'] = `Bearer ${retryJwt}`
        const retryResponse = await fetch(url, { ...fetchOptions, headers })

        if (!retryResponse.ok) {
          // We just proved the session is valid by refreshing it successfully.
          // A non-ok here (even another 401) is therefore a RESOURCE-level
          // rejection specific to this endpoint (e.g. an AI-gateway virtual key
          // that isn't provisioned) — NOT an invalid session. Surface the
          // resource error WITHOUT clearing credentials, otherwise an optional
          // post-auth call (like the AI-gateway key fetch inside selectTenant)
          // would wipe the freshly-established session.
          const retryBody = await retryResponse.json().catch(() => ({}))
          this.logAuthEvent('auth_api_401_retry_resource_error', {
            method: normalizedMethod,
            path,
            status: retryResponse.status
          })
          throw new Error(retryBody.message || `API request failed (${retryResponse.status})`)
        }

        return retryResponse.json().catch(() => null)
      } catch (error) {
        // Only clear credentials when the refresh itself proved the session is
        // DEFINITIVELY invalid. Transient network/5xx failures and
        // resource-level rejections must NOT sign the user out.
        if (error instanceof EnterpriseAuthInvalidError) {
          this.logAuthEvent('auth_clear_after_api_401_retry_failed', {
            method: normalizedMethod,
            path,
            error: this.describeError(error)
          })
          this.clearStoredData()
          throw new Error('Session expired — please sign in again')
        }
        this.logAuthEvent('auth_api_401_retry_no_clear', {
          method: normalizedMethod,
          path,
          error: this.describeError(error)
        })
        throw error instanceof Error ? error : new Error(String(error))
      }
    }

    if (response.status === 403) {
      const errorBody = await response.json().catch(() => ({}))
      console.error(`[EnterpriseAuth] Permission denied ${method} ${path} (domain: ${this.getDomain()}):`, JSON.stringify(errorBody))
      // Include diagnostic details from the server so users/developers
      // can understand WHY permission was denied (e.g. missing role)
      const details = errorBody.details ? ` (${JSON.stringify(errorBody.details)})` : ''
      throw new Error(errorBody.message || errorBody.error || `Permission denied (${response.status})${details}`)
    }

    if (!response.ok) {
      const errorBody = await response.json().catch(() => ({}))
      console.error(`[EnterpriseAuth] API error ${response.status} ${method} ${path} (domain: ${this.getDomain()}):`, JSON.stringify(errorBody))
      const detail = errorBody.details ? ` ${JSON.stringify(errorBody.details)}` : ''
      throw new Error(errorBody.message || errorBody.error || `API request failed (${response.status})${detail}`)
    }

    return response.json().catch(() => null)
  }

  /**
   * Download a binary file from the API (returns Buffer instead of JSON).
   */
  async downloadFile(path: string): Promise<{ buffer: Buffer; filename: string; contentType: string }> {
    const jwt = await this.getValidJwt()

    const url = `${this.apiUrl}${path.startsWith('/') ? path : `/${path}`}`

    const headers: Record<string, string> = {
      'Authorization': `Bearer ${jwt}`
    }

    let response = await fetch(url, { method: 'GET', headers })

    if (response.status === 401) {
      try {
        const refreshOutcome = await this.refreshToken()
        if (refreshOutcome.status !== 'ok') {
          throw new Error(refreshOutcome.message)
        }
        const retryJwt = await this.getValidJwt()
        headers['Authorization'] = `Bearer ${retryJwt}`
        response = await fetch(url, { method: 'GET', headers })
      } catch (error) {
        // Only clear credentials on a definitive auth failure — transient
        // network/5xx errors must not sign the user out.
        if (error instanceof EnterpriseAuthInvalidError) {
          this.logAuthEvent('auth_clear_after_download_401_retry_failed', {
            path,
            error: this.describeError(error)
          })
          this.clearStoredData()
          throw new Error('Session expired — please sign in again')
        }
        this.logAuthEvent('auth_download_401_retry_transient', {
          path,
          error: this.describeError(error)
        })
        throw error instanceof Error ? error : new Error(String(error))
      }
    }

    if (!response.ok) {
      console.error(`[EnterpriseAuth] File download failed ${response.status} ${path} (domain: ${this.getDomain()})`)
      throw new Error(`File download failed (${response.status})`)
    }

    const arrayBuffer = await response.arrayBuffer()
    const buffer = Buffer.from(arrayBuffer)

    // Extract filename from Content-Disposition header
    const disposition = response.headers.get('content-disposition') || ''
    const filenameMatch = disposition.match(/filename\*?=(?:UTF-8'')?([^;\s]+)/i) ||
                          disposition.match(/filename="?([^";\s]+)"?/i)
    const filename = filenameMatch ? decodeURIComponent(filenameMatch[1]) : path.split('/').pop() || 'file'

    const contentType = response.headers.get('content-type') || 'application/octet-stream'

    return { buffer, filename, contentType }
  }

  // ── List Companies (using existing session) ─────────────────────

  /**
   * Fetch the user's available companies using the stored Supabase access token.
   * Does NOT require re-authentication — reuses the existing session.
   * Refreshes the token first if needed.
   */
  async listCompanies(): Promise<EnterpriseListCompaniesOutcome> {
    // Try refreshing the token first to ensure it's still valid
    let accessToken = this.getStoredSupabaseAccessToken()
    if (!accessToken) {
      throw new Error('Not authenticated — please sign in first')
    }

    try {
      return await this.fetchCompanies(accessToken)
    } catch {
      // Token may be expired — try refreshing
      try {
        const refreshOutcome = await this.refreshToken()
        if (refreshOutcome.status !== 'ok') {
          return refreshOutcome
        }
        // refreshToken stores the new tokens; re-read from storage
        accessToken = this.getStoredSupabaseAccessToken()
        if (!accessToken) throw new Error('Token refresh failed')
        return await this.fetchCompanies(accessToken)
      } catch (err) {
        if (err instanceof EnterpriseAuthInvalidError) {
          throw new Error('Session expired — please sign in again')
        }
        throw err instanceof Error ? err : new Error(String(err))
      }
    }
  }

  // ── Private helpers ──────────────────────────────────────────────

  private async verifySignInAccessToken(
    accessToken: string,
    userId: string,
    email: string
  ): Promise<EnterpriseLoginOutcome> {
    const response = await fetch(`${this.apiUrl}/api/20x/auth/verify`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${accessToken}`
      }
    })

    const body = await this.readJsonBody(response)
    if (!response.ok) {
      const refusal = this.parseRefusal(response.status, body, response.headers)
      if (refusal) {
        this.logAuthEvent('auth_verify_step_required', {
          status: response.status,
          ...this.describeRefusal(refusal)
        })
        return refusal
      }
      throw new Error(this.bodyMessage(body) || `Failed to fetch companies (${response.status})`)
    }

    const companies = Array.isArray(body.companies)
      ? (body.companies as EnterpriseCompany[])
      : []
    return { userId, email, companies }
  }

  private async fetchCompanies(accessToken: string): Promise<EnterpriseListCompaniesOutcome> {
    const response = await fetch(`${this.apiUrl}/api/20x/auth/verify`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${accessToken}`
      }
    })

    if (!response.ok) {
      const body = await this.readJsonBody(response)
      const refusal = this.parseRefusal(response.status, body, response.headers)
      if (refusal) {
        this.logAuthEvent('auth_verify_step_required', {
          status: response.status,
          ...this.describeRefusal(refusal)
        })
        return refusal
      }
      throw new Error(this.bodyMessage(body) || `Failed to fetch companies (${response.status})`)
    }

    const result = await this.readJsonBody(response)
    return Array.isArray(result.companies) ? (result.companies as EnterpriseCompany[]) : []
  }

  /**
   * A sign-in request answered after logout or a newer sign-in must not keep
   * its session in the Supabase client. Local scope only drops the in-memory
   * session without revoking anything on the server (a newer session may use
   * the same refresh token family).
   */
  private async discardLateSupabaseSession(): Promise<void> {
    try {
      await this.supabase.auth.signOut({ scope: 'local' })
    } catch {
      // Best-effort — stored state was already cleared or replaced
    }
  }

  private storeSupabaseSession(session: Session): void {
    this.storeSupabaseTokens(session.access_token, session.refresh_token)
  }

  private storeSupabaseTokens(accessToken: string, refreshToken: string | null): void {
    this.sessionGeneration += 1
    this.db.setSetting(KEYS.SUPABASE_ACCESS_TOKEN, encryptValue(accessToken))
    if (refreshToken) {
      this.db.setSetting(KEYS.SUPABASE_REFRESH_TOKEN, encryptValue(refreshToken))
    } else {
      // A session returned without a refresh token must not leave the previous
      // (possibly rotated or revoked) refresh token behind.
      this.db.deleteSetting(KEYS.SUPABASE_REFRESH_TOKEN)
    }
  }

  private getStoredSupabaseAccessToken(): string | null {
    const stored = this.db.getSetting(KEYS.SUPABASE_ACCESS_TOKEN)
    if (!stored) return null
    try {
      return decryptValue(stored)
    } catch {
      return null
    }
  }

  private getStoredSupabaseRefreshToken(): string | null {
    const stored = this.db.getSetting(KEYS.SUPABASE_REFRESH_TOKEN)
    if (!stored) return null
    try {
      return decryptValue(stored)
    } catch {
      return null
    }
  }

  private storeJwt(token: string, expiresInSeconds: number): void {
    this.db.setSetting(KEYS.JWT, encryptValue(token))
    const expiresAt = Date.now() + expiresInSeconds * 1000
    this.db.setSetting(KEYS.JWT_EXPIRES_AT, expiresAt.toString())

    // Update cache
    this.cachedJwt = token
    this.cachedJwtExpiresAt = expiresAt
  }

  private getStoredJwt(): string | null {
    // Check cache first
    if (this.cachedJwt && this.cachedJwtExpiresAt > Date.now() + 300_000) {
      return this.cachedJwt
    }

    const stored = this.db.getSetting(KEYS.JWT)
    if (!stored) return null

    const expiresAtStr = this.db.getSetting(KEYS.JWT_EXPIRES_AT)
    if (expiresAtStr) {
      const expiresAt = parseInt(expiresAtStr, 10)
      // Return null if expired or expiring within 5 minutes
      if (Date.now() >= expiresAt - 300_000) {
        return null
      }
      this.cachedJwtExpiresAt = expiresAt
    }

    try {
      const jwt = decryptValue(stored)
      this.cachedJwt = jwt
      return jwt
    } catch {
      return null
    }
  }

  private async getValidJwt(): Promise<string> {
    // Never make background API calls or refresh while a fresh sign-in step
    // is pending. The partial session is reserved for the sign-in flow.
    if (this.isSignInPending()) {
      throw new Error('Sign-in in progress — please finish signing in first')
    }

    let jwt = this.getStoredJwt()
    if (jwt) return jwt

    // No stored session at all (e.g. startup before the user ever signed in):
    // background calls should fail cleanly without logging/clearing anything.
    if (!this.getStoredSupabaseAccessToken() && !this.getStoredSupabaseRefreshToken()) {
      throw new Error('Not authenticated — please sign in first')
    }

    // JWT is expired or missing — try to refresh
    const result = await this.refreshToken()
    if (result.status !== 'ok') {
      throw new Error(result.message)
    }
    jwt = result.token
    if (!jwt) {
      throw new Error('Failed to obtain a valid token — please sign in again')
    }
    return jwt
  }

  /**
   * Re-fetch and store the AI gateway virtual key from the backend.
   * Exposed publicly so callers (e.g. IPC handlers, adapter error recovery)
   * can trigger a key refresh when LiteLLM returns "Invalid proxy server token".
   */
  async refreshAiGatewayVirtualKey(): Promise<void> {
    return this.fetchAndStoreAiGatewayVirtualKey()
  }

  private async fetchAndStoreAiGatewayVirtualKey(): Promise<void> {
    const result = await this.apiRequest('GET', '/api/20x/ai-gateway/virtual-key') as EnterpriseAiGatewayVirtualKeyResponse

    if (!result?.apiKey || !result?.baseUrl) {
      throw new Error('Failed to fetch AI gateway virtual key')
    }

    this.logAuthEvent('ai_gateway_virtual_key_received', {
      baseUrl: result.baseUrl,
      keyName: result.keyName ?? null,
      expiresAt: result.expiresAt ?? null,
      hasApiKey: !!result.apiKey
    })

    const models = await this.fetchAiGatewayModels(result)

    this.logAuthEvent('ai_gateway_models_stored', {
      modelCount: models.length,
      modelIds: models.map((m) => m.id)
    })

    storeEnterpriseAiGatewayConfig(this.db, {
      apiKey: result.apiKey,
      baseUrl: result.baseUrl,
      keyName: result.keyName ?? null,
      expiresAt: result.expiresAt ?? null,
      models
    })
  }

  private async fetchAiGatewayModels(
    config: EnterpriseAiGatewayVirtualKeyResponse
  ): Promise<Array<{ id: string; name: string }>> {
    const url = `${config.baseUrl}/models`
    this.logAuthEvent('ai_gateway_models_fetch_start', { url })

    const response = await fetch(url, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${config.apiKey}`
      }
    })

    if (!response.ok) {
      const errorText = await response.text().catch(() => '<unreadable>')
      this.logAuthEvent('ai_gateway_models_fetch_failed', {
        status: response.status,
        body: errorText.slice(0, 500)
      })
      throw new Error(`Failed to fetch AI gateway models (${response.status})`)
    }

    const result = await response.json() as EnterpriseAiGatewayModelsResponse

    this.logAuthEvent('ai_gateway_models_raw_response', {
      dataLength: Array.isArray(result.data) ? result.data.length : 0,
      rawModels: (Array.isArray(result.data) ? result.data : []).map((m) => ({
        id: m.id,
        model_name: m.model_name
      }))
    })

    const models = Array.isArray(result.data) ? result.data : []

    return models
      .map((model) => {
        const id = model.id || model.model_name
        if (!id) return null
        return {
          id,
          name: model.model_name || id
        }
      })
      .filter((model): model is { id: string; name: string } => model !== null)
  }

  private saveCompanyBrand(value: unknown, clearMissing = false): void {
    if (typeof value === 'boolean') {
      this.db.setSetting(KEYS.BRAND_SPACES, String(value))
      setSelectedCompanyBrand(value)
    } else if (clearMissing) {
      this.db.deleteSetting(KEYS.BRAND_SPACES)
      setSelectedCompanyBrand(null)
    }
  }

  private clearStoredData(): void {
    this.logAuthEvent('auth_state_cleared')
    this.sessionGeneration += 1
    this.cachedJwt = null
    this.cachedJwtExpiresAt = 0
    this.signInInProgress = false
    this.refreshPromptActive = false
    clearEnterpriseAiGatewayConfig(this.db)
    setSelectedCompanyBrand(null)

    for (const key of Object.values(KEYS)) {
      this.db.deleteSetting(key)
    }
  }

  /**
   * Show an OS notification when enterprise auth is involuntarily invalidated.
   * Fires at most once per app run to avoid spamming.
   */
  private notifySessionExpired(body: string): void {
    if (this.notifiedSessionExpired) return
    this.notifiedSessionExpired = true
    try {
      new Notification({
        title: '20x Cloud Disconnected',
        body
      }).show()
    } catch {
      // Notification may fail in headless / test environments — ignore
    }
  }

  private logAuthEvent(event: string, details?: Record<string, unknown>): void {
    const domain = this.getDomain()
    if (details) {
      console.warn(`[EnterpriseAuth] ${event} (domain: ${domain}) ${JSON.stringify(details)}`)
      return
    }
    console.warn(`[EnterpriseAuth] ${event} (domain: ${domain})`)
  }

  private describeError(error: unknown): Record<string, unknown> {
    if (error instanceof Error) {
      return { name: error.name, message: error.message }
    }
    if (typeof error === 'object' && error !== null) {
      return { raw: String(error) }
    }
    return { raw: String(error) }
  }
}
