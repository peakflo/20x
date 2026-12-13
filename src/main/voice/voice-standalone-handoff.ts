/**
 * Handing a request to Mastermind: when the user asks for it, when LFM3 cannot
 * do the request itself, and which words are sent.
 *
 * All of it is rules. LFM3 does not decide, and it never writes a word of the
 * text: everything sent is what the user said in this turn or an earlier one,
 * and the card shows all of it.
 */

import { stripPolite, stripSendCommand, tidy } from './voice-standalone-target'

export type MastermindRequest =
  /** Hand this over. Empty: "let Mastermind do it", so the request came before. */
  | { do: 'ask'; text: string }
  | { do: 'open' }
  /** "What is Mastermind?" */
  | { do: 'explain' }
  /** "What did Mastermind say?", "stop Mastermind": only its drawer can tell or do that. */
  | { do: 'look' }

// ── "Ask Mastermind to ..." ─────────────────────────────────

/** Mastermind itself, not a task about it or the board game. */
const MM = String.raw`(?:(?:the|a|my|your|our) )?master ?minds?\b(?: agent\b| ai\b)?(?!'s\b|[ -](?:tasks?|tickets?|to-?dos?|ones?|games?|board|code|bugs?|features?|projects?|prompts?|integration|buttons?|settings?)\b)`
const re = (pattern: string): RegExp => new RegExp(pattern, 'i')

const OPEN_IT = re(String.raw`^(?:open|show(?: me)?|bring up|pull up|go to|take me to|switch to|let me see|display)(?: up)? ${MM}(?: (?:up|drawer|panel|window|tab|chat|den|conversation|session|please|now|for me|on (?:my|the) screen))*[\s.!?]*$`)
const OPEN_AND_ASK = re(String.raw`^(?:open|bring up|pull up|go to|switch to)(?: up)? ${MM}[\s,]*(?:and|to|then)\s+(?:then )?(?:(?:ask|tell|have|get|let|make) it(?: to)?\s+)?(.+)$`)
const EXPLAIN = re(String.raw`^(?:(?:what|who)(?:'s| is| are| does| can| do) ${MM}(?: (?:do|for|mean|good for|used for|able to do|help(?: me)? with|exactly|again|anyway|in (?:20x|this app|the app|here)))*|(?:explain|describe|tell me (?:more )?about|what about) ${MM}|how does ${MM} work)[\s.!?]*$`)
const LOOK = re(String.raw`^(?:(?:what|why|when|where|how)(?:'s| is| was| did| has| does) ${MM} .+|(?:is|did|has|was|does) ${MM}\b.*|(?:stop|close|cancel|pause|kill|quit|interrupt|hide|approve|answer) ${MM}.*)$`)
const ASK = re(String.raw`^(?:ask|asking|tell|telling|have|having|let|letting|get|getting|make|use|using|want|message|messaging|ping|notify|inform|start|run|launch|call|trigger|kick off|fire up|spin up|start up|wake|wake up|bring in|involve|try|consult|check with|talk to|speak to|talk with) ${MM}(.*)$`)
const GIVE = re(String.raw`^(?:give|giving|hand|handing|pass|passing|send|sending|forward|delegate|leave|assign|escalate|take|say|push|route|relay|ask|do|run|try|check|handle|bring)\s+(.+?)[\s,]*(?:(?:over|off|on|along|up|it)\s+)*(?:to|with|for|through|via|by|using) ${MM}[\s.!?]*$`)
/** "Hand this over to Mastermind: find out ..." The request comes after. */
const GIVE_THEN = re(String.raw`^(?:give|hand|pass|send|forward|delegate|leave|assign)\s+(?:this|that|it)(?: one)?(?:\s+(?:over|off|on|along))?\s+(?:to|for|with) ${MM}[\s,.:;-]+(\S.*)$`)
/** "This one is for Mastermind. Compare ..." */
const FOR_IT = re(String.raw`^(?:this|that|it|the next one|here)(?: one)?(?:'s| is)(?: (?:something|one|an? (?:job|question|request)))? for ${MM}[\s,.:;-]*(.*)$`)
/** "I want Mastermind on this: ..." */
const ON_IT = re(String.raw`^(?:i )?(?:want|need|get|put) ${MM} on (?:this|that|it)(?: one)?\b[\s,.:;-]*(.*)$`)
const VOCATIVE = re(String.raw`^${MM}\s*[,:]\s*(.+)$`)
const SHOULD = re(String.raw`^(?:(?:can|could|would|should|will|may) ${MM}|${MM} (?:can|could|should|will|would|must|might|has to|needs to|ought to)) (.+)$`)
const WANT = re(String.raw`^(?:i )?(?:want|need|would like|'d like|prefer|think|guess|say)(?: that)? ${MM} (?:to |should |can |could )(.+)$`)
const REPLY = re(String.raw`^(?:(?:send|leave|drop|write|give) (?:an? |this )?(?:message|note) (?:to|for)|reply to|write to|get back to|follow up with) ${MM}(.*)$`)

