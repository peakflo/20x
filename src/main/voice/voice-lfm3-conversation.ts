/**
 * The short memory of the LFM3 voice conversation.
 *
 * Follow-ups ("and which of them is high priority?") need the last few turns,
 * so the model sees them on every request. The memory is bounded in turns and
 * in characters, so a long chat can never grow the prompt (and the latency)
 * without limit, and it forgets everything after a quiet period, on "new
 * conversation", on a model change and when voice is switched off.
 */

import type { VoiceConversationEntry } from '../../shared/voice'
import type { StandaloneChatMessage } from './voice-standalone-loop'

export const VOICE_CHAT_MAX_TURNS = 10
/** Characters of history sent to the model, oldest turns dropped first. */
export const VOICE_CHAT_MAX_CHARS = 6000
/** A conversation left alone this long starts afresh. */
export const VOICE_CHAT_IDLE_RESET_MS = 15 * 60 * 1000
/** Lines kept for the overlay. */
export const VOICE_CHAT_MAX_ENTRIES = 20

interface Turn {
  messages: StandaloneChatMessage[]
  chars: number
}

function sizeOf(messages: StandaloneChatMessage[]): number {
  return messages.reduce(
    (sum, m) => sum + m.content.length + (m.tool_calls ? JSON.stringify(m.tool_calls).length : 0),
    0
  )
}

export class VoiceChatMemory {
  private turns: Turn[] = []
  private entries: VoiceConversationEntry[] = []
  private lastActivity = 0
  private nextId = 1

  constructor(
    private readonly limits: { maxTurns?: number; maxChars?: number; idleResetMs?: number } = {},
    private readonly now: () => number = Date.now
  ) {}

  /** Messages for the next request: whole turns only, newest kept. */
  history(): StandaloneChatMessage[] {
    this.expireIfIdle()
    return this.turns.flatMap((turn) => turn.messages)
  }

  /** Records one finished turn (user words, tool calls and results, reply). */
  addTurn(messages: StandaloneChatMessage[]): void {
    if (!messages.length) return
    this.expireIfIdle()
    this.turns.push({ messages: messages.map((m) => ({ ...m })), chars: sizeOf(messages) })
    const maxTurns = this.limits.maxTurns ?? VOICE_CHAT_MAX_TURNS
    const maxChars = this.limits.maxChars ?? VOICE_CHAT_MAX_CHARS
    while (this.turns.length > maxTurns) this.turns.shift()
    while (this.turns.length > 1 && this.turns.reduce((sum, t) => sum + t.chars, 0) > maxChars) this.turns.shift()
    this.touch()
  }

  get turnCount(): number {
    return this.turns.length
  }

  // ── What the overlay shows ────────────────────────────────

  view(): VoiceConversationEntry[] {
    return this.entries.map((entry) => ({ ...entry }))
  }

  /** Adds a line and returns its id. */
  addEntry(entry: Omit<VoiceConversationEntry, 'id'>): string {
    this.expireIfIdle()
    const id = `e${this.nextId++}`
    this.entries.push({ ...entry, id })
    while (this.entries.length > VOICE_CHAT_MAX_ENTRIES) this.entries.shift()
    this.touch()
    return id
  }

  updateEntry(id: string, patch: Partial<Omit<VoiceConversationEntry, 'id'>>): void {
    const entry = this.entries.find((e) => e.id === id)
    if (!entry) return
    Object.assign(entry, patch)
    for (const key of Object.keys(patch) as Array<keyof typeof patch>) {
      if (patch[key] === undefined) delete entry[key]
    }
  }

  removeEntry(id: string): void {
    this.entries = this.entries.filter((e) => e.id !== id)
  }

  clear(): void {
    this.turns = []
    this.entries = []
    this.lastActivity = 0
  }

  private touch(): void {
    this.lastActivity = this.now()
  }

  private expireIfIdle(): void {
    const idle = this.limits.idleResetMs ?? VOICE_CHAT_IDLE_RESET_MS
    if (this.lastActivity && this.now() - this.lastActivity > idle) this.clear()
  }
}
