import { useEffect, useState } from 'react'
import { AlertTriangle, Check, Download, FolderOpen, Loader2, RefreshCw } from 'lucide-react'
import { Button } from '@/components/ui/Button'
import { Input } from '@/components/ui/Input'
import { voiceApi } from '@/lib/ipc-client'
import { isLfm3RuntimeUnchecked, useVoiceStore } from '@/stores/voice-store'

/**
 * The Python runtime LFM3 Audio runs in, shown inside the LFM3 model card.
 *
 * LFM3 does not use the Node speech runtime above it: it needs Python with
 * mlx-vlm. Without one, voice cannot start, so this row says so next to the
 * model and offers the ways out: one-click setup, a Python of your own, or
 * another look.
 */
export function Lfm3RuntimeRow(): React.JSX.Element | null {
  const status = useVoiceStore((s) => s.lfm3Runtime)
  const detect = useVoiceStore((s) => s.detectLfm3Runtime)
  const setPython = useVoiceStore((s) => s.setLfm3Python)
  const install = useVoiceStore((s) => s.installLfm3Runtime)
  const [draft, setDraft] = useState('')
  const [busy, setBusy] = useState(false)
  const [showPath, setShowPath] = useState(false)

  // Ask main once on mount: the snapshot may predate a runtime set up since.
  useEffect(() => {
    void voiceApi.getLfm3Runtime?.().then((next) => {
      if (next) useVoiceStore.setState({ lfm3Runtime: next })
    })
  }, [])

  useEffect(() => setDraft(status?.customPath ?? ''), [status?.customPath])

  if (!status || isLfm3RuntimeUnchecked(status)) return null

  const run = async (fn: () => Promise<void>): Promise<void> => {
    setBusy(true)
    try {
      await fn()
    } finally {
      setBusy(false)
    }
  }

  const pick = async (): Promise<void> => {
    const { path } = await voiceApi.pickLfm3Python()
    if (!path) return
    setDraft(path)
    await run(() => setPython(path))
  }

  const pathEditor = (
    <div className="mt-2 flex items-center gap-2" data-testid="voice-lfm3-python-editor">
      <Input
        value={draft}
        placeholder="Python path (empty: find automatically)"
        onChange={(e) => setDraft(e.target.value)}
        className="h-8 text-xs"
        data-testid="voice-lfm3-python-input"
      />
      <Button size="sm" variant="outline" disabled={busy} onClick={() => void pick()} title="Choose Python">
        <FolderOpen className="h-3.5 w-3.5" />
      </Button>
      <Button
        size="sm"
        variant="outline"
        disabled={busy || draft === status.customPath}
        onClick={() => void run(() => setPython(draft))}
        data-testid="voice-lfm3-python-save"
      >
        Use
      </Button>
    </div>
  )

  if (status.installing) {
    return (
      <div className="mt-3 rounded-md border border-border p-2 text-xs" data-testid="voice-lfm3-runtime">
        <p className="flex items-center gap-1.5 text-foreground">
          <Loader2 className="h-3.5 w-3.5 animate-spin" />
          Setting up… {Math.round(status.percent)}%
        </p>
        <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-muted">
          <div className="h-full rounded-full bg-primary transition-all" style={{ width: `${status.percent}%` }} />
        </div>
        {status.log && (
          <pre className="mt-2 max-h-24 overflow-auto whitespace-pre-wrap text-[10px] text-muted-foreground">
            {status.log.split('\n').slice(-6).join('\n')}
          </pre>
        )}
      </div>
    )
  }

  if (status.ready) {
    return (
      <div className="mt-3 rounded-md border border-border p-2 text-xs" data-testid="voice-lfm3-runtime">
        <div className="flex items-center justify-between gap-2">
          <p
            className="inline-flex items-center gap-1 text-green-500"
            title={status.pythonPath ?? undefined}
            data-testid="voice-lfm3-runtime-ready"
          >
            <Check className="h-3 w-3" />
            Python runtime ready
          </p>
          <Button
            size="sm"
            variant="ghost"
            className="h-6 shrink-0 px-1.5 text-[11px]"
            onClick={() => setShowPath((v) => !v)}
          >
            Change
          </Button>
        </div>
        {status.error && <p className="mt-1 text-yellow-500">{status.error}</p>}
        {showPath && pathEditor}
      </div>
    )
  }

  return (
    <div className="mt-3 rounded-md border border-yellow-500/40 bg-yellow-500/5 p-2 text-xs" data-testid="voice-lfm3-runtime">
      <p className="flex items-start gap-1.5 text-foreground" data-testid="voice-lfm3-runtime-missing">
        <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-yellow-500" />
        <span>
          {status.platformSupported
            ? 'LFM3 needs its Python runtime (about 700 MB).'
            : 'LFM3 Audio runs on Apple Silicon Macs only.'}
        </span>
      </p>
      {/* With nothing found at all, the text above already says it all. */}
      {status.error && (status.checked.length > 0 || status.log) && (
        <p className="mt-1 break-words text-red-400" data-testid="voice-lfm3-runtime-error">{status.error}</p>
      )}
      {status.log && status.error && (
        <pre className="mt-1 max-h-24 overflow-auto whitespace-pre-wrap text-[10px] text-muted-foreground">
          {status.log.split('\n').slice(-6).join('\n')}
        </pre>
      )}
      {status.platformSupported && (
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <Button size="sm" disabled={busy} onClick={() => void run(install)} data-testid="voice-lfm3-runtime-install">
            <Download className="mr-1.5 h-3.5 w-3.5" />
            Set up
          </Button>
          <Button size="sm" variant="outline" disabled={busy} onClick={() => void run(detect)} data-testid="voice-lfm3-runtime-detect">
            <RefreshCw className="mr-1.5 h-3.5 w-3.5" />
            Detect again
          </Button>
        </div>
      )}
      {status.platformSupported && pathEditor}
    </div>
  )
}
