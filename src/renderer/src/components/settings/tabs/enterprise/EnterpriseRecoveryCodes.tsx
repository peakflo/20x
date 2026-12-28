import { useState } from 'react'
import { Check, Copy, Download, Loader2 } from 'lucide-react'
import { Button } from '@/components/ui/Button'
import { Checkbox } from '@/components/ui/Checkbox'
import { useEnterpriseStore } from '@/stores/enterprise-store'
import { EnterpriseAuthAlert } from './EnterpriseAuthAlert'

/**
 * Recovery codes, shown ONCE. The server keeps only hashes, so the user must
 * copy or download them now; "Done" stays disabled until they confirm.
 */
export function EnterpriseRecoveryCodes({
  codes,
  onDone,
  onCancel
}: {
  codes: string[]
  onDone: () => void
  onCancel: () => void
}) {
  const saved = useEnterpriseStore((s) => s.recoveryCodesSaved)
  const setRecoveryCodesSaved = useEnterpriseStore((s) => s.setRecoveryCodesSaved)
  const setAuthStepSubmitting = useEnterpriseStore((s) => s.setAuthStepSubmitting)
  const completeMfaSetup = useEnterpriseStore((s) => s.completeMfaSetup)
  const [feedback, setFeedback] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)
  const text = codes.join('\n')

  const done = async () => {
    if (!saved || submitting) return
    setSubmitting(true)
    setAuthStepSubmitting(true)
    try {
      await completeMfaSetup()
      onDone()
    } finally {
      setSubmitting(false)
      setAuthStepSubmitting(false)
    }
  }

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text)
      setFeedback('Recovery codes copied.')
    } catch {
      setFeedback('Could not copy. Select the codes and copy them.')
    }
  }

  const download = () => {
    const blob = new Blob(
      [`20x two-factor recovery codes\nEach code works once.\n\n${text}\n`],
      { type: 'text/plain' }
    )
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.download = '20x-recovery-codes.txt'
    link.click()
    URL.revokeObjectURL(url)
  }

  return (
    <div className="flex flex-col gap-4">
      <div>
        <h3 className="text-base font-semibold text-foreground">Save your recovery codes</h3>
        <p className="text-xs text-muted-foreground">Step 2 of 2 · two-factor authentication is on</p>
        <p className="mt-1 text-sm text-muted-foreground">
          We show these codes only once. Each code works one time if you lose your device.
        </p>
      </div>
      <ul
        aria-label="Recovery codes"
        className="grid grid-cols-2 gap-2 rounded-md border border-border bg-muted/40 p-3 font-mono text-sm text-foreground"
      >
        {codes.map((code) => (
          <li key={code}>{code}</li>
        ))}
      </ul>
      <div className="flex gap-2">
        <Button type="button" variant="outline" size="sm" onClick={copy}>
          <Copy className="mr-1 h-3.5 w-3.5" />
          Copy
        </Button>
        <Button type="button" variant="outline" size="sm" onClick={download}>
          <Download className="mr-1 h-3.5 w-3.5" />
          Download .txt
        </Button>
      </div>
      {feedback && (
        <EnterpriseAuthAlert tone={feedback.startsWith('Could not') ? 'error' : 'info'}>
          {feedback}
        </EnterpriseAuthAlert>
      )}
      <label className="flex items-center gap-2 text-sm text-foreground cursor-pointer">
        <Checkbox
          checked={saved}
          disabled={submitting}
          onCheckedChange={(checked) => setRecoveryCodesSaved(checked === true)}
          aria-label="I saved these codes in a safe place"
        />
        I saved these codes in a safe place
      </label>
      <div className="flex items-center justify-between gap-2 pt-1">
        <Button type="button" variant="ghost" size="sm" onClick={onCancel} disabled={submitting}>
          Cancel
        </Button>
        <Button type="button" disabled={!saved || submitting} onClick={() => void done()}>
          {submitting ? (
            <Loader2 className="mr-1 h-4 w-4 animate-spin" />
          ) : (
            <Check className="mr-1 h-4 w-4" />
          )}
          Done
        </Button>
      </div>
    </div>
  )
}
