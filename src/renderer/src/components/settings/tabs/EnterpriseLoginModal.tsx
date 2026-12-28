import { useState, useCallback, useEffect, useRef } from 'react'
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogBody,
  DialogDescription
} from '@/components/ui/Dialog'
import { Label } from '@/components/ui/Label'
import { Input } from '@/components/ui/Input'
import { Button } from '@/components/ui/Button'
import { useEnterpriseStore } from '@/stores/enterprise-store'
import { ExternalLink } from 'lucide-react'
import { EnterpriseAuthStepContent, enterpriseAuthStepHeader } from './enterprise/EnterpriseAuthStepContent'
import { EnterpriseAuthAlert } from './enterprise/EnterpriseAuthAlert'
import { EnterpriseRecoveryCodesLeaveConfirm } from './enterprise/EnterpriseRecoveryCodesLeaveConfirm'

interface EnterpriseLoginModalProps {
  open: boolean
  onClose: () => void
}

export function EnterpriseLoginModal({ open, onClose }: EnterpriseLoginModalProps) {
  const {
    isAuthenticated,
    isLoading,
    error,
    userEmail,
    availableTenants,
    authStep,
    authUnavailable,
    login,
    signupInBrowser,
    selectTenant,
    logout,
    cancelAuthStep,
    clearError,
    retrySignInVerification
  } = useEnterpriseStore()

  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [leaveRecoveryConfirmOpen, setLeaveRecoveryConfirmOpen] = useState(false)
  const pendingLeaveRef = useRef<(() => void) | null>(null)

  // Track open login modals so Dashboard does not auto-open a second one.
  useEffect(() => {
    if (!open) return
    useEnterpriseStore.getState().registerLoginModal()
    return () => useEnterpriseStore.getState().unregisterLoginModal()
  }, [open])

  // After login, we may have tenants to select — show that step in the same modal.
  // A required security step (2FA / setup / expired password) takes priority.
  const showTenantSelection = availableTenants && availableTenants.length > 0
  const stepHeader = authStep ? enterpriseAuthStepHeader(authStep) : null

  const closeIfSignedIn = useCallback(() => {
    const { isAuthenticated: authed, error: authError, authStep: requiredStep } =
      useEnterpriseStore.getState()
    if (authed && !authError && !requiredStep) {
      onClose()
    }
  }, [onClose])

  const handleLogin = useCallback(async (e: React.FormEvent) => {
    e.preventDefault()
    if (!email.trim() || !password) return
    await login(email.trim(), password)
    setPassword('') // Never keep password in memory after submission
    closeIfSignedIn()
  }, [email, password, login, closeIfSignedIn])

  const handleBrowserSignup = useCallback(async (mode: 'register' | 'login') => {
    await signupInBrowser(mode)
    closeIfSignedIn()
  }, [signupInBrowser, closeIfSignedIn])

  const handleSelectTenant = useCallback(async (tenantId: string) => {
    // Must await selectTenant before closing — the onClose callback checks
    // isAuthenticated, which is only set after selectTenant completes.
    // The loading spinner keeps the UI responsive while we wait.
    await selectTenant(tenantId)
    // Only close on success. selectTenant() swallows failures into the store's
    // `error` state (and leaves isAuthenticated false); closing unconditionally
    // would hide that error and make it look like "nothing happened" after a
    // click. Keep the modal open so the user sees what went wrong.
    const {
      isAuthenticated: authed,
      error: selectError,
      authStep: requiredStep
    } = useEnterpriseStore.getState()
    if (authed && !selectError && !requiredStep) {
      onClose()
    }
  }, [selectTenant, onClose])

  const handleStepFinished = useCallback(() => {
    const {
      isAuthenticated: authed,
      error: stepError,
      authStep: requiredStep,
      availableTenants: tenants
    } = useEnterpriseStore.getState()
    // A switch-org step finishes into the company list while the current
    // session stays authenticated — keep the modal open so the user can pick
    // the organization they came to switch to.
    if (authed && !stepError && !requiredStep && !(tenants && tenants.length > 0)) {
      onClose()
    }
  }, [onClose])

  const needsRecoveryCodesConfirmation = useCallback(() => {
    const state = useEnterpriseStore.getState()
    return (
      state.authStep?.step === 'mfa_setup' &&
      state.recoveryCodes !== null &&
      !state.recoveryCodesSaved
    )
  }, [])

  const performStepCancel = useCallback(async () => {
    await cancelAuthStep()
    setEmail('')
    setPassword('')
    onClose()
  }, [cancelAuthStep, onClose])

  const performClose = useCallback(async () => {
    const state = useEnterpriseStore.getState()
    if (state.authStep || state.authUnavailable) {
      // Cancelling a required step or a 503 pause: fresh sign-ins are signed
      // out in main; refresh/switch-org flows keep the established session.
      await cancelAuthStep()
    } else if (state.availableTenants && state.availableTenants.length > 0) {
      if (state.isAuthenticated) {
        // Switch org flow — just clear the tenant list, keep user session
        useEnterpriseStore.setState({ availableTenants: null })
      } else {
        // Login flow abandoned — clear the partial session in main too so it
        // can never later report as signed in.
        await logout()
      }
    }
    setEmail('')
    setPassword('')
    clearError()
    onClose()
  }, [cancelAuthStep, logout, clearError, onClose])

  const requestLeave = useCallback(
    (action: () => void) => {
      if (useEnterpriseStore.getState().authStepSubmitting) return
      if (needsRecoveryCodesConfirmation()) {
        pendingLeaveRef.current = action
        setLeaveRecoveryConfirmOpen(true)
        return
      }
      action()
    },
    [needsRecoveryCodesConfirmation]
  )

  const handleStepCancel = useCallback(() => {
    requestLeave(() => void performStepCancel())
  }, [requestLeave, performStepCancel])

  const handleRetrySignIn = useCallback(async () => {
    useEnterpriseStore.getState().setAuthStepSubmitting(true)
    try {
      await retrySignInVerification()
      closeIfSignedIn()
    } finally {
      useEnterpriseStore.getState().setAuthStepSubmitting(false)
    }
  }, [retrySignInVerification, closeIfSignedIn])

  const handleClose = useCallback(() => {
    requestLeave(() => void performClose())
  }, [requestLeave, performClose])

  const confirmLeaveRecoveryCodes = useCallback(() => {
    const action = pendingLeaveRef.current
    pendingLeaveRef.current = null
    setLeaveRecoveryConfirmOpen(false)
    action?.()
  }, [])

  const cancelLeaveRecoveryCodes = useCallback(() => {
    pendingLeaveRef.current = null
    setLeaveRecoveryConfirmOpen(false)
  }, [])

  return (
    <>
      <Dialog open={open} onOpenChange={(o) => !o && handleClose()}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>
            {stepHeader
              ? stepHeader.title
              : showTenantSelection
                ? (isAuthenticated ? 'Switch Organization' : 'Select Organization')
                : 'Sign in to 20x Cloud'}
          </DialogTitle>
          <DialogDescription>
            {stepHeader
              ? stepHeader.description
              : authUnavailable
                ? 'Your sign-in is paused. The session is kept so you can retry without entering your password again.'
                : showTenantSelection
                  ? `Signed in as ${userEmail}. Choose an organization to connect.`
                  : 'Enter your 20x Cloud credentials to connect.'}
          </DialogDescription>
        </DialogHeader>
        <DialogBody>
          {authStep ? (
            <EnterpriseAuthStepContent
              stepState={authStep}
              onFinished={handleStepFinished}
              onCancel={handleStepCancel}
            />
          ) : authUnavailable ? (
            // ── Temporary 503 pause: retry without asking for password ──
            <div className="flex flex-col gap-4">
              <EnterpriseAuthAlert tone="error">{authUnavailable.message}</EnterpriseAuthAlert>
              {error && error !== authUnavailable.message && (
                <EnterpriseAuthAlert tone="error">{error}</EnterpriseAuthAlert>
              )}
              {authUnavailable.retryAfterSeconds !== undefined && (
                <p className="text-xs text-muted-foreground">
                  The server suggests retrying after {authUnavailable.retryAfterSeconds} seconds.
                </p>
              )}
              <div className="flex items-center justify-between gap-2">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => void handleClose()}
                  disabled={isLoading}
                >
                  Cancel
                </Button>
                <Button
                  type="button"
                  onClick={() => void handleRetrySignIn()}
                  disabled={isLoading}
                >
                  {isLoading ? 'Retrying...' : 'Try again'}
                </Button>
              </div>
            </div>
          ) : showTenantSelection ? (
            // ── Tenant selection step ──────────────────────────
            <div className="space-y-3">
              {error && (
                <div className="rounded-md bg-destructive/10 border border-destructive/20 px-3 py-2">
                  <p className="text-sm text-destructive">{error}</p>
                </div>
              )}

              <div className="space-y-2">
                {availableTenants.map((company) => (
                  <button
                    key={company.id}
                    onClick={() => handleSelectTenant(company.id)}
                    disabled={isLoading}
                    className="w-full flex items-center justify-between px-4 py-3 rounded-md border border-border bg-background hover:bg-accent hover:border-accent-foreground/20 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                  >
                    <div className="flex items-center gap-3">
                      <div className="h-8 w-8 rounded-md bg-primary/10 flex items-center justify-center">
                        <span className="text-sm font-semibold text-primary">
                          {company.name.charAt(0).toUpperCase()}
                        </span>
                      </div>
                      <span className="text-sm font-medium text-foreground">{company.name}</span>
                    </div>
                    {company.isPrimary && (
                      <span className="text-xs text-muted-foreground bg-accent px-2 py-0.5 rounded">
                        Primary
                      </span>
                    )}
                  </button>
                ))}
              </div>

              <div className="flex justify-end pt-2">
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => void handleClose()}
                  disabled={isLoading}
                >
                  Cancel
                </Button>
              </div>
            </div>
          ) : (
            // ── Login form step ───────────────────────────────
            <form onSubmit={handleLogin} className="space-y-4">
              {error && (
                <div className="rounded-md bg-destructive/10 border border-destructive/20 px-3 py-2">
                  <p className="text-sm text-destructive">{error}</p>
                  <button
                    type="button"
                    onClick={clearError}
                    className="text-xs text-destructive/70 hover:text-destructive mt-1 underline"
                  >
                    Dismiss
                  </button>
                </div>
              )}

              <div className="space-y-2">
                <Label htmlFor="enterprise-email">Email</Label>
                <Input
                  id="enterprise-email"
                  type="email"
                  placeholder="you@company.com"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  disabled={isLoading}
                  required
                  autoComplete="email"
                />
              </div>

              <div className="space-y-2">
                <Label htmlFor="enterprise-password">Password</Label>
                <Input
                  id="enterprise-password"
                  type="password"
                  placeholder="Enter your password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  disabled={isLoading}
                  required
                  autoComplete="current-password"
                />
              </div>

              <div className="flex items-center gap-3 pt-2">
                <Button
                  type="submit"
                  disabled={isLoading || !email.trim() || !password}
                  className="flex-1"
                >
                  {isLoading ? (
                    <span className="flex items-center gap-2">
                      <svg className="animate-spin h-4 w-4" viewBox="0 0 24 24" fill="none">
                        <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                        <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z" />
                      </svg>
                      Signing in...
                    </span>
                  ) : (
                    'Sign in'
                  )}
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  onClick={() => void handleClose()}
                  disabled={isLoading}
                >
                  Cancel
                </Button>
              </div>

              {/* Divider */}
              <div className="relative flex items-center pt-4">
                <div className="flex-grow border-t border-border" />
                <span className="flex-shrink px-3 text-xs text-muted-foreground">or</span>
                <div className="flex-grow border-t border-border" />
              </div>

              {/* Browser signup/login */}
              <div className="flex flex-col gap-2 pt-2">
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => handleBrowserSignup('register')}
                  disabled={isLoading}
                  className="w-full"
                >
                  <ExternalLink className="mr-2 h-4 w-4" />
                  Sign up in browser
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => handleBrowserSignup('login')}
                  disabled={isLoading}
                  className="w-full text-muted-foreground"
                >
                  <ExternalLink className="mr-2 h-3.5 w-3.5" />
                  Sign in via browser instead
                </Button>
              </div>
            </form>
          )}
        </DialogBody>
      </DialogContent>
      </Dialog>
      <EnterpriseRecoveryCodesLeaveConfirm
        open={leaveRecoveryConfirmOpen}
        onOpenChange={(next) => {
          if (!next) cancelLeaveRecoveryCodes()
        }}
        onLeave={confirmLeaveRecoveryCodes}
      />
    </>
  )
}
