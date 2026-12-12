/**
 * What was heard of an LFM3 reply that the user cut short.
 *
 * The model must remember what it actually said, not what it had planned to
 * say, or a follow-up like "what did you mean by that?" refers to words nobody
 * heard.
 */

/** LFM3 speaks at about this rate (measured: 14 to 19 characters a second). */
const CHARS_PER_SECOND = 15

/**
 * The part of `text` heard after `heardMs`.
 *
 * Once the reply is complete its length is known, so this is a share of the
 * text. While it is being generated the text runs well ahead of the audio, so
 * the usual speaking rate is used instead.
 */
export function heardPart(text: string, heardMs: number, audioMs: number, complete: boolean): string {
  if (heardMs <= 0) return ''
  const chars = complete && audioMs > 0 ? (text.length * heardMs) / audioMs : (heardMs / 1000) * CHARS_PER_SECOND
  const end = Math.round(chars)
  if (end >= text.length) return text.trim()
  // Whole words only.
  const part = text.slice(0, end)
  return (/\s/.test(text[end]) ? part : part.slice(0, part.search(/\S*$/))).trim()
}

/** Shorter than this, the user may well be repeating a word of the reply. */
const ECHO_MIN_WORDS = 3
const ECHO_SHARE = 0.85

/**
 * True when the words of an interruption are the reply itself, heard through
 * the loudspeaker. A last check: the renderer already rejects audio that
 * matches the playback.
 */
export function isReplyEcho(transcript: string, reply: string): boolean {
  const heard = words(transcript)
  const said = words(reply)
  if (heard.length < ECHO_MIN_WORDS || said.length === 0) return false
  // Longest common subsequence inside a window of the reply: the same words in
  // the same order, with a few misheard.
  let best = 0
  for (let start = 0; start < said.length; start++) {
    best = Math.max(best, commonInOrder(heard, said.slice(start, start + heard.length + 2)))
  }
  return best / heard.length >= ECHO_SHARE
}

function words(text: string): string[] {
  return text.toLowerCase().replace(/[^\p{L}\p{N}\s']/gu, ' ').split(/\s+/).filter(Boolean)
}

function commonInOrder(a: string[], b: string[]): number {
  let row = new Array<number>(b.length + 1).fill(0)
  for (const word of a) {
    const next = [0]
    for (let j = 1; j <= b.length; j++) {
      next[j] = word === b[j - 1] ? row[j - 1] + 1 : Math.max(row[j], next[j - 1])
    }
    row = next
  }
  return row[b.length]
}
