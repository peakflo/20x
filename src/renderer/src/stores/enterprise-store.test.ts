import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { useEnterpriseStore, type EnterpriseSyncStats } from './enterprise-store'
import { enterpriseApi } from '@/lib/ipc-client'

// Mock the ipc-client so the store can be imported without Electron
vi.mock('@/lib/ipc-client', () => ({
  enterpriseApi: {
    apiRequest: vi.fn().mockResolvedValue({}),
    getSession: vi.fn().mockResolvedValue({ isAuthenticated: false }),
    getAuthTokens: vi.fn().mockResolvedValue({ accessToken: 'a', refreshToken: 'r', tenantId: null }),
    login: vi.fn(),
    selectTenant: vi.fn(),
    logout: vi.fn(),
    refreshToken: vi.fn(),
    signupInBrowser: vi.fn(),
    verifySignIn: vi.fn(),
    listCompanies: vi.fn(),
    verifyMfaCode: vi.fn(),
    verifyRecoveryCode: vi.fn(),
    enrollMfa: vi.fn(),
    verifyMfaEnrollment: vi.fn(),
    changePassword: vi.fn(),
    dismissStepPrompt: vi.fn().mockResolvedValue(undefined),
    onStepRequired: vi.fn(() => vi.fn()),
  },
  onTaskDeleted: vi.fn(() => vi.fn()),
}))

function resetEnterpriseStore() {
  useEnterpriseStore.setState({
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
    lastSyncStats: null,
    lastSyncMs: null
  })
}

afterEach(() => {
  resetEnterpriseStore()
  vi.resetAllMocks()
})

describe('useEnterpriseStore — sync stats', () => {
  beforeEach(() => {
    // Reset store to initial state
    useEnterpriseStore.setState({
      isAuthenticated: false,
      isLoading: false,
      isSyncing: false,
      error: null,
      userEmail: null,
      userId: null,
      currentTenant: null,
      availableTenants: null,
      lastSyncStats: null,
      lastSyncMs: null
    })
  })

  it('stores sync stats via setSyncResult', () => {
    const stats: EnterpriseSyncStats = {
      agents: { created: 1, updated: 2 },
      skills: { created: 3, updated: 4, pushed: 5 },
      mcpServers: { created: 0, updated: 1 },
      taskSources: { created: 0, updated: 0 },
      errors: []
    }

    useEnterpriseStore.getState().setSyncResult(stats, 1234)

    const state = useEnterpriseStore.getState()
    expect(state.lastSyncStats).toEqual(stats)
    expect(state.lastSyncMs).toBe(1234)
  })

  it('clears sync stats on setSyncResult(null, null)', () => {
    // Set some stats first
    useEnterpriseStore.getState().setSyncResult(
      {
        agents: { created: 1, updated: 0 },
        skills: { created: 2, updated: 0, pushed: 1 },
        mcpServers: { created: 0, updated: 0 },
        taskSources: { created: 0, updated: 0 },
        errors: []
      },
      500
    )

    // Clear them
    useEnterpriseStore.getState().setSyncResult(null, null)

    const state = useEnterpriseStore.getState()
    expect(state.lastSyncStats).toBeNull()
    expect(state.lastSyncMs).toBeNull()
  })

  it('clears sync stats on logout', async () => {
    // Set some stats
    useEnterpriseStore.getState().setSyncResult(
      {
        agents: { created: 1, updated: 0 },
        skills: { created: 2, updated: 0, pushed: 1 },
        mcpServers: { created: 0, updated: 0 },
        taskSources: { created: 0, updated: 0 },
        errors: []
      },
      800
    )

    await useEnterpriseStore.getState().logout()

    const state = useEnterpriseStore.getState()
    expect(state.lastSyncStats).toBeNull()
    expect(state.lastSyncMs).toBeNull()
    expect(state.isAuthenticated).toBe(false)
  })

  it('initializes with null sync stats', () => {
    const state = useEnterpriseStore.getState()
    expect(state.lastSyncStats).toBeNull()
    expect(state.lastSyncMs).toBeNull()
  })

  it('preserves sync stats across other state changes', () => {
    const stats: EnterpriseSyncStats = {
      agents: { created: 0, updated: 0 },
      skills: { created: 5, updated: 2, pushed: 3 },
      mcpServers: { created: 1, updated: 0 },
      taskSources: { created: 1, updated: 0 },
      errors: ['Some error']
    }

    useEnterpriseStore.getState().setSyncResult(stats, 999)
    useEnterpriseStore.getState().setSyncing(true)
    useEnterpriseStore.getState().setSyncing(false)

    const state = useEnterpriseStore.getState()
    expect(state.lastSyncStats).toEqual(stats)
    expect(state.lastSyncMs).toBe(999)
  })
})

// ── Regression: org selection (Problem 3) ───────────────────────────
// Parent task u92mprhpqojofy42nmicvfa7: "sign in button shows org selection,
// but nothing changes after I select it." On success the tenant must persist
// and the picker state clear; on failure the error must surface and the picker
// list must remain so the modal doesn't silently close.
describe('useEnterpriseStore — selectTenant (org selection)', () => {
  const selectTenantMock = enterpriseApi.selectTenant as unknown as ReturnType<typeof vi.fn>

  beforeEach(() => {
    vi.clearAllMocks()
    useEnterpriseStore.setState({
      isAuthenticated: false,
      isLoading: false,
      isSyncing: false,
      error: null,
      userEmail: 'user@peakflo.co',
      userId: 'user-1',
      currentTenant: null,
      availableTenants: [
        { id: 'tenant-1', name: 'Peakflo', isPrimary: true },
        { id: 'tenant-2', name: 'Acme', isPrimary: false }
      ],
      lastSyncStats: null,
      lastSyncMs: null
    })
  })

  it('persists the tenant and clears the picker on success', async () => {
    selectTenantMock.mockResolvedValue({ status: 'ok', token: 'jwt', tenant: { id: 'tenant-2', name: 'Acme' } })

    await useEnterpriseStore.getState().selectTenant('tenant-2')

    const state = useEnterpriseStore.getState()
    expect(state.isAuthenticated).toBe(true)
    expect(state.currentTenant).toEqual({ id: 'tenant-2', name: 'Acme' })
    expect(state.availableTenants).toBeNull()
    expect(state.error).toBeNull()
    expect(state.isSyncing).toBe(true)
  })

  it('surfaces the error and keeps the picker on failure', async () => {
    selectTenantMock.mockRejectedValue(new Error('Not authenticated — please sign in first'))

    await useEnterpriseStore.getState().selectTenant('tenant-1')

    const state = useEnterpriseStore.getState()
    expect(state.isAuthenticated).toBe(false)
    expect(state.currentTenant).toBeNull()
    // Picker list preserved so the modal stays open showing the error
    expect(state.availableTenants).toHaveLength(2)
    expect(state.error).toBe('Not authenticated — please sign in first')
  })
})


