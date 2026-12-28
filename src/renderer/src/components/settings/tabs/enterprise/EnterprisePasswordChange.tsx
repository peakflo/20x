import { useState, type FormEvent } from 'react'
import { Check, Circle, Loader2 } from 'lucide-react'
import { Button } from '@/components/ui/Button'
import { Input } from '@/components/ui/Input'
import { Label } from '@/components/ui/Label'
import { cn } from '@/lib/utils'
import { useEnterpriseStore } from '@/stores/enterprise-store'
import type { EnterpriseSecurityError } from '@shared/enterprise-auth'
import { EnterpriseAuthAlert } from './EnterpriseAuthAlert'
import {
  PASSWORD_CHANGE_UNCONFIRMED_FALLBACK,
  PASSWORD_MIN_LENGTH,
  passwordErrorMessage,
  passwordRules,
  validatePasswordChange,
  type PasswordChangeErrors,
  type PasswordChangeFields
} from './enterprise-auth-messages'

export function EnterprisePasswordChange({
  email,
  onFinished,
  onCancel
}: {
  email?: string | null
  onFinished: () => void
  onCancel: () => void
}) {
  const changePassword = useEnterpriseStore((s) => s.changePassword)
  const completePasswordChange = useEnterpriseStore((s) => s.completePasswordChange)
  const setAuthStepSubmitting = useEnterpriseStore((s) => s.setAuthStepSubmitting)

  const [fields, setFields] = useState<PasswordChangeFields>({
    currentPassword: '',
    newPassword: '',
    confirmPassword: ''
  })
  const [errors, setErrors] = useState<PasswordChangeErrors>({})
  const [serverError, setServerError] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)
  /** The server could not confirm the change: shown until Continue. */
  const [unconfirmed, setUnconfirmed] = useState<string | null>(null)

  const rules = passwordRules(fields.newPassword, email, PASSWORD_MIN_LENGTH)

  const update = (key: keyof PasswordChangeFields, value: string) => {
    setFields((prev) => ({ ...prev, [key]: value }))
    setErrors((prev) => ({ ...prev, [key]: undefined }))
  }

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault()
    setServerError(null)
    const nextErrors = validatePasswordChange(fields, { requireCurrent: true })
    setErrors(nextErrors)
    if (Object.keys(nextErrors).length > 0) return

    setSubmitting(true)
    setAuthStepSubmitting(true)
    try {
      const result = await changePassword(fields.currentPassword, fields.newPassword)
      if (result.status === 'error') {
        const err: EnterpriseSecurityError = result
        if (err.code === 'CURRENT_PASSWORD_INVALID') {
          setErrors({ currentPassword: passwordErrorMessage(err) })
        } else {
          setServerError(passwordErrorMessage(err))
        }
        return
      }
      setFields({ currentPassword: '', newPassword: '', confirmPassword: '' })
      if (result.passwordStatus === 'unconfirmed') {
        // Never claim the password was saved; keep the warning until Continue.
        setUnconfirmed(result.message ?? PASSWORD_CHANGE_UNCONFIRMED_FALLBACK)
        return
      }
      onFinished()
    } catch (caught) {
      setServerError(
        caught instanceof Error ? caught.message : 'Could not change your password. Try again.'
      )
    } finally {
      setSubmitting(false)
      setAuthStepSubmitting(false)
    }
  }

  const handleContinue = async () => {
    setSubmitting(true)
    setAuthStepSubmitting(true)
    try {
      await completePasswordChange()
      const state = useEnterpriseStore.getState()
      if (state.authStep?.step === 'password_change' && !state.passwordChangeCompleted) {
        // The server asked for the password again: show the empty form, not the old notice.
        setUnconfirmed(null)
      }
      onFinished()
    } finally {
      setSubmitting(false)
      setAuthStepSubmitting(false)
    }
  }

  if (unconfirmed) {
    return (
      <div className="flex flex-col gap-3">
        <EnterpriseAuthAlert tone="warning">{unconfirmed}</EnterpriseAuthAlert>
        <p className="text-sm text-muted-foreground">
          Your password change was not confirmed. Continue to finish signing in, and try signing
          in with your new password next time.
        </p>
        <div className="flex items-center justify-between gap-2">
          <Button type="button" variant="ghost" size="sm" onClick={onCancel} disabled={submitting}>
            Cancel
          </Button>
          <Button type="button" onClick={() => void handleContinue()} disabled={submitting}>
            {submitting && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
            Continue
          </Button>
        </div>
      </div>
    )
  }

  return (
    <form className="flex flex-col gap-3" onSubmit={handleSubmit} noValidate>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="enterprise-current-password">Current password</Label>
        <Input
          id="enterprise-current-password"
          type="password"
          autoComplete="current-password"
          value={fields.currentPassword}
          aria-invalid={Boolean(errors.currentPassword)}
          disabled={submitting}
          onChange={(e) => update('currentPassword', e.target.value)}
        />
        {errors.currentPassword && (
          <p className="text-xs text-destructive" role="alert">
            {errors.currentPassword}
          </p>
        )}
      </div>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="enterprise-new-password">New password</Label>
        <Input
          id="enterprise-new-password"
          type="password"
          autoComplete="new-password"
          value={fields.newPassword}
          aria-invalid={Boolean(errors.newPassword)}
          disabled={submitting}
          onChange={(e) => update('newPassword', e.target.value)}
        />
        <ul className="flex flex-col gap-0.5" aria-label="Password rules">
          {rules.map((rule) => (
            <li
              key={rule.id}
              data-met={rule.met}
              className={cn(
                'flex items-start gap-1.5 text-xs',
                rule.met ? 'text-emerald-700 dark:text-emerald-400' : 'text-muted-foreground'
              )}
            >
              {rule.met ? (
                <Check className="mt-0.5 h-3 w-3 shrink-0" aria-hidden />
              ) : (
                <Circle className="mt-0.5 h-3 w-3 shrink-0" aria-hidden />
              )}
              <span>
                {rule.label}
                {!rule.required && <span className="text-muted-foreground"> (recommended)</span>}
              </span>
            </li>
          ))}
        </ul>
        {errors.newPassword && (
          <p className="text-xs text-destructive" role="alert">
            {errors.newPassword}
          </p>
        )}
      </div>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="enterprise-confirm-password">Confirm new password</Label>
        <Input
          id="enterprise-confirm-password"
          type="password"
          autoComplete="new-password"
          value={fields.confirmPassword}
          aria-invalid={Boolean(errors.confirmPassword)}
          disabled={submitting}
          onChange={(e) => update('confirmPassword', e.target.value)}
        />
        {errors.confirmPassword && (
          <p className="text-xs text-destructive" role="alert">
            {errors.confirmPassword}
          </p>
        )}
      </div>
      {serverError && <EnterpriseAuthAlert tone="error">{serverError}</EnterpriseAuthAlert>}
      <div className="flex items-center justify-between gap-2 pt-1">
        <Button type="button" variant="ghost" size="sm" onClick={onCancel} disabled={submitting}>
          Cancel
        </Button>
        <Button type="submit" disabled={submitting}>
          {submitting && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
          Change password
        </Button>
      </div>
    </form>
  )
}
