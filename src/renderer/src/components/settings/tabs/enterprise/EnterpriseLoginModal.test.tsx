import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, cleanup, fireEvent, waitFor, act } from '@testing-library/react'
import { EnterpriseLoginModal } from '../EnterpriseLoginModal'
import { EnterpriseStepPrompt } from './EnterpriseStepPrompt'
import { useEnterpriseStore } from '@/stores/enterprise-store'
import { enterpriseApi } from '@/lib/ipc-client'
import type { EnterpriseAuthStepState } from '@/stores/enterprise-store'

vi.mock('@/lib/ipc-client', () => ({
  enterpriseApi: {
    apiRequest: vi.fn().mockResolvedValue({}),
    getSession: vi.fn().mockResolvedValue({ isAuthenticated: false }),
    login: vi.fn(),
    signupInBrowser: vi.fn(),
    verifySignIn: vi.fn(),
    listCompanies: vi.fn(),
    selectTenant: vi.fn(),
    logout: vi.fn().mockResolvedValue(undefined),
    refreshToken: vi.fn(),
    verifyMfaCode: vi.fn(),
    verifyRecoveryCode: vi.fn(),
    enrollMfa: vi.fn(),
    verifyMfaEnrollment: vi.fn(),
    changePassword: vi.fn(),
    dismissStepPrompt: vi.fn().mockResolvedValue(undefined),
    onStepRequired: vi.fn(() => vi.fn())
  },
  onTaskDeleted: vi.fn(() => vi.fn())
}))

const api = enterpriseApi as unknown as Record<string, ReturnType<typeof vi.fn>>

afterEach(() => {
  cleanup()
  resetStore()
  vi.resetAllMocks()
})

function resetStore() {
  useEnterpriseStore.setState({
    isAuthenticated: false,
    isLoading: false,
    isSyncing: false,
    error: null,
    userEmail: 'user@peakflo.co',
    userId: 'user-1',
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
    lastSyncMs: null
  })
}

function setStep(step: Partial<EnterpriseAuthStepState> & Pick<EnterpriseAuthStepState, 'step'>) {
  const tenantId = step.tenantId === undefined ? 'tenant-1' : step.tenantId
  useEnterpriseStore.setState({
    authStep: {
      message: '',
      factors: [],
      tenantId,
      origin: tenantId === null ? 'verify' : 'select_tenant',
      source: 'login',
      ...step
    }
  })
}

beforeEach(() => {
  vi.resetAllMocks()
  resetStore()
  api.logout.mockResolvedValue(undefined)
  api.dismissStepPrompt.mockResolvedValue(undefined)
  api.onStepRequired.mockImplementation(() => vi.fn())
})

describe('EnterpriseLoginModal — 2FA code challenge', () => {
  it('auto-submits a 6-digit code, shows attempts remaining, lets the user pick a factor, then closes', async () => {
    const onClose = vi.fn()
    setStep({
      step: 'mfa_code',
      message: 'Enter the code from your authenticator app.',
      factors: [
        { id: 'factor-1', friendlyName: 'iPhone' },
        { id: 'factor-2', friendlyName: 'Work phone' }
      ]
    })
    api.verifyMfaCode
      .mockResolvedValueOnce({
        status: 'error',
        code: 'INVALID_CODE',
        message: 'Invalid code.',
        attemptsRemaining: 2
      })
      .mockResolvedValueOnce({ status: 'ok' })
    api.selectTenant.mockResolvedValueOnce({
      status: 'ok',
      token: 'jwt',
      tenant: { id: 'tenant-1', name: 'Peakflo' }
    })

    render(<EnterpriseLoginModal open onClose={onClose} />)
    expect(screen.getByText('Two-factor authentication')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('radio', { name: 'Work phone' }))
    const input = screen.getByLabelText('6-digit code')
    fireEvent.change(input, { target: { value: '12 34 56' } })

    await waitFor(() =>
      expect(screen.getByText('Invalid code. 2 attempts left before a 15-minute pause.')).toBeInTheDocument()
    )
    expect(api.verifyMfaCode).toHaveBeenCalledWith('123456', 'factor-2')
    expect(onClose).not.toHaveBeenCalled()
    expect(useEnterpriseStore.getState().isAuthenticated).toBe(false)

    fireEvent.change(input, { target: { value: '654321' } })
    await waitFor(() => expect(api.verifyMfaCode).toHaveBeenLastCalledWith('654321', 'factor-2'))
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
    expect(useEnterpriseStore.getState().isAuthenticated).toBe(true)
    expect(api.logout).not.toHaveBeenCalled()
  })

  it('returns to the sign-in form with an expired-session message when the step session is lost', async () => {
    const onClose = vi.fn()
    setStep({ step: 'mfa_code', factors: [{ id: 'factor-1', friendlyName: null }] })
    api.verifyMfaCode.mockResolvedValueOnce({
      status: 'error',
      code: null,
      message: 'Not authenticated — please sign in first'
    })

    render(<EnterpriseLoginModal open onClose={onClose} />)
    fireEvent.change(screen.getByLabelText('6-digit code'), { target: { value: '123456' } })

    await waitFor(() =>
      expect(screen.getByText('Your sign-in expired. Sign in again.')).toBeInTheDocument()
    )
    expect(screen.getByLabelText('Email')).toBeInTheDocument()
    expect(screen.queryByText('Two-factor authentication')).not.toBeInTheDocument()
    expect(onClose).not.toHaveBeenCalled()
  })

  it('shows the lockout message and disables code entry until the pause ends', async () => {
    setStep({
      step: 'mfa_code',
      factors: [{ id: 'factor-1', friendlyName: null }]
    })
    api.verifyMfaCode.mockResolvedValueOnce({
      status: 'error',
      code: 'MFA_LOCKED',
      message: 'Too many attempts.',
      lockedUntil: new Date(Date.now() + 60_000).toISOString()
    })

    render(<EnterpriseLoginModal open onClose={vi.fn()} />)
    const input = screen.getByLabelText('6-digit code')
    fireEvent.change(input, { target: { value: '000000' } })

    await waitFor(() =>
      expect(screen.getByText(/Too many attempts\. Try again after .*, or use a recovery code\./)).toBeInTheDocument()
    )
    expect(input).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Verify' })).toBeDisabled()
    expect(useEnterpriseStore.getState().authStep?.step).toBe('mfa_code')
  })

  it('re-enables the code field and clears the lockout alert after the pause ends', async () => {
    vi.useFakeTimers()
    try {
      setStep({
        step: 'mfa_code',
        factors: [{ id: 'factor-1', friendlyName: null }]
      })
      const pending = deferred<{ status: 'error'; code: string; message: string; lockedUntil: string }>()
      const lockedUntil = new Date(Date.now() + 60_000).toISOString()
      api.verifyMfaCode.mockReturnValueOnce(pending.promise)

      render(<EnterpriseLoginModal open onClose={vi.fn()} />)
      const input = screen.getByLabelText('6-digit code')
      fireEvent.change(input, { target: { value: '000000' } })

      await act(async () =>
        pending.resolve({
          status: 'error',
          code: 'MFA_LOCKED',
          message: 'Too many attempts.',
          lockedUntil
        })
      )
      expect(input).toBeDisabled()
      expect(screen.getByText(/Too many attempts/)).toBeInTheDocument()

      await act(async () => {
        vi.advanceTimersByTime(60_001)
      })
      expect(input).not.toBeDisabled()
      expect(screen.queryByText(/Too many attempts/)).not.toBeInTheDocument()

      fireEvent.change(input, { target: { value: '123456' } })
      expect(input).toHaveValue('123456')
    } finally {
      vi.useRealTimers()
    }
  })

  it('cancelling midway clears the step and signs the fresh sign-in out', async () => {
    const onClose = vi.fn()
    setStep({ step: 'mfa_code', factors: [{ id: 'factor-1', friendlyName: null }] })

    render(<EnterpriseLoginModal open onClose={onClose} />)
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))

    await waitFor(() => expect(api.logout).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
    const state = useEnterpriseStore.getState()
    expect(state.authStep).toBeNull()
    expect(state.isAuthenticated).toBe(false)
    expect(state.userEmail).toBeNull()
  })
})

describe('EnterpriseLoginModal — recovery code and mandatory setup', () => {
  it('recovery code leads into QR setup, then recovery codes gated by confirmation', async () => {
    const onClose = vi.fn()
    setStep({
      step: 'mfa_code',
      factors: [{ id: 'factor-1', friendlyName: null }]
    })
    api.verifyRecoveryCode.mockResolvedValueOnce({
      status: 'ok',
      recoveryCodesRemaining: 3,
      factorsDeleted: 1,
      grantsRevoked: false,
      emailSent: true
    })
    api.enrollMfa.mockResolvedValueOnce({
      status: 'ok',
      factorId: 'factor-2',
      qrCode: 'data:image/svg+xml;base64,PHN2Zy8+',
      secret: 'JBSWY3DPEHPK3PXP',
      uri: 'otpauth://totp/20x:user?secret=JBSWY3DPEHPK3PXP'
    })
    api.verifyMfaEnrollment.mockResolvedValueOnce({
      status: 'ok',
      recoveryCodes: ['abcd-1234', 'efgh-5678']
    })
    api.selectTenant.mockResolvedValueOnce({
      status: 'ok',
      token: 'jwt',
      tenant: { id: 'tenant-1', name: 'Peakflo' }
    })

    render(<EnterpriseLoginModal open onClose={onClose} />)
    fireEvent.click(screen.getByRole('button', { name: 'Use a recovery code' }))
    fireEvent.change(screen.getByLabelText('Recovery code'), { target: { value: 'ABCD-1234' } })
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))

    await waitFor(() =>
      expect(screen.getByText('Set up two-factor authentication')).toBeInTheDocument()
    )
    expect(screen.getByText('Recovery code accepted. Set up your authenticator app again.')).toBeInTheDocument()
    expect(screen.getByText(/We could not disconnect your paired devices/)).toBeInTheDocument()
    expect(screen.getByText(/We emailed you about this sign-in\./)).toBeInTheDocument()
    expect(api.verifyRecoveryCode).toHaveBeenCalledWith('abcd-1234')

    const qr = await screen.findByAltText('QR code for your authenticator app')
    expect(qr).toHaveAttribute('src', 'data:image/svg+xml;base64,PHN2Zy8+')
    expect(screen.getByTestId('mfa-secret')).toHaveTextContent('JBSW Y3DP EHPK 3PXP')

    fireEvent.change(screen.getByLabelText('2. Enter the 6-digit code from the app'), {
      target: { value: '123456' }
    })
    fireEvent.click(screen.getByRole('button', { name: 'Verify and turn on' }))

    await waitFor(() => expect(screen.getByText('Save your recovery codes')).toBeInTheDocument())
    expect(screen.getByText('abcd-1234')).toBeInTheDocument()
    expect(screen.getByText('efgh-5678')).toBeInTheDocument()
    expect(api.verifyMfaEnrollment).toHaveBeenCalledWith('factor-2', '123456')

    const done = screen.getByRole('button', { name: /Done/ })
    expect(done).toBeDisabled()
    fireEvent.click(screen.getByRole('checkbox', { name: 'I saved these codes in a safe place' }))
    expect(done).toBeEnabled()
    fireEvent.click(done)

    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
    const state = useEnterpriseStore.getState()
    expect(state.isAuthenticated).toBe(true)
    expect(state.recoveryCodes).toBeNull()
    expect(state.authStep).toBeNull()
  })
})