// ── In-window security steps ────────────────────────────────────────
describe('useEnterpriseStore — in-window security steps', () => {
  const api = enterpriseApi as unknown as Record<string, ReturnType<typeof vi.fn>>

  const reset = () => {
    useEnterpriseStore.setState({
      isAuthenticated: false,
      isLoading: false,
      isSyncing: false,
      error: null,
      userEmail: null,
      userId: null,
      currentTenant: null,
      availableTenants: null,
      authStep: null,
      authUnavailable: null,
      stepPromptOpen: false,
      recoveryCodes: null,
      lastSyncStats: null,
      lastSyncMs: null
    })
  }

  beforeEach(() => {
    vi.clearAllMocks()
    reset()
    api.dismissStepPrompt.mockResolvedValue(undefined)
    api.logout.mockResolvedValue(undefined)
    api.onStepRequired.mockReturnValue(vi.fn())
  })

  function mockSingleCompanyLogin() {
    api.login.mockResolvedValue({
      userId: 'user-1',
      email: 'user@peakflo.co',
      companies: [{ id: 'tenant-1', name: 'Peakflo', isPrimary: true }]
    })
  }

  it('asks for a 2FA code on fresh login and stays signed out until verified', async () => {
    mockSingleCompanyLogin()
    api.selectTenant.mockResolvedValueOnce({
      status: 'step_required',
      step: 'mfa_code',
      message: 'Enter the code from your authenticator app.',
      factors: [{ id: 'factor-1', friendlyName: 'iPhone' }]
    })

    await useEnterpriseStore.getState().login('user@peakflo.co', 'password')

    const state = useEnterpriseStore.getState()
    expect(state.isAuthenticated).toBe(false)
    expect(state.error).toBeNull()
    expect(state.authStep).toMatchObject({
      step: 'mfa_code',
      tenantId: 'tenant-1',
      source: 'login',
      factors: [{ id: 'factor-1', friendlyName: 'iPhone' }]
    })
  })

  it('shows attempts remaining on a wrong code and completes after the right code', async () => {
    mockSingleCompanyLogin()
    api.selectTenant
      .mockResolvedValueOnce({
        status: 'step_required',
        step: 'mfa_code',
        message: 'Enter the code.',
        factors: [{ id: 'factor-1', friendlyName: null }]
      })
      .mockResolvedValueOnce({
        status: 'ok',
        token: 'jwt',
        tenant: { id: 'tenant-1', name: 'Peakflo' }
      })
    api.verifyMfaCode
      .mockResolvedValueOnce({
        status: 'error',
        code: 'INVALID_CODE',
        message: 'Invalid code.',
        attemptsRemaining: 2
      })
      .mockResolvedValueOnce({ status: 'ok' })

    await useEnterpriseStore.getState().login('user@peakflo.co', 'password')

    const wrong = await useEnterpriseStore.getState().verifyMfaCode('000000', 'factor-1')
    expect(wrong).toMatchObject({ status: 'error', code: 'INVALID_CODE', attemptsRemaining: 2 })
    expect(api.selectTenant).toHaveBeenCalledTimes(1)
    expect(useEnterpriseStore.getState().authStep?.step).toBe('mfa_code')
    expect(useEnterpriseStore.getState().isAuthenticated).toBe(false)

    const right = await useEnterpriseStore.getState().verifyMfaCode('123456', 'factor-1')
    expect(right).toEqual({ status: 'ok' })
    expect(api.verifyMfaCode).toHaveBeenLastCalledWith('123456', 'factor-1')
    expect(api.selectTenant).toHaveBeenCalledTimes(2)
    const state = useEnterpriseStore.getState()
    expect(state.isAuthenticated).toBe(true)
    expect(state.currentTenant).toEqual({ id: 'tenant-1', name: 'Peakflo' })
    expect(state.authStep).toBeNull()
  })

  it('keeps the step open with lockedUntil on MFA_LOCKED', async () => {
    mockSingleCompanyLogin()
    api.selectTenant.mockResolvedValueOnce({
      status: 'step_required',
      step: 'mfa_code',
      message: 'Enter the code.',
      factors: [{ id: 'factor-1', friendlyName: null }]
    })
    api.verifyMfaCode.mockResolvedValueOnce({
      status: 'error',
      code: 'MFA_LOCKED',
      message: 'Too many attempts.',
      lockedUntil: '2026-12-27T12:15:00.000Z'
    })
    await useEnterpriseStore.getState().login('user@peakflo.co', 'password')

    const result = await useEnterpriseStore.getState().verifyMfaCode('000000')
    expect(result).toMatchObject({ code: 'MFA_LOCKED', lockedUntil: '2026-12-27T12:15:00.000Z' })
    expect(useEnterpriseStore.getState().authStep?.step).toBe('mfa_code')
    expect(useEnterpriseStore.getState().isAuthenticated).toBe(false)
    expect(api.selectTenant).toHaveBeenCalledTimes(1)
  })

  it('recovery code moves into mandatory setup, returns codes once, then completes', async () => {
    mockSingleCompanyLogin()
    api.selectTenant
      .mockResolvedValueOnce({
        status: 'step_required',
        step: 'mfa_code',
        message: 'Enter the code.',
        factors: [{ id: 'factor-1', friendlyName: null }]
      })
      .mockResolvedValueOnce({
        status: 'ok',
        token: 'jwt',
        tenant: { id: 'tenant-1', name: 'Peakflo' }
      })
    api.verifyRecoveryCode.mockResolvedValueOnce({
      status: 'ok',
      recoveryCodesRemaining: 3,
      factorsDeleted: 1,
      grantsRevoked: true,
      emailSent: true
    })
    api.enrollMfa.mockResolvedValueOnce({
      status: 'ok',
      factorId: 'factor-2',
      qrCode: 'data:image/svg+xml;base64,AAAA',
      secret: 'JBSWY3DPEHPK3PXP',
      uri: 'otpauth://totp/20x:user?secret=JBSWY3DPEHPK3PXP'
    })
    api.verifyMfaEnrollment.mockResolvedValueOnce({
      status: 'ok',
      recoveryCodes: ['abcd-1234', 'efgh-5678']
    })

    await useEnterpriseStore.getState().login('user@peakflo.co', 'password')
    await useEnterpriseStore.getState().verifyRecoveryCode('abcd-1234')

    let state = useEnterpriseStore.getState()
    expect(state.authStep).toMatchObject({
      step: 'mfa_setup',
      reason: 'recovery_code',
      recoveryEmailSent: true,
      recoveryGrantsRevoked: true,
      tenantId: 'tenant-1'
    })
    expect(state.isAuthenticated).toBe(false)

    const enrollment = await useEnterpriseStore.getState().startMfaEnrollment('Authenticator app')
    expect(enrollment.status).toBe('ok')
    const verified = await useEnterpriseStore.getState().verifyMfaEnrollment('factor-2', '123456')
    expect(verified).toEqual({ status: 'ok', recoveryCodes: ['abcd-1234', 'efgh-5678'] })
    expect(useEnterpriseStore.getState().recoveryCodes).toEqual(['abcd-1234', 'efgh-5678'])
    expect(useEnterpriseStore.getState().isAuthenticated).toBe(false)

    await useEnterpriseStore.getState().completeMfaSetup()
    state = useEnterpriseStore.getState()
    expect(state.isAuthenticated).toBe(true)
    expect(state.authStep).toBeNull()
    expect(state.recoveryCodes).toBeNull()
  })

  it('loops from an authenticator code into expired-password change', async () => {
    mockSingleCompanyLogin()
    api.selectTenant
      .mockResolvedValueOnce({
        status: 'step_required',
        step: 'mfa_code',
        message: 'Enter the code.',
        factors: [{ id: 'factor-1', friendlyName: null }]
      })
      .mockResolvedValueOnce({
        status: 'step_required',
        step: 'password_change',
        message: 'Your password has expired.',
        passwordExpiredAt: '2026-12-01T12:00:00.000Z'
      })
      .mockResolvedValueOnce({
        status: 'ok',
        token: 'jwt',
        tenant: { id: 'tenant-1', name: 'Peakflo' }
      })
    api.verifyMfaCode.mockResolvedValueOnce({ status: 'ok' })
    api.changePassword.mockResolvedValueOnce({
      status: 'ok',
      passwordStatus: 'changed',
      revoked: true
    })

    await useEnterpriseStore.getState().login('user@peakflo.co', 'password')
    await useEnterpriseStore.getState().verifyMfaCode('123456')
    expect(useEnterpriseStore.getState().authStep).toMatchObject({
      step: 'password_change',
      passwordExpiredAt: '2026-12-01T12:00:00.000Z'
    })
    expect(useEnterpriseStore.getState().isAuthenticated).toBe(false)

    const changed = await useEnterpriseStore.getState().changePassword('old-password', 'new-password-123')
    expect(changed).toMatchObject({ status: 'ok', passwordStatus: 'changed' })
    expect(api.changePassword).toHaveBeenCalledWith('old-password', 'new-password-123')
    expect(useEnterpriseStore.getState().isAuthenticated).toBe(true)
    expect(useEnterpriseStore.getState().authStep).toBeNull()
  })

  it('does not continue automatically on an unconfirmed password change', async () => {
    useEnterpriseStore.setState({
      isAuthenticated: false,
      userEmail: 'user@peakflo.co',
      authStep: {
        step: 'password_change',
        message: 'Your password has expired.',
        factors: [],
        tenantId: 'tenant-1',
        origin: 'select_tenant',
        source: 'login'
      }
    })
    api.changePassword.mockResolvedValueOnce({
      status: 'ok',
      passwordStatus: 'unconfirmed',
      message: 'We could not confirm the change.'
    })
    api.selectTenant.mockResolvedValueOnce({
      status: 'ok',
      token: 'jwt',
      tenant: { id: 'tenant-1', name: 'Peakflo' }
    })

    const result = await useEnterpriseStore
      .getState()
      .changePassword('old-password', 'new-password-123')
    expect(result).toMatchObject({ status: 'ok', passwordStatus: 'unconfirmed' })
    expect(api.selectTenant).not.toHaveBeenCalled()
    expect(useEnterpriseStore.getState().authStep?.step).toBe('password_change')
    expect(useEnterpriseStore.getState().isAuthenticated).toBe(false)

    await useEnterpriseStore.getState().completePasswordChange()
    expect(useEnterpriseStore.getState().isAuthenticated).toBe(true)
    expect(useEnterpriseStore.getState().authStep).toBeNull()
  })

  it('surfaces SIGN_IN_POLICY_UNAVAILABLE without entering a step', async () => {
    mockSingleCompanyLogin()
    api.selectTenant.mockResolvedValueOnce({
      status: 'unavailable',
      message: 'Sign-in checks are temporarily unavailable. Try again.'
    })

    await useEnterpriseStore.getState().login('user@peakflo.co', 'password')

    const state = useEnterpriseStore.getState()
    expect(state.error).toBe('Sign-in checks are temporarily unavailable. Try again.')
    expect(state.authStep).toBeNull()
    expect(state.isAuthenticated).toBe(false)
  })

  it('keeps the step for retry when the post-step tenant check is unavailable', async () => {
    useEnterpriseStore.setState({
      isAuthenticated: false,
      userEmail: 'user@peakflo.co',
      authStep: {
        step: 'mfa_code',
        message: 'Enter the code.',
        factors: [{ id: 'factor-1', friendlyName: null }],
        tenantId: 'tenant-1',
        origin: 'select_tenant',
        source: 'login'
      }
    })
    api.verifyMfaCode.mockResolvedValueOnce({ status: 'ok' })
    api.selectTenant
      .mockResolvedValueOnce({
        status: 'unavailable',
        message: 'Sign-in checks are temporarily unavailable. Try again.'
      })
      .mockResolvedValueOnce({
        status: 'ok',
        token: 'jwt',
        tenant: { id: 'tenant-1', name: 'Peakflo' }
      })

    const result = await useEnterpriseStore.getState().verifyMfaCode('123456')
    expect(result).toEqual({ status: 'ok' })
    expect(useEnterpriseStore.getState().authStep?.step).toBe('mfa_code')
    expect(useEnterpriseStore.getState().error).toBe(
      'Sign-in checks are temporarily unavailable. Try again.'
    )
    expect(useEnterpriseStore.getState().isAuthenticated).toBe(false)

    await useEnterpriseStore.getState().continueAfterStep()
    expect(useEnterpriseStore.getState().isAuthenticated).toBe(true)
    expect(useEnterpriseStore.getState().authStep).toBeNull()
    expect(useEnterpriseStore.getState().error).toBeNull()
  })

  it('cancelling midway through a fresh sign-in signs out and clears the step', async () => {
    mockSingleCompanyLogin()
    api.selectTenant.mockResolvedValueOnce({
      status: 'step_required',
      step: 'mfa_code',
      message: 'Enter the code.',
      factors: [{ id: 'factor-1', friendlyName: null }]
    })
    await useEnterpriseStore.getState().login('user@peakflo.co', 'password')

    await useEnterpriseStore.getState().cancelAuthStep()

    expect(api.logout).toHaveBeenCalledTimes(1)
    const state = useEnterpriseStore.getState()
    expect(state.isAuthenticated).toBe(false)
    expect(state.authStep).toBeNull()
    expect(state.userEmail).toBeNull()
    expect(state.availableTenants).toBeNull()
  })

  it('cancelling a switch-org step keeps the established session', async () => {
    useEnterpriseStore.setState({
      isAuthenticated: true,
      userEmail: 'user@peakflo.co',
      currentTenant: { id: 'tenant-1', name: 'Peakflo' },
      availableTenants: [{ id: 'tenant-2', name: 'Acme', isPrimary: false }]
    })
    api.selectTenant.mockResolvedValueOnce({
      status: 'step_required',
      step: 'mfa_code',
      message: 'Enter the code.',
      factors: [{ id: 'factor-1', friendlyName: null }]
    })
    await useEnterpriseStore.getState().selectTenant('tenant-2')
    expect(useEnterpriseStore.getState().authStep?.step).toBe('mfa_code')

    await useEnterpriseStore.getState().cancelAuthStep()
    expect(api.logout).not.toHaveBeenCalled()
    expect(useEnterpriseStore.getState().isAuthenticated).toBe(true)
    expect(useEnterpriseStore.getState().currentTenant).toEqual({ id: 'tenant-1', name: 'Peakflo' })
    expect(useEnterpriseStore.getState().authStep).toBeNull()
  })

  it('browser sign-in gets the same in-window steps', async () => {
    api.signupInBrowser.mockResolvedValue({
      userId: 'user-1',
      email: 'user@peakflo.co',
      companies: [{ id: 'tenant-1', name: 'Peakflo', isPrimary: true }]
    })
    api.selectTenant.mockResolvedValueOnce({
      status: 'step_required',
      step: 'mfa_code',
      message: 'Enter the code.',
      factors: [{ id: 'factor-1', friendlyName: null }]
    })

    await useEnterpriseStore.getState().signupInBrowser('login')

    const state = useEnterpriseStore.getState()
    expect(state.authStep?.step).toBe('mfa_code')
    expect(state.isAuthenticated).toBe(false)
  })

  it('prompts once for a background refresh refusal and keeps the session on cancel', async () => {
    useEnterpriseStore.setState({
      isAuthenticated: true,
      currentTenant: { id: 'tenant-1', name: 'Peakflo' }
    })
    const event = {
      status: 'step_required' as const,
      step: 'mfa_code' as const,
      message: 'Enter the code.',
      factors: [{ id: 'factor-1', friendlyName: null }]
    }

    useEnterpriseStore.getState().handleStepRequired(event)
    let state = useEnterpriseStore.getState()
    expect(state.stepPromptOpen).toBe(true)
    expect(state.authStep).toMatchObject({ step: 'mfa_code', source: 'refresh', tenantId: 'tenant-1' })

    // A duplicate refusal while the prompt is open does not replace/reset it.
    const firstStep = state.authStep
    useEnterpriseStore.getState().handleStepRequired(event)
    state = useEnterpriseStore.getState()
    expect(state.authStep).toBe(firstStep)

    await useEnterpriseStore.getState().closeStepPrompt()
    expect(api.dismissStepPrompt).toHaveBeenCalledTimes(1)
    state = useEnterpriseStore.getState()
    expect(state.isAuthenticated).toBe(true)
    expect(state.stepPromptOpen).toBe(false)
    expect(state.authStep).toBeNull()
    expect(api.logout).not.toHaveBeenCalled()

    // After dismissal a later refusal can prompt again.
    useEnterpriseStore.getState().handleStepRequired(event)
    expect(useEnterpriseStore.getState().stepPromptOpen).toBe(true)
  })

  it('resets main prompt flag when a refresh refusal is ignored during another step and that step is cancelled', async () => {
    useEnterpriseStore.setState({
      isAuthenticated: true,
      currentTenant: { id: 'tenant-1', name: 'Peakflo' },
      authStep: {
        step: 'password_change',
        message: 'Your password has expired.',
        factors: [],
        tenantId: 'tenant-1',
        origin: 'select_tenant',
        source: 'login'
      }
    })
    const event = {
      status: 'step_required' as const,
      step: 'mfa_code' as const,
      message: 'Enter the code.',
      factors: [{ id: 'factor-1', friendlyName: null }]
    }

    useEnterpriseStore.getState().handleStepRequired(event)
    // Ignored because another step is open; no refresh prompt is shown.
    expect(useEnterpriseStore.getState().authStep?.step).toBe('password_change')
    expect(useEnterpriseStore.getState().authStep?.source).toBe('login')
    expect(useEnterpriseStore.getState().stepPromptOpen).toBe(false)
    expect(api.dismissStepPrompt).not.toHaveBeenCalled()

    await useEnterpriseStore.getState().cancelAuthStep()
    expect(api.dismissStepPrompt).toHaveBeenCalledTimes(1)
    expect(useEnterpriseStore.getState().authStep).toBeNull()
    expect(useEnterpriseStore.getState().isAuthenticated).toBe(true)

    // Now a later refusal can prompt again.
    useEnterpriseStore.getState().handleStepRequired(event)
    expect(useEnterpriseStore.getState().stepPromptOpen).toBe(true)
    expect(useEnterpriseStore.getState().authStep?.source).toBe('refresh')
  })

  it('completing a refresh-refusal step refreshes the session and closes the prompt', async () => {
    useEnterpriseStore.setState({
      isAuthenticated: true,
      currentTenant: { id: 'tenant-1', name: 'Peakflo' }
    })
    useEnterpriseStore.getState().handleStepRequired({
      status: 'step_required',
      step: 'password_change',
      message: 'Your password has expired.'
    })
    api.changePassword.mockResolvedValueOnce({
      status: 'ok',
      passwordStatus: 'changed',
      revoked: true
    })
    api.selectTenant.mockResolvedValueOnce({
      status: 'ok',
      token: 'jwt',
      tenant: { id: 'tenant-1', name: 'Peakflo' }
    })

    await useEnterpriseStore.getState().changePassword('old-password', 'new-password-123')
    const state = useEnterpriseStore.getState()
    expect(api.selectTenant).toHaveBeenCalledWith('tenant-1')
    expect(state.isAuthenticated).toBe(true)
    expect(state.stepPromptOpen).toBe(false)
    expect(state.authStep).toBeNull()
  })

  it('leaves a non-2FA sign-in unaffected', async () => {
    mockSingleCompanyLogin()
    api.selectTenant.mockResolvedValueOnce({
      status: 'ok',
      token: 'jwt',
      tenant: { id: 'tenant-1', name: 'Peakflo' }
    })

    await useEnterpriseStore.getState().login('user@peakflo.co', 'password')

    const state = useEnterpriseStore.getState()
    expect(state.isAuthenticated).toBe(true)
    expect(state.currentTenant).toEqual({ id: 'tenant-1', name: 'Peakflo' })
    expect(state.authStep).toBeNull()
    expect(api.verifyMfaCode).not.toHaveBeenCalled()
    expect(api.verifyRecoveryCode).not.toHaveBeenCalled()
    expect(api.changePassword).not.toHaveBeenCalled()
  })

  it('returns to the sign-in form when the session is lost while continuing a step', async () => {
    useEnterpriseStore.setState({
      isAuthenticated: false,
      userEmail: 'user@peakflo.co',
      userId: 'user-1',
      availableTenants: [{ id: 'tenant-1', name: 'Peakflo', isPrimary: true }],
      authStep: {
        step: 'mfa_code',
        message: 'Enter the code.',
        factors: [{ id: 'factor-1', friendlyName: null }],
        tenantId: 'tenant-1',
        origin: 'select_tenant',
        source: 'login'
      }
    })
    api.selectTenant.mockRejectedValueOnce(new Error('Not authenticated — please sign in first'))

    await useEnterpriseStore.getState().continueAfterStep()

    const state = useEnterpriseStore.getState()
    expect(state.authStep).toBeNull()
    expect(state.availableTenants).toBeNull()
    expect(state.isAuthenticated).toBe(false)
    expect(state.error).toBe('Your sign-in expired. Sign in again.')
  })

  it('returns to the sign-in form when a step call reports the session was lost', async () => {
    useEnterpriseStore.setState({
      isAuthenticated: false,
      userEmail: 'user@peakflo.co',
      userId: 'user-1',
      availableTenants: [{ id: 'tenant-1', name: 'Peakflo', isPrimary: true }],
      authStep: {
        step: 'mfa_code',
        message: 'Enter the code.',
        factors: [{ id: 'factor-1', friendlyName: null }],
        tenantId: 'tenant-1',
        origin: 'select_tenant',
        source: 'login'
      }
    })
    api.verifyMfaCode.mockResolvedValueOnce({
      status: 'error',
      code: null,
      message: 'No refresh token available — please sign in again'
    })

    const result = await useEnterpriseStore.getState().verifyMfaCode('123456')

    expect(result.status).toBe('error')
    const state = useEnterpriseStore.getState()
    expect(state.authStep).toBeNull()
    expect(state.availableTenants).toBeNull()
    expect(state.isAuthenticated).toBe(false)
    expect(state.error).toBe('Your sign-in expired. Sign in again.')
  })

  it('new /verify MFA_REQUIRED shows the code step before companies; after code it verifies again, then shows companies with no second code', async () => {
    api.login.mockResolvedValue({
      status: 'step_required',
      step: 'mfa_code',
      message: 'Enter the code from your authenticator app.',
      factors: [{ id: 'factor-1', friendlyName: 'Phone' }]
    })
    api.verifyMfaCode.mockResolvedValueOnce({ status: 'ok' })
    api.verifySignIn.mockResolvedValueOnce({
      userId: 'user-1',
      email: 'user@peakflo.co',
      companies: [
        { id: 'tenant-alpha', name: 'Alpha Studio', isPrimary: true },
        { id: 'tenant-beta', name: 'Beta Labs', isPrimary: false }
      ]
    })
    api.selectTenant.mockResolvedValueOnce({
      status: 'ok',
      token: 'jwt',
      tenant: { id: 'tenant-alpha', name: 'Alpha Studio' }
    })

    await useEnterpriseStore.getState().login('user@peakflo.co', 'password')

    let state = useEnterpriseStore.getState()
    expect(state.userEmail).toBe('user@peakflo.co')
    expect(state.availableTenants).toBeNull()
    expect(state.authStep).toMatchObject({
      step: 'mfa_code',
      tenantId: null,
      source: 'login',
      message: 'Enter the code from your authenticator app.',
      factors: [{ id: 'factor-1', friendlyName: 'Phone' }]
    })
    expect(state.isAuthenticated).toBe(false)
    expect(api.selectTenant).not.toHaveBeenCalled()
    expect(api.verifySignIn).not.toHaveBeenCalled()

    expect(await useEnterpriseStore.getState().verifyMfaCode('123456', 'factor-1')).toEqual({
      status: 'ok'
    })
    expect(api.verifyMfaCode).toHaveBeenCalledTimes(1)
    expect(api.verifySignIn).toHaveBeenCalledTimes(1)
    expect(api.selectTenant).not.toHaveBeenCalled()

    state = useEnterpriseStore.getState()
    expect(state.authStep).toBeNull()
    expect(state.isAuthenticated).toBe(false)
    expect(state.availableTenants).toHaveLength(2)

    await useEnterpriseStore.getState().selectTenant('tenant-alpha')
    state = useEnterpriseStore.getState()
    expect(state.isAuthenticated).toBe(true)
    expect(api.selectTenant).toHaveBeenCalledTimes(1)
    expect(api.verifyMfaCode).toHaveBeenCalledTimes(1)
  })

  it('new /verify MFA_REQUIRED continues directly for a single company after the code', async () => {
    api.login.mockResolvedValue({
      status: 'step_required',
      step: 'mfa_code',
      message: 'Enter the code from your authenticator app.',
      factors: [{ id: 'factor-1', friendlyName: 'Phone' }]
    })
    api.verifyMfaCode.mockResolvedValueOnce({ status: 'ok' })
    api.verifySignIn.mockResolvedValueOnce({
      userId: 'user-1',
      email: 'user@peakflo.co',
      companies: [{ id: 'tenant-1', name: 'Peakflo', isPrimary: true }]
    })
    api.selectTenant.mockResolvedValueOnce({
      status: 'ok',
      token: 'jwt',
      tenant: { id: 'tenant-1', name: 'Peakflo' }
    })

    await useEnterpriseStore.getState().login('user@peakflo.co', 'password')
    await useEnterpriseStore.getState().verifyMfaCode('123456', 'factor-1')

    const state = useEnterpriseStore.getState()
    expect(state.isAuthenticated).toBe(true)
    expect(state.currentTenant).toEqual({ id: 'tenant-1', name: 'Peakflo' })
    expect(state.authStep).toBeNull()
    expect(api.verifySignIn).toHaveBeenCalledTimes(1)
    expect(api.selectTenant).toHaveBeenCalledTimes(1)
    expect(api.selectTenant).toHaveBeenCalledWith('tenant-1')
  })

  it('new /verify MFA_SETUP_REQUIRED recovery_code shows setup without a tenant, then loads companies', async () => {
    api.login.mockResolvedValue({
      status: 'step_required',
      step: 'mfa_setup',
      message: 'Set up two-factor authentication with an authenticator app to continue.',
      reason: 'recovery_code'
    })
    api.enrollMfa.mockResolvedValueOnce({
      status: 'ok',
      factorId: 'factor-new',
      qrCode: 'data:image/svg+xml;base64,AAAA',
      secret: 'JBSWY3DPEHPK3PXP',
      uri: 'otpauth://totp/20x:user?secret=JBSWY3DPEHPK3PXP'
    })
    api.verifyMfaEnrollment.mockResolvedValueOnce({
      status: 'ok',
      recoveryCodes: ['abcd-1234', 'efgh-5678']
    })
    api.verifySignIn.mockResolvedValueOnce({
      userId: 'user-1',
      email: 'user@peakflo.co',
      companies: [{ id: 'tenant-1', name: 'Peakflo', isPrimary: true }]
    })
    api.selectTenant.mockResolvedValueOnce({
      status: 'ok',
      token: 'jwt',
      tenant: { id: 'tenant-1', name: 'Peakflo' }
    })

    await useEnterpriseStore.getState().login('user@peakflo.co', 'password')

    let state = useEnterpriseStore.getState()
    expect(state.availableTenants).toBeNull()
    expect(state.authStep).toMatchObject({
      step: 'mfa_setup',
      reason: 'recovery_code',
      tenantId: null,
      source: 'login'
    })
    expect(state.isAuthenticated).toBe(false)
    expect(api.verifySignIn).not.toHaveBeenCalled()

    await useEnterpriseStore.getState().startMfaEnrollment('Authenticator app')
    await useEnterpriseStore.getState().verifyMfaEnrollment('factor-new', '123456')
    await useEnterpriseStore.getState().completeMfaSetup()

    state = useEnterpriseStore.getState()
    expect(state.isAuthenticated).toBe(true)
    expect(state.authStep).toBeNull()
    expect(state.availableTenants).toBeNull()
    expect(api.verifySignIn).toHaveBeenCalledTimes(1)
    expect(api.selectTenant).toHaveBeenCalledTimes(1)
  })

  it('new /verify 503 keeps the session state for retry without asking for a password again', async () => {
    api.login.mockResolvedValue({
      status: 'unavailable',
      message: 'Sign-in checks are temporarily unavailable. Try again.',
      retryAfterSeconds: 5
    })
    api.verifySignIn.mockResolvedValueOnce({
      userId: 'user-1',
      email: 'user@peakflo.co',
      companies: [
        { id: 'tenant-alpha', name: 'Alpha Studio', isPrimary: true },
        { id: 'tenant-beta', name: 'Beta Labs', isPrimary: false }
      ]
    })

    await useEnterpriseStore.getState().login('user@peakflo.co', 'password')

    let state = useEnterpriseStore.getState()
    expect(state.authUnavailable).toEqual({
      status: 'unavailable',
      message: 'Sign-in checks are temporarily unavailable. Try again.',
      retryAfterSeconds: 5
    })
    expect(state.error).toBe('Sign-in checks are temporarily unavailable. Try again.')
    expect(state.authStep).toBeNull()
    expect(state.availableTenants).toBeNull()
    expect(state.isAuthenticated).toBe(false)
    expect(state.userEmail).toBe('user@peakflo.co')

    await useEnterpriseStore.getState().retrySignInVerification()

    state = useEnterpriseStore.getState()
    expect(api.login).toHaveBeenCalledTimes(1)
    expect(api.verifySignIn).toHaveBeenCalledTimes(1)
    expect(state.authUnavailable).toBeNull()
    expect(state.error).toBeNull()
    expect(state.authStep).toBeNull()
    expect(state.availableTenants).toHaveLength(2)
    expect(state.isAuthenticated).toBe(false)
  })

  it('new /verify 503 after the code keeps the step and retries with the same session', async () => {
    api.login.mockResolvedValue({
      status: 'step_required',
      step: 'mfa_code',
      message: 'Enter the code from your authenticator app.',
      factors: [{ id: 'factor-1', friendlyName: 'Phone' }]
    })
    api.verifyMfaCode.mockResolvedValueOnce({ status: 'ok' })
    api.verifySignIn
      .mockResolvedValueOnce({
        status: 'unavailable',
        message: 'Sign-in checks are temporarily unavailable. Try again.',
        retryAfterSeconds: 5
      })
      .mockResolvedValueOnce({
        userId: 'user-1',
        email: 'user@peakflo.co',
        companies: [{ id: 'tenant-1', name: 'Peakflo', isPrimary: true }]
      })
    api.selectTenant.mockResolvedValueOnce({
      status: 'ok',
      token: 'jwt',
      tenant: { id: 'tenant-1', name: 'Peakflo' }
    })

    await useEnterpriseStore.getState().login('user@peakflo.co', 'password')
    await useEnterpriseStore.getState().verifyMfaCode('123456', 'factor-1')

    let state = useEnterpriseStore.getState()
    expect(state.authStep).toMatchObject({ step: 'mfa_code', tenantId: null, source: 'login' })
    expect(state.error).toBe('Sign-in checks are temporarily unavailable. Try again.')
    expect(state.isAuthenticated).toBe(false)

    await useEnterpriseStore.getState().continueAfterStep()
    state = useEnterpriseStore.getState()
    expect(api.verifySignIn).toHaveBeenCalledTimes(2)
    expect(api.login).toHaveBeenCalledTimes(1)
    expect(state.isAuthenticated).toBe(true)
    expect(state.authStep).toBeNull()
  })

  it('cancelling a new /verify step without a tenant signs the fresh sign-in out', async () => {
    api.login.mockResolvedValue({
      status: 'step_required',
      step: 'mfa_code',
      message: 'Enter the code from your authenticator app.',
      factors: [{ id: 'factor-1', friendlyName: 'Phone' }]
    })

    await useEnterpriseStore.getState().login('user@peakflo.co', 'password')
    expect(useEnterpriseStore.getState().authStep?.tenantId).toBeNull()

    await useEnterpriseStore.getState().cancelAuthStep()

    expect(api.logout).toHaveBeenCalledTimes(1)
    const state = useEnterpriseStore.getState()
    expect(state.authStep).toBeNull()
    expect(state.authUnavailable).toBeNull()
    expect(state.isAuthenticated).toBe(false)
    expect(state.userEmail).toBeNull()
    expect(state.availableTenants).toBeNull()
  })

  it('old server select-tenant company-required setup and expired password still use select-tenant after the step', async () => {
    api.login.mockResolvedValue({
      userId: 'user-1',
      email: 'user@peakflo.co',
      companies: [{ id: 'tenant-1', name: 'Peakflo', isPrimary: true }]
    })
    api.selectTenant
      .mockResolvedValueOnce({
        status: 'step_required',
        step: 'mfa_setup',
        message: 'Acme requires two-factor authentication. Set it up to continue.'
      })
      .mockResolvedValueOnce({
        status: 'ok',
        token: 'jwt',
        tenant: { id: 'tenant-1', name: 'Peakflo' }
      })
    api.enrollMfa.mockResolvedValueOnce({
      status: 'ok',
      factorId: 'factor-new',
      qrCode: 'data:image/svg+xml;base64,AAAA',
      secret: 'JBSWY3DPEHPK3PXP',
      uri: 'otpauth://totp/20x:user?secret=JBSWY3DPEHPK3PXP'
    })
    api.verifyMfaEnrollment.mockResolvedValueOnce({
      status: 'ok',
      recoveryCodes: ['abcd-1234', 'efgh-5678']
    })

    await useEnterpriseStore.getState().login('user@peakflo.co', 'password')
    expect(useEnterpriseStore.getState().authStep).toMatchObject({
      step: 'mfa_setup',
      tenantId: 'tenant-1',
      source: 'login'
    })

    await useEnterpriseStore.getState().startMfaEnrollment('Authenticator app')
    await useEnterpriseStore.getState().verifyMfaEnrollment('factor-new', '123456')
    await useEnterpriseStore.getState().completeMfaSetup()

    expect(useEnterpriseStore.getState().isAuthenticated).toBe(true)
    expect(api.selectTenant).toHaveBeenCalledTimes(2)
    expect(api.verifySignIn).not.toHaveBeenCalled()
  })

  it('records where each auth step came from (verify, tenant selection, or refresh)', async () => {
    api.login.mockResolvedValueOnce({
      status: 'step_required',
      step: 'mfa_code',
      message: 'Enter the code.',
      factors: [{ id: 'factor-1', friendlyName: null }]
    })
    await useEnterpriseStore.getState().login('user@peakflo.co', 'password')
    expect(useEnterpriseStore.getState().authStep).toMatchObject({
      origin: 'verify',
      tenantId: null,
      source: 'login'
    })

    mockSingleCompanyLogin()
    api.selectTenant.mockResolvedValueOnce({
      status: 'step_required',
      step: 'password_change',
      message: 'Your password has expired.'
    })
    await useEnterpriseStore.getState().login('user@peakflo.co', 'password')
    expect(useEnterpriseStore.getState().authStep).toMatchObject({
      origin: 'select_tenant',
      tenantId: 'tenant-1',
      source: 'login'
    })

    useEnterpriseStore.setState({
      isAuthenticated: true,
      currentTenant: { id: 'tenant-1', name: 'Peakflo' },
      authStep: null,
      authUnavailable: null,
      stepPromptOpen: false
    })
    await useEnterpriseStore.getState().handleStepRequired({
      status: 'step_required',
      step: 'password_change',
      message: 'Your password has expired.'
    })
    expect(useEnterpriseStore.getState().authStep).toMatchObject({
      origin: 'refresh',
      tenantId: 'tenant-1',
      source: 'refresh'
    })
  })

  it('refresh step without a loaded company takes the stored tenant id from main and continues with it', async () => {
    useEnterpriseStore.setState({
      isAuthenticated: true,
      currentTenant: null
    })
    api.getAuthTokens.mockResolvedValueOnce({
      accessToken: 'a',
      refreshToken: 'r',
      tenantId: 'tenant-stored'
    })
    await useEnterpriseStore.getState().handleStepRequired({
      status: 'step_required',
      step: 'password_change',
      message: 'Your password has expired.'
    })
    expect(useEnterpriseStore.getState().authStep).toMatchObject({
      origin: 'refresh',
      tenantId: 'tenant-stored',
      source: 'refresh'
    })

    api.changePassword.mockResolvedValueOnce({
      status: 'ok',
      passwordStatus: 'changed',
      revoked: true
    })
    api.selectTenant.mockResolvedValueOnce({
      status: 'ok',
      token: 'jwt',
      tenant: { id: 'tenant-stored', name: 'Stored Co' }
    })
    await useEnterpriseStore.getState().changePassword('old-password', 'new-password-123')
    expect(api.selectTenant).toHaveBeenCalledWith('tenant-stored')
    expect(api.verifySignIn).not.toHaveBeenCalled()
    expect(useEnterpriseStore.getState().isAuthenticated).toBe(true)
  })
})

