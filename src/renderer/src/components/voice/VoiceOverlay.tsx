import { useEffect, useRef, useState } from 'react'
import { AlertTriangle, Check, Mic, RotateCcw, X } from 'lucide-react'
import { Button } from '@/components/ui/Button'
import { selectVoiceReady, useVoiceStore } from '@/stores/voice-store'
import type { VoiceCandidate, VoiceConversationEntry, VoiceTurnLatency } from '@shared/voice'

const RESULT_VISIBLE_MS = 6000
/** The LFM3 conversation stays on screen this long after the last change. */
export const CHAT_VISIBLE_MS = 20000
/** Lines of the conversation shown at once. */
const CHAT_LINES = 6

/**
 * The in-app voice surface (design §5.3 and §5.5):
 *  - a listening indicator,
 *  - a live transcript bubble,
 *  - an explicit confirmation card for every action that needs one.
 *
 * Confirmation is always visual. A spoken "yes" never approves anything, so a
 * mis-heard word cannot start or approve work on its own.
 *
 * Reading aloud shows nothing. The user hears the answer, so a bubble that says
 * so tells them what they already know and covers the screen while it does it.
 * Escape still stops the reading, and so does speaking.
 *
 * An LFM3 reply is the exception: the microphone is open while it plays, and an
 * open microphone is always shown.
 */