describe('EnterpriseLoginModal — expired password change', () => {
  it('validates locally, sends the change, and continues after the 2FA code', async () => {
    const onClose = vi.fn()
    setStep({ step: 'mfa_code', factors: [{ id: 'factor-1', friendlyName: null }] })
    api.verifyMfaCode.mockResolvedValueOnce({ status: 'ok' })
    api.selectTenant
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
    api.changePassword.mockResolvedValueOnce({
      status: 'ok',
      passwordStatus: 'changed',
      revoked: true
    })

    render(<EnterpriseLoginModal open onClose={onClose} />)
    fireEvent.change(screen.getByLabelText('6-digit code'), { target: { value: '123456' } })

    await waitFor(() => expect(screen.getByText('Change your password')).toBeInTheDocument())
    expect(screen.getByText(/Your password expired on 1 Dec 2026\./)).toBeInTheDocument()

    const current = screen.getByLabelText('Current password')
    const next = screen.getByLabelText('New password')
    const confirm = screen.getByLabelText('Confirm new password')
    fireEvent.change(current, { target: { value: 'old-password' } })
    fireEvent.change(next, { target: { value: 'short' } })
    fireEvent.change(confirm, { target: { value: 'short' } })
    fireEvent.click(screen.getByRole('button', { name: 'Change password' }))
    expect(screen.getByText('Use at least 12 characters.')).toBeInTheDocument()
    expect(api.changePassword).not.toHaveBeenCalled()

    const tooLong = 'A'.repeat(73)
    fireEvent.change(next, { target: { value: tooLong } })
    fireEvent.change(confirm, { target: { value: tooLong } })
    fireEvent.click(screen.getByRole('button', { name: 'Change password' }))
    expect(screen.getByText(/Use at most 72 bytes\./)).toBeInTheDocument()
    expect(api.changePassword).not.toHaveBeenCalled()

    fireEvent.change(next, { target: { value: 'CorrectHorseBattery1' } })
    fireEvent.change(confirm, { target: { value: 'CorrectHorseBattery1' } })
    fireEvent.click(screen.getByRole('button', { name: 'Change password' }))

    await waitFor(() =>
      expect(api.changePassword).toHaveBeenCalledWith('old-password', 'CorrectHorseBattery1')
    )
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
    expect(useEnterpriseStore.getState().isAuthenticated).toBe(true)
  })

  it('does not claim the password was saved when the server says unconfirmed', async () => {
    const onClose = vi.fn()
    setStep({
      step: 'password_change',
      message: 'Your password has expired.'
    })
    api.changePassword.mockResolvedValueOnce({
      status: 'ok',
      passwordStatus: 'unconfirmed',
      message: 'We could not confirm the change yet.'
    })
    api.selectTenant.mockResolvedValueOnce({
      status: 'ok',
      token: 'jwt',
      tenant: { id: 'tenant-1', name: 'Peakflo' }
    })

    render(<EnterpriseLoginModal open onClose={onClose} />)
    fireEvent.change(screen.getByLabelText('Current password'), { target: { value: 'old-password' } })
    fireEvent.change(screen.getByLabelText('New password'), {
      target: { value: 'CorrectHorseBattery1' }
    })
    fireEvent.change(screen.getByLabelText('Confirm new password'), {
      target: { value: 'CorrectHorseBattery1' }
    })
    fireEvent.click(screen.getByRole('button', { name: 'Change password' }))

    await waitFor(() =>
      expect(screen.getByText('We could not confirm the change yet.')).toBeInTheDocument()
    )
    expect(screen.queryByText(/Password changed/i)).not.toBeInTheDocument()
    expect(screen.queryByText(/new password is saved/i)).not.toBeInTheDocument()
    expect(onClose).not.toHaveBeenCalled()
    expect(api.selectTenant).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
    expect(useEnterpriseStore.getState().isAuthenticated).toBe(true)
  })
})

describe('EnterpriseLoginModal — policy outage and non-2FA flow', () => {
  it('keeps the step open on a 503 post-step check and lets the user retry', async () => {
    const onClose = vi.fn()
    setStep({ step: 'mfa_code', factors: [{ id: 'factor-1', friendlyName: null }] })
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

    render(<EnterpriseLoginModal open onClose={onClose} />)
    fireEvent.change(screen.getByLabelText('6-digit code'), { target: { value: '123456' } })

    await waitFor(() =>
      expect(screen.getByText('Sign-in checks are temporarily unavailable. Try again.')).toBeInTheDocument()
    )
    expect(onClose).not.toHaveBeenCalled()
    expect(useEnterpriseStore.getState().authStep?.step).toBe('mfa_code')

    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
    expect(useEnterpriseStore.getState().isAuthenticated).toBe(true)
  })

  it('leaves a normal single-tenant sign-in without any security step', async () => {
    const onClose = vi.fn()
    api.login.mockResolvedValueOnce({
      userId: 'user-1',
      email: 'user@peakflo.co',
      companies: [{ id: 'tenant-1', name: 'Peakflo', isPrimary: true }]
    })
    api.selectTenant.mockResolvedValueOnce({
      status: 'ok',
      token: 'jwt',
      tenant: { id: 'tenant-1', name: 'Peakflo' }
    })

    render(<EnterpriseLoginModal open onClose={onClose} />)
    fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'user@peakflo.co' } })
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'password' } })
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }))

    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
    expect(useEnterpriseStore.getState().isAuthenticated).toBe(true)
    expect(api.verifyMfaCode).not.toHaveBeenCalled()
    expect(api.verifyRecoveryCode).not.toHaveBeenCalled()
    expect(api.changePassword).not.toHaveBeenCalled()
  })
})

describe('EnterpriseStepPrompt — background refresh refusal', () => {
  it('opens once from the main-process event, keeps the session on cancel, and can prompt again later', async () => {
    let stepCallback: ((event: unknown) => void) | null = null
    api.onStepRequired.mockImplementation((cb: (event: unknown) => void) => {
      stepCallback = cb
      return vi.fn()
    })
    useEnterpriseStore.setState({
      isAuthenticated: true,
      userEmail: 'user@peakflo.co',
      currentTenant: { id: 'tenant-1', name: 'Peakflo' }
    })

    render(<EnterpriseStepPrompt />)
    expect(api.onStepRequired).toHaveBeenCalledTimes(1)
    expect(stepCallback).not.toBeNull()

    const event = {
      status: 'step_required',
      step: 'mfa_code',
      message: 'Enter the code from your authenticator app.',
      factors: [{ id: 'factor-1', friendlyName: null }]
    }
    act(() => stepCallback?.(event))

    expect(await screen.findByText('Two-factor authentication')).toBeInTheDocument()
    expect(useEnterpriseStore.getState().stepPromptOpen).toBe(true)
    expect(useEnterpriseStore.getState().isAuthenticated).toBe(true)

    // Duplicate event while open does not open a second prompt.
    act(() => stepCallback?.(event))
    expect(screen.getAllByText('Two-factor authentication')).toHaveLength(1)

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(api.dismissStepPrompt).toHaveBeenCalledTimes(1))
    await waitFor(() =>
      expect(useEnterpriseStore.getState().stepPromptOpen).toBe(false)
    )
    expect(api.logout).not.toHaveBeenCalled()
    expect(useEnterpriseStore.getState().isAuthenticated).toBe(true)
    expect(screen.queryByText('Two-factor authentication')).not.toBeInTheDocument()

    act(() => stepCallback?.(event))
    expect(await screen.findByText('Two-factor authentication')).toBeInTheDocument()
  })
})

describe('EnterpriseLoginModal — new server /verify refusals', () => {
  it('shows the code step before any company name, then the company list, then signs in', async () => {
    const onClose = vi.fn()
    api.login.mockResolvedValueOnce({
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

    render(<EnterpriseLoginModal open onClose={onClose} />)
    fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'user@peakflo.co' } })
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'password' } })
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }))

    await waitFor(() =>
      expect(screen.getByText('Two-factor authentication')).toBeInTheDocument()
    )
    expect(screen.queryByText('Alpha Studio')).not.toBeInTheDocument()
    expect(screen.queryByText('Beta Labs')).not.toBeInTheDocument()
    expect(screen.queryByText('Select Organization')).not.toBeInTheDocument()
    expect(screen.queryByLabelText('Password')).not.toBeInTheDocument()
    expect(api.selectTenant).not.toHaveBeenCalled()
    expect(api.verifySignIn).not.toHaveBeenCalled()

    fireEvent.change(screen.getByLabelText('6-digit code'), { target: { value: '123456' } })

    await waitFor(() => expect(screen.getByText('Select Organization')).toBeInTheDocument())
    expect(screen.getByText('Alpha Studio')).toBeInTheDocument()
    expect(screen.getByText('Beta Labs')).toBeInTheDocument()
    expect(screen.queryByText('Two-factor authentication')).not.toBeInTheDocument()
    expect(api.verifySignIn).toHaveBeenCalledTimes(1)
    expect(api.verifyMfaCode).toHaveBeenCalledTimes(1)
    expect(api.selectTenant).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()

    fireEvent.click(screen.getByText('Alpha Studio'))

    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
    expect(api.selectTenant).toHaveBeenCalledWith('tenant-alpha')
    expect(useEnterpriseStore.getState().isAuthenticated).toBe(true)
    expect(api.verifyMfaCode).toHaveBeenCalledTimes(1)
  })

  it('shows authenticator setup from /verify without a tenant, then loads companies and signs in', async () => {
    const onClose = vi.fn()
    api.login.mockResolvedValueOnce({
      status: 'step_required',
      step: 'mfa_setup',
      message: 'Set up two-factor authentication with an authenticator app to continue.',
      reason: 'recovery_code'
    })
    api.enrollMfa.mockResolvedValueOnce({
      status: 'ok',
      factorId: 'factor-new',
      qrCode: 'data:image/svg+xml;base64,PHN2Zy8+',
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

    render(<EnterpriseLoginModal open onClose={onClose} />)
    fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'user@peakflo.co' } })
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'password' } })
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }))

    await waitFor(() =>
      expect(screen.getByText('Set up two-factor authentication')).toBeInTheDocument()
    )
    expect(screen.queryByText('Peakflo')).not.toBeInTheDocument()
    expect(screen.queryByText('Select Organization')).not.toBeInTheDocument()
    expect(api.verifyMfaCode).not.toHaveBeenCalled()

    const qr = await screen.findByAltText('QR code for your authenticator app')
    expect(qr).toHaveAttribute('src', 'data:image/svg+xml;base64,PHN2Zy8+')
    fireEvent.change(screen.getByLabelText('2. Enter the 6-digit code from the app'), {
      target: { value: '123456' }
    })
    fireEvent.click(screen.getByRole('button', { name: 'Verify and turn on' }))
    await waitFor(() => expect(screen.getByText('Save your recovery codes')).toBeInTheDocument())
    fireEvent.click(screen.getByRole('checkbox', { name: 'I saved these codes in a safe place' }))
    fireEvent.click(screen.getByRole('button', { name: /Done/ }))

    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
    expect(api.verifySignIn).toHaveBeenCalledTimes(1)
    expect(api.selectTenant).toHaveBeenCalledWith('tenant-1')
    expect(useEnterpriseStore.getState().isAuthenticated).toBe(true)
    expect(api.verifyMfaCode).not.toHaveBeenCalled()
  })

  it('shows a clear 503 message with retry and keeps the session without a password form', async () => {
    const onClose = vi.fn()
    api.login.mockResolvedValueOnce({
      status: 'unavailable',
      message: 'Sign-in checks are temporarily unavailable. Try again.',
      retryAfterSeconds: 5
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

    render(<EnterpriseLoginModal open onClose={onClose} />)
    fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'user@peakflo.co' } })
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'password' } })
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }))

    await waitFor(() =>
      expect(screen.getByText('Sign-in checks are temporarily unavailable. Try again.')).toBeInTheDocument()
    )
    expect(screen.queryByLabelText('Password')).not.toBeInTheDocument()
    expect(screen.queryByLabelText('Email')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument()
    expect(useEnterpriseStore.getState().authStep).toBeNull()
    expect(useEnterpriseStore.getState().availableTenants).toBeNull()
    expect(api.login).toHaveBeenCalledTimes(1)
    expect(onClose).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))

    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
    expect(api.login).toHaveBeenCalledTimes(1)
    expect(api.verifySignIn).toHaveBeenCalledTimes(1)
    expect(useEnterpriseStore.getState().isAuthenticated).toBe(true)
  })

  it('closing the window on a 503 clears the pending sign-in', async () => {
    const onClose = vi.fn()
    api.login.mockResolvedValueOnce({
      status: 'unavailable',
      message: 'Sign-in checks are temporarily unavailable. Try again.',
      retryAfterSeconds: 5
    })

    render(<EnterpriseLoginModal open onClose={onClose} />)
    fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'user@peakflo.co' } })
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'password' } })
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }))
    await waitFor(() =>
      expect(screen.getByText('Sign-in checks are temporarily unavailable. Try again.')).toBeInTheDocument()
    )

    fireEvent.click(screen.getByRole('button', { name: 'Close' }))

    await waitFor(() => expect(api.logout).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
    const state = useEnterpriseStore.getState()
    expect(state.authUnavailable).toBeNull()
    expect(state.authStep).toBeNull()
    expect(state.isAuthenticated).toBe(false)
    expect(state.userEmail).toBeNull()
  })

  it('closing the window on a /verify step with no tenant clears the pending sign-in', async () => {
    const onClose = vi.fn()
    setStep({
      step: 'mfa_code',
      factors: [{ id: 'factor-1', friendlyName: 'Phone' }],
      tenantId: null
    })

    render(<EnterpriseLoginModal open onClose={onClose} />)
    expect(screen.getByText('Two-factor authentication')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))

    await waitFor(() => expect(api.logout).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
    expect(useEnterpriseStore.getState().authStep).toBeNull()
    expect(useEnterpriseStore.getState().isAuthenticated).toBe(false)
  })
})