describe('useEnterpriseStore — switching organizations when 2FA is required', () => {
  const api = enterpriseApi as unknown as Record<string, ReturnType<typeof vi.fn>>

  const refusal = {
    status: 'step_required' as const,
    step: 'mfa_code' as const,
    message: 'Enter the code from your authenticator app.',
    factors: [{ id: 'factor-1', friendlyName: 'Phone' }]
  }

  it('shows the code step instead of a raw error and keeps the current company signed in', async () => {
    useEnterpriseStore.setState({
      isAuthenticated: true,
      userEmail: 'user@peakflo.co',
      userId: 'user-1',
      currentTenant: { id: 'tenant-1', name: 'Peakflo' },
      availableTenants: null,
      error: null
    })
    api.listCompanies.mockResolvedValueOnce(refusal)

    await useEnterpriseStore.getState().switchOrg()

    const state = useEnterpriseStore.getState()
    expect(state.error).toBeNull()
    expect(state.isAuthenticated).toBe(true)
    expect(state.currentTenant).toEqual({ id: 'tenant-1', name: 'Peakflo' })
    expect(state.availableTenants).toBeNull()
    expect(state.authStep).toMatchObject({
      step: 'mfa_code',
      origin: 'list_companies',
      source: 'login',
      tenantId: 'tenant-1',
      factors: [{ id: 'factor-1', friendlyName: 'Phone' }]
    })
    expect(api.logout).not.toHaveBeenCalled()
  })

  it('after the code, lists companies for switching and keeps the current company signed in', async () => {
    useEnterpriseStore.setState({
      isAuthenticated: true,
      userEmail: 'user@peakflo.co',
      userId: 'user-1',
      currentTenant: { id: 'tenant-1', name: 'Peakflo' },
      availableTenants: null,
      error: null,
      authStep: {
        step: 'mfa_code',
        message: 'Enter the code from your authenticator app.',
        factors: [{ id: 'factor-1', friendlyName: 'Phone' }],
        tenantId: 'tenant-1',
        origin: 'list_companies',
        source: 'login'
      }
    })
    api.verifyMfaCode.mockResolvedValueOnce({ status: 'ok' })
    api.listCompanies.mockResolvedValueOnce([
      { id: 'tenant-1', name: 'Peakflo', isPrimary: true },
      { id: 'tenant-2', name: 'Other Co', isPrimary: false }
    ])

    expect(await useEnterpriseStore.getState().verifyMfaCode('123456', 'factor-1')).toEqual({
      status: 'ok'
    })

    const state = useEnterpriseStore.getState()
    expect(state.authStep).toBeNull()
    expect(state.error).toBeNull()
    expect(state.isAuthenticated).toBe(true)
    expect(state.currentTenant).toEqual({ id: 'tenant-1', name: 'Peakflo' })
    expect(state.availableTenants).toEqual([
      { id: 'tenant-1', name: 'Peakflo', isPrimary: true },
      { id: 'tenant-2', name: 'Other Co', isPrimary: false }
    ])
    expect(api.selectTenant).not.toHaveBeenCalled()
    expect(api.verifySignIn).not.toHaveBeenCalled()
  })

  it('closing the step keeps the user signed in to the current company', async () => {
    useEnterpriseStore.setState({
      isAuthenticated: true,
      userEmail: 'user@peakflo.co',
      userId: 'user-1',
      currentTenant: { id: 'tenant-1', name: 'Peakflo' },
      availableTenants: null,
      error: null,
      authStep: {
        step: 'mfa_code',
        message: 'Enter the code from your authenticator app.',
        factors: [{ id: 'factor-1', friendlyName: 'Phone' }],
        tenantId: 'tenant-1',
        origin: 'list_companies',
        source: 'login'
      }
    })

    await useEnterpriseStore.getState().cancelAuthStep()

    const state = useEnterpriseStore.getState()
    expect(state.authStep).toBeNull()
    expect(state.isAuthenticated).toBe(true)
    expect(state.currentTenant).toEqual({ id: 'tenant-1', name: 'Peakflo' })
    expect(state.availableTenants).toBeNull()
    expect(state.error).toBeNull()
    expect(api.logout).not.toHaveBeenCalled()
  })
})

