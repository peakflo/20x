import { useEffect, useState } from 'react'
import { SettingsSection } from '../SettingsSection'
import { Switch } from '@/components/ui/Switch'
import { Label } from '@/components/ui/Label'
import { settingsApi } from '@/lib/ipc-client'
import { SUGGEST_NEXT_PROMPT_SETTING, isSuggestNextPromptEnabled } from '@shared/prompt-suggestion'
import { CANVAS_SNAPSHOTS_SETTING, isCanvasSnapshotsEnabled, setCanvasSnapshotsEnabled } from '@/components/canvas/canvas-snapshot-settings'
import { clearSnapshotStore } from '@/components/canvas/canvas-snapshot-store'

function SuggestNextPromptSetting() {
  const [enabled, setEnabled] = useState(false)
  const [loaded, setLoaded] = useState(false)

  useEffect(() => {
    settingsApi.get(SUGGEST_NEXT_PROMPT_SETTING)
      .then((value) => setEnabled(isSuggestNextPromptEnabled(value)))
      .catch(() => undefined)
      .finally(() => setLoaded(true))
  }, [])

  const handleChange = (checked: boolean): void => {
    setEnabled(checked)
    void settingsApi.set(SUGGEST_NEXT_PROMPT_SETTING, checked ? 'true' : 'false')
  }

  return (
    <div className="flex items-center justify-between gap-4 rounded-lg border border-border bg-card px-4 py-3">
      <div className="space-y-0.5">
        <Label htmlFor="suggest-next-prompt">Suggest next prompt</Label>
        <p className="text-xs text-muted-foreground">
          Show a predicted next message after a Claude Code, Codex or Pi turn. Tab uses it. Each is an extra
          request on your plan.
        </p>
        <p className="text-xs text-muted-foreground">
          Turning it on applies to new or resumed sessions of all three. Turning it off hides suggestions at once
          and stops Pi's extra requests on its next turn; Claude Code and Codex sessions already running keep
          making their requests until they restart. Needs Codex 0.164 or newer and Pi 1.1 or newer. For Pi every
          suggestion is an extra model request on the session's current model. It reuses the session's system
          prompt, tools and history unchanged, so it is billed at the cached rate only if your provider caches
          the prompt prefix.
        </p>
      </div>
      <Switch
        id="suggest-next-prompt"
        checked={enabled}
        onCheckedChange={handleChange}
        disabled={!loaded}
      />
    </div>
  )
}

function CanvasSnapshotsSetting() {
  const [enabled, setEnabled] = useState(true)
  const [loaded, setLoaded] = useState(false)
  const [cleared, setCleared] = useState(false)

  useEffect(() => {
    settingsApi.get(CANVAS_SNAPSHOTS_SETTING)
      .then((value) => setEnabled(isCanvasSnapshotsEnabled(value)))
      .catch(() => undefined)
      .finally(() => setLoaded(true))
  }, [])

  const handleChange = (checked: boolean): void => {
    setEnabled(checked)
    setCanvasSnapshotsEnabled(checked)
    void settingsApi.set(CANVAS_SNAPSHOTS_SETTING, checked ? 'true' : 'false')
  }

  const handleClear = (): void => {
    const api = (window as { electronAPI?: { canvasSnapshot?: { clear?: () => Promise<void> } } }).electronAPI?.canvasSnapshot
    void Promise.resolve(api?.clear?.()).finally(() => {
      clearSnapshotStore()
      setCleared(true)
    })
  }

  return (
    <div className="flex items-center justify-between gap-4 rounded-lg border border-border bg-card px-4 py-3">
      <div className="space-y-0.5">
        <Label htmlFor="canvas-panel-snapshots">Canvas panel snapshots</Label>
        <p className="text-xs text-muted-foreground">
          Experimental. Task panels on the canvas show a cached image instead of redrawing their live view; only the
          selected panel and the panels at rest near the screen centre run live. Images are captured when a panel is
          fully on screen and settled, and kept on disk (up to 200 MB).
        </p>
        <button
          type="button"
          onClick={handleClear}
          className="text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground"
        >
          {cleared ? 'Snapshot cache cleared' : 'Clear snapshot cache'}
        </button>
      </div>
      <Switch
        id="canvas-panel-snapshots"
        checked={enabled}
        onCheckedChange={handleChange}
        disabled={!loaded}
      />
    </div>
  )
}

export function LabsSettings() {
  return (
    <div className="space-y-8">
      <SettingsSection title="Labs" description="Experimental features. They may change. Most are off by default.">
        <SuggestNextPromptSetting />
        <CanvasSnapshotsSetting />
      </SettingsSection>
    </div>
  )
}
