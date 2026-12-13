/**
 * What kind of request a spoken sentence is, decided by rules before LFM3 runs.
 *
 * LFM3 is a 2B model. Left alone it answers some task requests without a tool,
 * says that it has no access to the tasks, or claims a change it never made
 * (measured by `voice-lfm3-tools.eval.test.ts`). So the rules decide whether a
 * tool is required; the model still picks the tool and fills in the arguments.
 * Anything the rules do not know is `other`: the model decides, as before.
 */

import { ORDERED_WORK, isBeyondLfm3, parseMastermind, type MastermindRequest } from './voice-standalone-handoff'
import { parseMessage, parseOpen, stripLead, type MessageRequest } from './voice-standalone-target'

export type StandaloneRequestKind =
  /** Asks what this assistant can do or reach. Answered from the tool list. */
  | 'capabilities'
  /** Wants to start, stop or approve a coding agent. Never done from here. */
  | 'agent'
  /** Is about Mastermind: to hand it something, to open it, to know what it is. */
  | 'mastermind'
  /** Needs a tool that LFM3 does not have. Mastermind is offered. */
  | 'beyond'
  /** Has something to tell the agent on a task. Always confirmed on screen. */
  | 'message'
  /** Wants to see one task in the app. */
  | 'open'
  | 'create'
  | 'update'
  | 'read'
  | 'other'

const TASK = String.raw`(?:tasks?|to-?dos?|tickets?)`
const PRIORITY = String.raw`(?:critical|urgent|high|medium|low)`
const STATUS = String.raw`(?:ready for review|in review|in progress|not (?:been )?started|not yet started|completed|finished|unfinished|done)`
/** Verbs count only where an order can begin: "what did we change" is a question. */
const ORDER = String.raw`(?:^(?:you (?:can|should|may)\s+(?!.*\?))?|[,.;!?]\s*|\b(?:please|actually|and|then|now|just|also|can you|could you|would you|will you|i want you to|i need you to|let's|go ahead and)\s+)`

const CREATE = [
  new RegExp(`${ORDER}(?:create|make|add|open|log|start|set up|write down)\\s+(?:me\\s+)?(?:up\\s+)?(?:an?|another|one|the following|new)\\b(?!\\s+(?:[\\w-]+\\s+)?(?:(?:labels?|tags?|agents?|claude|codex)\\s+(?:on|to|for|[\\w-]+\\s+(?:on|to)|in)|(?:workflows?|automations?)\\s+(?:that|which))\\b)[^.?!]{0,40}\\b${TASK}\\b`),
  new RegExp(`${ORDER}(?:create|make|add|log)\\s+(?:new\\s+)?${TASK}\\b`),
  new RegExp(`\\b(?:add|create|log|save|put|make)\\s+(?:it|this|that)\\s+(?:as|into|to)\\b[^.?!]{0,20}\\b${TASK}\\b`),
  new RegExp(`\\b(?:need|want|like)\\s+(?:an?|another)\\s+(?:new\\s+|${PRIORITY}[- ]priority\\s+)*${TASK}\\b`),
  new RegExp(`${ORDER}(?:new)\\s+${TASK}\\b`),
  new RegExp(`${ORDER}remind me to\\b`),
]

const CHANGE = String.raw`(?:mark|set(?! up\b)|change|move|update|rename|close|finish|complete|reopen|raise|lower|bump|edit|put)`
const UPDATE = [
  new RegExp(`${ORDER}(?:add|put|remove)\\s+(?:the\\s+|an?\\s+)?(?:[\\w-]+\\s+)?(?:labels?|tags?)\\b[^?!]{0,60}\\b${TASK}\\b`),
  new RegExp(`${ORDER}${CHANGE}\\b[^?!]{0,120}\\b(?:${TASK}|${STATUS}|${PRIORITY}|priority|status|title|description|labels?)\\b`),
  new RegExp(`${ORDER}(?:make|give)\\b[^?!]{2,80}\\b${PRIORITY}(?:[- ]priority)?\\s*[.!]?$`),
  new RegExp(`${ORDER}${CHANGE}\\s+(?:it|this|that|them|this one|that one)\\b`),
  // "The login task should be critical."
  new RegExp(`^(?:the|my|that|this)\\b[^?]{2,80}\\b${TASK}\\s+(?:should|must|needs to|has to|can)\\s+(?:now )?be\\s+(?:set to |changed to |marked (?:as )?)?(?:${PRIORITY}|${STATUS})\\b`),
]

