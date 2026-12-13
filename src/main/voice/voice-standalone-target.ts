/**
 * Who and what a spoken "open ..." or "tell the agent on ..." is about.
 *
 * A wrong target is the worst mistake here, so LFM3 does not choose it. These
 * rules split the user's own words into a task reference and a message, and
 * match the reference against tasks a real lookup returned. Anything that does
 * not match one task completely is asked about, never guessed.
 */

export interface TaskHit {
  id: string
  title: string
  status?: string
  priority?: string
}

export type TaskRef =
  /** "it", "that task" */
  | { kind: 'back' }
  /** "the second one". -1 is the last one. */
  | { kind: 'nth'; n: number }
  /** `listed`: "the Slack one" points into the list that was just named. */
  | { kind: 'words'; words: string; listed: boolean }

// ── Words around a request ──────────────────────────────────

const LEAD =
  /^(?:(?:uh+|um+|er+|hmm+|oh|fine(?!-)|ok(?:ay)?|so|well|hey|hi|hello|yes|yeah|yep|no|nope|great|nice|cool|thanks|thank you|right|alright|sorry|wait|stop|now|and|but|then|please|lfm|yes you can)\b[\s,.!-]*)+/i
const POLITE =
  /^(?:(?:can|could|would|will) you(?: mind)?|please|i(?:'d| would) like (?:you )?to|i (?:want|need) (?:you )?to|let's|go ahead and|just|also|actually|kindly|quickly|maybe|perhaps)\b[\s,]*/i

/** Plain quotes and single spaces. The words themselves are never changed. */
export const tidy = (text: string): string =>
  text.replace(/[’‘]/g, "'").replace(/[“”]/g, '"').replace(/\s+/g, ' ').trim()

/** Drops talk that can come before the request itself, like "okay so". */
export function stripLead(text: string): string {
  return text.replace(LEAD, '')
}

export function stripPolite(text: string): { rest: string; asked: boolean } {
  let rest = stripLead(text)
  let asked = false
  for (;;) {
    const next = stripLead(rest.replace(POLITE, ''))
    if (next === rest) return { rest, asked }
    if (/^(?:can|could|would|will) you/i.test(rest)) asked = true
    rest = next
  }
}

/** Something a person sends, so "send it" may belong to the message. */
const SENDABLE = /\b(?:e-?mails?|mails?|messages?|files?|reports?|invoices?|drafts?|letters?|documents?|docs?|links?|summar(?:y|ies)|notes?|newsletters?|repl(?:y|ies)|pdfs?|screenshots?|photos?|list|update|it|them)\b/i
/** Asks for something to be written and sent. */
const WRITES = /\b(?:write|draft|compose|prepare)\b[^.!?]{0,40}\b(?:e-?mail|mail|message|letter|reply|invoice|report|note|newsletter)\b/i
const SEND_COMMAND = /(^|[.!?:;…]|,|\n)\s*(?:(?:and|now|okay|ok|please|then)[\s,]+)*send(\s+(?:it|this|that|the message|message))?(?:[\s,]+(?:now|please|off))*[\s.,:;!?]*$/i

/**
 * Drops a spoken "send" at the end. It is a command for this assistant, and the
 * recogniser writes it as a sentence of its own ("... ten seconds? Send: .").
 * Words that may belong to the message stay: the user sees them on the card.
 */
export function stripSendCommand(text: string): string {
  const found = SEND_COMMAND.exec(text)
  if (!found) return text
  const body = text.slice(0, found.index) + (/[.!?…]/.test(found[1]) ? found[1] : '')
  // "Write the email. Send it." and "zip the file, send".
  if (((found[2] || found[1] === ',') && SENDABLE.test(body)) || WRITES.test(body)) return text
  return body.trim()
}

const TASK_WORD = String.raw`(?:task|ticket|to-?do)`
const TRAILING = /[\s,]+(?:for me|please|now|right now|again|quickly|real quick|instead|then|thanks|thank you|(?:on|onto) (?:my|the) (?:screen|canvas)|on screen|in (?:the app|20x|twenty ?x)|so i can .*|if you can|if possible)$/i

function trimPhrase(phrase: string): string {
  let text = tidy(phrase).replace(/^[\s,.:;"'-]+|[\s,.:;!?"'-]+$/g, '')
  for (;;) {
    const next = text.replace(TRAILING, '').replace(/[\s,.:;!?"']+$/, '')
    if (next === text) return text
    text = next
  }
}

// ── References ──────────────────────────────────────────────

const NTH: Record<string, number> = {
  first: 1, '1st': 1, top: 1, one: 1, second: 2, '2nd': 2, two: 2, third: 3, '3rd': 3, three: 3,
  fourth: 4, '4th': 4, four: 4, fifth: 5, '5th': 5, five: 5, last: -1, bottom: -1,
}
const NTH_REF = new RegExp(
  String.raw`^(?:the |that )?(?:(?:${TASK_WORD} )?number (one|two|three|four|five)|(first|1st|top|second|2nd|third|3rd|fourth|4th|fifth|5th|last|bottom)(?: (?:one|item|${TASK_WORD}))?)(?: (?:of (?:them|those|these)|(?:on|in|from) (?:the|that|this|your) list|you (?:just )?(?:said|named|mentioned|listed)|there))?$`
)
const BACK_REF = new RegExp(String.raw`^(?:(?:the|that|this|same|current) )*(?:it|that|this|them|him|her|one|${TASK_WORD})$`)

/** Words that say nothing about which task it is. */
const STOP = new Set(
  'a an the my our your that this those these it its task tasks todo todos to-do to-dos ticket tickets one ones about for on of in to with from called named titled at by is are and which please where we i you was has have up regarding concerning or thing stuff'.split(' ')
)
/** Words people add to a title. They count only when the title has them. */
const SOFT = new Set('bug bugs issue issues problem problems work project feature job item fix page app'.split(' '))

const wordsOf = (text: string): string[] =>
  tidy(text).toLowerCase().replace(/'s\b/g, '').split(/[^\p{L}\p{N}.]+/u).map((w) => w.replace(/^\.+|\.+$/g, '')).filter(Boolean)

function contentWords(phrase: string): { hard: string[]; soft: string[] } {
  const words = wordsOf(phrase).filter((w) => !STOP.has(w))
  const hard = words.filter((w) => !SOFT.has(w))
  return hard.length ? { hard, soft: words.filter((w) => SOFT.has(w)) } : { hard: words, soft: [] }
}

/** Reads a task reference. Null: there is nothing in it that names a task. */
export function parseTaskRef(phrase: string): TaskRef | null {
  const text = trimPhrase(phrase).toLowerCase()
  if (!text) return null
  if (BACK_REF.test(text)) return { kind: 'back' }
  const nth = NTH_REF.exec(text)
  if (nth) return { kind: 'nth', n: NTH[nth[1] ?? nth[2]] }
  if (!contentWords(text).hard.length) return null
  return { kind: 'words', words: text, listed: /\bone$/.test(text) }
}

// ── Matching ────────────────────────────────────────────────

const stem = (word: string): string => {
  const cut = word.replace(/(?:ing|ed|es|s|e)$/, '')
  return cut.length >= 3 ? cut : word
}

function distance(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i)
  for (let i = 1; i <= a.length; i++) {
    const next = [i]
    for (let j = 1; j <= b.length; j++) {
      next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1))
    }
    row = next
  }
  return row[b.length]
}

/** Alike enough to ask about, not enough to act on: "modal" is not "model". */
const alike = (a: string, b: string): boolean =>
  (a.length >= 5 && b.length >= 5 && distance(a, b) <= (a.length >= 9 ? 2 : 1)) ||
  (a.length >= 6 && b.length >= 6 && a.slice(0, 6) === b.slice(0, 6))

export interface TaskMatch {
  /** Every word of the reference is in the title. */
  exact: TaskHit[]
  /** The closest others, at least `nearest` of the words. */
  near: TaskHit[]
}

export function matchTasks(phrase: string, tasks: readonly TaskHit[], nearest = 0.5): TaskMatch {
  const { hard, soft } = contentWords(phrase)
  if (!hard.length) return { exact: [], near: [] }
  const scored = tasks.map((task) => {
    const words = wordsOf(task.title)
    const joined = words.slice(1).map((w, i) => words[i] + w)
    const stems = new Set([...words, ...joined].map(stem))
    const said = (w: string, i: number, all: string[]): boolean =>
      stems.has(stem(w)) ||
      // "web hook" for "webhook"
      (i + 1 < all.length && words.map(stem).includes(stem(w + all[i + 1]))) ||
      (i > 0 && words.map(stem).includes(stem(all[i - 1] + w)))
    const hits = hard.filter(said).length
    const close = hard.filter((w, i) => !said(w, i, hard) && [...words, ...joined].some((t) => alike(w, t))).length
    return {
      task,
      exact: hits === hard.length,
      score: (hits + close * 0.75) / hard.length,
      soft: soft.filter((w) => stems.has(stem(w))).length,
      whole: words.filter((w) => !STOP.has(w)).every((w) => hard.concat(soft).some((h) => stem(h) === stem(w))),
    }
  })
  let exact = scored.filter((s) => s.exact)
  // The full title was said, or the extra word ("bug") is in only some titles.
  if (exact.filter((s) => s.whole).length === 1) exact = exact.filter((s) => s.whole)
  const most = Math.max(0, ...exact.map((s) => s.soft))
  if (most) exact = exact.filter((s) => s.soft === most)
  const rest = scored.filter((s) => !s.exact && s.score >= nearest)
  const best = Math.max(0, ...rest.map((s) => s.score))
  return {
    exact: exact.map((s) => s.task),
    near: rest.filter((s) => s.score === best).slice(0, 3).map((s) => s.task),
  }
}

/** True when the words come in the title in the same order. */
export function inTitleOrder(phrase: string, title: string): boolean {
  const titleWords = wordsOf(title).map(stem)
  let from = 0
  return contentWords(phrase).hard.every((w) => {
    const at = titleWords.indexOf(stem(w), from)
    from = at + 1
    return at >= 0
  })
}

/** The words worth searching for. */
export const searchWords = (phrase: string): string => contentWords(phrase).hard.join(' ')

// ── "Open ..." ──────────────────────────────────────────────

export interface OpenRequest {
  /** Null: it is not a task ("open the settings"). */
  ref: TaskRef | null
  /** Nothing in the words says that it is a task, so only a match makes it one. */
  loose: boolean
  /** It has a "the", so a close match is worth a question. */
  pointed?: boolean
  /** One bare name ("open Slack") may be an app or a task, so it is asked about. */
  bare?: boolean
  /** A second order followed. Only the first is done. */
  more: boolean
  /** "Put that one up on my screen": not a change, whatever the verb. */
  onScreen?: boolean
}

const OPEN = /^open(?:ing)?(?: up)?\s+(.+)$/i
const SHOW_IN_APP = [
  /^(?:bring|bringing|pull|pulling) up\s+(.+)$/i,
  /^(?:go|going|jump|jumping|switch|switching|navigate|navigating|take me|bring me|get me)(?: back| over)? to\s+(.+)$/i,
  /^(?:let me (?:see|look at|view|have a look at)|(?:have|take) a look at|look at|view|display)\s+(.+)$/i,
  /^(?:open|bring|pull)\s+(.{2,80}?)\s+up[\s.!?]*$/i,
]
const ON_SCREEN = /^(?:show(?: me)?|put|get|display)\s+(.+?)\s+(?:up )?(?:on (?:my |the )?screen|on (?:my|the) canvas|in (?:the app|20x|twenty ?x))[\s.!?]*$/i
const APP_PLACES = new Set(
  'settings setting preferences canvas dashboard board skills skill terminal browser file files folder window tab sidebar menu mastermind chat inbox pull request pr prs repo repository link website url page view screen app 20x twenty twentyx voice general agents secrets calendar spotify'.split(' ')
)
const SECOND_ORDER = /[\s,]+(?:and|then)\s+(?:then\s+)?(?:tell|ask|message|send|reply|start|run|create|add|read|let|give|show)\b.*$/i

/** "The email templates one, open that": the task comes first. */
const TOPIC_FIRST = new RegExp(
  String.raw`^(?:(?:on|for|about|regarding|in|with) )?((?:the|my) [^,.;:?!]{2,60}? (?:${TASK_WORD}|one))[\s,.]+(?=(?:(?:can|could|would|will) you |please |just )*(?:open|pull|bring|show|tell|ask|message|reply|respond|let|send)\b)(.+)$`,
  'i'
)

function splitTopic(rest: string): { rest: string; asked: boolean; topic: TaskRef } | null {
  const match = TOPIC_FIRST.exec(rest)
  const topic = match && parseTaskRef(match[1])
  return topic ? { ...stripPolite(match[2]), topic } : null
}

const SCREEN_FIRST = /^((?:show(?: me)?|put|display)) (?:up )?(on (?:my |the )?screen)\s+(.+?)[\s.!?]*$/i

export function parseOpen(transcript: string): OpenRequest | null {
  const rest = stripPolite(tidy(transcript)).rest.replace(SCREEN_FIRST, '$1 $3 $2')
  const topic = splitTopic(rest)
  if (!topic) return parseOpenAt(rest)
  const open = parseOpenAt(topic.rest)
  return open?.ref?.kind === 'back' ? { ...open, ref: topic.topic } : null
}

function parseOpenAt(rest: string): OpenRequest | null {
  const screen = ON_SCREEN.exec(rest)
  const found = readOpen(rest, screen?.[1])
  return found && screen ? { ...found, onScreen: true } : found
}

function readOpen(rest: string, shown?: string): OpenRequest | null {
  const strong = OPEN.exec(rest)
  let phrase = shown ?? SHOW_IN_APP.map((p) => p.exec(rest)?.[1]).find(Boolean) ?? strong?.[1]
  if (!phrase) return null
  // "Look at the import task, can you open it?"
  phrase = phrase.replace(/[,.]\s*(?:(?:can|could|would|will) you|please|and)\s+(?:please )?(?:open|show|pull|bring)\b.*$/i, '')
  // "The onboarding one, not the Slack one."
  phrase = phrase.replace(/[\s,]+(?:and )?not (?:the|that)\b.*$/i, '')
  const single = phrase.replace(SECOND_ORDER, '')
  const more = single !== phrase
  phrase = trimPhrase(single)
  // "Open a window": a new one, or just talk.
  if (!phrase || /^(?:an?|new|some|any|to)\b/i.test(phrase)) return null
  // Several tasks are a list, not one to open.
  if (/\b(?:tasks|tickets|to-?dos|ones|everything|all|all of them)$/i.test(phrase)) return null
  const ref = parseTaskRef(phrase)
  if (ref && ref.kind !== 'words') return { ref, loose: false, more }
  const named = new RegExp(String.raw`\b(?:${TASK_WORD}|one)\b`, 'i').test(phrase)
  const words = wordsOf(phrase).filter((w) => !STOP.has(w))
  if (!named) {
    if (words.every((w) => APP_PLACES.has(w))) return strong ? { ref: null, loose: false, more } : null
    const pointed = /^(?:the|my|that|this|our)\b/i.test(phrase)
    if (!pointed && strong && words.length === 1) return { ref, loose: false, bare: true, more }
    return ref ? { ref, loose: !(strong && pointed), pointed, more } : null
  }
  return { ref, loose: false, more }
}

// ── "Tell the agent on ... to ..." ──────────────────────────

export interface MessageOption {
  /** Null: no task was named. */
  ref: TaskRef | null
  /** The task was named only inside the message, so it may be about another one. */
  inside?: boolean
  text: string
}

export type MessageRequest =
  /** Ways to split target and message, the most likely first. */
  | { to: 'agent'; options: MessageOption[] }
  /** Not the agent of one task: a person, or all agents. */
  | { to: 'other' }
  /** "Ask Claude to start on the login task": an agent start in other words. */
  | { to: 'start' }

const AGENT = String.raw`(?:(?:coding|ai|claude(?: code)?|codex|opencode) )*(?:agent|session|claude(?: code)?|codex|opencode)`
const RELATION = String.raw`(?:(?:that|who|which)(?:'s| is| was)? )?(?:currently )?(?:working on|assigned to|running on|responsible for|in charge of|on|for|of|at|from|in|about|behind|handling|doing|fixing|with)`
const DET = String.raw`(?:(?:the|that|this|my|our|its|your) )`

const AGENT_ON = new RegExp(String.raw`^${DET}?${AGENT}s? ${RELATION} (.+)$`, 'i')
const TASK_AGENT = new RegExp(String.raw`^(?:the|my|that) ((?:(?!\b(?:to|that|if|why|how|what|and|agent|agents)\b)[^:,.]){2,60}?) ${AGENT}\b(.*)$`, 'i')
const ANY_AGENT = new RegExp(String.raw`^${DET}?${AGENT}\b(?: (?:there|here)\b)?(.*)$`, 'i')
const MANY_AGENTS = new RegExp(String.raw`^(?:all|every|each|both|everyone|everybody|(?:the |my )?(?:coding |ai )?agents)\b`, 'i')
const PRONOUN = /^(it|them|him|her|that one|this one|that task|this task|the (?:first|second|third|fourth|fifth|last|top|bottom)(?: one| task)?)\b(.*)$/i
const THE_TASK = new RegExp(String.raw`^((?:the|my|that) (?:(?!\b(?:to|that|if|why|how|what)\b)[^:,.]){2,60}? (?:${TASK_WORD}|one))\b(.*)$`, 'i')
const TASK_ABOUT = new RegExp(String.raw`^((?:the|my|that) (?:${TASK_WORD}|one) (?:about|for|on|called|named|with) .+)$`, 'i')

const TELL = /^(tell|telling|ask|asking|message|messaging|ping|pinging|notify|notifying|inform|informing|instruct|instructing|remind|reminding|text|nudge|nudging)\s+(.+)$/i
const REPLY = /^(?:reply|replying|respond|responding|answer|answering|write|writing|get(?:ting)?|talk|speak|say)(?: back)?\s+(?:to|on)\s+(.+)$/i
const REPLY_BARE = /^(?:reply|respond|write back|answer back)\b[\s:,]*(.*)$/i
const WITH = /^(?:follow up|following up|check(?: back)?(?: in)?|checking(?: in)?|talk|speak|chat)\s+with\s+(.+)$/i
const NOTE = String.raw`(?:(?:an?|the|this|another|my|new|following|quick|short) )*(?:message|note|reply|msg|line|word|comment|instruction|reminder)`
const SEND = new RegExp(String.raw`^(?:(?:send|sending|leave|leaving|drop|dropping|give|write|writing|post|shoot|pass)(?: over| on)?\s+)?${NOTE}(?:\s+(?:over|on|along))?\s+(?:to|for|on)\s+(.+)$`, 'i')
const SEND_BARE = new RegExp(String.raw`^(?:send|leave|drop|write)\s+${NOTE}\b(?:\s+(?:saying|that|to say)\b)?[\s:,]*(.*)$`, 'i')
const SEND_THIS = /^(?:send|sending|pass|passing|forward|relay|give)\s+(?:this|that|the following)(?:\s+(?:on|over|along))?\s+to\s+(.+)$/i
const SEND_THEM = new RegExp(String.raw`^(?:send|sending|leave|leaving|drop|dropping|give|giving|write|writing|shoot)\s+(.+?)\s+${NOTE}\b(.*)$`, 'i')
const LET_KNOW = /^(?:let|letting)\s+(.+?)\s+know\b(.*)$/i
const SAY_TO = /^(?:say|send|tell|pass(?: on)?|relay|forward|write)\s+["']?(.+?)["']?\s+to\s+(.+)$/i
const HAVE = /^(?:have|get|having|getting)\s+(.+)$/i

const START_WORK = new RegExp(String.raw`^(?:please )?(?:start|begin|run|launch|kick off|resume|work|continue|pick up|take(?: on| over)?|do|handle|go|look at|get (?:started|going|to work))\b(?:.*\b(?:${TASK_WORD}|work(?:ing)?|one)\b|.*\b(?:on|with) (?:the|my)\b|.{0,12}$)`, 'i')

/** A connector before the message. "to" and "that" belong to the sentence, not to the message. */
const CONNECTOR =
  /^[\s:,.;–—-]*(?:(?:(?:and|then) (?:please )?(?:say|tell (?:it|them|him|her)|ask (?:it|them|him|her)|let (?:it|them) know)(?: to\b| that\b(?!'))?|with the message|saying|to say|that says|that\b(?!')|to\b|the following|with)(?=[\s:,"'])[\s:,]*)?/i

function cleanText(tail: string, asked: boolean, keepWith: boolean): string {
  let text = tail.replace(/^[\s:,.;–—-]+/, '')
  if (!(keepWith && /^with\b/i.test(text))) text = text.replace(CONNECTOR, '')
  text = stripSendCommand(text.trim())
  const quoted = /^(["'])(.+)\1[.!?]?$/.exec(text)
  if (quoted) text = quoted[2]
  // "Can you tell it to add tests?": the question mark is for this assistant.
  if (asked && !/^(?:if|whether|why|what|when|how|which|who|where|is|are|does|did|do|has|have|can|could|should)\b/i.test(text)) {
    text = text.replace(/\?+$/, '')
  }
  return /[\p{L}\p{N}]/u.test(text) ? text.trim() : ''
}

const SPLIT = /[:,;–—]\s*|\.\s+|\s-\s|\s+(?=(?:to|that|saying|not to|if|whether|why|what|when|how|which|where|and (?:say|tell|ask)|with the message)\b)/gi

/** Every way to cut "dark mode to add tests" into a target and a message, longest target first. */
function splitTarget(rest: string, verb: string): Array<{ target: string; tail: string }> {
  const out: Array<{ target: string; tail: string }> = []
  let limit = rest.length
  const named = new RegExp(String.raw`\b(?:${TASK_WORD}|one)\b`, 'gi')
  for (let m = named.exec(rest); m; m = named.exec(rest)) {
    const end = m.index + m[0].length
    const after = rest.slice(end)
    // "the task about dark mode": the name is still to come.
    if (parseTaskRef(rest.slice(0, end))?.kind === 'back' && /^\s+(?:about|for|on|called|named|with|where|we)\b/i.test(after)) continue
    out.push({ target: rest.slice(0, end), tail: after.replace(/^'s\b/, '') })
    limit = m.index
    break
  }
  const pattern = new RegExp(SPLIT.source, 'gi')
  for (let m = pattern.exec(rest); m && m.index < limit; m = pattern.exec(rest)) {
    if (m[0].length === 0) pattern.lastIndex++
    if (m.index > 0) out.push({ target: rest.slice(0, m.index), tail: rest.slice(m.index) })
  }
  // "Ask the agent on dark mode for an update."
  if (verb.startsWith('ask')) {
    const about = /\s+(?=(?:for an?|about)\b)/gi
    for (let m = about.exec(rest); m && m.index < limit; m = about.exec(rest)) {
      if (!/\b(?:one|task)$/i.test(rest.slice(0, m.index))) out.push({ target: rest.slice(0, m.index), tail: rest.slice(m.index) })
    }
  }
  if (!out.length) out.push({ target: rest, tail: '' })
  return out.sort((a, b) => b.target.length - a.target.length).slice(0, 6)
}

/** A task named inside the message: "tell the agent to add tests on the login task". */
const NAMED_INSIDE = new RegExp(String.raw`\b(?:on|for|in|about|with|at) ((?:the|my) (?:(?!\b(?:to|that|the)\b)[^:,.;?!]){2,60}? ${TASK_WORD})\b`, 'i')

function recipient(rest: string, verb: string, asked: boolean): MessageRequest | null {
  const keepWith = !/^(?:reply|send)$/.test(verb)
  const options = (splits: Array<{ target: string; tail: string }>): MessageRequest => ({
    to: 'agent',
    options: splits.map(({ target, tail }) => ({ ref: parseTaskRef(target), text: cleanText(tail, asked, keepWith) })),
  })
  const on = AGENT_ON.exec(rest)
  if (on) return options(splitTarget(on[1], verb))
  if (MANY_AGENTS.test(rest)) return { to: 'other' }
  const bare = ANY_AGENT.exec(rest)
  if (bare) {
    const text = cleanText(bare[1], asked, keepWith)
    if (START_WORK.test(text)) return { to: 'start' }
    const inside = NAMED_INSIDE.exec(text)
    return { to: 'agent', options: [{ ref: inside ? parseTaskRef(inside[1]) : null, ...(inside ? { inside: true } : {}), text }] }
  }
  const pronoun = PRONOUN.exec(rest)
  if (pronoun) return options([{ target: pronoun[1], tail: pronoun[2] }])
  const agentOf = TASK_AGENT.exec(rest)
  if (agentOf) return options([{ target: agentOf[1], tail: agentOf[2] }])
  const about = TASK_ABOUT.exec(rest)
  if (about) return options(splitTarget(about[1], verb))
  const task = THE_TASK.exec(rest)
  if (task) return options([{ target: task[1], tail: task[2] }])
  return null
}

const NOT_AN_AGENT = /^(?:me|us|myself|yourself|you|a|an)\b/i

function parseAt(rest: string, asked: boolean): MessageRequest | null {
  const tell = TELL.exec(rest)
  if (tell) return NOT_AN_AGENT.test(tell[2]) ? null : recipient(tell[2], tell[1].toLowerCase(), asked)

  const know = LET_KNOW.exec(rest)
  if (know && !NOT_AN_AGENT.test(know[1])) return recipient(`${know[1]}: ${know[2].trim()}`, 'tell', asked)

  const send = SEND.exec(rest)
  if (send) return recipient(send[1], 'send', asked) ?? { to: 'other' }
  const exact = SEND_THIS.exec(rest)
  if (exact) {
    const found = recipient(exact[1], 'send', asked)
    if (found) return found
  }
  const them = SEND_THEM.exec(rest)
  if (them && !NOT_AN_AGENT.test(them[1]) && !/\bto\b/i.test(them[1])) {
    const found = recipient(`${them[1]}: ${them[2].trim()}`, 'send', asked)
    if (found) return found
  }

  const reply = REPLY.exec(rest)
  if (reply) {
    const found = recipient(reply[1], 'reply', asked)
    if (found) return found
  }
  const check = WITH.exec(rest)
  if (check) {
    const found = recipient(check[1], 'ask', asked)
    if (found) return found
  }

  const say = SAY_TO.exec(rest)
  if (say && !/^(?:it|that|this|them)$/i.test(say[1]) && new RegExp(String.raw`^${DET}?(?:.{2,60} )?${AGENT}\b`, 'i').test(say[2])) {
    const found = recipient(`${say[2].replace(/[\s.!?]+$/, '')}: `, 'send', asked)
    if (found?.to === 'agent') return { to: 'agent', options: [{ ref: found.options[0].ref, text: cleanText(say[1], false, true) }] }
    if (found) return found
  }

  const bareReply = REPLY_BARE.exec(rest)
  if (bareReply) return { to: 'agent', options: [{ ref: { kind: 'back' }, text: cleanText(bareReply[1], asked, false) }] }
  const bareSend = SEND_BARE.exec(rest)
  if (bareSend) return { to: 'agent', options: [{ ref: null, text: cleanText(bareSend[1], asked, false) }] }

  // "Have the agent on the login task add tests." Without a task it is a start.
  const have = HAVE.exec(rest)
  if (have && (AGENT_ON.test(have[1]) || ANY_AGENT.test(have[1]))) {
    if (!AGENT_ON.test(have[1])) return { to: 'start' }
    const found = recipient(have[1], 'tell', asked)
    return found?.to === 'agent' && found.options.some((o) => START_WORK.test(o.text)) ? { to: 'start' } : found
  }
  return null
}

const LATER = /[.!?;]\s+|,\s+|\s(?:so|and|then)\s+/gi

/**
 * A message to an agent. `isTalk` tells whether the words before it are only
 * talk: "I found it. Tell the agent on ..." is a message, "Create a task: tell
 * the agent ..." is not.
 */
export function parseMessage(transcript: string, isTalk: (before: string) => boolean): MessageRequest | null {
  const whole = tidy(transcript)
  const { rest, asked } = stripPolite(whole)
  const first = parseAt(rest, asked)
  if (first) return first
  const topic = splitTopic(rest)
  const about = topic && parseAt(topic.rest, topic.asked)
  if (about) {
    return about.to === 'agent'
      ? { to: 'agent', options: about.options.map((o) => (!o.ref || o.inside || o.ref.kind === 'back' ? { ref: topic.topic, text: o.text } : o)) }
      : about
  }
  const later = new RegExp(LATER.source, 'gi')
  for (let m = later.exec(whole); m; m = later.exec(whole)) {
    const tail = stripPolite(whole.slice(m.index + m[0].length))
    if (!new RegExp(String.raw`^\S+(?: \S+){0,8}? ${AGENT}\b`, 'i').test(tail.rest)) continue
    const found = parseAt(tail.rest, tail.asked)
    if (found) return isTalk(whole.slice(0, m.index)) ? found : null
  }
  return null
}
