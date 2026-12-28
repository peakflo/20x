import { create } from 'zustand'
import { enterpriseApi } from '@/lib/ipc-client'
import type {
  EnterpriseAuthStep,
  EnterpriseEnrollResult,
  EnterpriseEnrollVerifyResult,
  EnterpriseLoginOutcome,
  EnterpriseLoginSuccess,
  EnterpriseMfaFactor,
  EnterpriseMfaVerifyResult,
  EnterprisePasswordChangeResult,
  EnterpriseRecoveryResult,
  EnterpriseRefusal,
  EnterpriseSelectTenantSuccess,
  EnterpriseStepRequired,
  EnterpriseUnavailable
} from '@shared/enterprise-auth'
import { RECOVERY_CODE_ACCEPTED } from '@/components/settings/tabs/enterprise/enterprise-auth-messages'

interface EnterpriseTenant {
  id: string
  name: string
}

interface EnterpriseCompany {
  id: string
  name: string
  isPrimary: boolean
}

export interface EnterpriseSyncStats {
  agents: { created: number; updated: number }
  skills: { created: number; updated: number; pushed: number }
  mcpServers: { created: number; updated: number }
  taskSources: { created: number; updated: number }
  errors: string[]
}

export type EnterpriseAuthStepSource = 'login' | 'refresh'
/** Which endpoint asked for the step; decides how continuing must re-check the session. */
export type EnterpriseAuthStepOrigin = 'verify' | 'select_tenant' | 'refresh' | 'list_companies'

/**
 * Renderer-side description of a required sign-in step. Contains no codes,
 * secrets, passwords, or tokens — only the public refusal metadata.
 */
export interface EnterpriseAuthStepState {
  step: EnterpriseAuthStep
  message: string
  reason?: string
  factors: EnterpriseMfaFactor[]
  passwordExpiredAt?: string
  tenantId: string | null
  origin: EnterpriseAuthStepOrigin
  source: EnterpriseAuthStepSource
  /** Set after a recovery code: the server accepted its security email. */
  recoveryEmailSent?: boolean
  /** Set after a recovery code: false when paired grants could not be revoked. */
  recoveryGrantsRevoked?: boolean
}

interface EnterpriseState {
  // Auth state
  isAuthenticated: boolean
  isLoading: boolean
  isSyncing: boolean
  error: string | null

  // User info
  userEmail: string | null
  userId: string | null
  currentTenant: EnterpriseTenant | null
  availableTenants: EnterpriseCompany[] | null

  // Required in-window security step (2FA / setup / expired password)
  authStep: EnterpriseAuthStepState | null
  /** Short info shown when the server asks for the same step again. Not an error: no retry button. */
  authStepNotice: string | null
  /** Temporary 503 refusal from /verify; keeps the session for a retry. */
  authUnavailable: EnterpriseUnavailable | null
  /** True only for a background-refresh refusal that should open its own dialog. */
  stepPromptOpen: boolean
  /** Shown once after authenticator enrollment; never persisted. */
  recoveryCodes: string[] | null
  /** User ticked "I saved these codes" on the recovery-codes screen. */
  recoveryCodesSaved: boolean
  /** True once the recovery-codes screen finished enrollment; never show QR again. */
  mfaSetupCompleted: boolean
  /** True once the password step finished; never show the password form again. */
  passwordChangeCompleted: boolean
  /** True once the MFA code/recovery challenge finished; never show it again. */
  mfaChallengeCompleted: boolean
  /** True while a security-step request is in flight; blocks window dismissal. */
  authStepSubmitting: boolean

  // Number of EnterpriseLoginModal instances currently open. Dashboard uses
  // this to avoid opening a second login modal while onboarding/settings
  // already has one open.
  activeLoginModals: number

  // Sync stats
  lastSyncStats: EnterpriseSyncStats | null
  lastSyncMs: number | null

  // Actions
  login: (email: string, password: string) => Promise<void>
  signupInBrowser: (mode?: 'register' | 'login') => Promise<void>
  retrySignInVerification: () => Promise<void>
  selectTenant: (tenantId: string) => Promise<void>
  switchOrg: () => Promise<void>
  logout: () => Promise<void>
  loadSession: () => Promise<void>
  clearError: () => void
  setSyncing: (syncing: boolean) => void
  setSyncResult: (stats: EnterpriseSyncStats | null, syncMs: number | null) => void
  registerLoginModal: () => void
  unregisterLoginModal: () => void
  setAuthStepSubmitting: (submitting: boolean) => void
  setRecoveryCodesSaved: (saved: boolean) => void

