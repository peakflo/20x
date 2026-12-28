/**
 * Shared types for the in-window enterprise sign-in steps (2FA challenge,
 * mandatory authenticator setup, and expired password change).
 *
 * These types cross the main → renderer IPC boundary. They intentionally never
 * contain Supabase access/refresh tokens or Workflo JWTs: tokens stay in the
 * main process.
 */

export const ENTERPRISE_STEP_REQUIRED_CHANNEL = 'enterprise:stepRequired'

export type EnterpriseAuthStep = 'mfa_code' | 'mfa_setup' | 'password_change'

export interface EnterpriseMfaFactor {
  id: string
  friendlyName: string | null
}

export type EnterpriseStepRequired =
  | {
      status: 'step_required'
      step: 'mfa_code'
      message: string
      reason?: string
      factors: EnterpriseMfaFactor[]
    }
  | {
      status: 'step_required'
      step: 'mfa_setup'
      message: string
      reason?: string
    }
  | {
      status: 'step_required'
      step: 'password_change'
      message: string
      passwordExpiredAt?: string
    }

/** Temporary policy outage (503 SIGN_IN_POLICY_UNAVAILABLE). Keep the session. */
export interface EnterpriseUnavailable {
  status: 'unavailable'
  message: string
  /** Parsed Retry-After header (seconds), when the server sent one. */
  retryAfterSeconds?: number
}

export type EnterpriseRefusal = EnterpriseStepRequired | EnterpriseUnavailable

export interface EnterpriseLoginSuccess {
  userId: string
  email: string
  companies: { id: string; name: string; isPrimary: boolean }[]
}

/**
 * Result of listing companies for an established session. New servers can
 * refuse at /verify when 2FA/setup/password is required before listing.
 */
export type EnterpriseListCompaniesOutcome =
  | { id: string; name: string; isPrimary: boolean }[]
  | EnterpriseRefusal

/**
 * Result of a password/browser sign-in or a re-verification after a security
 * step. Old servers return companies directly; new servers can refuse at
 * /verify before returning any companies.
 */
export type EnterpriseLoginOutcome = EnterpriseLoginSuccess | EnterpriseRefusal

export interface EnterpriseSelectTenantSuccess {
  status: 'ok'
  token: string
  tenant: { id: string; name: string; brandSpaces?: boolean }
  /** Non-fatal warnings from post-auth setup (e.g. AI gateway key fetch failure). */
  warnings?: string[]
}

export type EnterpriseSelectTenantOutcome = EnterpriseSelectTenantSuccess | EnterpriseRefusal

export interface EnterpriseRefreshSuccess {
  status: 'ok'
  token: string
}

export type EnterpriseRefreshOutcome = EnterpriseRefreshSuccess | EnterpriseRefusal

export interface EnterpriseSecurityError {
  status: 'error'
  code: string | null
  message: string
  attemptsRemaining?: number
  lockedUntil?: string
}

export type EnterpriseSecurityOutcome<T> = ({ status: 'ok' } & T) | EnterpriseSecurityError

export type EnterpriseMfaVerifyResult = { status: 'ok' } | EnterpriseSecurityError

export interface EnterpriseRecoverySuccess {
  recoveryCodesRemaining: number
  factorsDeleted?: number
  grantsRevoked?: boolean
  emailSent?: boolean
}

export type EnterpriseRecoveryResult = EnterpriseSecurityOutcome<EnterpriseRecoverySuccess>

export interface EnterpriseMfaEnrollment {
  factorId: string
  qrCode: string
  secret: string
  uri: string
}

export type EnterpriseEnrollResult = EnterpriseSecurityOutcome<EnterpriseMfaEnrollment>

export type EnterpriseEnrollVerifyResult = EnterpriseSecurityOutcome<{
  recoveryCodes: string[]
}>

export interface EnterprisePasswordSuccess {
  passwordStatus: 'changed' | 'unconfirmed'
  message?: string
  revoked?: boolean
  passwordChangedAt?: string
}

export type EnterprisePasswordChangeResult = EnterpriseSecurityOutcome<EnterprisePasswordSuccess>