describe('EnterpriseLoginModal — screen event coverage fixes', () => {
  it('shows a retry network error on the 503 pause screen and lets the user retry again', async () => {
    const onClose = vi.fn()
    api.login.mockResolvedValueOnce({
      status: 'unavailable',
      message: 'Sign-in checks are temporarily unavailable. Try again.',
      retryAfterSeconds: 5
    })
    api.verifySignIn
      .mockRejectedValueOnce(new Error('Network request failed'))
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

    render(<EnterpriseLoginModal open onClose={onClose} />)
    fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'user@peakflo.co' } })
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'password' } })
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }))
    await waitFor(() =>
      expect(screen.getByText('Sign-in checks are temporarily unavailable. Try again.')).toBeInTheDocument()
    )

    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    await waitFor(() => expect(screen.getByText('Network request failed')).toBeInTheDocument())
    expect(screen.queryByLabelText('Password')).not.toBeInTheDocument()
    expect(onClose).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
    expect(api.verifySignIn).toHaveBeenCalledTimes(2)
  })

  it('returns to the sign-in form when a 503 retry reports the session was lost', async () => {
    const onClose = vi.fn()
    api.login.mockResolvedValueOnce({
      status: 'unavailable',
      message: 'Sign-in checks are temporarily unavailable. Try again.'
    })
    api.verifySignIn.mockRejectedValueOnce(new Error('Not authenticated — please sign in first'))

    render(<EnterpriseLoginModal open onClose={onClose} />)
    fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'user@peakflo.co' } })
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'password' } })
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }))
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument()
    )
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))

    await waitFor(() =>
      expect(screen.getByText('Your sign-in expired. Sign in again.')).toBeInTheDocument()
    )
    expect(screen.getByLabelText('Email')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Try again' })).not.toBeInTheDocument()
    expect(onClose).not.toHaveBeenCalled()
  })

  it('ignores closing the window while a 503 retry is in flight', async () => {
    const onClose = vi.fn()
    const pending = deferred<{ userId: string; email: string; companies: [] }>()
    api.login.mockResolvedValueOnce({
      status: 'unavailable',
      message: 'Sign-in checks are temporarily unavailable. Try again.'
    })
    api.verifySignIn.mockReturnValueOnce(pending.promise)

    render(<EnterpriseLoginModal open onClose={onClose} />)
    fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'user@peakflo.co' } })
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'password' } })
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }))
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument()
    )
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    await waitFor(() => expect(api.verifySignIn).toHaveBeenCalledTimes(1))

    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    fireEvent.keyDown(document, { key: 'Escape' })
    await act(async () => {})
    expect(screen.getByRole('button', { name: 'Retrying...' })).toBeInTheDocument()
    expect(onClose).not.toHaveBeenCalled()
    expect(api.logout).not.toHaveBeenCalled()

    await act(async () =>
      pending.resolve({ userId: 'user-1', email: 'user@peakflo.co', companies: [] })
    )
  })

  it('shows retry-only after an accepted 2FA code hits a 503, never the code form again', async () => {
    const onClose = vi.fn()
    setStep({ step: 'mfa_code', factors: [{ id: 'factor-1', friendlyName: null }] })
    api.verifyMfaCode.mockResolvedValueOnce({ status: 'ok' })
    api.selectTenant.mockResolvedValueOnce({
      status: 'unavailable',
      message: 'Sign-in checks are temporarily unavailable. Try again.'
    })

    render(<EnterpriseLoginModal open onClose={onClose} />)
    fireEvent.change(screen.getByLabelText('6-digit code'), { target: { value: '123456' } })

    await waitFor(() =>
      expect(screen.getByText('Sign-in checks are temporarily unavailable. Try again.')).toBeInTheDocument()
    )
    expect(screen.queryByLabelText('6-digit code')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Verify' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument()

    api.selectTenant.mockResolvedValueOnce({
      status: 'ok',
      token: 'jwt',
      tenant: { id: 'tenant-1', name: 'Peakflo' }
    })
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
    expect(api.verifyMfaCode).toHaveBeenCalledTimes(1)
  })

  it('shows retry-only after a confirmed password change hits a 503, never the password form again', async () => {
    const onClose = vi.fn()
    setStep({ step: 'password_change', message: 'Your password has expired.' })
    api.changePassword.mockResolvedValueOnce({
      status: 'ok',
      passwordStatus: 'changed',
      revoked: true
    })
    api.selectTenant.mockResolvedValueOnce({
      status: 'unavailable',
      message: 'Sign-in checks are temporarily unavailable. Try again.'
    })

    render(<EnterpriseLoginModal open onClose={onClose} />)
    fireEvent.change(screen.getByLabelText('Current password'), { target: { value: 'old-password' } })
    fireEvent.change(screen.getByLabelText('New password'), {
      target: { value: 'CorrectHorseBattery1' }
    })
    fireEvent.change(screen.getByLabelText('Confirm new password'), {
      target: { value: 'CorrectHorseBattery1' }
    })
    fireEvent.click(screen.getByRole('button', { name: 'Change password' }))

    await waitFor(() =>
      expect(screen.getByText('Sign-in checks are temporarily unavailable. Try again.')).toBeInTheDocument()
    )
    expect(screen.queryByLabelText('Current password')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Change password' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument()

    api.selectTenant.mockResolvedValueOnce({
      status: 'ok',
      token: 'jwt',
      tenant: { id: 'tenant-1', name: 'Peakflo' }
    })
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
    expect(api.changePassword).toHaveBeenCalledTimes(1)
  })

  it('shows retry-only after an unconfirmed password Continue hits a 503, never the unconfirmed screen again', async () => {
    const onClose = vi.fn()
    setStep({ step: 'password_change', message: 'Your password has expired.' })
    api.changePassword.mockResolvedValueOnce({
      status: 'ok',
      passwordStatus: 'unconfirmed',
      message: 'We could not confirm the change yet.'
    })
    api.selectTenant.mockResolvedValueOnce({
      status: 'unavailable',
      message: 'Sign-in checks are temporarily unavailable. Try again.'
    })

    render(<EnterpriseLoginModal open onClose={onClose} />)
    fireEvent.change(screen.getByLabelText('Current password'), { target: { value: 'old-password' } })
    fireEvent.change(screen.getByLabelText('New password'), {
      target: { value: 'CorrectHorseBattery1' }
    })
    fireEvent.change(screen.getByLabelText('Confirm new password'), {
      target: { value: 'CorrectHorseBattery1' }
    })
    fireEvent.click(screen.getByRole('button', { name: 'Change password' }))
    await waitFor(() =>
      expect(screen.getByText('We could not confirm the change yet.')).toBeInTheDocument()
    )
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))

    await waitFor(() =>
      expect(screen.getByText('Sign-in checks are temporarily unavailable. Try again.')).toBeInTheDocument()
    )
    expect(screen.queryByRole('button', { name: 'Continue' })).not.toBeInTheDocument()
    expect(screen.queryByText('We could not confirm the change yet.')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument()
    expect(api.selectTenant).toHaveBeenCalledTimes(1)
  })

  it('locks setup code entry on MFA_LOCKED and re-enables it after the pause', async () => {
    setStep({ step: 'mfa_setup', message: 'Set up two-factor authentication.' })
    api.enrollMfa.mockResolvedValueOnce({
      status: 'ok',
      factorId: 'factor-new',
      qrCode: 'data:image/svg+xml;base64,PHN2Zy8+',
      secret: 'JBSWY3DPEHPK3PXP',
      uri: 'otpauth://totp/20x:user?secret=JBSWY3DPEHPK3PXP'
    })
    api.verifyMfaEnrollment.mockResolvedValueOnce({
      status: 'error',
      code: 'MFA_LOCKED',
      message: 'Too many attempts.',
      lockedUntil: new Date(Date.now() + 200).toISOString()
    })

    render(<EnterpriseLoginModal open onClose={vi.fn()} />)
    await screen.findByAltText('QR code for your authenticator app')
    const input = screen.getByLabelText('2. Enter the 6-digit code from the app')
    fireEvent.change(input, { target: { value: '123456' } })
    fireEvent.click(screen.getByRole('button', { name: 'Verify and turn on' }))

    await waitFor(() => expect(screen.getByText(/Too many attempts/)).toBeInTheDocument())
    expect(input).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Verify and turn on' })).toBeDisabled()

    await waitFor(() => expect(input).not.toBeDisabled(), { timeout: 1000 })
    expect(screen.queryByText(/Too many attempts/)).not.toBeInTheDocument()
  })

  it('locks recovery code entry on MFA_LOCKED and re-enables it after the pause', async () => {
    setStep({ step: 'mfa_code', factors: [{ id: 'factor-1', friendlyName: null }] })
    api.verifyRecoveryCode.mockResolvedValueOnce({
      status: 'error',
      code: 'MFA_LOCKED',
      message: 'Too many attempts.',
      lockedUntil: new Date(Date.now() + 200).toISOString()
    })

    render(<EnterpriseLoginModal open onClose={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: 'Use a recovery code' }))
    const input = screen.getByLabelText('Recovery code')
    fireEvent.change(input, { target: { value: 'abcd-1234' } })
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))

    await waitFor(() => expect(screen.getByText(/Too many attempts/)).toBeInTheDocument())
    expect(input).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Continue' })).toBeDisabled()

    await waitFor(() => expect(input).not.toBeDisabled(), { timeout: 1000 })
    expect(screen.queryByText(/Too many attempts/)).not.toBeInTheDocument()
  })
})

