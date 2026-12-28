import { useEffect, useRef, useState, type FormEvent } from 'react'
import { Copy, Loader2 } from 'lucide-react'
import { Button } from '@/components/ui/Button'
import { Input } from '@/components/ui/Input'
import { Label } from '@/components/ui/Label'
import { useEnterpriseStore } from '@/stores/enterprise-store'
import type { EnterpriseMfaEnrollment } from '@shared/enterprise-auth'
import { EnterpriseAuthAlert } from './EnterpriseAuthAlert'
import { EnterpriseRecoveryCodes } from './EnterpriseRecoveryCodes'
import {
  RECOVERY_CODE_ACCEPTED,
  RECOVERY_SIGN_IN_EMAILED,
  isCompleteMfaCode,
  isMfaLocked,
  lockedMessage,
  mfaErrorMessage,
  normaliseMfaCode
} from './enterprise-auth-messages'

function groupSecret(secret: string): string {
  return secret.replace(/(.{4})/g, '$1 ').trim()
}

export function EnterpriseMfaSetup({
  email,
  isRecovery,
  recoveryEmailSent,
  recoveryGrantsRevoked,
  onFinished,
  onCancel
}: {
  email?: string | null
  isRecovery?: boolean
  recoveryEmailSent?: boolean
  recoveryGrantsRevoked?: boolean
  onFinished: () => void
  onCancel: () => void
}) {
  const recoveryCodes = useEnterpriseStore((s) => s.recoveryCodes)
  const startMfaEnrollment = useEnterpriseStore((s) => s.startMfaEnrollment)
  const verifyMfaEnrollment = useEnterpriseStore((s) => s.verifyMfaEnrollment)
  const setAuthStepSubmitting = useEnterpriseStore((s) => s.setAuthStepSubmitting)

  const [enrollment, setEnrollment] = useState<EnterpriseMfaEnrollment | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [code, setCode] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)
  const [starting, setStarting] = useState(false)
  const [lockoutExpiresAt, setLockoutExpiresAt] = useState<number | null>(null)
  const [copied, setCopied] = useState(false)
  const started = useRef(false)
  const locked = lockoutExpiresAt !== null ? Date.now() < lockoutExpiresAt : false

  const startLockout = (lockedUntil?: string) => {
    const parsed = lockedUntil ? Date.parse(lockedUntil) : NaN
    const expiresAt = Number.isNaN(parsed) ? Date.now() + 15 * 60 * 1000 : parsed
    setLockoutExpiresAt(expiresAt)
    setError(lockedMessage(lockedUntil))
  }

  useEffect(() => {
    if (lockoutExpiresAt === null) return
    const clearLockout = () => {
      setLockoutExpiresAt(null)
      setError((current) => (current?.includes('Too many attempts') ? null : current))
    }
    const delay = lockoutExpiresAt - Date.now()
    if (delay <= 0) {
      clearLockout()
      return
    }
    const timer = setTimeout(clearLockout, delay)
    return () => clearTimeout(timer)
  }, [lockoutExpiresAt])

  const start = async () => {
    if (starting) return
    setStarting(true)
    setAuthStepSubmitting(true)
    setLoadError(null)
    setEnrollment(null)
    try {
      const result = await startMfaEnrollment('Authenticator app')
      if (result.status === 'error') {
        setLoadError(result.message || 'Could not start two-factor setup.')
        return
      }
      setEnrollment(result)
    } catch (caught) {
      setLoadError(caught instanceof Error ? caught.message : 'Could not start two-factor setup.')
    } finally {
      setStarting(false)
      setAuthStepSubmitting(false)
    }
  }

  useEffect(() => {
    // Recovery codes are shown after enrollment; there is nothing to start.
    if (recoveryCodes !== null) return
    // Once per mount: a second enroll call would create a second factor.
    if (started.current) return
    started.current = true
    void start()
  }, [recoveryCodes])

  const verify = async (event: FormEvent) => {
    event.preventDefault()
    if (!enrollment || locked || submitting) return
    if (!isCompleteMfaCode(code)) {
      setError('Enter the 6-digit code from your app.')
      return
    }
    setSubmitting(true)
    setAuthStepSubmitting(true)
    setError(null)
    try {
      const result = await verifyMfaEnrollment(enrollment.factorId, code)
      if (result.status === 'error') {
        if (isMfaLocked(result)) {
          startLockout(result.lockedUntil)
          setCode('')
          return
        }
        setError(
          result.code === 'INVALID_CODE' && result.attemptsRemaining == null
            ? 'That code did not match. Enter the newest code and check that your phone time is set automatically.'
            : mfaErrorMessage(result)
        )
        setCode('')
      }
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Could not verify the code. Try again.')
      setCode('')
    } finally {
      setSubmitting(false)
      setAuthStepSubmitting(false)
    }
  }

  const copySecret = async () => {
    if (!enrollment) return
    try {
      await navigator.clipboard.writeText(enrollment.secret)
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    } catch {
      setError('Could not copy the key. Select it and copy manually.')
    }
  }

  if (recoveryCodes !== null) {
    return (
      <EnterpriseRecoveryCodes codes={recoveryCodes} onDone={onFinished} onCancel={onCancel} />
    )
  }

  return (
    <div className="flex flex-col gap-4">
      {isRecovery && (
        <>
          <EnterpriseAuthAlert tone="success">{RECOVERY_CODE_ACCEPTED}</EnterpriseAuthAlert>
          {recoveryGrantsRevoked === false && (
            <EnterpriseAuthAlert tone="warning">
              We could not disconnect your paired devices and connected apps. After setup, change
              your password to disconnect them.
            </EnterpriseAuthAlert>
          )}
          <p className="text-sm text-muted-foreground">
            {recoveryEmailSent && <span>{RECOVERY_SIGN_IN_EMAILED} </span>}
            Your old authenticator was removed. The new one comes with new recovery codes.
          </p>
        </>
      )}

      <p className="text-xs text-muted-foreground">Step 1 of 2</p>

      {loadError ? (
        <div className="flex flex-col gap-2">
          <EnterpriseAuthAlert tone="error">{loadError}</EnterpriseAuthAlert>
          <div className="flex justify-between gap-2">
            <Button type="button" variant="ghost" size="sm" onClick={onCancel} disabled={starting}>
              Cancel
            </Button>
            <Button type="button" variant="outline" onClick={() => void start()} disabled={starting}>
              Try again
            </Button>
          </div>
        </div>
      ) : !enrollment ? (
        <div className="flex flex-col gap-3">
          <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
            Preparing your QR code…
          </p>
          <div className="flex justify-start">
            <Button type="button" variant="ghost" size="sm" onClick={onCancel} disabled={starting}>
              Cancel
            </Button>
          </div>
        </div>
      ) : (
        <>
          <div className="flex flex-col gap-2">
            <p className="text-sm text-foreground">
              1. Scan the QR code with an authenticator app (1Password, Google Authenticator,
              Microsoft Authenticator).
            </p>
            <img
              src={enrollment.qrCode}
              alt="QR code for your authenticator app"
              className="h-44 w-44 self-center rounded-md border border-border bg-white p-2"
            />
            <div className="text-xs text-muted-foreground">
              Can&apos;t scan? Enter this key:
              <div className="mt-1 flex items-center gap-2">
                <code
                  className="rounded bg-muted px-2 py-1 font-mono text-sm text-foreground"
                  data-testid="mfa-secret"
                >
                  {groupSecret(enrollment.secret)}
                </code>
                <Button type="button" variant="ghost" size="sm" onClick={() => void copySecret()}>
                  <Copy className="mr-1 h-3 w-3" />
                  {copied ? 'Copied' : 'Copy'}
                </Button>
              </div>
              {email && <p className="mt-1">Account: {email}</p>}
            </div>
          </div>
          <form className="flex flex-col gap-2" onSubmit={verify} noValidate>
            <Label htmlFor="enterprise-mfa-enroll-code">2. Enter the 6-digit code from the app</Label>
            <Input
              id="enterprise-mfa-enroll-code"
              inputMode="numeric"
              autoComplete="one-time-code"
              placeholder="000000"
              maxLength={7}
              className="font-mono tracking-[0.4em]"
              value={code}
              disabled={submitting || locked}
              onChange={(e) => {
                setCode(normaliseMfaCode(e.target.value))
                setError(null)
              }}
            />
            {error && <EnterpriseAuthAlert tone="error">{error}</EnterpriseAuthAlert>}
            <div className="flex justify-between gap-2 pt-1">
              <Button type="button" variant="ghost" size="sm" onClick={onCancel} disabled={submitting}>
                Cancel
              </Button>
              <Button type="submit" disabled={submitting || locked}>
                {submitting && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                Verify and turn on
              </Button>
            </div>
          </form>
        </>
      )}
    </div>
  )
}