  // Security-step actions. Results are returned to the step form so it can
  // render field-level/attempt/lockout errors; the store only advances on ok.
  verifyMfaCode: (code: string, factorId?: string) => Promise<EnterpriseMfaVerifyResult>
  verifyRecoveryCode: (code: string) => Promise<EnterpriseRecoveryResult>
  startMfaEnrollment: (friendlyName?: string) => Promise<EnterpriseEnrollResult>
  verifyMfaEnrollment: (factorId: string, code: string) => Promise<EnterpriseEnrollVerifyResult>
  completeMfaSetup: () => Promise<void>
  changePassword: (currentPassword: string, newPassword: string) => Promise<EnterprisePasswordChangeResult>
  completePasswordChange: () => Promise<void>
  continueAfterStep: () => Promise<void>
  cancelAuthStep: () => Promise<void>
  closeStepPrompt: () => Promise<void>
  handleStepRequired: (event: EnterpriseRefusal) => Promise<void>
}

function authStepFromRefusal(
  refusal: EnterpriseStepRequired,
  origin: EnterpriseAuthStepOrigin,
  tenantId: string | null,
  source: EnterpriseAuthStepSource
): EnterpriseAuthStepState {
  if (refusal.step === 'mfa_code') {
    return {
      step: 'mfa_code',
      message: refusal.message,
      ...(refusal.reason ? { reason: refusal.reason } : {}),
      factors: refusal.factors ?? [],
      tenantId,
      origin,
      source
    }
  }
  if (refusal.step === 'mfa_setup') {
    return {
      step: 'mfa_setup',
      message: refusal.message,
      ...(refusal.reason ? { reason: refusal.reason } : {}),
      factors: [],
      tenantId,
      origin,
      source
    }
  }
  return {
    step: 'password_change',
    message: refusal.message,
    ...(refusal.passwordExpiredAt ? { passwordExpiredAt: refusal.passwordExpiredAt } : {}),
    factors: [],
    tenantId,
    origin,
    source
  }
}

const STEP_RESET = {
  authStep: null,
  authStepNotice: null,
  authUnavailable: null,
  stepPromptOpen: false,
  recoveryCodes: null,
  recoveryCodesSaved: false,
  mfaSetupCompleted: false,
  passwordChangeCompleted: false,
  mfaChallengeCompleted: false,
  authStepSubmitting: false
} as const

const SESSION_LOST_MESSAGE = 'Your sign-in expired. Sign in again.'

function isSessionLostMessage(message: string): boolean {
  const lower = message.toLowerCase()
  return (
    lower.includes('not authenticated') ||
    lower.includes('no refresh token') ||
    lower.includes('session expired') ||
    lower.includes('please sign in again') ||
    lower.includes('please sign in first')
  )
}

function sessionLostState() {
  return {
    isLoading: false,
    isAuthenticated: false,
    isSyncing: false,
    userEmail: null,
    userId: null,
    currentTenant: null,
    availableTenants: null,
    error: SESSION_LOST_MESSAGE,
    lastSyncStats: null,
    lastSyncMs: null,
    ...STEP_RESET
  }
}

// Closing any step also clears main's "refresh prompt active" flag. This covers
// a background-refresh event that the renderer ignored while another step was
// open (so it never called dismissStepPrompt for that event).
async function resetRefreshPromptFlag(): Promise<void> {
  try {
    await enterpriseApi.dismissStepPrompt()
  } catch {
    // Ignore — local prompt state is still cleared
  }
}

// A refresh refusal can arrive before the renderer has loaded the company.
// The tenant id still lives in the main process; ask it instead of guessing.
async function resolveStoredTenantId(): Promise<string | null> {
  try {
    const tokens = await enterpriseApi.getAuthTokens()
    if (tokens?.tenantId) return tokens.tenantId
  } catch {
    // Fall through to the session lookup
  }
  try {
    const session = await enterpriseApi.getSession()
    return session?.currentTenant?.id ?? null
  } catch {
    return null
  }
}