describe('EnterpriseLoginModal — remaining screen events (login window)', () => {
  const enrollment = {
    status: 'ok' as const,
    factorId: 'factor-new',
    qrCode: 'data:image/svg+xml;base64,PHN2Zy8+',
    secret: 'JBSWY3DPEHPK3PXP',
    uri: 'otpauth://totp/20x:user?secret=JBSWY3DPEHPK3PXP'
  }

  it('shows a network error on the code screen and lets the user verify again', async () => {
    const onClose = vi.fn()
    setStep({ step: 'mfa_code', factors: [{ id: 'factor-1', friendlyName: null }] })
    api.verifyMfaCode
      .mockRejectedValueOnce(new Error('Network request failed'))
      .mockResolvedValueOnce({ status: 'ok' })
    api.selectTenant.mockResolvedValueOnce({
      status: 'ok',
      token: 'jwt',
      tenant: { id: 'tenant-1', name: 'Peakflo' }
    })

    render(<EnterpriseLoginModal open onClose={onClose} />)
    const input = screen.getByLabelText('6-digit code')
    fireEvent.change(input, { target: { value: '123456' } })
    await waitFor(() => expect(screen.getByText('Network request failed')).toBeInTheDocument())
    expect(screen.getByText('Two-factor authentication')).toBeInTheDocument()
    expect(input).toHaveValue('')
    expect(onClose).not.toHaveBeenCalled()

    fireEvent.change(input, { target: { value: '654321' } })
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
  })

  it('validates recovery code input locally, shows server attempts, and keeps the step on a network error', async () => {
    setStep({ step: 'mfa_code', factors: [{ id: 'factor-1', friendlyName: null }] })
    api.verifyRecoveryCode
      .mockResolvedValueOnce({
        status: 'error',
        code: 'INVALID_CODE',
        message: 'Invalid recovery code.',
        attemptsRemaining: 1
      })
      .mockRejectedValueOnce(new Error('Network request failed'))

    render(<EnterpriseLoginModal open onClose={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: 'Use a recovery code' }))
    expect(screen.getByRole('button', { name: 'Continue' })).toBeDisabled()
    expect(api.verifyRecoveryCode).not.toHaveBeenCalled()

    const input = screen.getByLabelText('Recovery code')
    fireEvent.change(input, { target: { value: 'abcd-1234' } })
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    await waitFor(() =>
      expect(screen.getByText('That recovery code is not valid. 1 attempt left before a 15-minute pause.')).toBeInTheDocument()
    )
    expect(screen.getByText('Recovery code')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    await waitFor(() => expect(screen.getByText('Network request failed')).toBeInTheDocument())
    expect(screen.getByLabelText('Recovery code')).toBeInTheDocument()
    expect(api.verifyRecoveryCode).toHaveBeenCalledTimes(2)
  })

  it('returns to the sign-in form when recovery verification loses the session', async () => {
    setStep({ step: 'mfa_code', factors: [{ id: 'factor-1', friendlyName: null }] })
    api.verifyRecoveryCode.mockResolvedValueOnce({
      status: 'error',
      code: null,
      message: 'Not authenticated — please sign in first'
    })

    render(<EnterpriseLoginModal open onClose={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: 'Use a recovery code' }))
    fireEvent.change(screen.getByLabelText('Recovery code'), { target: { value: 'abcd-1234' } })
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    await waitFor(() =>
      expect(screen.getByText('Your sign-in expired. Sign in again.')).toBeInTheDocument()
    )
    expect(screen.getByLabelText('Email')).toBeInTheDocument()
    expect(screen.queryByText('Two-factor authentication')).not.toBeInTheDocument()
  })

  it('cancels recovery code entry and signs the fresh sign-in out', async () => {
    const onClose = vi.fn()
    setStep({ step: 'mfa_code', factors: [{ id: 'factor-1', friendlyName: null }] })
    render(<EnterpriseLoginModal open onClose={onClose} />)
    fireEvent.click(screen.getByRole('button', { name: 'Use a recovery code' }))
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
    expect(api.logout).toHaveBeenCalledTimes(1)
    expect(useEnterpriseStore.getState().authStep).toBeNull()
  })

  it('ignores window close and Escape while recovery verification is in flight', async () => {
    const onClose = vi.fn()
    const pending = deferred<{ status: 'error'; code: string; message: string }>()
    setStep({ step: 'mfa_code', factors: [{ id: 'factor-1', friendlyName: null }] })
    api.verifyRecoveryCode.mockReturnValueOnce(pending.promise)
    render(<EnterpriseLoginModal open onClose={onClose} />)
    fireEvent.click(screen.getByRole('button', { name: 'Use a recovery code' }))
    fireEvent.change(screen.getByLabelText('Recovery code'), { target: { value: 'abcd-1234' } })
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    await waitFor(() => expect(api.verifyRecoveryCode).toHaveBeenCalledTimes(1))

    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    fireEvent.keyDown(document, { key: 'Escape' })
    await act(async () => {})
    expect(onClose).not.toHaveBeenCalled()
    expect(api.logout).not.toHaveBeenCalled()
    expect(screen.getByLabelText('Recovery code')).toBeInTheDocument()

    await act(async () =>
      pending.resolve({ status: 'error', code: 'INVALID_CODE', message: 'Invalid recovery code.' })
    )
    await waitFor(() => expect(screen.getByText('That recovery code is not valid.')).toBeInTheDocument())
  })

  it('shows a setup start network error, retries, and validates setup code entry', async () => {
    setStep({ step: 'mfa_setup', message: 'Set up two-factor authentication.' })
    api.enrollMfa
      .mockRejectedValueOnce(new Error('Network request failed'))
      .mockResolvedValueOnce(enrollment)
    api.verifyMfaEnrollment.mockResolvedValueOnce({
      status: 'error',
      code: 'INVALID_CODE',
      message: 'Invalid code.',
      attemptsRemaining: 2
    })

    render(<EnterpriseLoginModal open onClose={vi.fn()} />)
    await waitFor(() => expect(screen.getByText('Network request failed')).toBeInTheDocument())
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    await screen.findByAltText('QR code for your authenticator app')

    fireEvent.click(screen.getByRole('button', { name: 'Verify and turn on' }))
    expect(screen.getByText('Enter the 6-digit code from your app.')).toBeInTheDocument()
    expect(api.verifyMfaEnrollment).not.toHaveBeenCalled()

    fireEvent.change(screen.getByLabelText('2. Enter the 6-digit code from the app'), {
      target: { value: '123456' }
    })
    fireEvent.click(screen.getByRole('button', { name: 'Verify and turn on' }))
    await waitFor(() =>
      expect(screen.getByText('Invalid code. 2 attempts left before a 15-minute pause.')).toBeInTheDocument()
    )
    expect(screen.getByAltText('QR code for your authenticator app')).toBeInTheDocument()
    expect(screen.getByLabelText('2. Enter the 6-digit code from the app')).toHaveValue('')
  })

  it('returns to the sign-in form when setup verification loses the session', async () => {
    setStep({ step: 'mfa_setup', message: 'Set up two-factor authentication.' })
    api.enrollMfa.mockResolvedValueOnce(enrollment)
    api.verifyMfaEnrollment.mockResolvedValueOnce({
      status: 'error',
      code: null,
      message: 'Session expired — please sign in again'
    })

    render(<EnterpriseLoginModal open onClose={vi.fn()} />)
    await screen.findByAltText('QR code for your authenticator app')
    fireEvent.change(screen.getByLabelText('2. Enter the 6-digit code from the app'), {
      target: { value: '123456' }
    })
    fireEvent.click(screen.getByRole('button', { name: 'Verify and turn on' }))
    await waitFor(() =>
      expect(screen.getByText('Your sign-in expired. Sign in again.')).toBeInTheDocument()
    )
    expect(screen.getByLabelText('Email')).toBeInTheDocument()
    expect(screen.queryByText('Set up two-factor authentication')).not.toBeInTheDocument()
  })

  it('cancels setup and signs the fresh sign-in out', async () => {
    const onClose = vi.fn()
    setStep({ step: 'mfa_setup', message: 'Set up two-factor authentication.' })
    api.enrollMfa.mockResolvedValueOnce(enrollment)
    render(<EnterpriseLoginModal open onClose={onClose} />)
    await screen.findByAltText('QR code for your authenticator app')
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
    expect(api.logout).toHaveBeenCalledTimes(1)
    expect(useEnterpriseStore.getState().authStep).toBeNull()
  })

  it('ignores window close and Escape while setup start and verification are in flight', async () => {
    const onClose = vi.fn()
    const pendingEnroll = deferred<typeof enrollment>()
    const pendingVerify = deferred<{ status: 'error'; code: string; message: string }>()
    setStep({ step: 'mfa_setup', message: 'Set up two-factor authentication.' })
    api.enrollMfa.mockReturnValueOnce(pendingEnroll.promise)
    api.verifyMfaEnrollment.mockReturnValueOnce(pendingVerify.promise)

    render(<EnterpriseLoginModal open onClose={onClose} />)
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    fireEvent.keyDown(document, { key: 'Escape' })
    await act(async () => {})
    expect(onClose).not.toHaveBeenCalled()
    expect(api.logout).not.toHaveBeenCalled()

    await act(async () => pendingEnroll.resolve(enrollment))
    await screen.findByAltText('QR code for your authenticator app')
    fireEvent.change(screen.getByLabelText('2. Enter the 6-digit code from the app'), {
      target: { value: '123456' }
    })
    fireEvent.click(screen.getByRole('button', { name: 'Verify and turn on' }))
    await waitFor(() => expect(api.verifyMfaEnrollment).toHaveBeenCalledTimes(1))
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    fireEvent.keyDown(document, { key: 'Escape' })
    await act(async () => {})
    expect(onClose).not.toHaveBeenCalled()
    expect(api.logout).not.toHaveBeenCalled()
    expect(screen.getByAltText('QR code for your authenticator app')).toBeInTheDocument()

    await act(async () =>
      pendingVerify.resolve({ status: 'error', code: 'INVALID_CODE', message: 'Invalid code.' })
    )
    await waitFor(() =>
      expect(screen.getByText(/That code did not match\./)).toBeInTheDocument()
    )
  })

  it('returns to the sign-in form when recovery codes Done loses the session', async () => {
    setStep({ step: 'mfa_setup', tenantId: 'tenant-1' })
    useEnterpriseStore.setState({
      recoveryCodes: ['abcd-1234', 'efgh-5678'],
      recoveryCodesSaved: true
    })
    api.selectTenant.mockRejectedValueOnce(new Error('Not authenticated — please sign in first'))

    render(<EnterpriseLoginModal open onClose={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: 'Done' }))
    await waitFor(() =>
      expect(screen.getByText('Your sign-in expired. Sign in again.')).toBeInTheDocument()
    )
    expect(screen.getByLabelText('Email')).toBeInTheDocument()
    expect(screen.queryByText('Save your recovery codes')).not.toBeInTheDocument()
  })

  it('ignores window close and Escape while recovery codes Done is in flight', async () => {
    const onClose = vi.fn()
    const pending = deferred<{ status: 'ok'; token: string; tenant: { id: string; name: string } }>()
    setStep({ step: 'mfa_setup', tenantId: 'tenant-1' })
    useEnterpriseStore.setState({
      recoveryCodes: ['abcd-1234', 'efgh-5678'],
      recoveryCodesSaved: true
    })
    api.selectTenant.mockReturnValueOnce(pending.promise)

    render(<EnterpriseLoginModal open onClose={onClose} />)
    fireEvent.click(screen.getByRole('button', { name: 'Done' }))
    await waitFor(() => expect(api.selectTenant).toHaveBeenCalledTimes(1))
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    fireEvent.keyDown(document, { key: 'Escape' })
    await act(async () => {})
    expect(onClose).not.toHaveBeenCalled()
    expect(api.logout).not.toHaveBeenCalled()
    expect(useEnterpriseStore.getState().authStep?.step).toBe('mfa_setup')

    await act(async () =>
      pending.resolve({ status: 'ok', token: 'jwt', tenant: { id: 'tenant-1', name: 'Peakflo' } })
    )
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
  })

  it('shows server password errors and a network error on the password screen without losing the form', async () => {
    setStep({ step: 'password_change', message: 'Your password has expired.' })
    api.changePassword
      .mockResolvedValueOnce({
        status: 'error',
        code: 'CURRENT_PASSWORD_INVALID',
        message: 'Current password is incorrect.'
      })
      .mockRejectedValueOnce(new Error('Network request failed'))

    render(<EnterpriseLoginModal open onClose={vi.fn()} />)
    fireEvent.change(screen.getByLabelText('Current password'), { target: { value: 'wrong-password' } })
    fireEvent.change(screen.getByLabelText('New password'), {
      target: { value: 'CorrectHorseBattery1' }
    })
    fireEvent.change(screen.getByLabelText('Confirm new password'), {
      target: { value: 'CorrectHorseBattery1' }
    })
    fireEvent.click(screen.getByRole('button', { name: 'Change password' }))
    await waitFor(() =>
      expect(screen.getByText('Your current password is not correct.')).toBeInTheDocument()
    )
    expect(screen.getByLabelText('Current password')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Change password' }))
    await waitFor(() => expect(screen.getByText('Network request failed')).toBeInTheDocument())
    expect(screen.getByLabelText('New password')).toHaveValue('CorrectHorseBattery1')
    expect(screen.getByRole('button', { name: 'Change password' })).toBeInTheDocument()
  })

  it('returns to the sign-in form when password change loses the session', async () => {
    setStep({ step: 'password_change', message: 'Your password has expired.' })
    api.changePassword.mockResolvedValueOnce({
      status: 'error',
      code: null,
      message: 'Session expired — please sign in again'
    })

    render(<EnterpriseLoginModal open onClose={vi.fn()} />)
    fireEvent.change(screen.getByLabelText('Current password'), { target: { value: 'old-password' } })
    fireEvent.change(screen.getByLabelText('New password'), {
      target: { value: 'CorrectHorseBattery1' }
    })
    fireEvent.change(screen.getByLabelText('Confirm new password'), {
      target: { value: 'CorrectHorseBattery1' }
    })
    fireEvent.click(screen.getByRole('button', { name: 'Change password' }))
    await waitFor(() =>
      expect(screen.getByText('Your sign-in expired. Sign in again.')).toBeInTheDocument()
    )
    expect(screen.getByLabelText('Email')).toBeInTheDocument()
    expect(screen.queryByLabelText('Current password')).not.toBeInTheDocument()
  })

  it('ignores window close and Escape while password change is in flight', async () => {
    const onClose = vi.fn()
    const pending = deferred<{ status: 'error'; code: string; message: string }>()
    setStep({ step: 'password_change', message: 'Your password has expired.' })
    api.changePassword.mockReturnValueOnce(pending.promise)
    render(<EnterpriseLoginModal open onClose={onClose} />)
    fireEvent.change(screen.getByLabelText('Current password'), { target: { value: 'old-password' } })
    fireEvent.change(screen.getByLabelText('New password'), {
      target: { value: 'CorrectHorseBattery1' }
    })
    fireEvent.change(screen.getByLabelText('Confirm new password'), {
      target: { value: 'CorrectHorseBattery1' }
    })
    fireEvent.click(screen.getByRole('button', { name: 'Change password' }))
    await waitFor(() => expect(api.changePassword).toHaveBeenCalledTimes(1))

    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    fireEvent.keyDown(document, { key: 'Escape' })
    await act(async () => {})
    expect(onClose).not.toHaveBeenCalled()
    expect(api.logout).not.toHaveBeenCalled()
    expect(screen.getByLabelText('Current password')).toBeInTheDocument()

    await act(async () =>
      pending.resolve({ status: 'error', code: 'CURRENT_PASSWORD_INVALID', message: 'Current password is incorrect.' })
    )
    await waitFor(() =>
      expect(screen.getByText('Your current password is not correct.')).toBeInTheDocument()
    )
  })

  it('cancels password change and signs the fresh sign-in out', async () => {
    const onClose = vi.fn()
    setStep({ step: 'password_change', message: 'Your password has expired.' })
    render(<EnterpriseLoginModal open onClose={onClose} />)
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
    expect(api.logout).toHaveBeenCalledTimes(1)
    expect(useEnterpriseStore.getState().authStep).toBeNull()
  })

  it('shows retry-only after an unconfirmed Continue network error and retries the continuation', async () => {
    const onClose = vi.fn()
    setStep({ step: 'password_change', message: 'Your password has expired.' })
    api.changePassword.mockResolvedValueOnce({
      status: 'ok',
      passwordStatus: 'unconfirmed',
      message: 'We could not confirm the change yet.'
    })
    api.selectTenant
      .mockRejectedValueOnce(new Error('Network request failed'))
      .mockResolvedValueOnce({
        status: 'ok',
        token: 'jwt',
        tenant: { id: 'tenant-1', name: 'Peakflo' }
      })

    render(<EnterpriseLoginModal open onClose={onClose} />)
    fireEvent.change(screen.getByLabelText('Current password'), { target: { value: 'old-password' } })
    fireEvent.change(screen.getByLabelText('New password'), {
      target: { value: 'CorrectHorseBattery1' }
    })
    fireEvent.change(screen.getByLabelText('Confirm new password'), {
      target: { value: 'CorrectHorseBattery1' }
    })
    fireEvent.click(screen.getByRole('button', { name: 'Change password' }))
    await waitFor(() =>
      expect(screen.getByText('We could not confirm the change yet.')).toBeInTheDocument()
    )
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    await waitFor(() => expect(screen.getByText('Network request failed')).toBeInTheDocument())
    expect(screen.queryByRole('button', { name: 'Continue' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
    expect(api.changePassword).toHaveBeenCalledTimes(1)
  })

  it('returns to the sign-in form when unconfirmed Continue loses the session', async () => {
    setStep({ step: 'password_change', message: 'Your password has expired.' })
    api.changePassword.mockResolvedValueOnce({
      status: 'ok',
      passwordStatus: 'unconfirmed',
      message: 'We could not confirm the change yet.'
    })
    api.selectTenant.mockRejectedValueOnce(new Error('Not authenticated — please sign in first'))

    render(<EnterpriseLoginModal open onClose={vi.fn()} />)
    fireEvent.change(screen.getByLabelText('Current password'), { target: { value: 'old-password' } })
    fireEvent.change(screen.getByLabelText('New password'), {
      target: { value: 'CorrectHorseBattery1' }
    })
    fireEvent.change(screen.getByLabelText('Confirm new password'), {
      target: { value: 'CorrectHorseBattery1' }
    })
    fireEvent.click(screen.getByRole('button', { name: 'Change password' }))
    await waitFor(() =>
      expect(screen.getByText('We could not confirm the change yet.')).toBeInTheDocument()
    )
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    await waitFor(() =>
      expect(screen.getByText('Your sign-in expired. Sign in again.')).toBeInTheDocument()
    )
    expect(screen.getByLabelText('Email')).toBeInTheDocument()
    expect(screen.queryByText('We could not confirm the change yet.')).not.toBeInTheDocument()
  })

  it('ignores window close and Escape while unconfirmed Continue is in flight', async () => {
    const onClose = vi.fn()
    const pending = deferred<{ status: 'ok'; token: string; tenant: { id: string; name: string } }>()
    setStep({ step: 'password_change', message: 'Your password has expired.' })
    api.changePassword.mockResolvedValueOnce({
      status: 'ok',
      passwordStatus: 'unconfirmed',
      message: 'We could not confirm the change yet.'
    })
    api.selectTenant.mockReturnValueOnce(pending.promise)

    render(<EnterpriseLoginModal open onClose={onClose} />)
    fireEvent.change(screen.getByLabelText('Current password'), { target: { value: 'old-password' } })
    fireEvent.change(screen.getByLabelText('New password'), {
      target: { value: 'CorrectHorseBattery1' }
    })
    fireEvent.change(screen.getByLabelText('Confirm new password'), {
      target: { value: 'CorrectHorseBattery1' }
    })
    fireEvent.click(screen.getByRole('button', { name: 'Change password' }))
    await waitFor(() =>
      expect(screen.getByText('We could not confirm the change yet.')).toBeInTheDocument()
    )
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    await waitFor(() => expect(api.selectTenant).toHaveBeenCalledTimes(1))
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    fireEvent.keyDown(document, { key: 'Escape' })
    await act(async () => {})
    expect(onClose).not.toHaveBeenCalled()
    expect(api.logout).not.toHaveBeenCalled()
    expect(screen.getByText('We could not confirm the change yet.')).toBeInTheDocument()

    await act(async () =>
      pending.resolve({ status: 'ok', token: 'jwt', tenant: { id: 'tenant-1', name: 'Peakflo' } })
    )
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
  })

  it('cancels the unconfirmed password screen and signs the fresh sign-in out', async () => {
    const onClose = vi.fn()
    setStep({ step: 'password_change', message: 'Your password has expired.' })
    api.changePassword.mockResolvedValueOnce({
      status: 'ok',
      passwordStatus: 'unconfirmed',
      message: 'We could not confirm the change yet.'
    })
    render(<EnterpriseLoginModal open onClose={onClose} />)
    fireEvent.change(screen.getByLabelText('Current password'), { target: { value: 'old-password' } })
    fireEvent.change(screen.getByLabelText('New password'), {
      target: { value: 'CorrectHorseBattery1' }
    })
    fireEvent.change(screen.getByLabelText('Confirm new password'), {
      target: { value: 'CorrectHorseBattery1' }
    })
    fireEvent.click(screen.getByRole('button', { name: 'Change password' }))
    await waitFor(() =>
      expect(screen.getByText('We could not confirm the change yet.')).toBeInTheDocument()
    )
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
    expect(api.logout).toHaveBeenCalledTimes(1)
    expect(useEnterpriseStore.getState().authStep).toBeNull()
  })
})

describe('EnterpriseStepPrompt — remaining screen events (refresh window)', () => {
  function setRefreshStep(partial: Partial<EnterpriseAuthStepState> & Pick<EnterpriseAuthStepState, 'step'>) {
    useEnterpriseStore.setState({
      isAuthenticated: true,
      userEmail: 'user@peakflo.co',
      currentTenant: { id: 'tenant-1', name: 'Peakflo' },
      stepPromptOpen: true,
      authStep: {
        message: '',
        factors: [],
        tenantId: 'tenant-1',
        origin: 'refresh',
        source: 'refresh',
        ...partial
      }
    })
  }

  const enrollment = {
    status: 'ok' as const,
    factorId: 'factor-new',
    qrCode: 'data:image/svg+xml;base64,PHN2Zy8+',
    secret: 'JBSWY3DPEHPK3PXP',
    uri: 'otpauth://totp/20x:user?secret=JBSWY3DPEHPK3PXP'
  }

  it('shows code attempts and a network error on the refresh prompt, then closes after a successful retry', async () => {
    setRefreshStep({ step: 'mfa_code', factors: [{ id: 'factor-1', friendlyName: null }] })
    api.verifyMfaCode
      .mockResolvedValueOnce({
        status: 'error',
        code: 'INVALID_CODE',
        message: 'Invalid code.',
        attemptsRemaining: 2
      })
      .mockRejectedValueOnce(new Error('Network request failed'))
      .mockResolvedValueOnce({ status: 'ok' })
    api.selectTenant.mockResolvedValueOnce({
      status: 'ok',
      token: 'jwt',
      tenant: { id: 'tenant-1', name: 'Peakflo' }
    })

    render(<EnterpriseStepPrompt />)
    const input = screen.getByLabelText('6-digit code')
    fireEvent.change(input, { target: { value: '123456' } })
    await waitFor(() =>
      expect(screen.getByText('Invalid code. 2 attempts left before a 15-minute pause.')).toBeInTheDocument()
    )
    expect(useEnterpriseStore.getState().isAuthenticated).toBe(true)
    expect(useEnterpriseStore.getState().stepPromptOpen).toBe(true)

    fireEvent.change(input, { target: { value: '654321' } })
    await waitFor(() => expect(screen.getByText('Network request failed')).toBeInTheDocument())
    expect(useEnterpriseStore.getState().stepPromptOpen).toBe(true)

    fireEvent.change(input, { target: { value: '111111' } })
    await waitFor(() => expect(useEnterpriseStore.getState().stepPromptOpen).toBe(false))
    expect(useEnterpriseStore.getState().authStep).toBeNull()
    expect(useEnterpriseStore.getState().isAuthenticated).toBe(true)
    expect(api.dismissStepPrompt).toHaveBeenCalled()
  })

  it('locks code entry on the refresh prompt and re-enables it after the pause', async () => {
    setRefreshStep({ step: 'mfa_code', factors: [{ id: 'factor-1', friendlyName: null }] })
    api.verifyMfaCode.mockResolvedValueOnce({
      status: 'error',
      code: 'MFA_LOCKED',
      message: 'Too many attempts.',
      lockedUntil: new Date(Date.now() + 200).toISOString()
    })

    render(<EnterpriseStepPrompt />)
    const input = screen.getByLabelText('6-digit code')
    fireEvent.change(input, { target: { value: '000000' } })
    await waitFor(() => expect(screen.getByText(/Too many attempts/)).toBeInTheDocument())
    expect(input).toBeDisabled()
    await waitFor(() => expect(input).not.toBeDisabled(), { timeout: 1000 })
    expect(screen.queryByText(/Too many attempts/)).not.toBeInTheDocument()
    expect(useEnterpriseStore.getState().stepPromptOpen).toBe(true)
    expect(useEnterpriseStore.getState().isAuthenticated).toBe(true)
  })

  it('closes the refresh prompt and signs out when code verification loses the session', async () => {
    setRefreshStep({ step: 'mfa_code', factors: [{ id: 'factor-1', friendlyName: null }] })
    api.verifyMfaCode.mockResolvedValueOnce({
      status: 'error',
      code: null,
      message: 'Session expired — please sign in again'
    })

    render(<EnterpriseStepPrompt />)
    fireEvent.change(screen.getByLabelText('6-digit code'), { target: { value: '123456' } })
    await waitFor(() => expect(useEnterpriseStore.getState().stepPromptOpen).toBe(false))
    expect(screen.queryByText('Two-factor authentication')).not.toBeInTheDocument()
    expect(useEnterpriseStore.getState().authStep).toBeNull()
    expect(useEnterpriseStore.getState().isAuthenticated).toBe(false)
    expect(useEnterpriseStore.getState().error).toBe('Your sign-in expired. Sign in again.')
  })

  it('shows retry-only after an accepted code hits a 503 on the refresh prompt', async () => {
    setRefreshStep({ step: 'mfa_code', factors: [{ id: 'factor-1', friendlyName: null }] })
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

    render(<EnterpriseStepPrompt />)
    fireEvent.change(screen.getByLabelText('6-digit code'), { target: { value: '123456' } })
    await waitFor(() =>
      expect(screen.getByText('Sign-in checks are temporarily unavailable. Try again.')).toBeInTheDocument()
    )
    expect(screen.queryByLabelText('6-digit code')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument()
    expect(useEnterpriseStore.getState().stepPromptOpen).toBe(true)

    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    await waitFor(() => expect(useEnterpriseStore.getState().stepPromptOpen).toBe(false))
    expect(useEnterpriseStore.getState().isAuthenticated).toBe(true)
    expect(api.verifyMfaCode).toHaveBeenCalledTimes(1)
  })

  it('validates recovery code input, shows attempts, network errors, and lockout on the refresh prompt', async () => {
    setRefreshStep({ step: 'mfa_code', factors: [{ id: 'factor-1', friendlyName: null }] })
    api.verifyRecoveryCode
      .mockResolvedValueOnce({
        status: 'error',
        code: 'INVALID_CODE',
        message: 'Invalid recovery code.',
        attemptsRemaining: 1
      })
      .mockRejectedValueOnce(new Error('Network request failed'))
      .mockResolvedValueOnce({
        status: 'error',
        code: 'MFA_LOCKED',
        message: 'Too many attempts.',
        lockedUntil: new Date(Date.now() + 200).toISOString()
      })

    render(<EnterpriseStepPrompt />)
    fireEvent.click(screen.getByRole('button', { name: 'Use a recovery code' }))
    expect(screen.getByRole('button', { name: 'Continue' })).toBeDisabled()
    expect(api.verifyRecoveryCode).not.toHaveBeenCalled()

    const input = screen.getByLabelText('Recovery code')
    fireEvent.change(input, { target: { value: 'abcd-1234' } })
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    await waitFor(() =>
      expect(screen.getByText('That recovery code is not valid. 1 attempt left before a 15-minute pause.')).toBeInTheDocument()
    )
    expect(useEnterpriseStore.getState().stepPromptOpen).toBe(true)

    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    await waitFor(() => expect(screen.getByText('Network request failed')).toBeInTheDocument())
    expect(screen.getByLabelText('Recovery code')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    await waitFor(() => expect(screen.getByText(/Too many attempts/)).toBeInTheDocument())
    expect(input).toBeDisabled()
    await waitFor(() => expect(input).not.toBeDisabled(), { timeout: 1000 })
    expect(useEnterpriseStore.getState().stepPromptOpen).toBe(true)
    expect(useEnterpriseStore.getState().isAuthenticated).toBe(true)
  })

  it('closes the refresh prompt and signs out when recovery verification loses the session', async () => {
    setRefreshStep({ step: 'mfa_code', factors: [{ id: 'factor-1', friendlyName: null }] })
    api.verifyRecoveryCode.mockResolvedValueOnce({
      status: 'error',
      code: null,
      message: 'Not authenticated — please sign in first'
    })

    render(<EnterpriseStepPrompt />)
    fireEvent.click(screen.getByRole('button', { name: 'Use a recovery code' }))
    fireEvent.change(screen.getByLabelText('Recovery code'), { target: { value: 'abcd-1234' } })
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    await waitFor(() => expect(useEnterpriseStore.getState().stepPromptOpen).toBe(false))
    expect(useEnterpriseStore.getState().authStep).toBeNull()
    expect(useEnterpriseStore.getState().isAuthenticated).toBe(false)
    expect(screen.queryByText('Two-factor authentication')).not.toBeInTheDocument()
  })

  it('cancels recovery code entry on the refresh prompt without signing out', async () => {
    setRefreshStep({ step: 'mfa_code', factors: [{ id: 'factor-1', friendlyName: null }] })
    render(<EnterpriseStepPrompt />)
    fireEvent.click(screen.getByRole('button', { name: 'Use a recovery code' }))
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(api.dismissStepPrompt).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(useEnterpriseStore.getState().stepPromptOpen).toBe(false))
    expect(useEnterpriseStore.getState().authStep).toBeNull()
    expect(useEnterpriseStore.getState().isAuthenticated).toBe(true)
    expect(api.logout).not.toHaveBeenCalled()
  })

  it('closes the code prompt with Escape without signing out', async () => {
    setRefreshStep({ step: 'mfa_code', factors: [{ id: 'factor-1', friendlyName: null }] })
    render(<EnterpriseStepPrompt />)
    fireEvent.keyDown(document, { key: 'Escape' })
    await waitFor(() => expect(api.dismissStepPrompt).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(useEnterpriseStore.getState().stepPromptOpen).toBe(false))
    expect(useEnterpriseStore.getState().isAuthenticated).toBe(true)
    expect(api.logout).not.toHaveBeenCalled()
  })

  it('ignores window X and Escape while recovery verification is in flight on the refresh prompt', async () => {
    const pending = deferred<{ status: 'error'; code: string; message: string }>()
    setRefreshStep({ step: 'mfa_code', factors: [{ id: 'factor-1', friendlyName: null }] })
    api.verifyRecoveryCode.mockReturnValueOnce(pending.promise)
    render(<EnterpriseStepPrompt />)
    fireEvent.click(screen.getByRole('button', { name: 'Use a recovery code' }))
    fireEvent.change(screen.getByLabelText('Recovery code'), { target: { value: 'abcd-1234' } })
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    await waitFor(() => expect(api.verifyRecoveryCode).toHaveBeenCalledTimes(1))

    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    fireEvent.keyDown(document, { key: 'Escape' })
    await act(async () => {})
    expect(useEnterpriseStore.getState().stepPromptOpen).toBe(true)
    expect(useEnterpriseStore.getState().isAuthenticated).toBe(true)
    expect(api.dismissStepPrompt).not.toHaveBeenCalled()
    expect(api.logout).not.toHaveBeenCalled()

    await act(async () =>
      pending.resolve({ status: 'error', code: 'INVALID_CODE', message: 'Invalid recovery code.' })
    )
    await waitFor(() => expect(screen.getByText('That recovery code is not valid.')).toBeInTheDocument())
  })

  it('shows a setup start network error, retries, and validates setup code entry on the refresh prompt', async () => {
    setRefreshStep({ step: 'mfa_setup', message: 'Set up two-factor authentication.' })
    api.enrollMfa
      .mockRejectedValueOnce(new Error('Network request failed'))
      .mockResolvedValueOnce(enrollment)
    api.verifyMfaEnrollment.mockResolvedValueOnce({
      status: 'error',
      code: 'INVALID_CODE',
      message: 'Invalid code.',
      attemptsRemaining: 2
    })

    render(<EnterpriseStepPrompt />)
    await waitFor(() => expect(screen.getByText('Network request failed')).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    await screen.findByAltText('QR code for your authenticator app')

    fireEvent.click(screen.getByRole('button', { name: 'Verify and turn on' }))
    expect(screen.getByText('Enter the 6-digit code from your app.')).toBeInTheDocument()
    expect(api.verifyMfaEnrollment).not.toHaveBeenCalled()

    fireEvent.change(screen.getByLabelText('2. Enter the 6-digit code from the app'), {
      target: { value: '123456' }
    })
    fireEvent.click(screen.getByRole('button', { name: 'Verify and turn on' }))
    await waitFor(() =>
      expect(screen.getByText('Invalid code. 2 attempts left before a 15-minute pause.')).toBeInTheDocument()
    )
    expect(screen.getByAltText('QR code for your authenticator app')).toBeInTheDocument()
    expect(useEnterpriseStore.getState().stepPromptOpen).toBe(true)
    expect(useEnterpriseStore.getState().isAuthenticated).toBe(true)
  })

  it('closes the refresh prompt and signs out when setup verification loses the session', async () => {
    setRefreshStep({ step: 'mfa_setup', message: 'Set up two-factor authentication.' })
    api.enrollMfa.mockResolvedValueOnce(enrollment)
    api.verifyMfaEnrollment.mockResolvedValueOnce({
      status: 'error',
      code: null,
      message: 'Session expired — please sign in again'
    })

    render(<EnterpriseStepPrompt />)
    await screen.findByAltText('QR code for your authenticator app')
    fireEvent.change(screen.getByLabelText('2. Enter the 6-digit code from the app'), {
      target: { value: '123456' }
    })
    fireEvent.click(screen.getByRole('button', { name: 'Verify and turn on' }))
    await waitFor(() => expect(useEnterpriseStore.getState().stepPromptOpen).toBe(false))
    expect(useEnterpriseStore.getState().isAuthenticated).toBe(false)
    expect(useEnterpriseStore.getState().authStep).toBeNull()
    expect(screen.queryByText('Set up two-factor authentication')).not.toBeInTheDocument()
  })

  it('cancels setup on the refresh prompt without signing out', async () => {
    setRefreshStep({ step: 'mfa_setup', message: 'Set up two-factor authentication.' })
    api.enrollMfa.mockResolvedValueOnce(enrollment)
    render(<EnterpriseStepPrompt />)
    await screen.findByAltText('QR code for your authenticator app')
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(api.dismissStepPrompt).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(useEnterpriseStore.getState().stepPromptOpen).toBe(false))
    expect(useEnterpriseStore.getState().isAuthenticated).toBe(true)
    expect(api.logout).not.toHaveBeenCalled()
  })

  it('ignores window X and Escape while setup start and verification are in flight on the refresh prompt', async () => {
    const pendingEnroll = deferred<typeof enrollment>()
    const pendingVerify = deferred<{ status: 'error'; code: string; message: string }>()
    setRefreshStep({ step: 'mfa_setup', message: 'Set up two-factor authentication.' })
    api.enrollMfa.mockReturnValueOnce(pendingEnroll.promise)
    api.verifyMfaEnrollment.mockReturnValueOnce(pendingVerify.promise)

    render(<EnterpriseStepPrompt />)
    await waitFor(() => expect(api.enrollMfa).toHaveBeenCalledTimes(1))
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    fireEvent.keyDown(document, { key: 'Escape' })
    await act(async () => {})
    expect(useEnterpriseStore.getState().stepPromptOpen).toBe(true)
    expect(api.dismissStepPrompt).not.toHaveBeenCalled()

    await act(async () => pendingEnroll.resolve(enrollment))
    await screen.findByAltText('QR code for your authenticator app')
    fireEvent.change(screen.getByLabelText('2. Enter the 6-digit code from the app'), {
      target: { value: '123456' }
    })
    fireEvent.click(screen.getByRole('button', { name: 'Verify and turn on' }))
    await waitFor(() => expect(api.verifyMfaEnrollment).toHaveBeenCalledTimes(1))
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    fireEvent.keyDown(document, { key: 'Escape' })
    await act(async () => {})
    expect(useEnterpriseStore.getState().stepPromptOpen).toBe(true)
    expect(api.dismissStepPrompt).not.toHaveBeenCalled()
    expect(screen.getByAltText('QR code for your authenticator app')).toBeInTheDocument()

    await act(async () =>
      pendingVerify.resolve({ status: 'error', code: 'INVALID_CODE', message: 'Invalid code.' })
    )
    await waitFor(() =>
      expect(screen.getByText(/That code did not match\./)).toBeInTheDocument()
    )
  })

  it('shows retry-only after recovery codes Done hits a 503 on the refresh prompt, then closes on retry', async () => {
    setRefreshStep({ step: 'mfa_setup', tenantId: 'tenant-1' })
    useEnterpriseStore.setState({
      recoveryCodes: ['abcd-1234', 'efgh-5678'],
      recoveryCodesSaved: true
    })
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

    render(<EnterpriseStepPrompt />)
    fireEvent.click(screen.getByRole('button', { name: 'Done' }))
    await waitFor(() =>
      expect(screen.getByText('Sign-in checks are temporarily unavailable. Try again.')).toBeInTheDocument()
    )
    expect(screen.queryByText('Save your recovery codes')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument()
    expect(useEnterpriseStore.getState().stepPromptOpen).toBe(true)

    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    await waitFor(() => expect(useEnterpriseStore.getState().stepPromptOpen).toBe(false))
    expect(useEnterpriseStore.getState().isAuthenticated).toBe(true)
    expect(api.selectTenant).toHaveBeenCalledTimes(2)
  })

  it('closes the refresh prompt and signs out when recovery codes Done loses the session', async () => {
    setRefreshStep({ step: 'mfa_setup', tenantId: 'tenant-1' })
    useEnterpriseStore.setState({
      recoveryCodes: ['abcd-1234', 'efgh-5678'],
      recoveryCodesSaved: true
    })
    api.selectTenant.mockRejectedValueOnce(new Error('Not authenticated — please sign in first'))

    render(<EnterpriseStepPrompt />)
    fireEvent.click(screen.getByRole('button', { name: 'Done' }))
    await waitFor(() => expect(useEnterpriseStore.getState().stepPromptOpen).toBe(false))
    expect(useEnterpriseStore.getState().isAuthenticated).toBe(false)
    expect(useEnterpriseStore.getState().authStep).toBeNull()
    expect(useEnterpriseStore.getState().error).toBe('Your sign-in expired. Sign in again.')
  })

  it('ignores window X and Escape while recovery codes Done is in flight on the refresh prompt', async () => {
    const pending = deferred<{ status: 'ok'; token: string; tenant: { id: string; name: string } }>()
    setRefreshStep({ step: 'mfa_setup', tenantId: 'tenant-1' })
    useEnterpriseStore.setState({
      recoveryCodes: ['abcd-1234', 'efgh-5678'],
      recoveryCodesSaved: true
    })
    api.selectTenant.mockReturnValueOnce(pending.promise)

    render(<EnterpriseStepPrompt />)
    fireEvent.click(screen.getByRole('button', { name: 'Done' }))
    await waitFor(() => expect(api.selectTenant).toHaveBeenCalledTimes(1))
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    fireEvent.keyDown(document, { key: 'Escape' })
    await act(async () => {})
    expect(useEnterpriseStore.getState().stepPromptOpen).toBe(true)
    expect(useEnterpriseStore.getState().isAuthenticated).toBe(true)
    expect(api.dismissStepPrompt).not.toHaveBeenCalled()
    expect(api.logout).not.toHaveBeenCalled()

    await act(async () =>
      pending.resolve({ status: 'ok', token: 'jwt', tenant: { id: 'tenant-1', name: 'Peakflo' } })
    )
    await waitFor(() => expect(useEnterpriseStore.getState().stepPromptOpen).toBe(false))
    expect(useEnterpriseStore.getState().isAuthenticated).toBe(true)
  })

  it('confirms before leaving unsaved recovery codes from the refresh prompt Cancel button', async () => {
    setRefreshStep({ step: 'mfa_setup', tenantId: 'tenant-1' })
    useEnterpriseStore.setState({
      recoveryCodes: ['abcd-1234', 'efgh-5678'],
      recoveryCodesSaved: false
    })
    render(<EnterpriseStepPrompt />)
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(screen.getByText('Leave without saving your recovery codes?')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Leave anyway' }))
    await waitFor(() => expect(api.dismissStepPrompt).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(useEnterpriseStore.getState().stepPromptOpen).toBe(false))
    expect(useEnterpriseStore.getState().isAuthenticated).toBe(true)
    expect(api.logout).not.toHaveBeenCalled()
    expect(useEnterpriseStore.getState().recoveryCodes).toBeNull()
  })

  it('closes saved recovery codes from the refresh prompt without asking', async () => {
    setRefreshStep({ step: 'mfa_setup', tenantId: 'tenant-1' })
    useEnterpriseStore.setState({
      recoveryCodes: ['abcd-1234', 'efgh-5678'],
      recoveryCodesSaved: true
    })
    render(<EnterpriseStepPrompt />)
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    await waitFor(() => expect(useEnterpriseStore.getState().stepPromptOpen).toBe(false))
    expect(screen.queryByText('Leave without saving your recovery codes?')).not.toBeInTheDocument()
    expect(api.dismissStepPrompt).toHaveBeenCalledTimes(1)
    expect(useEnterpriseStore.getState().isAuthenticated).toBe(true)
    expect(api.logout).not.toHaveBeenCalled()
  })

  it('shows server password errors and a network error on the refresh prompt without losing the session', async () => {
    setRefreshStep({ step: 'password_change', message: 'Your password has expired.' })
    api.changePassword
      .mockResolvedValueOnce({
        status: 'error',
        code: 'CURRENT_PASSWORD_INVALID',
        message: 'Current password is incorrect.'
      })
      .mockRejectedValueOnce(new Error('Network request failed'))

    render(<EnterpriseStepPrompt />)
    fireEvent.change(screen.getByLabelText('Current password'), { target: { value: 'wrong-password' } })
    fireEvent.change(screen.getByLabelText('New password'), {
      target: { value: 'CorrectHorseBattery1' }
    })
    fireEvent.change(screen.getByLabelText('Confirm new password'), {
      target: { value: 'CorrectHorseBattery1' }
    })
    fireEvent.click(screen.getByRole('button', { name: 'Change password' }))
    await waitFor(() =>
      expect(screen.getByText('Your current password is not correct.')).toBeInTheDocument()
    )
    expect(screen.getByLabelText('Current password')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Change password' }))
    await waitFor(() => expect(screen.getByText('Network request failed')).toBeInTheDocument())
    expect(screen.getByLabelText('New password')).toHaveValue('CorrectHorseBattery1')
    expect(useEnterpriseStore.getState().stepPromptOpen).toBe(true)
    expect(useEnterpriseStore.getState().isAuthenticated).toBe(true)
  })

  it('closes the refresh prompt and signs out when password change loses the session', async () => {
    setRefreshStep({ step: 'password_change', message: 'Your password has expired.' })
    api.changePassword.mockResolvedValueOnce({
      status: 'error',
      code: null,
      message: 'Session expired — please sign in again'
    })

    render(<EnterpriseStepPrompt />)
    fireEvent.change(screen.getByLabelText('Current password'), { target: { value: 'old-password' } })
    fireEvent.change(screen.getByLabelText('New password'), {
      target: { value: 'CorrectHorseBattery1' }
    })
    fireEvent.change(screen.getByLabelText('Confirm new password'), {
      target: { value: 'CorrectHorseBattery1' }
    })
    fireEvent.click(screen.getByRole('button', { name: 'Change password' }))
    await waitFor(() => expect(useEnterpriseStore.getState().stepPromptOpen).toBe(false))
    expect(useEnterpriseStore.getState().isAuthenticated).toBe(false)
    expect(useEnterpriseStore.getState().authStep).toBeNull()
    expect(screen.queryByLabelText('Current password')).not.toBeInTheDocument()
  })

  it('cancels password change on the refresh prompt without signing out', async () => {
    setRefreshStep({ step: 'password_change', message: 'Your password has expired.' })
    render(<EnterpriseStepPrompt />)
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(api.dismissStepPrompt).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(useEnterpriseStore.getState().stepPromptOpen).toBe(false))
    expect(useEnterpriseStore.getState().isAuthenticated).toBe(true)
    expect(api.logout).not.toHaveBeenCalled()
  })

  it('ignores window X and Escape while password change is in flight on the refresh prompt', async () => {
    const pending = deferred<{ status: 'error'; code: string; message: string }>()
    setRefreshStep({ step: 'password_change', message: 'Your password has expired.' })
    api.changePassword.mockReturnValueOnce(pending.promise)
    render(<EnterpriseStepPrompt />)
    fireEvent.change(screen.getByLabelText('Current password'), { target: { value: 'old-password' } })
    fireEvent.change(screen.getByLabelText('New password'), {
      target: { value: 'CorrectHorseBattery1' }
    })
    fireEvent.change(screen.getByLabelText('Confirm new password'), {
      target: { value: 'CorrectHorseBattery1' }
    })
    fireEvent.click(screen.getByRole('button', { name: 'Change password' }))
    await waitFor(() => expect(api.changePassword).toHaveBeenCalledTimes(1))

    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    fireEvent.keyDown(document, { key: 'Escape' })
    await act(async () => {})
    expect(useEnterpriseStore.getState().stepPromptOpen).toBe(true)
    expect(useEnterpriseStore.getState().isAuthenticated).toBe(true)
    expect(api.dismissStepPrompt).not.toHaveBeenCalled()
    expect(screen.getByLabelText('Current password')).toBeInTheDocument()

    await act(async () =>
      pending.resolve({ status: 'error', code: 'CURRENT_PASSWORD_INVALID', message: 'Current password is incorrect.' })
    )
    await waitFor(() =>
      expect(screen.getByText('Your current password is not correct.')).toBeInTheDocument()
    )
  })

  it('shows retry-only after an unconfirmed Continue hits a 503 on the refresh prompt, then closes on retry', async () => {
    setRefreshStep({ step: 'password_change', message: 'Your password has expired.' })
    api.changePassword.mockResolvedValueOnce({
      status: 'ok',
      passwordStatus: 'unconfirmed',
      message: 'We could not confirm the change yet.'
    })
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

    render(<EnterpriseStepPrompt />)
    fireEvent.change(screen.getByLabelText('Current password'), { target: { value: 'old-password' } })
    fireEvent.change(screen.getByLabelText('New password'), {
      target: { value: 'CorrectHorseBattery1' }
    })
    fireEvent.change(screen.getByLabelText('Confirm new password'), {
      target: { value: 'CorrectHorseBattery1' }
    })
    fireEvent.click(screen.getByRole('button', { name: 'Change password' }))
    await waitFor(() =>
      expect(screen.getByText('We could not confirm the change yet.')).toBeInTheDocument()
    )
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    await waitFor(() =>
      expect(screen.getByText('Sign-in checks are temporarily unavailable. Try again.')).toBeInTheDocument()
    )
    expect(screen.queryByRole('button', { name: 'Continue' })).not.toBeInTheDocument()
    expect(screen.queryByText('We could not confirm the change yet.')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument()
    expect(useEnterpriseStore.getState().stepPromptOpen).toBe(true)

    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    await waitFor(() => expect(useEnterpriseStore.getState().stepPromptOpen).toBe(false))
    expect(useEnterpriseStore.getState().isAuthenticated).toBe(true)
    expect(api.changePassword).toHaveBeenCalledTimes(1)
  })

  it('closes the refresh prompt and signs out when unconfirmed Continue loses the session', async () => {
    setRefreshStep({ step: 'password_change', message: 'Your password has expired.' })
    api.changePassword.mockResolvedValueOnce({
      status: 'ok',
      passwordStatus: 'unconfirmed',
      message: 'We could not confirm the change yet.'
    })
    api.selectTenant.mockRejectedValueOnce(new Error('Not authenticated — please sign in first'))

    render(<EnterpriseStepPrompt />)
    fireEvent.change(screen.getByLabelText('Current password'), { target: { value: 'old-password' } })
    fireEvent.change(screen.getByLabelText('New password'), {
      target: { value: 'CorrectHorseBattery1' }
    })
    fireEvent.change(screen.getByLabelText('Confirm new password'), {
      target: { value: 'CorrectHorseBattery1' }
    })
    fireEvent.click(screen.getByRole('button', { name: 'Change password' }))
    await waitFor(() =>
      expect(screen.getByText('We could not confirm the change yet.')).toBeInTheDocument()
    )
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    await waitFor(() => expect(useEnterpriseStore.getState().stepPromptOpen).toBe(false))
    expect(useEnterpriseStore.getState().isAuthenticated).toBe(false)
    expect(useEnterpriseStore.getState().authStep).toBeNull()
  })

  it('ignores window X and Escape while unconfirmed Continue is in flight on the refresh prompt', async () => {
    const pending = deferred<{ status: 'ok'; token: string; tenant: { id: string; name: string } }>()
    setRefreshStep({ step: 'password_change', message: 'Your password has expired.' })
    api.changePassword.mockResolvedValueOnce({
      status: 'ok',
      passwordStatus: 'unconfirmed',
      message: 'We could not confirm the change yet.'
    })
    api.selectTenant.mockReturnValueOnce(pending.promise)

    render(<EnterpriseStepPrompt />)
    fireEvent.change(screen.getByLabelText('Current password'), { target: { value: 'old-password' } })
    fireEvent.change(screen.getByLabelText('New password'), {
      target: { value: 'CorrectHorseBattery1' }
    })
    fireEvent.change(screen.getByLabelText('Confirm new password'), {
      target: { value: 'CorrectHorseBattery1' }
    })
    fireEvent.click(screen.getByRole('button', { name: 'Change password' }))
    await waitFor(() =>
      expect(screen.getByText('We could not confirm the change yet.')).toBeInTheDocument()
    )
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    await waitFor(() => expect(api.selectTenant).toHaveBeenCalledTimes(1))
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    fireEvent.keyDown(document, { key: 'Escape' })
    await act(async () => {})
    expect(useEnterpriseStore.getState().stepPromptOpen).toBe(true)
    expect(useEnterpriseStore.getState().isAuthenticated).toBe(true)
    expect(api.dismissStepPrompt).not.toHaveBeenCalled()
    expect(screen.getByText('We could not confirm the change yet.')).toBeInTheDocument()

    await act(async () =>
      pending.resolve({ status: 'ok', token: 'jwt', tenant: { id: 'tenant-1', name: 'Peakflo' } })
    )
    await waitFor(() => expect(useEnterpriseStore.getState().stepPromptOpen).toBe(false))
    expect(useEnterpriseStore.getState().isAuthenticated).toBe(true)
  })

  it('cancels the unconfirmed password screen on the refresh prompt without signing out', async () => {
    setRefreshStep({ step: 'password_change', message: 'Your password has expired.' })
    api.changePassword.mockResolvedValueOnce({
      status: 'ok',
      passwordStatus: 'unconfirmed',
      message: 'We could not confirm the change yet.'
    })
    render(<EnterpriseStepPrompt />)
    fireEvent.change(screen.getByLabelText('Current password'), { target: { value: 'old-password' } })
    fireEvent.change(screen.getByLabelText('New password'), {
      target: { value: 'CorrectHorseBattery1' }
    })
    fireEvent.change(screen.getByLabelText('Confirm new password'), {
      target: { value: 'CorrectHorseBattery1' }
    })
    fireEvent.click(screen.getByRole('button', { name: 'Change password' }))
    await waitFor(() =>
      expect(screen.getByText('We could not confirm the change yet.')).toBeInTheDocument()
    )
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(api.dismissStepPrompt).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(useEnterpriseStore.getState().stepPromptOpen).toBe(false))
    expect(useEnterpriseStore.getState().isAuthenticated).toBe(true)
    expect(api.logout).not.toHaveBeenCalled()
  })
})

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('EnterpriseLoginModal — leave guards while a step is busy', () => {
  it('ignores the window X and Escape while a code verification is submitting', async () => {
    const onClose = vi.fn()
    const pending = deferred<{ status: 'ok' }>()
    setStep({ step: 'mfa_code', factors: [{ id: 'factor-1', friendlyName: null }] })
    api.verifyMfaCode.mockReturnValueOnce(pending.promise)

    render(<EnterpriseLoginModal open onClose={onClose} />)
    fireEvent.change(screen.getByLabelText('6-digit code'), { target: { value: '123456' } })
    await waitFor(() => expect(api.verifyMfaCode).toHaveBeenCalledTimes(1))

    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    fireEvent.keyDown(document, { key: 'Escape' })
    await act(async () => {})

    expect(screen.getByText('Two-factor authentication')).toBeInTheDocument()
    expect(onClose).not.toHaveBeenCalled()
    expect(api.logout).not.toHaveBeenCalled()
    expect(api.dismissStepPrompt).not.toHaveBeenCalled()

    await act(async () => pending.resolve({ status: 'ok' }))
    await waitFor(() => expect(api.selectTenant).toHaveBeenCalledTimes(1))
  })

  it('ignores the window X and Escape while the background-refresh prompt is submitting', async () => {
    const pending = deferred<{ status: 'ok' }>()
    useEnterpriseStore.setState({
      isAuthenticated: true,
      currentTenant: { id: 'tenant-1', name: 'Peakflo' },
      authStep: {
        step: 'mfa_code',
        message: '',
        factors: [{ id: 'factor-1', friendlyName: null }],
        tenantId: 'tenant-1',
        origin: 'refresh',
        source: 'refresh'
      },
      stepPromptOpen: true
    })
    api.verifyMfaCode.mockReturnValueOnce(pending.promise)
    api.selectTenant.mockResolvedValueOnce({
      status: 'ok',
      token: 'jwt',
      tenant: { id: 'tenant-1', name: 'Peakflo' }
    })

    render(<EnterpriseStepPrompt />)
    fireEvent.change(screen.getByLabelText('6-digit code'), { target: { value: '123456' } })
    await waitFor(() => expect(api.verifyMfaCode).toHaveBeenCalledTimes(1))

    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    fireEvent.keyDown(document, { key: 'Escape' })
    await act(async () => {})

    expect(screen.getByText('Two-factor authentication')).toBeInTheDocument()
    expect(useEnterpriseStore.getState().stepPromptOpen).toBe(true)
    expect(useEnterpriseStore.getState().isAuthenticated).toBe(true)
    expect(api.dismissStepPrompt).not.toHaveBeenCalled()
    expect(api.logout).not.toHaveBeenCalled()

    await act(async () => pending.resolve({ status: 'ok' }))
    await waitFor(() => expect(useEnterpriseStore.getState().authStep).toBeNull())
  })
})

describe('EnterpriseLoginModal — recovery codes leave confirmation', () => {
  function setRecoveryCodesScreen(source: 'login' | 'refresh' = 'login') {
    useEnterpriseStore.setState({
      isAuthenticated: source === 'refresh',
      currentTenant: source === 'refresh' ? { id: 'tenant-1', name: 'Peakflo' } : null,
      authStep: {
        step: 'mfa_setup',
        message: '',
        factors: [],
        tenantId: source === 'refresh' ? 'tenant-1' : null,
        origin: source === 'refresh' ? 'refresh' : 'verify',
        source
      },
      stepPromptOpen: source === 'refresh',
      recoveryCodes: ['abcd-1234', 'efgh-5678']
    })
  }

  it('confirms before the login window leaves unsaved recovery codes', async () => {
    const onClose = vi.fn()
    setRecoveryCodesScreen()
    render(<EnterpriseLoginModal open onClose={onClose} />)

    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    expect(screen.getByText('Leave without saving your recovery codes?')).toBeInTheDocument()
    expect(screen.getByText(/will not be shown again/i)).toBeInTheDocument()
    expect(screen.getByText('abcd-1234')).toBeInTheDocument()
    expect(onClose).not.toHaveBeenCalled()
    expect(api.logout).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: 'Stay here' }))
    expect(screen.queryByText('Leave without saving your recovery codes?')).not.toBeInTheDocument()
    expect(screen.getByText('abcd-1234')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(screen.getByText('Leave without saving your recovery codes?')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Leave anyway' }))

    await waitFor(() => expect(api.logout).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
    expect(useEnterpriseStore.getState().authStep).toBeNull()
    expect(useEnterpriseStore.getState().recoveryCodes).toBeNull()
  })

  it('does not ask again after the user confirms the codes are saved', async () => {
    const onClose = vi.fn()
    setRecoveryCodesScreen()
    render(<EnterpriseLoginModal open onClose={onClose} />)

    fireEvent.click(screen.getByRole('checkbox', { name: 'I saved these codes in a safe place' }))
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))

    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
    expect(screen.queryByText('Leave without saving your recovery codes?')).not.toBeInTheDocument()
    expect(api.logout).toHaveBeenCalledTimes(1)
  })

  it('confirms before the refresh prompt leaves unsaved codes and keeps the session', async () => {
    setRecoveryCodesScreen('refresh')
    render(<EnterpriseStepPrompt />)

    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.getByText('Leave without saving your recovery codes?')).toBeInTheDocument()
    expect(useEnterpriseStore.getState().stepPromptOpen).toBe(true)

    fireEvent.click(screen.getByRole('button', { name: 'Leave anyway' }))

    await waitFor(() => expect(api.dismissStepPrompt).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(useEnterpriseStore.getState().stepPromptOpen).toBe(false))
    expect(useEnterpriseStore.getState().isAuthenticated).toBe(true)
    expect(api.logout).not.toHaveBeenCalled()
    expect(useEnterpriseStore.getState().recoveryCodes).toBeNull()
  })
})

describe('EnterpriseLoginModal — continuing after setup is complete', () => {
  function setCompletedSetupScreen() {
    setStep({
      step: 'mfa_setup',
      tenantId: 'tenant-1',
      origin: 'select_tenant',
      source: 'login'
    })
    useEnterpriseStore.setState({
      recoveryCodes: ['abcd-1234', 'efgh-5678'],
      recoveryCodesSaved: true
    })
  }

  it('shows only the 503 error and Try again after setup, never the QR code again', async () => {
    const onClose = vi.fn()
    setCompletedSetupScreen()
    const pending = deferred<{ status: 'unavailable'; message: string }>()
    api.selectTenant.mockReturnValueOnce(pending.promise)

    render(<EnterpriseLoginModal open onClose={onClose} />)
    fireEvent.click(screen.getByRole('button', { name: 'Done' }))

    await waitFor(() =>
      expect(screen.queryByText('Preparing your QR code…')).not.toBeInTheDocument()
    )
    expect(screen.queryByAltText('QR code for your authenticator app')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Verify and turn on' })).not.toBeInTheDocument()

    await act(async () =>
      pending.resolve({
        status: 'unavailable',
        message: 'Sign-in checks are temporarily unavailable. Try again.'
      })
    )
    await waitFor(() =>
      expect(screen.getByText('Sign-in checks are temporarily unavailable. Try again.')).toBeInTheDocument()
    )
    expect(screen.queryByText('Preparing your QR code…')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Verify and turn on' })).not.toBeInTheDocument()
    expect(screen.queryByText('Save your recovery codes')).not.toBeInTheDocument()

    api.selectTenant.mockResolvedValueOnce({
      status: 'ok',
      token: 'jwt',
      tenant: { id: 'tenant-1', name: 'Peakflo' }
    })
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
    expect(api.selectTenant).toHaveBeenCalledTimes(2)
    expect(useEnterpriseStore.getState().isAuthenticated).toBe(true)
    expect(api.enrollMfa).not.toHaveBeenCalled()
  })

  it('shows only the network error and Try again after setup, never the QR code again', async () => {
    const onClose = vi.fn()
    setCompletedSetupScreen()
    api.selectTenant
      .mockRejectedValueOnce(new Error('Network request failed'))
      .mockResolvedValueOnce({
        status: 'ok',
        token: 'jwt',
        tenant: { id: 'tenant-1', name: 'Peakflo' }
      })

    render(<EnterpriseLoginModal open onClose={onClose} />)
    fireEvent.click(screen.getByRole('button', { name: 'Done' }))

    await waitFor(() => expect(screen.getByText('Network request failed')).toBeInTheDocument())
    expect(screen.queryByText('Preparing your QR code…')).not.toBeInTheDocument()
    expect(screen.queryByAltText('QR code for your authenticator app')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Verify and turn on' })).not.toBeInTheDocument()
    expect(screen.queryByText('Save your recovery codes')).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
    expect(useEnterpriseStore.getState().isAuthenticated).toBe(true)
    expect(api.enrollMfa).not.toHaveBeenCalled()
  })
})

describe('EnterpriseLoginModal — switching organizations with 2FA', () => {
  it('keeps the modal open after the code and shows the companies for switching', async () => {
    const onClose = vi.fn()
    useEnterpriseStore.setState({
      isAuthenticated: true,
      userEmail: 'user@peakflo.co',
      userId: 'user-1',
      currentTenant: { id: 'tenant-alpha', name: 'Alpha Studio' },
      availableTenants: null,
      authStep: {
        step: 'mfa_code',
        message: 'Enter the code from your authenticator app.',
        factors: [{ id: 'factor-1', friendlyName: 'Phone' }],
        tenantId: 'tenant-alpha',
        origin: 'list_companies',
        source: 'login'
      }
    })
    const pending = deferred<{ status: 'ok' }>()
    api.verifyMfaCode.mockReturnValueOnce(pending.promise)
    api.listCompanies.mockResolvedValueOnce([
      { id: 'tenant-alpha', name: 'Alpha Studio', isPrimary: true },
      { id: 'tenant-beta', name: 'Beta Labs', isPrimary: false }
    ])
    api.selectTenant.mockResolvedValueOnce({
      status: 'ok',
      token: 'jwt',
      tenant: { id: 'tenant-beta', name: 'Beta Labs' }
    })

    render(<EnterpriseLoginModal open onClose={onClose} />)
    fireEvent.change(screen.getByLabelText('6-digit code'), { target: { value: '123456' } })
    expect(api.verifyMfaCode).toHaveBeenCalledWith('123456', 'factor-1')
    expect(onClose).not.toHaveBeenCalled()

    await act(async () => pending.resolve({ status: 'ok' }))

    await waitFor(() => expect(screen.getByText('Switch Organization')).toBeInTheDocument())
    expect(screen.getByText('Alpha Studio')).toBeInTheDocument()
    expect(screen.getByText('Beta Labs')).toBeInTheDocument()
    expect(onClose).not.toHaveBeenCalled()
    expect(api.listCompanies).toHaveBeenCalledTimes(1)
    expect(api.selectTenant).not.toHaveBeenCalled()
    expect(useEnterpriseStore.getState().currentTenant).toEqual({
      id: 'tenant-alpha',
      name: 'Alpha Studio'
    })

    fireEvent.click(screen.getByText('Beta Labs'))

    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
    expect(api.selectTenant).toHaveBeenCalledWith('tenant-beta')
    expect(useEnterpriseStore.getState().currentTenant).toEqual({
      id: 'tenant-beta',
      name: 'Beta Labs'
    })
    expect(useEnterpriseStore.getState().isAuthenticated).toBe(true)
  })
})

describe('EnterpriseLoginModal — repeated 2FA refusal', () => {
  it('shows an empty, enabled code field and a notice when the server asks for mfa_code again', async () => {
    const onClose = vi.fn()
    setStep({
      step: 'mfa_code',
      message: 'Enter the code from your authenticator app.',
      factors: [{ id: 'factor-1', friendlyName: 'Phone' }]
    })
    api.verifyMfaCode.mockResolvedValueOnce({ status: 'ok' })
    api.selectTenant.mockResolvedValueOnce({
      status: 'step_required',
      step: 'mfa_code',
      message: 'Enter the code from your authenticator app.',
      factors: [{ id: 'factor-1', friendlyName: 'Phone' }]
    })

    render(<EnterpriseLoginModal open onClose={onClose} />)
    fireEvent.change(screen.getByLabelText('6-digit code'), { target: { value: '123456' } })

    await waitFor(() => expect(screen.getByText(/Enter a new code/i)).toBeInTheDocument())
    const input = screen.getByLabelText('6-digit code')
    expect(input).toBeVisible()
    expect(input).toHaveValue('')
    expect(input).toBeEnabled()
    expect(screen.getByText('Two-factor authentication')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Try again' })).not.toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(onClose).not.toHaveBeenCalled()
  })
})
