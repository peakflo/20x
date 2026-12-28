import { Button } from '@/components/ui/Button'
import { useEnterpriseStore, type EnterpriseAuthStepState } from '@/stores/enterprise-store'
import { EnterpriseAuthAlert } from './EnterpriseAuthAlert'
import { EnterpriseMfaChallenge } from './EnterpriseMfaChallenge'
import { EnterpriseMfaSetup } from './EnterpriseMfaSetup'
import { EnterprisePasswordChange } from './EnterprisePasswordChange'
import { formatDate } from './enterprise-auth-messages'

export function enterpriseAuthStepHeader(state: EnterpriseAuthStepState): {
  title: string
  description: string
} {
  if (state.step === 'mfa_code') {
    return {
      title: 'Two-factor authentication',
      description: state.message || 'Enter the code from your authenticator app.'
    }
  }
  if (state.step === 'mfa_setup') {
    return {
      title: 'Set up two-factor authentication',
      description:
        state.reason === 'recovery_code'
          ? 'Your recovery code was accepted. Set up a new authenticator app to continue.'
          : state.message || 'Set up two-factor authentication with an authenticator app to continue.'
    }
  }
  const expired = formatDate(state.passwordExpiredAt)
  return {
    title: 'Change your password',
    description: expired
      ? `${state.message} Your password expired on ${expired}.`
      : state.message || 'Your password has expired. Choose a new password to continue.'
  }
}

export function EnterpriseAuthStepContent({
  stepState,
  onFinished,
  onCancel
}: {
  stepState: EnterpriseAuthStepState
  onFinished: () => void
  onCancel: () => void
}) {
  const error = useEnterpriseStore((s) => s.error)
  const authStepNotice = useEnterpriseStore((s) => s.authStepNotice)
  const isLoading = useEnterpriseStore((s) => s.isLoading)
  const continueAfterStep = useEnterpriseStore((s) => s.continueAfterStep)
  const setAuthStepSubmitting = useEnterpriseStore((s) => s.setAuthStepSubmitting)
  const userEmail = useEnterpriseStore((s) => s.userEmail)
  const mfaSetupCompleted = useEnterpriseStore((s) => s.mfaSetupCompleted)
  const passwordChangeCompleted = useEnterpriseStore((s) => s.passwordChangeCompleted)
  const mfaChallengeCompleted = useEnterpriseStore((s) => s.mfaChallengeCompleted)

  const retry = async () => {
    setAuthStepSubmitting(true)
    try {
      await continueAfterStep()
      onFinished()
    } finally {
      setAuthStepSubmitting(false)
    }
  }

  return (
    <div className="flex flex-col gap-4">
      {authStepNotice && (
        <EnterpriseAuthAlert tone="info">{authStepNotice}</EnterpriseAuthAlert>
      )}

      {error && (
        <div className="flex flex-col gap-2">
          <EnterpriseAuthAlert tone="error">{error}</EnterpriseAuthAlert>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="self-end"
            disabled={isLoading}
            onClick={() => void retry()}
          >
            Try again
          </Button>
        </div>
      )}

      {stepState.step === 'mfa_code' && !mfaChallengeCompleted && (
        <EnterpriseMfaChallenge
          email={userEmail}
          factors={stepState.factors}
          onFinished={onFinished}
          onCancel={onCancel}
        />
      )}

      {stepState.step === 'mfa_setup' && !mfaSetupCompleted && (
        <EnterpriseMfaSetup
          email={userEmail}
          isRecovery={stepState.reason === 'recovery_code'}
          recoveryEmailSent={stepState.recoveryEmailSent}
          recoveryGrantsRevoked={stepState.recoveryGrantsRevoked}
          onFinished={onFinished}
          onCancel={onCancel}
        />
      )}

      {stepState.step === 'password_change' && !passwordChangeCompleted && (
        <EnterprisePasswordChange email={userEmail} onFinished={onFinished} onCancel={onCancel} />
      )}
    </div>
  )
}