export const useEnterpriseStore = create<EnterpriseState>((set, get) => {
  // Apply a /verify-sourced sign-in result: either companies (show the list or
  // auto-select a single company) or a refusal step/503 that keeps the pending
  // session in main without asking for the password again.
  const applySignInOutcome = async (
    result: EnterpriseLoginOutcome,
    emailHint: string | null
  ): Promise<void> => {
    if ('status' in result) {
      if (result.status === 'step_required') {
        set({
          isLoading: false,
          userEmail: emailHint ?? get().userEmail,
          userId: null,
          currentTenant: null,
          availableTenants: null,
          isAuthenticated: false,
          error: null,
          authStep: authStepFromRefusal(result, 'verify', null, 'login'),
          authStepNotice: null,
          authUnavailable: null,
          stepPromptOpen: false,
          recoveryCodes: null,
          recoveryCodesSaved: false,
  mfaSetupCompleted: false,
  passwordChangeCompleted: false,
  mfaChallengeCompleted: false,
          authStepSubmitting: false
        })
        return
      }
      set({
        isLoading: false,
        userEmail: emailHint ?? get().userEmail,
        userId: null,
        currentTenant: null,
        availableTenants: null,
        isAuthenticated: false,
        error: result.message,
        authStep: null,
        authStepNotice: null,
        authUnavailable: result,
        stepPromptOpen: false,
        recoveryCodes: null,
        recoveryCodesSaved: false,
  mfaSetupCompleted: false,
  passwordChangeCompleted: false,
  mfaChallengeCompleted: false,
        authStepSubmitting: false
      })
      return
    }

    set({
      isLoading: false,
      userEmail: result.email || emailHint || get().userEmail,
      userId: result.userId,
      currentTenant: null,
      availableTenants: result.companies,
      isAuthenticated: false,
      error: null,
      authStep: null,
      authStepNotice: null,
      authUnavailable: null,
      stepPromptOpen: false,
      recoveryCodes: null,
      recoveryCodesSaved: false,
  mfaSetupCompleted: false,
  passwordChangeCompleted: false,
  mfaChallengeCompleted: false,
      authStepSubmitting: false
    })

    // If user has exactly one company, auto-select it
    // Otherwise show the tenant selection UI
    if (result.companies.length === 1) {
      await get().selectTenant(result.companies[0].id)
    }
  }

  return {
  isAuthenticated: false,
  isLoading: false,
  isSyncing: false,
  error: null,
  userEmail: null,
  userId: null,
  currentTenant: null,
  availableTenants: null,
  authStep: null,
  authStepNotice: null,
  authUnavailable: null,
  stepPromptOpen: false,
  recoveryCodes: null,
  recoveryCodesSaved: false,
  mfaSetupCompleted: false,
  passwordChangeCompleted: false,
  mfaChallengeCompleted: false,
  authStepSubmitting: false,
  activeLoginModals: 0,
  lastSyncStats: null,
  lastSyncMs: null,

  login: async (email: string, password: string) => {
    set({ isLoading: true, error: null })
    try {
      const result = await enterpriseApi.login(email, password)
      await applySignInOutcome(result, email)
    } catch (err) {
      set({
        isLoading: false,
        error: err instanceof Error ? err.message : 'Sign in failed'
      })
    }
  },

  signupInBrowser: async (mode: 'register' | 'login' = 'register') => {
    set({ isLoading: true, error: null })
    try {
      const result = await enterpriseApi.signupInBrowser(mode)
      await applySignInOutcome(result, get().userEmail)
    } catch (err) {
      set({
        isLoading: false,
        error: err instanceof Error ? err.message : 'Browser sign up failed'
      })
    }
  },

  retrySignInVerification: async () => {
    set({ isLoading: true, error: null })
    try {
      const result = await enterpriseApi.verifySignIn()
      await applySignInOutcome(result, get().userEmail)
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Sign in failed'
      if (isSessionLostMessage(message)) {
        set(sessionLostState())
      } else {
        set({ isLoading: false, error: message })
      }
    }
  },

  selectTenant: async (tenantId: string) => {
    set({ isLoading: true, error: null })
    try {
      const result = await enterpriseApi.selectTenant(tenantId)
      if (result.status === 'step_required') {
        set({
          isLoading: false,
          error: null,
          authStep: authStepFromRefusal(result, 'select_tenant', tenantId, 'login'),
          authStepNotice: null,
          recoveryCodes: null,
          recoveryCodesSaved: false,
  mfaSetupCompleted: false,
  passwordChangeCompleted: false,
  mfaChallengeCompleted: false,
          authStepSubmitting: false
        })
        return
      }
      if (result.status === 'unavailable') {
        set({ isLoading: false, error: result.message })
        return
      }
      // Show "Connected" immediately — sync runs in background.
      // Clear availableTenants and error so the modal reflects the connected
      // state (and doesn't re-render the org picker) on success.
      set({
        isLoading: false,
        isAuthenticated: true,
        isSyncing: true,
        currentTenant: result.tenant,
        availableTenants: null,
        error: null,
        ...STEP_RESET
      })
      if (result.warnings?.length) {
        for (const w of result.warnings) {
          console.warn('[enterprise]', w)
        }
      }
    } catch (err) {
      set({
        isLoading: false,
        error: err instanceof Error ? err.message : 'Failed to select organization'
      })
    }
  },

  switchOrg: async () => {
    set({ isLoading: true, error: null })
    try {
      const result = await enterpriseApi.listCompanies()
      if (!Array.isArray(result)) {
        if (result.status === 'step_required') {
          set({
            isLoading: false,
            error: null,
            authStep: authStepFromRefusal(
              result,
              'list_companies',
              get().currentTenant?.id ?? null,
              'login'
            ),
            authStepNotice: null,
            recoveryCodes: null,
            recoveryCodesSaved: false,
            mfaSetupCompleted: false,
            passwordChangeCompleted: false,
            mfaChallengeCompleted: false,
            authStepSubmitting: false
          })
          return
        }
        if (isSessionLostMessage(result.message)) {
          set(sessionLostState())
          return
        }
        set({ isLoading: false, error: result.message })
        return
      }
      // Populate availableTenants to trigger the tenant selection UI in the modal.
      // Keep isAuthenticated and currentTenant so the settings page still shows "Connected".
      set({
        isLoading: false,
        error: null,
        availableTenants: result
      })
    } catch (err) {
      set({
        isLoading: false,
        error: err instanceof Error ? err.message : 'Failed to fetch organizations'
      })
    }
  },

  logout: async () => {
    set({ isLoading: true, error: null })
    try {
      await enterpriseApi.logout()
    } catch {
      // Ignore errors — we clear state regardless
    }
    set({
      isLoading: false,
      isAuthenticated: false,
      isSyncing: false,
      userEmail: null,
      userId: null,
      currentTenant: null,
      availableTenants: null,
      error: null,
      lastSyncStats: null,
      lastSyncMs: null,
      ...STEP_RESET
    })
  },

  loadSession: async () => {
    set({ isLoading: true })
    try {
      const session = await enterpriseApi.getSession()
      set({
        isLoading: false,
        isAuthenticated: session.isAuthenticated,
        userEmail: session.userEmail,
        userId: session.userId,
        currentTenant: session.currentTenant
      })
    } catch {
      set({
        isLoading: false,
        isAuthenticated: false,
        userEmail: null,
        userId: null,
        currentTenant: null
      })
    }
  },

  clearError: () => set({ error: null }),

  setSyncing: (syncing: boolean) => set({ isSyncing: syncing }),

  setSyncResult: (stats: EnterpriseSyncStats | null, syncMs: number | null) =>
    set({ lastSyncStats: stats, lastSyncMs: syncMs }),

  registerLoginModal: () =>
    set((state) => ({ activeLoginModals: state.activeLoginModals + 1 })),

  unregisterLoginModal: () =>
    set((state) => ({ activeLoginModals: Math.max(0, state.activeLoginModals - 1) })),

  setAuthStepSubmitting: (submitting: boolean) => set({ authStepSubmitting: submitting }),

  setRecoveryCodesSaved: (saved: boolean) => set({ recoveryCodesSaved: saved }),

  // ── Security steps ──────────────────────────────────────────────

  verifyMfaCode: async (code: string, factorId?: string) => {
    const result = await enterpriseApi.verifyMfaCode(code, factorId)
    if (result.status === 'ok') {
      const before = get().authStep
      await get().continueAfterStep()
      if (get().authStep === before && before?.step === 'mfa_code') {
        set({ mfaChallengeCompleted: true })
      }
    } else if (isSessionLostMessage(result.message)) {
      set(sessionLostState())
    }
    return result
  },

  verifyRecoveryCode: async (code: string) => {
    const result = await enterpriseApi.verifyRecoveryCode(code)
    if (result.status === 'ok') {
      const current = get().authStep
      if (current) {
        set({
          authStep: {
            ...current,
            step: 'mfa_setup',
            message: RECOVERY_CODE_ACCEPTED,
            reason: 'recovery_code',
            factors: [],
            recoveryEmailSent: result.emailSent === true,
            recoveryGrantsRevoked: result.grantsRevoked
          },
          recoveryCodes: null,
          recoveryCodesSaved: false,
          mfaSetupCompleted: false,
          passwordChangeCompleted: false,
          mfaChallengeCompleted: false
        })
      }
    } else if (isSessionLostMessage(result.message)) {
      set(sessionLostState())
    }
    return result
  },

  startMfaEnrollment: async (friendlyName?: string) => {
    const result = await enterpriseApi.enrollMfa(friendlyName)
    if (result.status === 'error' && isSessionLostMessage(result.message)) {
      set(sessionLostState())
    }
    return result
  },

  verifyMfaEnrollment: async (factorId: string, code: string) => {
    const result = await enterpriseApi.verifyMfaEnrollment(factorId, code)
    if (result.status === 'ok') {
      set({ recoveryCodes: result.recoveryCodes, recoveryCodesSaved: false, mfaSetupCompleted: false, passwordChangeCompleted: false, mfaChallengeCompleted: false })
    } else if (isSessionLostMessage(result.message)) {
      set(sessionLostState())
    }
    return result
  },

  completeMfaSetup: async () => {
    set({ recoveryCodes: null, recoveryCodesSaved: false, mfaSetupCompleted: true, passwordChangeCompleted: false, mfaChallengeCompleted: false })
    await get().continueAfterStep()
  },

  changePassword: async (currentPassword: string, newPassword: string) => {
    const result = await enterpriseApi.changePassword(currentPassword, newPassword)
    if (result.status === 'ok' && result.passwordStatus === 'changed') {
      const before = get().authStep
      await get().continueAfterStep()
      if (get().authStep === before && before?.step === 'password_change') {
        set({ passwordChangeCompleted: true })
      }
    } else if (result.status === 'error' && isSessionLostMessage(result.message)) {
      set(sessionLostState())
    }
    return result
  },

  completePasswordChange: async () => {
    const before = get().authStep
    await get().continueAfterStep()
    if (get().authStep === before && before?.step === 'password_change') {
      set({ passwordChangeCompleted: true })
    }
  },

  continueAfterStep: async () => {
    const state = get()
    const step = state.authStep
    if (!step) return
    const verifySourced = step.origin === 'verify'
    const listSourced = step.origin === 'list_companies'
    let tenantId = step.tenantId ?? state.currentTenant?.id ?? null
    if (!verifySourced && !listSourced && !tenantId && step.origin === 'refresh') {
      tenantId = await resolveStoredTenantId()
    }
    if (!verifySourced && !listSourced && !tenantId) {
      set({ isLoading: false, error: 'No organization selected. Please try again.' })
      return
    }
    set({ isLoading: true, error: null, authStepNotice: null })
    try {
      const result = verifySourced
        ? await enterpriseApi.verifySignIn()
        : listSourced
          ? await enterpriseApi.listCompanies()
          : await enterpriseApi.selectTenant(tenantId as string)
      if (!Array.isArray(result) && 'status' in result) {
        if (result.status === 'step_required') {
          set({
            isLoading: false,
            error: null,
            recoveryCodes: null,
            recoveryCodesSaved: false,
            mfaSetupCompleted: false,
            passwordChangeCompleted: false,
            mfaChallengeCompleted: false,
            authStepSubmitting: false,
            authUnavailable: null,
            authStepNotice:
              result.step === step.step
                ? result.step === 'mfa_code'
                  ? 'Enter a new code from your authenticator app to continue.'
                  : result.step === 'password_change'
                    ? 'Choose a new password to continue.'
                    : null
                : null,
            authStep: authStepFromRefusal(
              result,
              verifySourced ? 'verify' : listSourced ? 'list_companies' : 'select_tenant',
              verifySourced || listSourced ? (listSourced ? tenantId : null) : tenantId,
              step.source
            )
          })
          return
        }
        if (result.status === 'unavailable') {
          if (isSessionLostMessage(result.message)) {
            set(sessionLostState())
          } else {
            set({
              isLoading: false,
              error: result.message,
              authStepNotice: null,
              ...(verifySourced ? { authUnavailable: result } : {})
            })
          }
          return
        }
      }

      if (verifySourced) {
        // /verify succeeded after the step: show the company list, or continue
        // directly when there is only one company. No second code is requested
        // at select-tenant because the session is already upgraded.
        const verified = result as EnterpriseLoginSuccess
        set({
          isLoading: false,
          isAuthenticated: false,
          isSyncing: false,
          userEmail: verified.email || state.userEmail,
          userId: verified.userId || state.userId,
          currentTenant: null,
          availableTenants: verified.companies,
          error: null,
          ...STEP_RESET
        })
        await resetRefreshPromptFlag()
        if (verified.companies.length === 1) {
          await get().selectTenant(verified.companies[0].id)
        }
        return
      }

      if (listSourced) {
        // Switch-org refusal resolved: show the companies for switching while
        // keeping the established session on its current company.
        set({
          isLoading: false,
          isAuthenticated: true,
          currentTenant: state.currentTenant,
          availableTenants: result as EnterpriseCompany[],
          error: null,
          ...STEP_RESET
        })
        await resetRefreshPromptFlag()
        return
      }

      const selected = result as EnterpriseSelectTenantSuccess
      set({
        isLoading: false,
        isAuthenticated: true,
        isSyncing: true,
        currentTenant: selected.tenant,
        availableTenants: null,
        error: null,
        ...STEP_RESET
      })
      await resetRefreshPromptFlag()
      if (selected.warnings?.length) {
        for (const w of selected.warnings) {
          console.warn('[enterprise]', w)
        }
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to select organization'
      if (isSessionLostMessage(message)) {
        set(sessionLostState())
      } else {
        set({ isLoading: false, error: message, authStepNotice: null })
      }
    }
  },

  cancelAuthStep: async () => {
    const state = get()
    const step = state.authStep
    if (!step) {
      if (state.authUnavailable) {
        // Fresh sign-in paused on a 503: clear the pending session in main.
        await resetRefreshPromptFlag()
        try {
          await enterpriseApi.logout()
        } catch {
          // Ignore — clear local state regardless
        }
        set({
          isLoading: false,
          isAuthenticated: false,
          isSyncing: false,
          userEmail: null,
          userId: null,
          currentTenant: null,
          availableTenants: null,
          error: null,
          lastSyncStats: null,
          lastSyncMs: null,
          ...STEP_RESET
        })
        return
      }
      set({ stepPromptOpen: false })
      await resetRefreshPromptFlag()
      return
    }

    // A refresh prompt that was ignored while this step was open is no longer
    // displayed; let main prompt again on a later refusal.
    await resetRefreshPromptFlag()

    // Background refresh refusal: keep the established session signed in and
    // let a future refusal prompt again.
    if (step.source === 'refresh') {
      set({ ...STEP_RESET, error: null })
      return
    }

    // Switch-org / established-session refusal: keep the existing session.
    if (state.isAuthenticated) {
      set({ ...STEP_RESET, error: null })
      return
    }

    // Fresh sign-in abandoned midway: clear the partial session in main so
    // getSession() can never report this abandoned sign-in as authenticated.
    try {
      await enterpriseApi.logout()
    } catch {
      // Ignore — clear local state regardless
    }
    set({
      isLoading: false,
      isAuthenticated: false,
      isSyncing: false,
      userEmail: null,
      userId: null,
      currentTenant: null,
      availableTenants: null,
      error: null,
      lastSyncStats: null,
      lastSyncMs: null,
      ...STEP_RESET
    })
  },

  closeStepPrompt: async () => {
    const state = get()
    if (state.authStep?.source === 'refresh') {
      await get().cancelAuthStep()
      return
    }
    set({ stepPromptOpen: false })
  },

  handleStepRequired: async (event) => {
    if (event.status !== 'step_required') return
    const state = get()
    // Prompt once while a step dialog/login step is already open.
    if (state.authStep || state.stepPromptOpen) return
    let tenantId = state.currentTenant?.id ?? null
    if (!tenantId) {
      tenantId = await resolveStoredTenantId()
      const latest = get()
      // The user may have signed out or opened another step while we looked
      // the tenant up; do not resurrect a stale prompt.
      if (latest.authStep || latest.stepPromptOpen || !latest.isAuthenticated) return
    }
    set({
      authStep: authStepFromRefusal(event, 'refresh', tenantId, 'refresh'),
      authStepNotice: null,
      stepPromptOpen: true,
      recoveryCodes: null,
      recoveryCodesSaved: false,
      mfaSetupCompleted: false,
      passwordChangeCompleted: false,
      mfaChallengeCompleted: false,
      authStepSubmitting: false,
      error: null
    })
  }
  }
})