export function VoiceOverlay() {
  // Hidden until the optional runtime is installed and voice is switched on.
  const ready = useVoiceStore(selectVoiceReady)
  const state = useVoiceStore((s) => s.state)
  const partial = useVoiceStore((s) => s.partial)
  const final = useVoiceStore((s) => s.final)
  const mode = useVoiceStore((s) => s.mode)
  const confirmation = useVoiceStore((s) => s.confirmation)
  const result = useVoiceStore((s) => s.result)
  const confirm = useVoiceStore((s) => s.confirm)
  const dismiss = useVoiceStore((s) => s.dismiss)
  const cancel = useVoiceStore((s) => s.cancel)
  const endTurn = useVoiceStore((s) => s.endTurn)
  const clearResult = useVoiceStore((s) => s.clearResult)
  // Nothing is drawn while an answer is read, but Escape must still stop it.
  const speaking = useVoiceStore((s) => s.speaking)
  const stopSpeaking = useVoiceStore((s) => s.stopSpeaking)
  const replyMic = useVoiceStore((s) => s.replyMic)
  const micSilent = useVoiceStore((s) => s.micSilent)
  const micOpening = useVoiceStore((s) => s.micOpening)
  const modelLoading = useVoiceStore((s) => s.modelLoading)

  // Escape cancels the current turn or the open confirmation.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      if (confirmation) void dismiss()
      // The microphone is open in both, and Escape always closes it.
      else if (state === 'listening' || replyMic) void cancel()
      // Escape also stops speech. It is the one key a user reaches for when
      // the app is talking and they want it to stop.
      else if (speaking) void stopSpeaking()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [confirmation, state, replyMic, dismiss, cancel, speaking, stopSpeaking])

  useEffect(() => {
    if (!result) return undefined
    const timer = setTimeout(clearResult, RESULT_VISIBLE_MS)
    return () => clearTimeout(timer)
  }, [result, clearResult])

  const standalone = useVoiceStore((s) => s.standalone)
  const chat = useVoiceStore((s) => s.chat)
  const chatUpdatedAt = useVoiceStore((s) => s.chatUpdatedAt)
  const chatSession = useVoiceStore((s) => s.chatSession)
  const [, rerender] = useState(0)
  // Hide the conversation after a quiet spell, without a store change.
  useEffect(() => {
    if (!chatUpdatedAt) return undefined
    const left = chatUpdatedAt + CHAT_VISIBLE_MS - Date.now()
    if (left <= 0) return undefined
    const timer = setTimeout(() => rerender((n) => n + 1), left + 50)
    return () => clearTimeout(timer)
  }, [chatUpdatedAt])

  if (!ready) return null

  const listening = state === 'listening'
  const transcribing = state === 'transcribing'
  // A spoken command is being worked on: the words are in and the standalone
  // LFM3 loop is choosing and running a tool, which takes seconds. Without
  // this the bubble said "Writing the words" for the whole wait, or vanished
  // while a confirmed change ran, and the top-bar turn looked stuck.
  const working =
    mode === 'command' && (state === 'executing' || (transcribing && Boolean(final)))
  const replying = replyMic && speaking
  const micOpen = listening || replyMic
  const waiting = !listening && !replying && (transcribing || working)
  const showBubble = listening || replying || transcribing || working || Boolean(partial)
  const showChat =
    standalone &&
    chat.entries.length > 0 &&
    (chatSession || speaking || listening || transcribing || working || Date.now() - chatUpdatedAt < CHAT_VISIBLE_MS)
  if (!showBubble && !confirmation && !result && !showChat) return null

  // The exact words that will be sent, read from the call itself.
  const call = confirmation?.proposal.intent
  const outgoing = call?.type === 'lfm3_tool' && (call.tool === 'send_message' || call.tool === 'ask_mastermind') ? String(call.arguments.text) : null

  return (
    <div
      className="pointer-events-none fixed inset-x-0 bottom-6 z-50 flex flex-col items-center gap-2 px-4"
      data-testid="voice-overlay"
    >
      {showChat && <VoiceChatPanel entries={chat.entries} latency={chat.latency} />}

      {showBubble && (
        <div className="pointer-events-auto flex max-w-xl items-center gap-3 rounded-2xl border border-border bg-card/95 px-4 py-2.5 shadow-lg backdrop-blur">
          <MicLevel open={micOpen} />
          <div className="min-w-0 flex-1">
            <p className="text-[11px] uppercase tracking-wide text-muted-foreground">
              {/* One word for one state. "Listening — pause to send" read as
                  an instruction to do something, when it only described what
                  happens next by itself. */}
              {replying
                ? 'LFM3 is speaking'
                : working
                ? standalone
                  ? 'LFM3 is thinking'
                  : 'Working on it'
                : transcribing
                  ? 'Writing the words'
                  : 'Listening'}
            </p>
            {/* Only the words being spoken now. A sentence that was already
                sent is in the transcript above, and repeating it here says
                the same thing twice. */}
            <p className="truncate text-sm text-foreground" data-testid="voice-transcript">
              {replying ? (
                'Talk to interrupt'
              ) : waiting ? (
                (working && final) || partial || <WaitingText loading={modelLoading} />
              ) : (
                partial || (micOpening ? 'Opening the mic…' : micSilent ? 'No sound from the microphone.' : 'Speak now')
              )}
            </p>
          </div>
          {micOpen && (
            <Button
              variant="ghost"
              size="icon"
              className="h-7 w-7 shrink-0 rounded-full text-muted-foreground hover:text-foreground"
              onClick={() => void (listening ? endTurn() : cancel())}
              title={listening ? 'Stop listening. Escape throws the words away instead.' : 'Stop LFM3 and the mic'}
              aria-label="Stop listening"
              data-testid="voice-stop"
            >
              <X className="h-4 w-4" />
            </Button>
          )}
        </div>
      )}

      {confirmation && (
        <div
          className="pointer-events-auto w-full max-w-xl rounded-2xl border border-yellow-500/40 bg-card/98 p-4 shadow-xl backdrop-blur"
          role="alertdialog"
          aria-label="Confirm the voice command"
          data-testid="voice-confirmation"
        >
          <div className="flex items-start gap-3">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-yellow-500" />
            <div className="min-w-0 flex-1">
              <p className="break-words text-sm font-medium text-foreground">{confirmation.proposal.summary}</p>
              {outgoing !== null && (
                <p
                  className="mt-2 max-h-40 overflow-y-auto whitespace-pre-wrap break-words rounded-lg bg-muted px-3 py-2 text-sm text-foreground"
                  data-testid="voice-confirm-message"
                >
                  {outgoing}
                </p>
              )}
              <p className="mt-1 text-xs text-muted-foreground">
                Heard: “{confirmation.proposal.transcript}” · {reasonText(confirmation.reason)}
              </p>

              {confirmation.candidates && confirmation.candidates.length > 0 ? (
                <div className="mt-3 space-y-1.5">
                  {confirmation.candidates.map((candidate: VoiceCandidate) => (
                    <Button
                      key={`${candidate.kind}-${candidate.id}`}
                      size="sm"
                      variant="outline"
                      className="w-full justify-start"
                      onClick={() =>
                        void confirm(
                          candidate.kind === 'task'
                            ? { taskId: candidate.id }
                            : { agentName: candidate.label }
                        )
                      }
                    >
                      {candidate.label}
                    </Button>
                  ))}
                  <Button size="sm" variant="ghost" className="w-full" onClick={() => void dismiss()}>
                    None of these
                  </Button>
                </div>
              ) : (
                <div className="mt-3 flex items-center gap-2">
                  <Button size="sm" onClick={() => void confirm()} data-testid="voice-confirm-yes">
                    <Check className="mr-1.5 h-3.5 w-3.5" />
                    {outgoing !== null ? 'Send' : 'Confirm'}
                  </Button>
                  <Button size="sm" variant="outline" onClick={() => void dismiss()}>
                    <X className="mr-1.5 h-3.5 w-3.5" />
                    Cancel
                  </Button>
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {result && (
        <div
          className={`pointer-events-auto max-w-xl rounded-xl border px-4 py-2 text-sm shadow-lg backdrop-blur ${
            result.kind === 'ok'
              ? 'border-border bg-card/95 text-foreground'
              : 'border-red-500/40 bg-card/95 text-red-400'
          }`}
          role="status"
          data-testid="voice-result"
        >
          {result.message}
        </div>
      )}
    </div>
  )
}

/** Where a room ends and a shout begins, in dBFS. */
const QUIET_DB = -55
const LOUD_DB = -15

/**
 * The microphone, with a halo that follows the voice in both light and size.
 *
 * In decibels, as the ear hears it: a quiet voice is 1 % of full scale, and on a
 * linear halo that is no movement at all, so the user could not tell whether
 * they were heard. It is its own component because it renders for every batch of
 * audio, and nothing else has to.
 */
function MicLevel({ open }: { open: boolean }) {
  const loudness = useVoiceStore((s) => (open ? loudnessOf(s.level) : 0))
  return (
    <span className="relative flex h-6 w-6 items-center justify-center" data-testid="voice-level">
      <span
        className="absolute inset-0 rounded-full bg-primary transition-all duration-100"
        style={{ transform: `scale(${0.7 + loudness})`, opacity: 0.12 + loudness * 0.68 }}
        aria-hidden
      />
      <Mic
        className="relative h-3.5 w-3.5 text-primary transition-opacity duration-100"
        style={{ opacity: open ? 0.5 + loudness * 0.5 : 1 }}
      />
    </span>
  )
}

function loudnessOf(level: number): number {
  if (level <= 0) return 0
  const share = (20 * Math.log10(level) - QUIET_DB) / (LOUD_DB - QUIET_DB)
  // Steps of 5 %: smaller ones cannot be seen and cost a render each.
  return Math.round(Math.min(Math.max(share, 0), 1) * 20) / 20
}

const SLOW_MS = 10_000

/** Says more the longer the user waits, so a slow model does not look like a dead one. */
function WaitingText({ loading }: { loading: boolean }) {
  const [slow, setSlow] = useState(false)
  useEffect(() => {
    const timer = setTimeout(() => setSlow(true), SLOW_MS)
    return () => clearTimeout(timer)
  }, [])
  return <>{loading ? 'Loading LFM3…' : slow ? 'Still working…' : 'One moment…'}</>
}

/**
 * The LFM3 voice conversation: what the user said and what LFM3 answered,
 * newest last. The timings of the last turn and the tools used are tooltips.
 */
function VoiceChatPanel({ entries, latency }: { entries: VoiceConversationEntry[]; latency?: VoiceTurnLatency }) {
  const clearChat = useVoiceStore((s) => s.clearChat)
  const closeChat = useVoiceStore((s) => s.closeChat)
  const cancel = useVoiceStore((s) => s.cancel)
  const end = useRef<HTMLDivElement>(null)
  const shown = entries.slice(-CHAT_LINES)
  useEffect(() => {
    end.current?.scrollIntoView?.({ block: 'end' })
  }, [shown.length, shown[shown.length - 1]?.text])

  return (
    <div
      className="pointer-events-auto w-full max-w-xl rounded-2xl border border-border bg-card/95 p-3 shadow-lg backdrop-blur"
      data-testid="voice-chat"
      aria-label="Conversation with LFM3"
    >
      <div className="mb-2 flex items-center gap-2">
        <p
          className="text-[11px] uppercase tracking-wide text-muted-foreground"
          title={latency ? latencyText(latency) : undefined}
          data-testid="voice-chat-title"
        >
          LFM3 conversation
        </p>
        <div className="ml-auto flex items-center gap-1">
          <Button
            variant="ghost"
            size="icon"
            className="h-6 w-6 rounded-full text-muted-foreground hover:text-foreground"
            onClick={() => void clearChat()}
            title="New conversation"
            aria-label="New conversation"
            data-testid="voice-chat-clear"
          >
            <RotateCcw className="h-3.5 w-3.5" />
          </Button>
          <Button
            variant="ghost"
            size="icon"
            className="h-6 w-6 rounded-full text-muted-foreground hover:text-foreground"
            onClick={() => {
              closeChat()
              void cancel()
            }}
            title="Close"
            aria-label="Close the conversation"
            data-testid="voice-chat-close"
          >
            <X className="h-3.5 w-3.5" />
          </Button>
        </div>
      </div>
      <div className="max-h-64 space-y-1.5 overflow-y-auto text-sm">
        {shown.map((entry) => (
          <div
            key={entry.id}
            className={entry.role === 'user' ? 'flex justify-end' : 'flex justify-start'}
            data-testid={`voice-chat-${entry.role}`}
          >
            <p
              title={entry.tools?.filter(Boolean).join(', ') || undefined}
              className={`max-w-[85%] rounded-xl px-3 py-1.5 ${
                entry.role === 'user'
                  ? 'bg-primary/15 text-foreground'
                  : entry.error
                    ? 'bg-red-500/10 text-red-400'
                    : 'bg-muted text-foreground'
              }`}
            >
              <span className="mr-1.5 text-[11px] font-medium text-muted-foreground">
                {entry.role === 'user' ? 'You' : 'LFM3'}
              </span>
              {entry.text}
              {entry.pending && <span className="ml-0.5 animate-pulse">▍</span>}
              {entry.cut && <span className="ml-1.5 text-[11px] text-muted-foreground">{entry.cut}</span>}
            </p>
          </div>
        ))}
        <div ref={end} />
      </div>
    </div>
  )
}

function latencyText(latency: VoiceTurnLatency): string {
  return [
    // A confirmed step has no speech to recognise.
    latency.asrMs > 0 ? `heard in ${seconds(latency.asrMs)}` : '',
    latency.firstAudioMs !== null ? `first audio ${seconds(latency.firstAudioMs)}` : '',
    `done ${seconds(latency.totalMs)}`,
  ]
    .filter(Boolean)
    .join(' · ')
}

function seconds(ms: number): string {
  return `${(ms / 1000).toFixed(1)} s`
}

function reasonText(reason: string): string {
  switch (reason) {
    case 'destructive':
      return 'this answers the agent, so it needs a second confirmation'
    case 'ambiguous_task':
      return 'more than one task matches'
    case 'ambiguous_agent':
      return 'more than one agent matches'
    case 'low_confidence':
      return 'the words were not clear'
    default:
      return 'confirm to continue'
  }
}
