import { useCallback } from 'react'
import { VoiceMicButton } from './VoiceMicButton'
import { useUIStore } from '@/stores/ui-store'
import { useVoiceStore } from '@/stores/voice-store'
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
 * voice control.
 */
export function TopBarVoiceButton(): React.JSX.Element | null {
  const setShowOrchestrator = useUIStore((s) => s.setShowOrchestrator)
  const conversational = useVoiceStore((s) => s.conversation)
  // LFM3 Audio is the active model: the voice-to-voice model is the one to
  // talk to, so this button runs a command turn through the standalone LFM3
  // tool loop (task tools, spoken reply) instead of dictating to Mastermind.
  const standalone = useVoiceStore((s) => s.standalone)

  const revealComposer = useCallback(() => {
    setShowOrchestrator(true)
  }, [setShowOrchestrator])

  if (standalone) {
    return (
      <VoiceMicButton
        mode="command"
        emphasis="strong"
        className="h-7 w-7"
        title="Talk to LFM3. It answers out loud and can list, find, create and update tasks."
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
