import { useCallback } from 'react'
import { Mic } from 'lucide-react'
import { VoiceMicButton } from './VoiceMicButton'
import { Button } from '@/components/ui/Button'
import { useUIStore } from '@/stores/ui-store'
import { selectLfm3Problem, selectVoiceMicAvailability, useVoiceStore } from '@/stores/voice-store'
import { SettingsTab } from '@/types'
import { MASTERMIND_COMPOSER_KEY } from '@/lib/voice-dictation-target'

export { MASTERMIND_COMPOSER_KEY } from '@/lib/voice-dictation-target'

/**
 * Start talking to Mastermind from anywhere — or, with LFM3 Audio selected as
 * the speech model, to LFM3 itself.
 *
 * The button sits beside the Mastermind control in the top bar, so it is
 * reachable from every view. It names the Mastermind composer explicitly: a
 * turn started away from a text box would otherwise write the words nowhere,
 * which is what the global shortcut does on purpose.
 *
 * It opens the drawer first, so the user watches the words arrive in a box they
 * can edit and send, rather than into something hidden.
 *
 * It hides itself when voice is unavailable or switched off, like every other
 * voice control. With LFM3 Audio selected but not able to run yet (its Python
 * runtime is missing), it stays in the bar, marked, and opens Voice settings:
 * hiding it there left the user with no clue why the microphone was gone.
 */
export function TopBarVoiceButton(): React.JSX.Element | null {
  const setShowOrchestrator = useUIStore((s) => s.setShowOrchestrator)
  const conversational = useVoiceStore((s) => s.conversation)
  // LFM3 Audio is the active model: the voice-to-voice model is the one to
  // talk to, so this button runs a command turn through the standalone LFM3
  // tool loop (task tools, spoken reply) instead of dictating to Mastermind.
  const standalone = useVoiceStore((s) => s.standalone)

  const replyMic = useVoiceStore((s) => s.replyMic)
  const availability = useVoiceStore(selectVoiceMicAvailability)
  const lfm3Problem = useVoiceStore(selectLfm3Problem)
  const setSettingsTab = useUIStore((s) => s.setSettingsTab)
  const openSettings = useUIStore((s) => s.openSettings)

  const revealComposer = useCallback(() => {
    setShowOrchestrator(true)
  }, [setShowOrchestrator])

  if (availability === 'hidden') return null

  if (availability === 'setup') {
    return (
      <Button
        type="button"
        variant="ghost"
        size="icon"
        onClick={() => {
          setSettingsTab(SettingsTab.VOICE)
          openSettings()
        }}
        className="relative h-7 w-7 shrink-0 rounded-lg text-muted-foreground hover:text-foreground"
        title={`${lfm3Problem} Open Voice settings.`}
        aria-label="LFM3 needs setup. Open Voice settings."
        data-testid="voice-mic-setup"
      >
        <Mic className="h-4 w-4" />
        <span className="absolute right-0.5 top-0.5 h-1.5 w-1.5 rounded-full bg-yellow-500" aria-hidden />
      </Button>
    )
  }

  if (standalone) {
    return (
      <VoiceMicButton
        mode="command"
        emphasis="strong"
        className="h-7 w-7"
        title={replyMic ? 'Stop LFM3 and the mic' : 'Talk to LFM3'}
      />
    )
  }

  return (
    <VoiceMicButton
      composerKey={MASTERMIND_COMPOSER_KEY}
      onBeforeStart={revealComposer}
      // The loudest control in the bar — by colour, not by size. Speaking is
      // the point here and the written word beside it is the fallback.
      emphasis="strong"
      className="h-7 w-7"
      title={
        conversational
          ? 'Talk to Mastermind. Each pause sends what you said.'
          : 'Dictate to Mastermind'
      }
    />
  )
}