describe('useEnterpriseStore — repeated step refusals and failed follow-up requests', () => {
  const api = enterpriseApi as unknown as Record<string, ReturnType<typeof vi.fn>>
  const mfaStep = {
    step: 'mfa_code' as const,
    message: 'Enter the code from your authenticator app.',
    factors: [{ id: 'factor-1', friendlyName: 'Phone' }],
    tenantId: 'tenant-1',
    origin: 'select_tenant' as const,
    source: 'login' as const
  }
  const passwordStep = {
    step: 'password_change' as const,
    message: 'Your password has expired.',
    factors: [],
    tenantId: 'tenant-1',
    origin: 'select_tenant' as const,
    source: 'login' as const
  }

  it('verifyMfaCode: a repeated mfa_code refusal shows the form again with a notice', async () => {
    useEnterpriseStore.setState({ authStep: mfaStep, error: null })
    api.verifyMfaCode.mockResolvedValueOnce({ status: 'ok' })
    api.selectTenant.mockResolvedValueOnce({
      status: 'step_required',
      step: 'mfa_code',
      message: 'Enter the code from your authenticator app.',
      factors: [{ id: 'factor-1', friendlyName: 'Phone' }]
    })

    const result = await useEnterpriseStore.getState().verifyMfaCode('123456', 'factor-1')
    expect(result).toEqual({ status: 'ok' })
    const state = useEnterpriseStore.getState()
    expect(state.authStep?.step).toBe('mfa_code')
    expect(state.authStep).not.toBe(mfaStep)
    expect(state.mfaChallengeCompleted).toBe(false)
    expect(state.error).toBeNull()
    expect(state.authStepNotice).toMatch(/new code/i)
  })

  it('verifyMfaCode: a failed follow-up request hides the form and shows only the error', async () => {
    useEnterpriseStore.setState({ authStep: mfaStep, error: null })
    api.verifyMfaCode.mockResolvedValueOnce({ status: 'ok' })
    api.selectTenant.mockRejectedValueOnce(new Error('Network request failed'))

    const result = await useEnterpriseStore.getState().verifyMfaCode('123456', 'factor-1')
    expect(result).toEqual({ status: 'ok' })
    const state = useEnterpriseStore.getState()
    expect(state.authStep).toBe(mfaStep)
    expect(state.mfaChallengeCompleted).toBe(true)
    expect(state.error).toBe('Network request failed')
    expect(state.authStepNotice).toBeNull()
  })

  it('changePassword: a repeated password_change refusal shows the form again with a notice', async () => {
    useEnterpriseStore.setState({ authStep: passwordStep, error: null })
    api.changePassword.mockResolvedValueOnce({
      status: 'ok',
      passwordStatus: 'changed',
      revoked: true
    })
    api.selectTenant.mockResolvedValueOnce({
      status: 'step_required',
      step: 'password_change',
      message: 'Your password has expired.',
      passwordExpiredAt: '2026-12-01T12:00:00.000Z'
    })

    const result = await useEnterpriseStore
      .getState()
      .changePassword('old-password', 'CorrectHorseBattery1')
    expect(result).toMatchObject({ status: 'ok', passwordStatus: 'changed' })
    const state = useEnterpriseStore.getState()
    expect(state.authStep?.step).toBe('password_change')
    expect(state.authStep).not.toBe(passwordStep)
    expect(state.passwordChangeCompleted).toBe(false)
    expect(state.error).toBeNull()
    expect(state.authStepNotice).toMatch(/new password/i)
  })

  it('changePassword: a failed follow-up 503 hides the form and shows only the error', async () => {
    useEnterpriseStore.setState({ authStep: passwordStep, error: null })
    api.changePassword.mockResolvedValueOnce({
      status: 'ok',
      passwordStatus: 'changed',
      revoked: true
    })
    api.selectTenant.mockResolvedValueOnce({
      status: 'unavailable',
      message: 'Sign-in checks are temporarily unavailable. Try again.'
    })

    await useEnterpriseStore.getState().changePassword('old-password', 'CorrectHorseBattery1')
    const state = useEnterpriseStore.getState()
    expect(state.authStep).toBe(passwordStep)
    expect(state.passwordChangeCompleted).toBe(true)
    expect(state.error).toBe('Sign-in checks are temporarily unavailable. Try again.')
    expect(state.authStepNotice).toBeNull()
  })

  it('completePasswordChange: a repeated password_change refusal shows the form again with a notice', async () => {
    useEnterpriseStore.setState({ authStep: passwordStep, error: null })
    api.selectTenant.mockResolvedValueOnce({
      status: 'step_required',
      step: 'password_change',
      message: 'Your password has expired.',
      passwordExpiredAt: '2026-12-01T12:00:00.000Z'
    })

    await useEnterpriseStore.getState().completePasswordChange()
    const state = useEnterpriseStore.getState()
    expect(state.authStep?.step).toBe('password_change')
    expect(state.authStep).not.toBe(passwordStep)
    expect(state.passwordChangeCompleted).toBe(false)
    expect(state.error).toBeNull()
    expect(state.authStepNotice).toMatch(/new password/i)
  })

  it('completePasswordChange: a failed follow-up request hides the form and shows only the error', async () => {
    useEnterpriseStore.setState({ authStep: passwordStep, error: null })
    api.selectTenant.mockRejectedValueOnce(new Error('Network request failed'))

    await useEnterpriseStore.getState().completePasswordChange()
    const state = useEnterpriseStore.getState()
    expect(state.authStep).toBe(passwordStep)
    expect(state.passwordChangeCompleted).toBe(true)
    expect(state.error).toBe('Network request failed')
    expect(state.authStepNotice).toBeNull()
  })
})
