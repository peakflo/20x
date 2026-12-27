import { useEffect } from 'react'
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

  return (
    <Dialog open={open} onOpenChange={(next) => !next && void closeStepPrompt()}>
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
                  onCancel={() => void closeStepPrompt()}
                />
              )}
            </DialogBody>
          </>
        )}
      </DialogContent>
    </Dialog>
  )
}
