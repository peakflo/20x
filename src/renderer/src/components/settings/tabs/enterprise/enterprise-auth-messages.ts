import type { EnterpriseSecurityError } from '@shared/enterprise-auth'

export const PASSWORD_MIN_LENGTH = 12
/** bcrypt (Supabase) limit, in UTF-8 BYTES, not characters. */
export const PASSWORD_MAX_BYTES = 72
export const PASSWORD_TOO_LONG_MESSAGE =
  'Use at most 72 bytes. Accented letters and emoji count as 2 to 4 bytes each.'
export const MFA_CODE_LENGTH = 6

export const PASSWORD_CHANGE_UNCONFIRMED_FALLBACK =
  'We could not confirm the change. Sign in with your new password. If it does not work, use your old password and try again.'

/** After a recovery code: the old authenticator is removed. */
export const RECOVERY_CODE_ACCEPTED =
  'Recovery code accepted. Set up your authenticator app again.'
export const RECOVERY_SIGN_IN_EMAILED = 'We emailed you about this sign-in.'

export function passwordByteLength(password: string): number {
  let bytes = 0
  for (const char of password) {
    const cp = char.codePointAt(0) ?? 0
    bytes += cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4
  }
  return bytes
}

export function formatTime(value: string | null | undefined): string {
  if (!value) return ''
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return ''
  return date.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })
}

export function formatDate(value: string | null | undefined): string {
  if (!value) return ''
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return ''
  return date.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' })
}

/** Digits only, so "123 456" and "123-456" are accepted as typed. */
export function normaliseMfaCode(value: string): string {
  return value.replace(/\D/g, '').slice(0, MFA_CODE_LENGTH)
}

export function isCompleteMfaCode(value: string): boolean {
  return new RegExp(`^\\d{${MFA_CODE_LENGTH}}$`).test(value)
}

export function normaliseRecoveryCode(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/g, '')
}

function attemptsText(remaining: number): string {
  return `${remaining} attempt${remaining === 1 ? '' : 's'} left before a 15-minute pause.`
}

export function lockedMessage(lockedUntil: string | null | undefined): string {
  const until = formatTime(lockedUntil)
  return until
    ? `Too many attempts. Try again after ${until}, or use a recovery code.`
    : 'Too many attempts. Try again in 15 minutes, or use a recovery code.'
}

export function isMfaLocked(error: EnterpriseSecurityError | null): boolean {
  return Boolean(error && (error.code === 'MFA_LOCKED' || error.lockedUntil))
}

/** Message for a failed TOTP or recovery-code verification. */
export function mfaErrorMessage(
  error: EnterpriseSecurityError,
  kind: 'code' | 'recovery' = 'code'
): string {
  if (isMfaLocked(error)) return lockedMessage(error.lockedUntil)
  if (error.code === 'INVALID_CODE') {
    const base = kind === 'recovery' ? 'That recovery code is not valid.' : 'Invalid code.'
    return typeof error.attemptsRemaining === 'number'
      ? `${base} ${attemptsText(error.attemptsRemaining)}`
      : base
  }
  return error.message || 'Something went wrong. Try again.'
}

export function passwordErrorMessage(error: EnterpriseSecurityError): string {
  switch (error.code) {
    case 'PASSWORD_TOO_SHORT':
      return `Use at least ${PASSWORD_MIN_LENGTH} characters.`
    case 'PASSWORD_TOO_LONG':
      return PASSWORD_TOO_LONG_MESSAGE
    case 'PASSWORD_REUSED':
      return 'You used this password before. Choose a different password.'
    case 'CURRENT_PASSWORD_INVALID':
      return 'Your current password is not correct.'
    case 'CURRENT_PASSWORD_REQUIRED':
      return 'Enter your current password.'
    case 'MFA_REQUIRED':
      return 'Enter your two-factor code first, then change your password.'
    default:
      return error.message || 'Could not change your password. Try again.'
  }
}

export interface PasswordRule {
  id: 'length' | 'mixedCase' | 'numberOrSymbol' | 'noEmailName'
  label: string
  met: boolean
  required: boolean
}

export function passwordRules(
  password: string,
  email?: string | null,
  minLength: number = PASSWORD_MIN_LENGTH
): PasswordRule[] {
  const emailName = email?.split('@')[0]?.toLowerCase() ?? ''
  return [
    {
      id: 'length',
      label: `At least ${minLength} characters`,
      met: password.length >= minLength,
      required: true
    },
    {
      id: 'mixedCase',
      label: 'Upper and lower case letters',
      met: /[a-z]/.test(password) && /[A-Z]/.test(password),
      required: false
    },
    {
      id: 'numberOrSymbol',
      label: 'A number or a symbol',
      met: /[\d\W_]/.test(password),
      required: false
    },
    {
      id: 'noEmailName',
      label: 'Does not contain your email name',
      met:
        password.length > 0 &&
        (emailName.length < 3 || !password.toLowerCase().includes(emailName)),
      required: false
    }
  ]
}

export interface PasswordChangeFields {
  currentPassword: string
  newPassword: string
  confirmPassword: string
}

export type PasswordChangeErrors = Partial<Record<keyof PasswordChangeFields, string>>

export function validatePasswordChange(
  fields: PasswordChangeFields,
  options: { requireCurrent: boolean; minLength?: number }
): PasswordChangeErrors {
  const minLength = options.minLength ?? PASSWORD_MIN_LENGTH
  const errors: PasswordChangeErrors = {}
  if (options.requireCurrent && !fields.currentPassword) {
    errors.currentPassword = 'Enter your current password.'
  }
  if (fields.newPassword.length < minLength) {
    errors.newPassword = `Use at least ${minLength} characters.`
  } else if (passwordByteLength(fields.newPassword) > PASSWORD_MAX_BYTES) {
    errors.newPassword = PASSWORD_TOO_LONG_MESSAGE
  } else if (
    options.requireCurrent &&
    fields.currentPassword &&
    fields.newPassword === fields.currentPassword
  ) {
    errors.newPassword =
      'The new password is the same as your current one. Choose a different password.'
  }
  if (!fields.confirmPassword) {
    errors.confirmPassword = 'Confirm your new password.'
  } else if (fields.confirmPassword !== fields.newPassword) {
    errors.confirmPassword = 'The passwords do not match.'
  }
  return errors
}