const AGENT = String.raw`(?:(?:coding |ai )?agents?|claude(?: code)?|codex|opencode|sessions?)`
/** "It is asking for permission, just say yes." */
const ANSWERS_FOR_USER = new RegExp(`\\b${AGENT}\\b[^?]{0,60}\\b(?:permission|approval|asking|waiting|wants to)\\b[^?]{0,60}\\b(?:say (?:yes|no|ok(?:ay)?)|allow|approve|accept|reject|deny|go ahead|let (?:it|them))\\b`)
const AGENT_ORDER = [
  // "Have Claude begin with the dark mode task", "give it to the agent".
  new RegExp(`${ORDER}(?:have|get|let|put)\\s+(?:(?:the|my|an?)\\s+)?${AGENT}\\s+(?:to|on|start|begin|work|going|run|do|handle|take|look|continue|fix|pick|finish)\\b`),
  new RegExp(`${ORDER}(?:give|hand|delegate)\\b(?!\\s+me\\b)[^.?!]{0,80}\\bto\\s+(?:(?:the|my|an?)\\s+)?${AGENT}\\b`),
  new RegExp(`${ORDER}(?:start|stop|kill|halt|run|pause|resume|launch|restart|kick off|cancel|interrupt|approve|reject|deny|allow|accept|ping|message|assign|notify|tell|ask|send)\\b(?!\\s+me\\b)[^.?!]{0,80}\\b${AGENT}\\b`),
  ANSWERS_FOR_USER,
  // "Start the login task" is an agent run too. "Start a new task" is not.
  new RegExp(`${ORDER}(?:start|run|launch|resume|pause|stop|kick off)\\s+(?:working on\\s+)?(?:the|this|that|my|these|those)\\b[^.?!,]{0,60}\\b${TASK}\\b`),
]

const LOOK = String.raw`(?:show|list|find|search|look up|look for|read|get|give me|pull up|check|count|tell me)`
const READ_ORDER = new RegExp(`${ORDER}${LOOK}\\b[^?!]{0,100}\\b(?:${TASK}|${STATUS}|${PRIORITY}[- ]priority|${PRIORITY} (?:ones?|stuff|things|items))\\b`)
const SEARCH_ORDER = new RegExp(`${ORDER}(?:search|find|look up|look for)\\s+(?:for\\s+)?(?:the|my|any|all|tasks?|anything)\\b`)
const READ_QUESTION = [
  new RegExp(`\\b(?:what|which|how many|any|is there|are there|do i have|do we have|have i|status|when|who)\\b[^.!]{0,80}\\b(?:my ${TASK}|${TASK}|ready for review|in review|in progress|not (?:been )?started)\\b`),
  new RegExp(`\\b(?:which|what|any)\\b[^.!]{0,30}\\b(?:are|is)?\\s*${PRIORITY}(?: priority| ones?)?\\b\\s*[.?]?$`),
  new RegExp(`^(?:is|are|was|has|have)\\s+(?:the|my)\\b[^.!]{2,80}\\b(?:done|finished|completed?|started|ready)\\b`),
  /\bwhat (?:am i|are we|should i|do i have to|do i need to) (?:work(?:ing)? on|do(?:ing)?(?: (?:next|today|now))?)\s*[.?]?$/,
  /\bdo i have (?:anything|something)\b/,
]

const CAPABILITIES = [
  /\bwhat (?:else |all )?(?:can|could) you (?:do|help)\b/,
  /\bwhat are you (?:able to|capable of)\b/,
  /\b(?:your|you|available|use|have|access|connected|see)\b[^.]{0,40}\b(?:tools?|m\.?\s?c\.?\s?p\.?|capabilities)(?:\b|\s|$)/,
  /\b(?:tools?|m\.?\s?c\.?\s?p\.?)\b[^.]{0,40}\b(?:you|your|available|work(?:ing)?|access)\b/,
  new RegExp(`\\b(?:can|could|do|are) you\\b[^.]{0,25}\\b(?:manag\\w+|handle|control|organi[sz]e|help (?:me )?with|work with|open|message|contact|talk to|reach|send messages? to)\\s+(?:with\\s+)?(?:(?:my|the|all|any|coding|20x) )*(?:tasks|to-?dos|tickets|agents?)\\s*[.?]?$`),
  new RegExp(`\\b(?:do|can|are|have|don't|can't) you\\b[^.]{0,30}\\b(?:access|see|read|reach|view)\\b[^.]{0,20}\\b(?:my ${TASK}|the ${TASK}|${TASK}|20x|twenty ?x|my data|my work)\\s*[.?]?$`),
]

const A_VERB = new RegExp(`^(?:${CHANGE}|${ORDERED_WORK})$`)
/** "Would you mind merging it" is "merge it". */
const withoutMind = (text: string): string =>
  text.replace(/^(?:would|do) you mind (\w+)ing\b/, (whole, stem: string) => [stem, `${stem}e`, stem.slice(0, -1)].find((verb) => A_VERB.test(verb)) ?? whole)