const CONNECTOR = /^[\s:,.;–—-]*(?:(?:please\s+)?(?:(?:and|then)\s+(?:then\s+)?(?:(?:ask|tell|have|get|let|make) it(?:\s+to)?\b)?|to\b|know(?:\s+that)?\b|that\b(?!')|saying\b|so (?:that )?(?:it|they) can\b|with the message\b|for(?: me)?\b)[\s:,]*)*/i
/** Only points at the request before: "do it", "handle that", "take over". */
const BARE = /^(?:(?:please|just|then|now|instead|maybe|go ahead and|try to|try and)\s+)*(?:(?:do|doing|handle|take|try|have|get|run|start|begin|work on|deal with|take care of|sort(?: out)?|figure(?: out)?|solve|help(?: me)?(?: (?:out )?with)?|continue(?: with)?|answer|process|finish)(?:\s+(?:with\s+)?(?:it|that|this|them|these|those|this one|that one|on it|over|care of (?:it|that|this)|(?:the|my|that|this) (?:request|rest|job|thing)))?|it|that|this|them|this one|that one|(?:that|this|the|my) (?:request|question)|over|on it|with (?:it|that|this))?(?:\s+(?:for me|please|now|then|instead|out|over|again|right now))*[\s.!?]*$/i

/** "If you can't, Mastermind can do it": no request either. */
const EXCUSE = /^(?:(?:well|hmm*|ok(?:ay)?|then|so|but)[\s,]+)*(?:(?:if|since|as) (?:you|that|it|this)\b|(?:you|that|it|this) (?:can't|cannot|can not|don't|doesn't|didn't|won't)\b|that's (?:fine|ok(?:ay)?|not)|i (?:think|guess|suppose)$)[^.?!]{0,40}$/i

const cleanHandoff = (tail: string): string => {
  let text = stripSendCommand(tail.replace(CONNECTOR, '').trim())
  const quoted = /^(["'])(.+)\1[.!?]?$/.exec(text)
  if (quoted) text = quoted[2]
  return /[\p{L}\p{N}]/u.test(text) && !BARE.test(text) ? text : ''
}

function parseAt(rest: string): MastermindRequest | null {
  if (OPEN_IT.test(rest)) return { do: 'open' }
  if (EXPLAIN.test(rest)) return { do: 'explain' }
  const ask =
    ON_IT.exec(rest) ?? OPEN_AND_ASK.exec(rest) ?? ASK.exec(rest) ?? REPLY.exec(rest) ?? GIVE_THEN.exec(rest) ?? FOR_IT.exec(rest) ?? VOCATIVE.exec(rest) ?? DIRECT.exec(rest) ?? SHOULD.exec(rest) ?? WANT.exec(rest)
  if (ask) return { do: 'ask', text: cleanHandoff(ask[1]) }
  const give = GIVE.exec(rest)
  if (give) {
    // "Check the logs with Mastermind": the verb belongs to the request.
    const verb = /^(?:ask|do|run|try|check|handle)\b/i.exec(rest)?.[0] ?? ''
    const text = cleanHandoff(give[1])
    return { do: 'ask', text: text && /^(?:run|check|handle)$/i.test(verb) ? `${verb} ${text}` : text }
  }
  return LOOK.test(rest) ? { do: 'look' } : null
}

/**
 * A request about Mastermind. `isTalk` tells whether the words before it are
 * only talk: "Create a task: ask Mastermind ..." is a task.
 */
export function parseMastermind(transcript: string, isTalk: (before: string) => boolean): MastermindRequest | null {
  const whole = stripSendCommand(tidy(transcript))
  if (!/\bmaster ?minds?\b/i.test(whole)) return null
  const first = parseAt(stripPolite(whole).rest)
  if (first) return first
  // "Stop" alone counts as talk before the request.
  if (LOOK.test(whole)) return { do: 'look' }
  // "Check the logs, let Mastermind do it."
  const later = /[.!?;]\s+|,\s*|\s(?:so|and|then|or|but)\s+/gi
  for (let m = later.exec(whole); m; m = later.exec(whole)) {
    const found = parseAt(stripPolite(whole.slice(m.index + m[0].length)).rest)
    if (found?.do !== 'ask') continue
    const before = whole.slice(0, m.index).trim()
    if (!isTalk(before)) return null
    return found.text ? found : { do: 'ask', text: isFiller(before) || EXCUSE.test(before) || !stripPolite(before).rest ? '' : before }
  }
  return null
}

// ── Beyond LFM3 ─────────────────────────────────────────────

const TASK = String.raw`(?:tasks?|to-?dos?|tickets?)`
const BEGIN = String.raw`(?:^(?:you (?:can|should|may)\s+)?|[,.;!?]\s*|\b(?:please|actually|and|then|now|just|also|can you|could you|would you|will you|i want you to|i need you to|i'd like you to|let's|go ahead and|to)\s+)`

/** Systems that only an agent with tools can reach. */
const SYSTEM = String.raw`(?:(?:error |server |access |cloud |app |application |crash |audit )?logs?|log files?|stack ?traces?|gcp|google cloud|aws|azure|kubernetes|docker|sentry|datadog|grafana|posthog|supabase|firebase|vercel|stripe|xero|netsuite|salesforce|hubspot|(?:production |staging |prod )?(?:database|data base|db)|sql|postgres|tables?|quer(?:y|ies)|records?|rows|repo(?:s|sitory|sitories)?|code ?base|code|source code|github|git ?hub|git ?lab|git|pull requests?|p\.?r\.?s?|merge requests?|commits?|branch(?:es)?|main branch|deploy(?:ment|ments|s)?|releases?(?! notes?)|builds?|pipelines?|c\.?i\.?|(?:unit |integration |end to end |e2e )?tests?|test suite|linter|servers?|staging|production|prod|endpoints?|api|webhooks?|cron(?: jobs?)?|migrations?|workflows?|automations?|slack|teams|discord|whats ?app|telegram|e-?mails?|inbox|gmail|outlook|calendar|meetings?|jira|linear|notion|figma|confluence|asana|trello|the web|the internet|online|google|browser|chrome|safari|web ?sites?|web ?pages?|links?|urls?|articles?|files?|folders?|director(?:y|ies)|documents?|docs|pdfs?|spreadsheets?|csvs?|excel|google (?:docs?|sheets?|drive)|drive|desktop|downloads?|screenshots?|terminal|command line|shell|scripts?|packages?|dependenc(?:y|ies)|readme|config(?:uration)?|env(?:ironment)? variables?|metrics|alerts?|incidents?|outages?|traces?|invoices?|customers?|users?)`
/** Verbs that act on a system. "Explain", "write" and "tell" are talk. */
export const ORDERED_WORK = String.raw`(?:check|look(?:ing)? (?:at|into|in|up|through|for|over)|search|find(?: out)?|read|open|view|inspect|examine|fix|debug|investigate|diagnose|trace|run|rerun|re-run|execute|query|review|merge|deploy|redeploy|ship|release|roll ?back|revert|push|pull|commit|build|rebuild|test|refactor|implement|install|uninstall|upgrade|update|change|edit|modify|patch|download|upload|browse|go to|visit|navigate to|google|e-?mail|send|post|publish|reply to|forward|schedule|book|analy[sz]e|compare|summari[sz]e|fetch|get|grab|export|import|restart|reboot|monitor|watch|scan|generate|migrate|clean up|rename|delete|remove|drop|copy|move|sync|connect(?: to)?|trigger|kick off|start|stop|launch|set up|configure|create|make|add|write|save|convert|extract|rotate|show(?: me)?|list|pull up|bring up|tell me|give me|see|count|figure out)`

/** "Mastermind check the logs", said without a pause. */
const DIRECT = re(String.raw`^${MM} (?:please |now )?(${ORDERED_WORK}\b.+)$`)
/** A thing to build or run. The rest of the sentence may name tasks. */
const BUILD = re(String.raw`${BEGIN}(?:build|set up|create|make|run|rerun|re-run|trigger|start|stop|deploy|add|write|schedule)\s+(?:me\s+)?(?:[\w-]+\s+){1,3}(?:workflows?|automations?|cron jobs?|integrations?|pull requests?|scripts?|pipelines?|webhooks?|queries|query)\b(?!\s+(?:[\w-]+\s+){0,3}${TASK}\b)`)
const ON_SYSTEM = re(String.raw`${BEGIN}${ORDERED_WORK}\b[^.?!]{0,90}\b${SYSTEM}\b`)
/** "I need the numbers from the database." */
const WANT_DATA = re(String.raw`\bi (?:need|want|would like|'d like)\b[^.?!]{0,30}\b(?:numbers?|counts?|totals?|lists?|summary|reports?|overview|data|stats|statistics|figures|details|errors?|rows|records)\b[^.?!]{0,60}\b(?:from|in|on|of) (?:(?:the|our|my) )?${SYSTEM}\b`)
/** Work on software, whatever it is about. */
const DEV_WORK = re(String.raw`${BEGIN}(?:fix|debug|investigate|diagnose|deploy|redeploy|refactor|implement|merge|revert|roll ?back|rebase|reproduce|restart|uninstall|look into|find out|figure out|work out|check|see|dig into|get to the bottom of)\s+(?:why|how come|what (?:went|is going|caused|happened|broke)|who|whether|if)\b|${BEGIN}(?:fix|debug|investigate|diagnose|deploy|redeploy|refactor|implement|merge|revert|roll ?back|rebase|reproduce|restart|uninstall|look into|dig into)\s+(?:the|this|that|these|those|it|them|our|my|all|every|any|a|an)\b`)
/** "I need the sync job restarted." */
const WANT_DONE = re(String.raw`\bi(?:'d| would)? (?:need|want|like)\b[^.?!]{2,90}\b(?:(?:fixed|merged|deployed|redeployed|restarted|rebooted|reverted|rolled back|kicked off|rerun|re-run)\b|(?:changed|updated|checked|reviewed|run|sent|moved|removed|deleted|added|tested|cleaned up|set up|turned (?:on|off))\b(?<=\b${SYSTEM}\b.*))`)
/** "Who last changed the config?" */
const WHO_DID = re(String.raw`^who (?:was the last to |last |first |else )?(?:touched|touch|changed|edited|broke|merged|pushed|committed|deployed|modified|updated|reviewed)\b[^.?!]*\b${SYSTEM}\b`)
/** Things to look for in the world. A task is looked for first, words are the model's own work. */
const RESEARCH = re(String.raw`^(?:(?:and|then|now|also|please|can you|could you)[\s,]+)*(?:find|research|look up|look for|book|buy|order|reserve)\s+(?!(?:out\b|it\b|that\b|this\b|them\b))(?![^.?!]*\b(?:synonyms?|rhymes?|words?|names?|titles?|ideas?|ways?|reasons?|examples?|jokes?|recipes?)\b)\w`)
const WEB = re(String.raw`\b(?:search|look(?: it| that| this)? up|check|find)\b[^.?!]{0,60}\b(?:the web|the internet|online|on google|on the web)\b|${BEGIN}(?:google|browse)\s+\w|\b(?:go to|open|visit)\s+\S+(?:\.| dot )(?:com|org|net|io|dev|ai)\b`)
const CONTACT = re(String.raw`${BEGIN}(?:send|write|forward|shoot|fire off)\s+(?:an?|the|this|that|my|our|out)\b[^.?!]{0,40}\b(?:e-?mail|slack|text message|invite|invitation|newsletter|invoice)\b[^.?!]{0,20}\b(?:to|about|for)\b|${BEGIN}(?:e-?mail|slack)\s+(?!me how)(?:the|my|our|all|every|\w+\s+(?:that|about|to|and|the))\b|${BEGIN}post\b[^.?!]{0,60}\b(?:in|to|on)\b`)
const LIVE = re(String.raw`^how many (?:[\w-]+ ){0,2}${SYSTEM}\b|^(?:(?:is|are|was|were|did|does|do|has|have|any|how many|which|who|why|when|what)\b)[^.?!]*\b(?:(?:the|our|my|any|last|latest|new|open|failed|failing|today's|yesterday's|this|that) (?:[\w-]+ ){0,2}${SYSTEM}|(?:in|on|from) (?:production|prod|staging|github|git ?hub|slack|sentry|jira|notion|the (?:repo|web|internet|database|logs?|server|calendar|inbox))|(?:deploy|build|pipeline|tests?|ci) (?:pass|fail|green|red|break|broken|run|finish))`)
const LIVE_STATE = /\b(?:down|up|green|red|failing|failed|fail|passing|passed|pass|broken|crash(?:ed|ing)?|finish(?:ed)?|done|merged|deployed|running|slow|empty|full|today|yesterday|last night|this (?:morning|week|month)|right now|currently|new|open|left|unread|sign(?:ed)? up|say|says|said|in (?:production|prod|staging|my|our|the)|on (?:production|prod|staging|my|our|the)|of (?:my|our)|from (?:my|our|the))\b/
/** Asks for knowledge, and LFM3 answers that itself. */
const KNOWLEDGE = [
  /^(?:how (?:do|can|could|should|would|does|did|to|often|long|hard)|explain|describe|define|teach me|tell me (?:a|an|how|about (?:a|an)|something|more about|what (?:a|an)\b)|what(?:'s| is| are) (?:an? |the (?:difference|best|point|purpose|meaning|idea|use|history|main|advantage|most)|some |good )|what does .{1,40} (?:mean|stand for|do)\b|why (?:do|does|would|should|is it|are) (?!(?:the|our|my)\b)|should i|do you (?:like|think|know|prefer|recommend)|is it (?:better|worth|ok|okay|safe|normal|rude|a good)|who (?:wrote|invented|made|is|was|created|founded)|when (?:was|were|should)|(?:give me|any|got any|do you have (?:any)?) ?(?:a few |some |an? )?(?:[\w-]+ )?(?:tips?|ideas?|advice|examples?|names?|suggestions?|ways?|words?|sentences?|lines?|excuses?|recipes?)|recommend|suggest|imagine|help me (?:write|phrase|word|think|come up)|which (?:is|one is) (?:better|faster|best))\b/,
  /^what(?:'s| is| are) (?!(?:the|our|my|in|on|wrong|going|happening|new|broken|failing)\b)[\w. -]{1,40}$/,
  /^compare (?:[\w.#+-]+ ){1,2}(?:and|to|with|vs\.?|versus) (?!(?:the|our|my|last)\b)[\w.#+-]+(?: [\w.#+-]+)?[\s.!?]*$/,
  /\btable of contents\b|[,.;] (?:how|where|what) (?:do|should|would|can) i [\w ]+\??$/,
  /^(?:write|compose|draft|come up with|think of|tell|sing|make up)\s+(?:me\s+)?(?:an?|some|the)\s+(?:[\w-]+\s+){0,4}(?:poem|joke|haiku|story|song|limerick|name|names|title|titles|sentence|toast|speech|slogan|riddle|rhyme|message|e-?mail|note|reply|greeting|headline|paragraph|apology|caption)\b/,
]
/** "The customer import one" is a task as well. */
const A_TASK = re(String.raw`\b${TASK}\b|\b(?:the|that|this) (?:[\w-]+ ){1,6}one\b|\bthe one (?:about|with|where|on|that|for)\b`)
const ONE_CHANGE = re(String.raw`^(?:change|set|update|raise|lower|bump) the (?:priority|status|title|name|description) of (?:the|my) .{1,90} ${TASK} to\b`)

const MANY = String.raw`(?:all|every|each|both|everything|(?:the )?(?:first|last|other|next) (?:two|three|four|five|ten|few|\d+)|these|those|them|(?:two|three|four|five|six|seven|eight|nine|ten|several|multiple|a few|a bunch of|a couple of|some|\d+))`
const CHANGE = String.raw`(?:mark|set|change|move|update|rename|close|finish|complete|reopen|re-open|raise|lower|bump|put|make|assign|tag|label|give|archive|merge|clean up)`
/** Work on tasks that is more than one change to one task. */
const TASK_WORK = [
  // "Mark all of them as done", "set every critical task to high".
  re(String.raw`${BEGIN}${CHANGE}\s+(?:${MANY})\b(?!\s+in(?:to)? one\b)`),
  re(String.raw`${BEGIN}(?:create|make|add|open|log|set up|write down)\s+(?:me\s+)?(?:${MANY}|(?:an? )?(?:sub-?tasks?)|tasks|tickets|to-?dos)\b(?=[^.?!]{0,60}(?:${TASK}|for (?:each|every|all)|\bones\b)|\s+(?:for|from|out of|based)\b|\s*$)(?<=(?:${MANY}|s|task)\b)`),
  // "Put it on all the tasks."
  re(String.raw`${BEGIN}(?:${CHANGE}|add|apply|use)\s+(?:it|that|this|the same)\s+(?:on|to|for|with)\s+(?:${MANY})\b`),
  // "A task for each customer."
  re(String.raw`${BEGIN}(?:create|make|add|open)\s+(?:me\s+)?(?:an?|one)\s+(?:[\w-]+\s+){0,2}${TASK}\s+(?:for|per)\s+(?:each|every)\b`),
  // No tool deletes a task or changes these details.
  re(String.raw`${BEGIN}(?:delete|remove|wipe|clear|purge|trash|archive|get rid of|throw away|duplicate|split|merge)\b[^.?!]{0,60}\b(?:${TASK}|it|that one|this one|them|all|ones?)\b`),
  re(String.raw`${BEGIN}${CHANGE}\b[^.?!]{0,60}\b(?:due dates?|deadlines?|assignees?|attachments?|sub-?tasks?|parent|repos?|reminders?)\b`),
  re(String.raw`${BEGIN}(?:attach|prioriti[sz]e|triage|reorder|sort|organi[sz]e|group|de-?duplicate|consolidate)\b[^.?!]{0,60}\b(?:${TASK}|board|backlog|them|everything|list)\b`),
  // "Do the same for all of them."
  re(String.raw`${BEGIN}(?:do|repeat)\s+(?:that|the same(?: thing)?|this|it|so)\s+(?:again\s+)?(?:for|with|to|on)\b`),
  // Create it and start an agent on it.
  re(String.raw`${BEGIN}(?:create|make|add)\b[^?!]{0,120}\b(?:and|then)\s+(?:then\s+)?(?:start|run|launch|assign|hand|give|have|get|let)\b[^.?!]{0,40}\b(?:agents?|claude|codex|opencode)\b`),
]
/** Parts of 20x that no voice tool opens, but that are no work for an agent either. */
const ONE_TASK_READ = re(String.raw`\b(?:which|what|how many|any|show|list|find|status|tell me)\b[^.?!]{0,60}\b${TASK}\b`)

/**
 * The request needs something LFM3 does not have. `text` is the normalised
 * sentence, `kind` what the other rules made of it.
 */
export function isBeyondLfm3(text: string, kind: string): boolean {
  if (KNOWLEDGE.some((pattern) => pattern.test(text))) return false
  if (kind !== 'capabilities' && !ONE_TASK_READ.test(text) && !ONE_CHANGE.test(text) && TASK_WORK.some((pattern) => pattern.test(text))) return true
  // A task, or a search for one, may be about any of these systems.
  if (kind === 'create' || kind === 'update' || kind === 'capabilities' || kind === 'agent') return false
  if (BUILD.test(text)) return true
  if (A_TASK.test(text)) return false
  return (
    WEB.test(text) ||
    CONTACT.test(text) ||
    ON_SYSTEM.test(text) ||
    WANT_DATA.test(text) ||
    WANT_DONE.test(text) ||
    WHO_DID.test(text) ||
    (kind === 'other' && RESEARCH.test(text)) ||
    DEV_WORK.test(text) ||
    (LIVE.test(text) && LIVE_STATE.test(text))
  )
}

const ORDERS = re(String.raw`^(?:(?:and|then|now|also|actually|please|ok(?:ay)?|so|just|go ahead and|can you|could you)[\s,]+)*(?:${ORDERED_WORK}|do|repeat|put|try)\b`)
const TOPIC = /^(?:(?:now|and|then|ok(?:ay)?|so|please|can you|could you)[\s,]+)*(?:tell me (?:more )?about|show me|find(?: me)?|what about|is|are) (?:(?:the|my|our) )?(.+?)(?: (?:done|finished|ready|completed?))?[\s.!?]*$/
/** "Tell me about the database backup": the words that may name a task after all. */
export const possibleTask = (text: string): string | null => TOPIC.exec(text)?.[1] ?? null

/** "And compare that with last week", right after a request that LFM3 could not do: nor can it do this. */
export const continuesHandoff = (text: string): boolean => /^(?:(?:and|now|then)\s+)*(?:the )?same\b/.test(text) || (ORDERS.test(text) && pointsBack(text))

/** "Is it rude to ...", "how long do you ...": talk, whatever words are in it. No tool is needed. */
export const asksAdvice = (text: string): boolean =>
  /^(?:(?:so|in general|generally|honestly)[\s,]+)*(?:is it (?:ever |really |generally )?(?:an? )?(?:rude|polite|better|worth|ok(?:ay)?|safe|normal|good|bad|wrong|weird)\b|(?:how|why) do (?:you|people|we|i)\b|how (?:long|often|hard) (?:do|does|should|is it)\b|do you (?:like|prefer|recommend)\b)/.test(text)

const WORK = String.raw`(?:merge|deploy|run|restart|fix|check|look (?:into|up|at|for)|search|send|e-?mail|delete|review|download|upload|schedule|post|pull|push|fetch|notify|monitor|investigate|implement|refactor|book|process|fill (?:in|out)|cancel|pay|contact|call|arrange|order|refund|handle|set up|read)`
/** "I will merge it": said without a tool, so it will not happen. */
const PROMISE = re(String.raw`\bi(?:'ll| will| am going to|'m going to)\s+(?:now |just |quickly |gladly )?${WORK}\b`)
const NO_ACCESS = re(
  String.raw`\bi(?:'m| am)?(?: currently)?\s+(?:can't|cannot|can not|unable to|not able to|don't have|do not have)\b[^.!?]{0,60}\b(?:access|browse|internet|real[- ]time|live (?:data|information)|up[- ]to[- ]date|current (?:data|information|weather|news|time)|specific (?:details|information|data)|open (?:files?|links?|web)|send (?:e-?mails?|messages?)|run (?:code|commands?)|perform (?:that|this)|do that|help (?:you )?with (?:that|this)|tools?|${WORK})\b`
)
/** It asks for something an agent could simply read. */
const NEEDS_MATERIAL = /\b(?:please|(?:could|can|would) you)\b[^.!?]{0,20}\b(?:provide|share|send me|give me|paste|upload)\b[^.!?]{0,40}\b(?:the|your|that) (?:[\w-]+ ){0,3}(?:code|snippet|files?|logs?|data|numbers|documents?|spreadsheet|screenshot|links?|url)\b/i

/**
 * What a reply without a tool gives away. `cannot`: LFM3 itself says that it
 * needs something it does not have. `promise`: it says it will do the work,
 * and nothing is going to happen.
 */
export function replySignal(reply: string): 'cannot' | 'promise' | null {
  const text = reply.replace(/[’‘]/g, "'").trim()
  if (NO_ACCESS.test(text) || NEEDS_MATERIAL.test(text)) return 'cannot'
  return PROMISE.test(text) || /\blet me\s+(?:just |quickly )?(?:check|search|look|find|fetch|pull up|access)\b[^.!?]*[.!]?$/i.test(text) ? 'promise' : null
}

// ── The words that are sent ─────────────────────────────────

const FILLER = /^(?:yes|yeah|yep|no|nope|ok(?:ay)?|sure|thanks?|thank you|great|good|cool|nice|perfect|stop|wait|hm+|uh+|um+|hello|hi|hey|never ?mind|cancel|right|well|so|please|alright|go ahead|send|send it|confirm)(?:[\s,.!?]+(?:please|thanks?|thank you|you|it|that|then|there|very much|a lot|great|good|so|yes|no))*[\s,.!?]*$/i
export const isFiller = (text: string): boolean => FILLER.test(text.trim())

const POINTER = /\b(?:it|them|those|these|that|this|there|the (?:first|second|third|last|other|same)(?: (?:one|two|three|few|thing))?|the (?:ones?|others|rest)|the (?:top|next) (?:one|two|three|four|five|ten|few|\d+)(?=[\s.,!?]*(?:$|and\b|then\b|please\b|now\b))|same(?: thing)?|both|each of)\b/i
/** "This week" and "make sure that the ..." point at nothing. */
const NO_POINTER = /\b(?:th(?:is|at) (?:week|month|year|morning|afternoon|evening|time|app|repo|project|computer|machine|way)|(?:sure|know|check|say|says|said|confirm|so|now|see|means?|mention|explain|things|something|anything|everything|people|users|tasks|all|(?:the|an?|every|each|any|no) (?:[\w-]+ ){0,2}(?:one|thing|file|page|e-?mail|user|task)) that|that (?:i|we|you|they|the|a|an|is|are|was|were|has|have|can|could|should|will)|is there|are there|there (?:is|are|was|were)|if there|whether there)\b/gi
const SMALL = new Set(
  'a an the my our your his her their and or to of in on at for from with by please can could would you i we me us then now just also is are was were do does did all every some any why what when who how if up out into about again go ahead that this agent agents task tasks browser'.split(' ')
)

const CLAUSE = /[,.;:!?]\s|\b(?:and|then|so|but|or|before|after|when|where|while|until|once|if|unless|because|since|whether|which|who|_)\b/g

/**
 * The sentence points at something said before: "fix it", "do that for all of
 * them". "Fix the login bug and deploy it" explains its "it" itself.
 */
export function pointsBack(text: string): boolean {
  const clean = tidy(text).toLowerCase().replace(NO_POINTER, (m) => m.replace(/\b(?:that|this|there)\b/g, '_'))
  const at = clean.search(POINTER)
  if (at < 0) return false
  // Only an earlier clause can explain it. The first of its names is the verb.
  const before = clean.slice(0, at)
  const clauses = [...before.matchAll(CLAUSE)]
  if (!clauses.length) return true
  const named = before
    .slice(0, clauses[clauses.length - 1].index)
    .split(/[^\p{L}\p{N}']+/u)
    .filter((word) => word && word !== '_' && !SMALL.has(word))
  return named.length <= 1
}

/** Marks where the earlier words begin. Shown on the card like the rest. */
export const EARLIER_LABEL = 'Earlier I said:'

/**
 * What to send. Null: the user only pointed at an earlier request, and there is
 * none. `said` is what the user said before, oldest first.
 */
export function handoffText(text: string, said: readonly string[]): string | null {
  const requests = said.map((words) => stripSendCommand(tidy(words))).filter((words) => words && !isFiller(words))
  let main = text
  while (!main && requests.length) {
    const last = requests.pop()!
    const asked = parseMastermind(last, () => true)
    if (!asked) main = last
    else if (asked.do === 'ask') main = asked.text
  }
  if (!main) return null
  const earlier: string[] = []
  // "Them" may point at a sentence that itself says "it". Two steps are enough.
  for (let words = main; earlier.length < 2 && requests.length && pointsBack(words); ) {
    words = requests.pop()!
    earlier.unshift(words)
  }
  return earlier.length ? `${main}\n\n${EARLIER_LABEL}\n${earlier.join('\n')}` : main
}
