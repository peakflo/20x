import { useEffect, useState, type FormEvent } from 'react'
import { Loader2 } from 'lucide-react'
import { Button } from '@/components/ui/Button'
import { Input } from '@/components/ui/Input'
import { Label } from '@/components/ui/Label'
import { useEnterpriseStore } from '@/stores/enterprise-store'
import type { EnterpriseMfaFactor, EnterpriseSecurityError } from '@shared/enterprise-auth'
import { EnterpriseAuthAlert } from './EnterpriseAuthAlert'
import {
  isCompleteMfaCode,
  isMfaLocked,
  lockedMessage,
  mfaErrorMessage,
  normaliseMfaCode,
  normaliseRecoveryCode
} from './enterprise-auth-messages'

type ChallengeMode = 'code' | 'recovery'

export function EnterpriseMfaChallenge({
  email,
  factors,
  onFinished,
  onCancel
}: {
  email?: string | null
  factors: EnterpriseMfaFactor[]
  onFinished: () => void
  onCancel: () => void
}) {
  const verifyMfaCode = useEnterpriseStore((s) => s.verifyMfaCode)
  const verifyRecoveryCode = useEnterpriseStore((s) => s.verifyRecoveryCode)
  const setAuthStepSubmitting = useEnterpriseStore((s) => s.setAuthStepSubmitting)

  const [mode, setMode] = useState<ChallengeMode>('code')
  const [factorId, setFactorId] = useState<string | undefined>(factors[0]?.id)
  const [code, setCode] = useState('')
  const [recoveryCode, setRecoveryCode] = useState('')
  const [error, setError] = useState<EnterpriseSecurityError | null>(null)
  const [lockedUntil, setLockedUntil] = useState<string | null>(null)
  const [lockoutExpiresAt, setLockoutExpiresAt] = useState<number | null>(null)
  const [submitting, setSubmitting] = useState(false)

  const locked = lockoutExpiresAt !== null ? Date.now() < lockoutExpiresAt : isMfaLocked(error)

  const startLockout = (result: EnterpriseSecurityError) => {
    const parsed = result.lockedUntil ? Date.parse(result.lockedUntil) : NaN
    const expiresAt = Number.isNaN(parsed) ? Date.now() + 15 * 60 * 1000 : parsed
    setLockedUntil(result.lockedUntil ?? null)
    setLockoutExpiresAt(expiresAt)
  }

  useEffect(() => {
    if (lockoutExpiresAt === null) return
    const clearLockout = () => {
      setLockoutExpiresAt(null)
      setLockedUntil(null)
      setError((current) => (current && isMfaLocked(current) ? null : current))
    }
    const delay = lockoutExpiresAt - Date.now()
    if (delay <= 0) {
      clearLockout()
      return
    }
    const timer = setTimeout(clearLockout, delay)
    return () => clearTimeout(timer)
  }, [lockoutExpiresAt])

  const switchMode = (next: ChallengeMode) => {
    if (submitting) return
    setError(null)
    setLockedUntil(null)
    setLockoutExpiresAt(null)
    setMode(next)
  }

  const submitCode = async (value: string) => {
    if (!isCompleteMfaCode(value)) {
      setError({ status: 'error', code: null, message: 'Enter the 6-digit code from your app.' })
      return
    }
    setSubmitting(true)
    setAuthStepSubmitting(true)
    setError(null)
    try {
      const result = await verifyMfaCode(value, factorId)
      if (result.status === 'error') {
        if (isMfaLocked(result)) startLockout(result)
        setError(result)
        setCode('')
        return
      }
      const state = useEnterpriseStore.getState()
      if (state.authStep?.step === 'mfa_code' && !state.mfaChallengeCompleted) {
        // The server asked for the code again: clear the field for a fresh code.
        setCode('')
        setError(null)
        setLockedUntil(null)
        setLockoutExpiresAt(null)
      }
      onFinished()
    } catch (caught) {
      setError({
        status: 'error',
        code: null,
        message: caught instanceof Error ? caught.message : 'Could not verify the code. Try again.'
      })
      setCode('')
    } finally {
      setSubmitting(false)
      setAuthStepSubmitting(false)
    }
  }

  const handleCodeChange = (raw: string) => {
    const next = normaliseMfaCode(raw)
    setCode(next)
    setError(null)
    setLockedUntil(null)
    setLockoutExpiresAt(null)
    // 6-digit codes submit automatically.
    if (isCompleteMfaCode(next) && !submitting && !locked) {
      void submitCode(next)
    }
  }

  const handleCodeSubmit = (event: FormEvent) => {
    event.preventDefault()
    if (submitting || locked) return
    void submitCode(code)
  }

  const handleRecoverySubmit = async (event: FormEvent) => {
    event.preventDefault()
    if (locked || submitting) return
    const value = normaliseRecoveryCode(recoveryCode)
    if (!value) {
      setError({ status: 'error', code: null, message: 'Enter one of your recovery codes.' })
      return
    }
    setSubmitting(true)
    setAuthStepSubmitting(true)
    setError(null)
    try {
      const result = await verifyRecoveryCode(value)
      if (result.status === 'error') {
        if (isMfaLocked(result)) startLockout(result)
        setError(result)
        return
      }
      // On success the store switches authStep to mandatory authenticator
      // setup; this component unmounts without closing the dialog.
    } catch (caught) {
      setError({
        status: 'error',
        code: null,
        message:
          caught instanceof Error ? caught.message : 'Could not verify the recovery code. Try again.'
      })
    } finally {
      setSubmitting(false)
      setAuthStepSubmitting(false)
    }
  }

  if (mode === 'recovery') {
    return (
      <div className="flex flex-col gap-4">
        <p className="text-sm text-muted-foreground">
          Enter one of the codes you saved when you set up 2FA.
        </p>
        <form className="flex flex-col gap-3" onSubmit={handleRecoverySubmit} noValidate>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="enterprise-mfa-recovery-code">Recovery code</Label>
            <Input
              id="enterprise-mfa-recovery-code"
              autoComplete="off"
              autoFocus
              value={recoveryCode}
              placeholder="xxxx-xxxx"
              disabled={locked || submitting}
              onChange={(e) => {
                setRecoveryCode(e.target.value)
                setError(null)
              }}
            />
          </div>
          {locked ? (
            <EnterpriseAuthAlert tone="error">
              {lockedMessage(lockedUntil ?? error?.lockedUntil)}
            </EnterpriseAuthAlert>
          ) : (
            error && (
              <EnterpriseAuthAlert tone="error">{mfaErrorMessage(error, 'recovery')}</EnterpriseAuthAlert>
            )
          )}
          <div className="flex items-center justify-between gap-2 pt-1">
            <Button type="button" variant="ghost" size="sm" onClick={onCancel} disabled={submitting}>
              Cancel
            </Button>
            <Button type="submit" disabled={submitting || locked || !recoveryCode.trim()}>
              {submitting && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
              Continue
            </Button>
          </div>
        </form>
        <Button
          type="button"
          variant="link"
          onClick={() => switchMode('code')}
          disabled={submitting}
          className="self-start"
        >
          Back to authenticator code
        </Button>
      </div>
    )
  }

  return (
    <div className="flex flex-col gap-4">
      <p className="text-sm text-muted-foreground">
        {email
          ? `Enter the code from your authenticator app for ${email}.`
          : 'Enter the code from your authenticator app.'}
      </p>

      {factors.length > 1 && (
        <div className="flex flex-col gap-1.5" role="radiogroup" aria-label="Authenticator app">
          <Label>Authenticator app</Label>
          <div className="flex flex-wrap gap-2">
            {factors.map((factor) => {
              const selected = factor.id === factorId
              return (
                <button
                  key={factor.id}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  onClick={() => setFactorId(factor.id)}
                  disabled={submitting}
                  className={
                    selected
                      ? 'rounded-md border border-primary bg-primary/10 px-3 py-1.5 text-sm text-foreground'
                      : 'rounded-md border border-border px-3 py-1.5 text-sm text-muted-foreground hover:bg-accent'
                  }
                >
                  {factor.friendlyName || 'Authenticator app'}
                </button>
              )
            })}
          </div>
        </div>
      )}

      <form className="flex flex-col gap-3" onSubmit={handleCodeSubmit} noValidate>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="enterprise-mfa-code">6-digit code</Label>
          <Input
            id="enterprise-mfa-code"
            inputMode="numeric"
            autoComplete="one-time-code"
            autoFocus
            maxLength={7}
            placeholder="000000"
            className="text-center font-mono text-lg tracking-[0.4em]"
            value={code}
            disabled={locked || submitting}
            onChange={(e) => handleCodeChange(e.target.value)}
          />
        </div>
        {locked ? (
          <EnterpriseAuthAlert tone="error">
            {lockedMessage(lockedUntil ?? error?.lockedUntil)}
          </EnterpriseAuthAlert>
        ) : (
          error && <EnterpriseAuthAlert tone="error">{mfaErrorMessage(error)}</EnterpriseAuthAlert>
        )}
        <div className="flex items-center justify-between gap-2 pt-1">
          <Button type="button" variant="ghost" size="sm" onClick={onCancel} disabled={submitting}>
            Cancel
          </Button>
          <Button type="submit" disabled={submitting || locked || !isCompleteMfaCode(code)}>
            {submitting && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
            Verify
          </Button>
        </div>
      </form>
      <Button
        type="button"
        variant="link"
        onClick={() => switchMode('recovery')}
        disabled={submitting}
        className="self-center"
      >
        Use a recovery code
      </Button>
    </div>
  )
}