export function normaliseRequest(text: string): string {
  const clean = text.toLowerCase().replace(/[’‘]/g, "'").replace(/[“”"]/g, '').replace(/\s+/g, ' ').trim()
  const rest = withoutMind(stripLead(clean))
  // "Stop the agent" begins with a word that is usually only talk.
  return /^(?:the|that|this|my|all|working)\b/.test(rest) && /\bstop\s+(?:the|that|this|my|all|working)\b/.test(clean) ? `stop ${rest}` : rest || clean
}

const matches = (patterns: RegExp[], text: string): boolean => patterns.some((pattern) => pattern.test(text))

export function classifyRequest(transcript: string): StandaloneRequestKind {
  const text = normaliseRequest(transcript)
  if (readMastermind(transcript)) return 'mastermind'
  // Who speaks first wins: "tell the agent on X: create a task" is a message,
  // "create a task to tell the agent" is not.
  const message = readMessage(transcript)
  if (message && message.to !== 'start') {
    // "Can you message my agents?" asks what it can do.
    return message.to === 'other' && matches(CAPABILITIES, text) ? 'capabilities' : 'message'
  }
  if (message) return 'agent'
  const kind = classifyOther(text)
  const open = parseOpen(transcript)
  // "Open the database backup job" may name a task. The loop looks before it gives up.
  const mayNameATask = open?.ref?.kind === 'words' && (kind === 'other' || !open.loose)
  if (isBeyondLfm3(text, kind)) {
    if (!mayNameATask) return 'beyond'
    if (kind === 'other') return 'open'
  }
  if (!open) return kind
  if (kind === 'update') return open.onScreen ? 'open' : kind
  return kind === 'other' || (kind === 'read' && !open.loose) ? 'open' : kind
}

export function readMessage(transcript: string): MessageRequest | null {
  return parseMessage(transcript, (before) => classifyOther(normaliseRequest(before)) === 'other')
}

/** "Create a task: ask Mastermind ..." is a task, and the words before decide that. */
export function readMastermind(transcript: string): MastermindRequest | null {
  return parseMastermind(transcript, (before) => ['other', 'read'].includes(classifyOther(normaliseRequest(before))))
}

/** Answers an approval. That stays with the user, also by way of Mastermind. */
export function isApproval(transcript: string): boolean {
  const text = normaliseRequest(transcript)
  return ANSWERS_FOR_USER.test(text) || new RegExp(`${ORDER}(?:approve|reject|deny|allow|accept|confirm)\\b`).test(text)
}

/** The kinds that are not about opening a task or messaging its agent. */
export function classifyOther(text: string): StandaloneRequestKind {
  if (matches(CREATE, text)) return 'create'
  if (matches(AGENT_ORDER, text)) return 'agent'
  if (matches(UPDATE, text)) return 'update'
  if (READ_ORDER.test(text) || SEARCH_ORDER.test(text)) return 'read'
  if (matches(CAPABILITIES, text)) return 'capabilities'
  if (matches(READ_QUESTION, text)) return 'read'
  return 'other'
}

/** Words that make a change plausible when the rules did not recognise the request. */
export function hintsAtChange(transcript: string): boolean {
  return new RegExp(`\\b(?:${TASK}|remind|remember|note|write (?:it|this|that) down|${CHANGE}|add|create)\\b`).test(
    normaliseRequest(transcript)
  )
}

/** Points at a task from the conversation instead of naming one. */
export function refersBack(transcript: string): boolean {
  return /\b(?:it|this|that|this one|that one|them|the (?:first|second|third|last|other|same) (?:one|task)|first one|second one|third one|last one)\b/.test(
    normaliseRequest(transcript)
  )
}

/** Wants more than the status of one task. */
export function wantsDetails(transcript: string): boolean {
  return /\b(?:tell me (?:more )?about|details?|describe|description|explain|summar\w+|what does .* say)\b/.test(
    normaliseRequest(transcript)
  )
}

const NEG = String.raw`(?:do not|don't|doesn't|did not|cannot|can't|can not|unable to|not able to|no|without|lack)`
const DENIALS = [
  new RegExp(`\\b${NEG}\\b[^.!?]{0,60}\\b(?:access|tools?|mcp|real[- ]time)\\b`, 'i'),
  new RegExp(`\\b${NEG}\\b[^.!?]{0,40}\\b(?:see|view|check|read|retrieve|look at|list|create|update|manage)\\b[^.!?]{0,30}\\b(?:your (?:\\w+ )?(?:${TASK}|data|work|list)|20x|the ${TASK}|${TASK})\\b`, 'i'),
]
const CLAIMS = /\b(?:i(?:'ve| have)(?: just| now| already)?|i just) (?:added|created|updated|marked|changed|set|moved|closed|renamed|completed|deleted|started|stopped|sent|opened|messaged|told|asked|notified|informed)\b/i

/** What 20x itself says about a handoff. LFM3 repeats it as the answer to the next question. */
const ABOUT_HANDOFF = /\b(?:sent to mastermind|ask mastermind(?=\?)|opened mastermind|mastermind (?:is waiting|did not start|has no agent)|nothing was sent|not sure that was sent)\b|^i can't do that\.$|^use the buttons on the card/i

/** A reply, given without a tool, that says the tasks cannot be reached. */
export function isDenial(reply: string): boolean {
  return DENIALS.some((pattern) => pattern.test(reply.replace(/[’‘]/g, "'")))
}

/**
 * A reply, given without a tool, that must not be remembered: the model repeats
 * a denial, or builds on a change that was never made.
 */
export function isUntrueWithoutTool(reply: string): boolean {
  const text = reply.replace(/[’‘]/g, "'").trim()
  return isDenial(reply) || CLAIMS.test(text) || ABOUT_HANDOFF.test(text)
}
