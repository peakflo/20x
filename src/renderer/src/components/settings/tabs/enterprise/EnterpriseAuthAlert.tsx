import type { ReactNode } from 'react'
import { cn } from '@/lib/utils'

type Tone = 'error' | 'warning' | 'success' | 'info'

const TONE_CLASSES: Record<Tone, string> = {
  error: 'bg-destructive/10 border-destructive/20 text-destructive',
  warning: 'bg-amber-500/10 border-amber-500/25 text-amber-800 dark:text-amber-300',
  success: 'bg-emerald-500/10 border-emerald-500/25 text-emerald-800 dark:text-emerald-300',
  info: 'bg-primary/10 border-primary/20 text-foreground'
}

export function EnterpriseAuthAlert({
  tone = 'error',
  children,
  className
}: {
  tone?: Tone
  children: ReactNode
  className?: string
}) {
  return (
    <div
      role={tone === 'error' ? 'alert' : 'status'}
      className={cn('rounded-md border px-3 py-2 text-sm', TONE_CLASSES[tone], className)}
    >
      {children}
    </div>
  )
}
