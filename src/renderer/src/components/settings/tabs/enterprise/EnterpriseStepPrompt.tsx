import { useCallback, useEffect, useRef, useState } from 'react'
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogBody,
  DialogDescription
} from '@/components/ui/Dialog'
import { enterpriseApi } from '@/lib/ipc-client'
import { useEnterpriseStore } from '@/stores/enterprise-store'
import { EnterpriseAuthStepContent, enterpriseAuthStepHeader } from './EnterpriseAuthStepContent'
import { EnterpriseRecoveryCodesLeaveConfirm } from './EnterpriseRecoveryCodesLeaveConfirm'

/**
 * Global dialog for a background-refresh refusal. The established session
 * stays signed in; completing the step refreshes it and closes the dialog.
 */
export function EnterpriseStepPrompt() {
  const stepPromptOpen = useEnterpriseStore((s) => s.stepPromptOpen)
  const authStep = useEnterpriseStore((s) => s.authStep)
  const closeStepPrompt = useEnterpriseStore((s) => s.closeStepPrompt)
  const handleStepRequired = useEnterpriseStore((s) => s.handleStepRequired)

  useEffect(() => {
    const unsubscribe = enterpriseApi.onStepRequired((event) => {
      useEnterpriseStore.getState().handleStepRequired(event)
    })
    return unsubscribe
  }, [handleStepRequired])

  const open = stepPromptOpen && authStep?.source === 'refresh'
  const header = authStep ? enterpriseAuthStepHeader(authStep) : null
  const [leaveRecoveryConfirmOpen, setLeaveRecoveryConfirmOpen] = useState(false)
  const pendingLeaveRef = useRef<(() => void) | null>(null)

  const requestLeave = useCallback((action: () => void) => {
    const state = useEnterpriseStore.getState()
    if (state.authStepSubmitting) return
    if (
      state.authStep?.step === 'mfa_setup' &&
      state.recoveryCodes !== null &&
      !state.recoveryCodesSaved
    ) {
      pendingLeaveRef.current = action
      setLeaveRecoveryConfirmOpen(true)
      return
    }
    action()
  }, [])

  const handleClose = useCallback(() => {
    requestLeave(() => void closeStepPrompt())
  }, [requestLeave, closeStepPrompt])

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
      <Dialog open={open} onOpenChange={(next) => !next && handleClose()}>
        <DialogContent className="max-w-md">
          {header && (
            <>
              <DialogHeader>
                <DialogTitle>{header.title}</DialogTitle>
                <DialogDescription>{header.description}</DialogDescription>
              </DialogHeader>
              <DialogBody>
                {authStep && (
                  <EnterpriseAuthStepContent
                    stepState={authStep}
                    onFinished={() => {}}
                    onCancel={handleClose}
                  />
                )}
              </DialogBody>
            </>
          )}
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
