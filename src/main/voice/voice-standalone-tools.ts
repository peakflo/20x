/**
 * Tool catalogue, parser, validator and spoken-result formatter for standalone
 * LFM3 voice tool calling.
 *
 * In standalone mode the local LFM3 Audio model picks a task-management MCP
 * tool on its own; no coding-agent session is involved. Everything the model
 * produces is untrusted text, so this file is the boundary:
 *
 *  - Only tools in `STANDALONE_VOICE_TOOLS` exist. The catalogue holds its own
 *    narrowed JSON schemas (not the full MCP ones), so fields that could hand a
 *    task to a coding agent (`agent_id`, `auto_start_agent`, `skill_ids`, ...)
 *    are not even expressible.
 *  - Any tool that starts, stops or answers an agent session is refused by
 *    name, even if someone adds it to the catalogue by mistake. The two
 *    exceptions are `send_message` and `ask_mastermind`, which the user always
 *    confirms on screen.
 *  - Arguments are validated against the schema before anything runs: unknown
 *    keys, wrong types, values outside an enum and missing required keys are
 *    all rejected.
 */

import type { ToolCallResult } from '../mcp-servers/task-management-core'

// ── Schema subset ───────────────────────────────────────────

/** The JSON-schema subset the validator understands. Nothing else is allowed. */
export type StandaloneJsonSchema =
  | { type: 'string'; enum?: readonly string[]; maxLength?: number; minLength?: number; description?: string }
  | { type: 'number' | 'integer'; minimum?: number; maximum?: number; description?: string }
  | { type: 'boolean'; description?: string }
  | { type: 'array'; items: StandaloneJsonSchema; maxItems?: number; description?: string }
  | StandaloneObjectSchema

export interface StandaloneObjectSchema {
  type: 'object'
  properties: Record<string, StandaloneJsonSchema>
  required?: readonly string[]
  /** Always false: unknown keys are rejected. Kept explicit for the model prompt. */
  additionalProperties: false
  description?: string
}

export interface StandaloneToolSpec {
  name: string
  description: string
  /** Mutating tools keep the confirmation card (create follows the quick-create setting). */
  mutating: boolean
  /** Never offered to the model: only the rules in the loop call it. */
  byRuleOnly?: boolean
  inputSchema: StandaloneObjectSchema
  /** One line for the confirmation card. */
  summarize: (args: Record<string, unknown>, title?: string) => string
  /** Server-side argument shaping after validation (for example a result cap). */
  prepare?: (args: Record<string, unknown>) => Record<string, unknown>
}

const PRIORITIES = ['critical', 'high', 'medium', 'low'] as const
const LIST_STATUSES = [
  'not_started',
  'triaging',
  'agent_working',
  'ready_for_review',
  'agent_learning',
  'model_error',
  'completed',
] as const
/**
 * Statuses a voice command may set. `triaging` and `agent_working` are left
 * out: moving a task into them is how an agent run is driven.
 */
const SETTABLE_STATUSES = ['not_started', 'ready_for_review', 'completed'] as const

/**
 * Tasks the model sees. The result also carries the exact totals, so a count is
 * never the number of tasks that happened to fit.
 */
export const STANDALONE_LIST_DEFAULT_LIMIT = 10
export const STANDALONE_LIST_MAX_LIMIT = 25

const quote = (value: unknown): string => `“${String(value ?? '')}”`

/**
 * The allow-list. Every tool here exists in the task-management MCP server with
 * the same name, except `ask_mastermind`; the schemas below are a strict subset
 * of the MCP schemas.
 */
export const STANDALONE_VOICE_TOOLS: readonly StandaloneToolSpec[] = [
  {
    name: 'list_tasks',
    description:
      "List or count the user's tasks, newest first. Filter by status or priority when the user names one. For a task the user names, use find_similar_tasks.",
    mutating: false,
    inputSchema: {
      type: 'object',
      properties: {
        status: {
          type: 'string',
          enum: LIST_STATUSES,
          description:
            'Only tasks with this status: agent_working = in progress, being worked on; ready_for_review = waiting for review; not_started = to do; completed = done',
        },
        priority: { type: 'string', enum: PRIORITIES, description: 'Only tasks with this priority' },
        limit: { type: 'integer', minimum: 1, maximum: STANDALONE_LIST_MAX_LIMIT, description: 'How many tasks' },
      },
      additionalProperties: false,
    },
    summarize: (args) => `List tasks${args.status ? ` with status ${String(args.status)}` : ''}`,
    prepare: (args) => ({
      ...args,
      // Totals and short rows instead of whole records. Set here, not by the model.
      summary: true,
      limit: Math.min(Number(args.limit ?? STANDALONE_LIST_DEFAULT_LIMIT), STANDALONE_LIST_MAX_LIMIT),
    }),
  },
  {
    name: 'get_task',
    description: 'Read the details of one task by its ID.',
    mutating: false,
    inputSchema: {
      type: 'object',
      properties: { task_id: { type: 'string', minLength: 1, maxLength: 200, description: 'Task ID' } },
      required: ['task_id'],
      additionalProperties: false,
    },
    summarize: (args) => `Read task ${String(args.task_id)}`,
  },
  {
    name: 'find_similar_tasks',
    description: 'Find tasks the user names or describes, by words from the title. Use it to look up the task ID or status of a named task.',
    mutating: false,
    inputSchema: {
      type: 'object',
      properties: {
        title_keywords: { type: 'string', minLength: 1, maxLength: 200, description: 'Space-separated keywords' },
        limit: { type: 'integer', minimum: 1, maximum: STANDALONE_LIST_MAX_LIMIT },
      },
      required: ['title_keywords'],
      additionalProperties: false,
    },
    summarize: (args) => `Search tasks for ${quote(args.title_keywords)}`,
    prepare: (args) => ({
      ...args,
      limit: Math.min(Number(args.limit ?? STANDALONE_LIST_DEFAULT_LIMIT), STANDALONE_LIST_MAX_LIMIT),
    }),
  },
  {
    name: 'create_task',
    description: 'Create a new task, only when the user asks for one. Nothing starts.',
    mutating: true,
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', minLength: 1, maxLength: 200, description: 'Task title' },
        description: { type: 'string', maxLength: 4000, description: 'Task description' },
        priority: { type: 'string', enum: PRIORITIES, description: 'Priority level' },
        labels: { type: 'array', items: { type: 'string', maxLength: 50 }, maxItems: 10, description: 'Labels' },
      },
      required: ['title'],
      additionalProperties: false,
    },
    summarize: (args) =>
      `Create task ${quote(args.title)}${args.priority ? ` (${String(args.priority)} priority)` : ''}`,
  },
  {
    name: 'update_task',
    description: 'Change the status, priority, title, description or labels of one task. Needs its ID.',
    mutating: true,
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string', minLength: 1, maxLength: 200, description: 'Task ID' },
        title: { type: 'string', minLength: 1, maxLength: 200 },
        description: { type: 'string', maxLength: 4000 },
        priority: { type: 'string', enum: PRIORITIES },
        labels: { type: 'array', items: { type: 'string', maxLength: 50 }, maxItems: 10 },
        status: { type: 'string', enum: SETTABLE_STATUSES },
      },
      required: ['task_id'],
      additionalProperties: false,
    },
    summarize: (args, title) => {
      const changes = Object.entries(args)
        .filter(([key]) => key !== 'task_id')
        .map(([key, value]) =>
          key === 'status' ? humanStatus(value) : key === 'priority' ? `${String(value)} priority` : key === 'title' ? `title ${quote(value)}` : key
        )
      return `Update ${title ? quote(title) : `task ${String(args.task_id)}`}${changes.length ? `: ${changes.join(', ')}` : ''}`
    },
  },
  {
    name: 'open_task',
    description: 'Show one task in the 20x window.',
    mutating: false,
    byRuleOnly: true,
    inputSchema: {
      type: 'object',
      properties: { task_id: { type: 'string', minLength: 1, maxLength: 200, description: 'Task ID' } },
      required: ['task_id'],
      additionalProperties: false,
    },
    summarize: (args, title) => `Open ${title ? quote(title) : `task ${String(args.task_id)}`}`,
  },
  {
    name: 'send_message',
    description: 'Send the exact words of the user to the agent of one task.',
    mutating: true,
    byRuleOnly: true,
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string', minLength: 1, maxLength: 200, description: 'Task ID' },
        text: { type: 'string', minLength: 1, maxLength: 2000, description: 'The exact words of the user' },
      },
      required: ['task_id', 'text'],
      additionalProperties: false,
    },
    // The card shows the words themselves below this line.
    summarize: (args, title) => `Message the agent on ${title ? quote(title) : `task ${String(args.task_id)}`}`,
  },
  {
    // Not an MCP tool: the loop gives the text to the Mastermind drawer.
    name: 'ask_mastermind',
    description: 'Hand the exact words of the user to Mastermind.',
    mutating: true,
    byRuleOnly: true,
    inputSchema: {
      type: 'object',
      properties: { text: { type: 'string', minLength: 1, maxLength: 4000, description: 'The exact words of the user' } },
      required: ['text'],
      additionalProperties: false,
    },
    summarize: () => 'Ask Mastermind',
  },
]

// ── Agent tools are not reachable, except two ───────────────

/**
 * The only agent tool voice may use on a task. The user confirms the target and the
 * exact words on screen, every time (see `voice-standalone-loop.ts`).
 */
export const STANDALONE_MESSAGE_TOOL = 'send_message'

/** Hands a request to Mastermind. Confirmed on screen in the same way. */
export const STANDALONE_HANDOFF_TOOL = 'ask_mastermind'

/** The exceptions, with the only arguments they may have. */
const CONFIRMED_AGENT_TOOLS: ReadonlyMap<string, string> = new Map([
  [STANDALONE_MESSAGE_TOOL, 'task_id,text'],
  [STANDALONE_HANDOFF_TOOL, 'text'],
])

/**
 * Task-management MCP tools that start, stop, steer or answer a coding-agent
 * session. Standalone mode must never run these, whatever the model says.
 */
export const STANDALONE_BLOCKED_AGENT_TOOLS: ReadonlySet<string> = new Set([
  'start_task',
  'stop_task',
  'respond_to_checkpoint',
  'create_subtask',
  'wait_for_subtasks',
  'start_sibling_subtask',
  'create_sibling_subtask',
  'wait_for_sibling_subtasks',
  'update_own_task',
  'update_sibling_task',
  'get_messages',
  'get_session_status',
  'get_sibling_transcript',
  'list_pending_approvals',
])

/**
 * True for any name that addresses an agent session, listed or not. Only the
 * exact names of the two confirmed tools pass, not a variation of them.
 */
export function isAgentControlTool(name: string): boolean {
  if (CONFIRMED_AGENT_TOOLS.has(name)) return false
  const n = name.trim().toLowerCase()
  if (STANDALONE_BLOCKED_AGENT_TOOLS.has(n)) return true
  return /(^|_)(start|stop|send|respond|checkpoint|message|messages|subtask|subtasks|session|agent|agents|approval|approvals|mastermind)(_|$)/.test(n)
}

/** Checks a catalogue and indexes it by name. A mistake fails loudly, at load. */
export function indexCatalogue(tools: readonly StandaloneToolSpec[]): Map<string, StandaloneToolSpec> {
  const byName = new Map<string, StandaloneToolSpec>()
  for (const tool of tools) {
    if (isAgentControlTool(tool.name)) {
      throw new Error(`Standalone voice catalogue must not contain agent tool ${tool.name}`)
    }
    // The exception holds for a confirmed text, written by the rules, and nothing more.
    const only = CONFIRMED_AGENT_TOOLS.get(tool.name)
    if (only && !(tool.mutating && tool.byRuleOnly && Object.keys(tool.inputSchema.properties).sort().join() === only)) {
      throw new Error(`${tool.name} must be a confirmed call with only ${only.replace(',', ' and ')}`)
    }
    byName.set(tool.name, tool)
  }
  return byName
}

const TOOL_BY_NAME = indexCatalogue(STANDALONE_VOICE_TOOLS)

export function findStandaloneTool(name: string): StandaloneToolSpec | undefined {
  if (isAgentControlTool(name)) return undefined
  return TOOL_BY_NAME.get(name)
}

// ── Small repairs before validation ─────────────────────────

const STATUS_WORDS: Record<string, string> = {
  in_progress: 'agent_working',
  working: 'agent_working',
  active: 'agent_working',
  started: 'agent_working',
  in_review: 'ready_for_review',
  review: 'ready_for_review',
  ready: 'ready_for_review',
  todo: 'not_started',
  to_do: 'not_started',
  open: 'not_started',
  pending: 'not_started',
  done: 'completed',
  finished: 'completed',
  complete: 'completed',
  closed: 'completed',
}
const PRIORITY_WORDS: Record<string, string> = { urgent: 'critical', highest: 'critical', normal: 'medium', lowest: 'low' }
const NO_VALUE = new Set(['', 'null', 'none', 'any', 'all', 'undefined'])

/**
 * Fixes slips a small model makes with the fixed values: "in progress" for
 * `agent_working`, a priority given as a status, an empty filter. Only these
 * two arguments are touched, and the strict check still follows.
 */
export function repairArguments(tool: StandaloneToolSpec, args: Record<string, unknown>): Record<string, unknown> {
  const out = { ...args }
  const props = tool.inputSchema.properties
  const word = (value: unknown): string | null =>
    typeof value === 'string' ? value.trim().toLowerCase().replace(/[\s-]+/g, '_') : null
  const priorityOf = (value: string): string | null => {
    const bare = value.replace(/_priority$/, '')
    const known = PRIORITY_WORDS[bare] ?? bare
    return (PRIORITIES as readonly string[]).includes(known) ? known : null
  }
  for (const key of ['status', 'priority'] as const) {
    if (!props[key]) continue
    const value = word(out[key])
    if (value === null) continue
    if (NO_VALUE.has(value)) {
      delete out[key]
      continue
    }
    const priority = priorityOf(value)
    if (key === 'priority') {
      if (priority) out.priority = priority
    } else if (priority && props.priority) {
      delete out.status
      if (out.priority === undefined || NO_VALUE.has(word(out.priority) ?? 'x')) out.priority = priority
    } else {
      out.status = STATUS_WORDS[value] ?? value
    }
  }
  return out
}

/**
 * Drops details the user did not give. The model likes to fill in a
 * description or a priority of its own.
 */
export function dropUnaskedDetails(args: Record<string, unknown>, transcript: string): Record<string, unknown> {
  const out = { ...args }
  const said = (pattern: RegExp): boolean => pattern.test(transcript)
  if (!said(/\b(?:descri\w+|details?|notes?|saying|says|body|text)\b/i)) delete out.description
  if (!said(/\b(?:critical|urgent\w*|high\w*|medium|normal|low\w*|priorit\w+|important|asap)\b/i)) delete out.priority
  if (!said(/\b(?:label\w*|tag\w*)\b/i)) delete out.labels
  // A new task needs its title; an existing one is renamed only on request.
  if (out.task_id !== undefined && !said(/\b(?:renam\w+|titles?|names?|call)\b/i)) delete out.title
  return out
}

/** Words that stand for a status. Other statuses are never guessed, so they are not listed. */
const STATUS_HEARD: Record<string, RegExp> = {
  agent_working: /\b(?:progress|work\w*|active|under ?way|ongoing|doing|running|started)\b/i,
  ready_for_review: /\b(?:review\w*|ready|check|approv\w+)\b/i,
  not_started: /\b(?:start\w*|to[- ]?dos?|pending|waiting|backlog|untouched|begun|left)\b/i,
  completed: /\b(?:complet\w*|done|finish\w*|closed)\b/i,
}

const PRIORITY_HEARD: Record<string, RegExp> = {
  critical: /\b(?:critical|urgent\w*|most important|asap)\b/i,
  high: /\bhigh\w*\b/i,
  medium: /\b(?:medium|normal)\b/i,
  low: /\blow\w*\b/i,
}

/**
 * Makes the list filters match the words. "Any critical tasks right now?" came
 * back as critical *and* in progress, so the answer was a wrong "none".
 * "Which of them are critical?" keeps the filter of the list before it.
 */
export function alignFilters(
  args: Record<string, unknown>,
  transcript: string,
  previous: Record<string, unknown> = {}
): Record<string, unknown> {
  const out = { ...args }
  const refersToList = /\b(?:ones|them|those|these)\b/i.test(transcript)
  const heardPriority = Object.keys(PRIORITY_HEARD).find((key) => PRIORITY_HEARD[key].test(transcript))
  if (heardPriority) out.priority = heardPriority
  else if (!/\b(?:priorit\w+|important)\b/i.test(transcript)) delete out.priority
  const pattern = STATUS_HEARD[String(out.status)]
  if (pattern && !pattern.test(transcript)) delete out.status
  if (refersToList) {
    for (const key of ['status', 'priority'] as const) {
      if (out[key] === undefined && previous[key] !== undefined) out[key] = previous[key]
    }
  }
  return out
}

/** The fixed start of a tool call, for a request that must not be answered without one. */
export function toolCallPrefix(tool?: string): string {
  if (!tool) return '<tool_call>\n<function='
  const required = TOOL_BY_NAME.get(tool)?.inputSchema.required?.[0]
  return `<tool_call>\n<function=${tool}>\n${required ? `<parameter=${required}>\n` : ''}`
}

// ── Validation ──────────────────────────────────────────────

export type ValidationResult =
  | { ok: true; value: Record<string, unknown> }
  | { ok: false; errors: string[] }

function validateValue(schema: StandaloneJsonSchema, value: unknown, path: string, errors: string[]): void {
  switch (schema.type) {
    case 'string':
      if (typeof value !== 'string') return void errors.push(`${path} must be a string`)
      if (schema.enum && !schema.enum.includes(value)) {
        return void errors.push(`${path} must be one of ${schema.enum.join(', ')}`)
      }
      if (schema.minLength !== undefined && value.trim().length < schema.minLength) {
        return void errors.push(`${path} must not be empty`)
      }
      if (schema.maxLength !== undefined && value.length > schema.maxLength) {
        return void errors.push(`${path} is too long`)
      }
      return
    case 'number':
    case 'integer':
      if (typeof value !== 'number' || !Number.isFinite(value)) return void errors.push(`${path} must be a number`)
      if (schema.type === 'integer' && !Number.isInteger(value)) return void errors.push(`${path} must be a whole number`)
      if (schema.minimum !== undefined && value < schema.minimum) return void errors.push(`${path} is too small`)
      if (schema.maximum !== undefined && value > schema.maximum) return void errors.push(`${path} is too large`)
      return
    case 'boolean':
      if (typeof value !== 'boolean') errors.push(`${path} must be true or false`)
      return
    case 'array':
      if (!Array.isArray(value)) return void errors.push(`${path} must be a list`)
      if (schema.maxItems !== undefined && value.length > schema.maxItems) {
        return void errors.push(`${path} has too many items`)
      }
      value.forEach((item, i) => validateValue(schema.items, item, `${path}[${i}]`, errors))
      return
    case 'object': {
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        return void errors.push(`${path} must be an object`)
      }
      const record = value as Record<string, unknown>
      for (const key of Object.keys(record)) {
        if (!Object.prototype.hasOwnProperty.call(schema.properties, key)) {
          errors.push(`unknown argument ${path === 'arguments' ? key : `${path}.${key}`}`)
        }
      }
      for (const key of schema.required ?? []) {
        if (record[key] === undefined || record[key] === null) errors.push(`missing required argument ${key}`)
      }
      for (const [key, sub] of Object.entries(schema.properties)) {
        if (record[key] === undefined) continue
        validateValue(sub, record[key], path === 'arguments' ? key : `${path}.${key}`, errors)
      }
      return
    }
  }
}

export function validateArguments(schema: StandaloneObjectSchema, args: unknown): ValidationResult {
  const errors: string[] = []
  validateValue(schema, args, 'arguments', errors)
  return errors.length ? { ok: false, errors } : { ok: true, value: { ...(args as Record<string, unknown>) } }
}

/** A call to an agent tool. "Start the agent" gets an offer to ask Mastermind instead. */
export const STANDALONE_AGENT_REFUSAL = 'I cannot start, stop or approve agents. I can only message one.'

export type ToolCallCheck =
  | { ok: true; tool: StandaloneToolSpec; arguments: Record<string, unknown> }
  | { ok: false; reason: 'blocked_agent_tool' | 'unknown_tool' | 'invalid_arguments'; message: string; errors?: string[] }

/** The one gate every model-produced call passes before it can run. */
export function checkStandaloneToolCall(name: unknown, args: unknown): ToolCallCheck {
  if (typeof name !== 'string' || !name.trim()) {
    return { ok: false, reason: 'unknown_tool', message: 'I did not understand that. Nothing was changed.' }
  }
  if (isAgentControlTool(name)) {
    return {
      ok: false,
      reason: 'blocked_agent_tool',
      message: STANDALONE_AGENT_REFUSAL,
    }
  }
  const tool = TOOL_BY_NAME.get(name)
  if (!tool) {
    return { ok: false, reason: 'unknown_tool', message: 'I cannot do that by voice.' }
  }
  const raw = args ?? {}
  const checked = validateArguments(
    tool.inputSchema,
    typeof raw === 'object' && !Array.isArray(raw) ? repairArguments(tool, raw as Record<string, unknown>) : raw
  )
  if (!checked.ok) {
    return {
      ok: false,
      reason: 'invalid_arguments',
      message: `That request was not valid: ${checked.errors[0]}.`,
      errors: checked.errors,
    }
  }
  return { ok: true, tool, arguments: checked.value }
}

// ── Parsing model output ────────────────────────────────────

export type ParsedModelOutput =
  | { kind: 'tool_call'; name: string; arguments: Record<string, unknown>; format: 'native' | 'json' }
  | { kind: 'answer'; text: string }
  | { kind: 'invalid'; error: string }

/** Upper bound for anything we try to parse. A runaway generation is refused. */
const MAX_OUTPUT_CHARS = 16_000

/**
 * Native LFM3 tool calls carry every value as text. Turn it into the type the
 * schema asks for, so validation can then be strict. Unknown keys are kept as
 * text so the validator rejects them.
 */
function coerceNative(schema: StandaloneObjectSchema | undefined, raw: Record<string, string>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [key, text] of Object.entries(raw)) {
    const prop = schema?.properties[key]
    if (!prop || prop.type === 'string') {
      out[key] = text
      continue
    }
    if (prop.type === 'number' || prop.type === 'integer') {
      const n = Number(text)
      out[key] = text.trim() !== '' && Number.isFinite(n) ? n : text
      continue
    }
    if (prop.type === 'boolean') {
      out[key] = text === 'true' ? true : text === 'false' ? false : text
      continue
    }
    try {
      out[key] = JSON.parse(text)
    } catch {
      out[key] = text
    }
  }
  return out
}

function parseNativeToolCall(text: string): ParsedModelOutput {
  const block = /<tool_call>([\s\S]*?)<\/tool_call>/.exec(text)
  if (!block) return { kind: 'invalid', error: 'The tool call was not closed.' }
  const fn = /^\s*<function=([^>\s]+)>([\s\S]*?)<\/function>\s*$/.exec(block[1])
  if (!fn) return { kind: 'invalid', error: 'The tool call had no function.' }
  const name = fn[1].trim()
  const raw: Record<string, string> = {}
  const paramRe = /<parameter=([^>\s]+)>\n?([\s\S]*?)\n?<\/parameter>/g
  let rest = fn[2]
  let match: RegExpExecArray | null
  while ((match = paramRe.exec(fn[2])) !== null) {
    if (Object.prototype.hasOwnProperty.call(raw, match[1])) {
      return { kind: 'invalid', error: `The argument ${match[1]} was given twice.` }
    }
    raw[match[1]] = match[2]
    rest = rest.replace(match[0], '')
  }
  if (rest.trim()) return { kind: 'invalid', error: 'The tool call had text outside its arguments.' }
  return { kind: 'tool_call', name, arguments: coerceNative(TOOL_BY_NAME.get(name)?.inputSchema, raw), format: 'native' }
}

function parseJsonOutput(text: string): ParsedModelOutput {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return { kind: 'invalid', error: 'The model returned malformed JSON.' }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { kind: 'invalid', error: 'The model returned JSON that is not an object.' }
  }
  const v = value as Record<string, unknown>
  if (v.type === 'answer' || (v.type === undefined && typeof v.text === 'string' && v.tool === undefined)) {
    return typeof v.text === 'string' && v.text.trim()
      ? { kind: 'answer', text: v.text.trim() }
      : { kind: 'invalid', error: 'The answer was empty.' }
  }
  const name = v.tool ?? v.name
  if (v.type !== undefined && v.type !== 'tool_call') return { kind: 'invalid', error: 'Unknown response type.' }
  if (typeof name !== 'string') return { kind: 'invalid', error: 'The tool call had no tool name.' }
  const args = v.arguments ?? {}
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    return { kind: 'invalid', error: 'The tool arguments were not an object.' }
  }
  return { kind: 'tool_call', name, arguments: args as Record<string, unknown>, format: 'json' }
}

/**
 * Reads one model reply. Accepts the native LFM3 `<tool_call>` format, a JSON
 * object (`{"type":"tool_call","tool":...,"arguments":{...}}` or
 * `{"type":"answer","text":...}`), or plain text as a direct answer.
 */
export function parseModelOutput(output: string): ParsedModelOutput {
  if (typeof output !== 'string') return { kind: 'invalid', error: 'The model returned nothing.' }
  if (output.length > MAX_OUTPUT_CHARS) return { kind: 'invalid', error: 'The model reply was too long.' }
  let text = output.replace(/<think>[\s\S]*?<\/think>/g, '').replace(/<\|im_end\|>/g, '').trim()
  if (!text) return { kind: 'invalid', error: 'The model returned nothing.' }

  if (text.includes('<tool_call>')) return parseNativeToolCall(text)

  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/.exec(text)
  if (fenced) text = fenced[1].trim()
  if (text.startsWith('{') || text.startsWith('[')) return parseJsonOutput(text)

  return { kind: 'answer', text }
}

// ── Prompt ──────────────────────────────────────────────────

/** The tools the model may choose, in the chat-template shape (`{type:'function', function:{...}}`). */
export function standaloneToolsForModel(): Array<{
  type: 'function'
  function: { name: string; description: string; parameters: StandaloneObjectSchema }
}> {
  return STANDALONE_VOICE_TOOLS.filter((tool) => !tool.byRuleOnly).map((tool) => ({
    type: 'function' as const,
    function: { name: tool.name, description: tool.description, parameters: tool.inputSchema },
  }))
}

/**
 * The decision prompt, with the tool catalogue. It must not force a tool call:
 * many turns are questions or chat and are answered directly. When a tool is
 * required, the caller says so per request (`voice-standalone-intent.ts`).
 */
export const STANDALONE_SYSTEM_PROMPT = [
  "You are the voice assistant inside 20x, the user's task manager. You have live access to the user's tasks through the tools below.",
  'When the user asks about their tasks or work, call a tool. Never answer about tasks from memory and never say that you have no access.',
  'To change a task, first call find_similar_tasks to get its ID, then call update_task.',
  'Answer chat and general knowledge questions directly, in one or two short sentences, without a tool.',
  'Only call create_task or update_task when the user clearly asked to create or change a task.',
  'You cannot start or stop coding agents.',
].join(' ')

/**
 * The prompt for a spoken reply, which works best short and without the tool
 * catalogue. The last sentence is how the checkpoint is told to chat. Only text
 * is generated, and the worker speaks it in the chosen voice, but without that
 * sentence the model more often promises what it cannot do.
 * It has to know that the tools exist all the same: without that it told users
 * that it had no access to their tasks, and repeated it on every later turn.
 */
export const STANDALONE_SPEAK_PROMPT = [
  'You are the friendly voice assistant in the 20x task manager app.',
  "You are connected to the user's 20x tasks: you can list, find, open, create and update them, and message the agent of a task, when asked.",
  'You can also chat and answer general questions from your own knowledge.',
  'When the conversation contains task data from a tool, answer from that data only and never read out task IDs.',
  'Never make up tasks, and never say that you created, changed or opened a task or sent a message.',
  'Keep every reply short: one or two spoken sentences.',
  'Respond with interleaved text and audio.',
].join(' ')

/** The answer to "what can you do". Fixed, so that it is always true. */
export const STANDALONE_CAPABILITIES =
  'I can list, find, open, create and update your 20x tasks, message the agent on a task, and answer general questions. For anything else I can ask Mastermind.'

// ── Spoken results ──────────────────────────────────────────

/** Spoken replies stay short. */
export const STANDALONE_SPOKEN_MAX_CHARS = 320

export function clampSpoken(text: string, max = STANDALONE_SPOKEN_MAX_CHARS): string {
  const clean = text
    .replace(/<[^>]+>/g, ' ')
    // List markers read badly aloud: "A - B - C" becomes "A, B, C".
    .replace(/(^|\s)[-•]\s+/g, (_m, lead: string) => (lead ? ', ' : ''))
    .replace(/:\s*,\s*/g, ': ')
    .replace(/[`*#]+/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  if (clean.length <= max) return clean
  const cut = clean.slice(0, max)
  const lastStop = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('! '), cut.lastIndexOf('? '))
  return lastStop > max * 0.5 ? cut.slice(0, lastStop + 1) : `${cut.slice(0, cut.lastIndexOf(' ') > 0 ? cut.lastIndexOf(' ') : max).trim()}…`
}

function readResultJson(result: ToolCallResult): unknown {
  const text = result.content.find((item) => item.type === 'text')
  if (!text || text.type !== 'text') return null
  try {
    return JSON.parse(text.text)
  } catch {
    return text.text
  }
}

const STATUS_SPOKEN: Record<string, string> = { agent_working: 'in progress', triaging: 'being triaged', model_error: 'stopped by an error' }
const humanStatus = (status: unknown): string =>
  STATUS_SPOKEN[String(status)] ?? String(status ?? 'unknown').replace(/_/g, ' ')

/** Real titles can be a paragraph. This much is enough to recognise one by ear. */
const SPOKEN_TITLE_MAX = 60
export function spokenTitle(title: unknown): string {
  const text = String(title ?? '').trim()
  if (text.length <= SPOKEN_TITLE_MAX) return quote(text)
  return quote(`${text.slice(0, SPOKEN_TITLE_MAX).replace(/\s+\S*$/, '')}…`)
}

/** What matters most is said first. Reversed, so that the rest comes last. */
const SPOKEN_ORDER = ['not_started', 'ready_for_review', 'agent_working']

/** The totals that `list_tasks` returns in summary mode. */
interface TaskSummary {
  total: number
  by_status: Record<string, number>
  tasks: Array<Record<string, unknown>>
}

function asSummary(data: unknown): TaskSummary | null {
  const record = data as Partial<TaskSummary> | null
  return record && typeof record === 'object' && typeof record.total === 'number' && Array.isArray(record.tasks)
    ? { total: record.total, by_status: record.by_status ?? {}, tasks: record.tasks }
    : null
}

/** The best matches with their status, so "is X done" is answered too. */
function speakFound(tasks: Array<Record<string, unknown>>): string {
  const state = (t: Record<string, unknown>): string =>
    `${spokenTitle(t.title)}${t.status ? ` is ${humanStatus(t.status)}` : ''}`
  const first = tasks[0]
  if (tasks.length === 1) {
    return clampSpoken(`${state(first)}${first.status && first.priority ? `, ${String(first.priority)} priority` : ''}.`)
  }
  return clampSpoken(`The closest match: ${state(first)}. ${tasks.length === 2 ? 'Also found' : 'Others'}: ${tasks.slice(1, 3).map(state).join(', and ')}.`)
}

/** "You have 701 open tasks: 15 in progress, …" or "You have 2 tasks ready for review: A and B." */
function speakList({ total, by_status: counts, tasks }: TaskSummary, args: Record<string, unknown>): string {
  // "The latest five" names five. Otherwise three are enough to hear.
  const limit = Number(args.limit ?? STANDALONE_LIST_DEFAULT_LIMIT)
  const named = limit <= 5 ? limit : 3
  const priority = args.priority ? `${String(args.priority)}${args.priority === 'critical' ? '' : ' priority'} ` : ''
  const noun = (n: number): string => (n === 1 ? 'task' : 'tasks')
  const ending = (n: number, list: Array<Record<string, unknown>>): string =>
    n > named ? `. The newest ${named === 1 ? 'is' : 'are'} ${titlesOf(list, named)}.` : `: ${titlesOf(list, named)}.`

  if (args.status) {
    const status = humanStatus(args.status)
    if (args.status === 'completed') {
      return clampSpoken(total ? `You have ${total} completed ${priority}${noun(total)}${ending(total, tasks)}` : `You have no completed ${priority}tasks.`)
    }
    if (!total) return `You have no ${priority}tasks ${status}.`
    return clampSpoken(`You have ${total} ${priority}${noun(total)} ${status}${ending(total, tasks)}`)
  }
  const done = counts.completed ?? 0
  const open = total - done
  if (!open) return done ? `You have no open ${priority}tasks. ${done} completed.` : `You have no ${priority}tasks.`
  const parts = Object.entries(counts)
    .filter(([status, n]) => status !== 'completed' && n > 0)
    .sort(([x], [y]) => SPOKEN_ORDER.indexOf(y) - SPOKEN_ORDER.indexOf(x))
    .map(([status, n]) => `${n} ${humanStatus(status)}`)
  const split = open > named && parts.length > 1 ? `: ${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}` : ''
  return clampSpoken(`You have ${open} open ${priority}${noun(open)}${split}${ending(open, tasks.filter((t) => t.status !== 'completed'))}`)
}

function titlesOf(tasks: Array<Record<string, unknown>>, max = 3): string {
  const names = tasks.slice(0, max).map((t) => spokenTitle(t.title))
  if (names.length <= 1) return names.join('')
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`
}

/**
 * A short, grounded sentence about one tool result. Built from the MCP result
 * itself, never from the model, so it is what is spoken whenever the model
 * cannot be trusted to summarise.
 */
export function formatToolResultForSpeech(
  name: string,
  args: Record<string, unknown>,
  result: ToolCallResult
): string {
  const data = readResultJson(result)
  if (result.isError) {
    const message =
      data && typeof data === 'object' && typeof (data as Record<string, unknown>).error === 'string'
        ? String((data as Record<string, unknown>).error)
        : 'the tool reported an error'
    return clampSpoken(`That did not work: ${message}.`)
  }

  switch (name) {
    case 'list_tasks':
    case 'find_similar_tasks': {
      const summary = name === 'list_tasks' ? asSummary(data) : null
      if (summary) return speakList(summary, args)
      const list = Array.isArray(data)
        ? data
        : data && typeof data === 'object' && Array.isArray((data as Record<string, unknown>).tasks)
          ? ((data as Record<string, unknown>).tasks as unknown[])
          : []
      const tasks = list.filter((t): t is Record<string, unknown> => !!t && typeof t === 'object')
      const qualifier = args.status ? ` ${humanStatus(args.status)}` : ''
      if (tasks.length === 0) {
        return name === 'find_similar_tasks' ? 'No matching tasks were found.' : `There are no${qualifier} tasks.`
      }
      if (name === 'find_similar_tasks') return speakFound(tasks)
      const noun = tasks.length === 1 ? 'task' : 'tasks'
      const lead = `There ${tasks.length === 1 ? 'is' : 'are'} ${tasks.length}${qualifier} ${noun}`
      return clampSpoken(`${lead}: ${titlesOf(tasks)}${tasks.length > 3 ? ', and more' : ''}.`)
    }
    case 'get_task': {
      const task = data && typeof data === 'object' ? (data as Record<string, unknown>) : null
      if (!task?.title) return 'That task was not found.'
      return clampSpoken(
        `${spokenTitle(task.title)} is ${humanStatus(task.status)}${task.priority ? `, ${String(task.priority)} priority` : ''}.`
      )
    }
    case 'create_task': {
      const record = data && typeof data === 'object' ? (data as Record<string, unknown>) : {}
      const task = (record.task && typeof record.task === 'object' ? record.task : record) as Record<string, unknown>
      return clampSpoken(`Created ${quote(task.title ?? args.title)}.`)
    }
    case 'update_task': {
      const task = data && typeof data === 'object' ? (data as Record<string, unknown>) : {}
      const title = task.title ?? args.task_id
      const status = args.status ? ` It is now ${humanStatus(args.status)}.` : ''
      return clampSpoken(`Updated ${quote(title)}.${status}`)
    }
    case 'open_task':
      return clampSpoken(`Opened ${spokenTitle((data as Record<string, unknown> | null)?.task_title ?? args.task_id)}.`)
    case 'send_message':
      return 'Sent.'
    default:
      return 'Done.'
  }
}

/** The tasks in a compact result: what the model may refer to by ID. */
export function tasksInModelView(view: string): Array<{ id: string; title: string; status?: string; priority?: string }> {
  let data: unknown
  try {
    data = JSON.parse(view)
  } catch {
    return []
  }
  const record = data as Record<string, unknown> | null
  const list = Array.isArray(data) ? data : Array.isArray(record?.tasks) ? record.tasks : [record]
  return list
    .filter((t): t is Record<string, unknown> => !!t && typeof t === 'object' && typeof (t as Record<string, unknown>).id === 'string')
    .map((t) => ({
      id: String(t.id),
      title: String(t.title ?? ''),
      ...(typeof t.status === 'string' ? { status: t.status } : {}),
      ...(typeof t.priority === 'string' ? { priority: t.priority } : {}),
    }))
}

/** Compact text the model sees as the tool response on the next step. */
export function compactToolResultForModel(name: string, result: ToolCallResult): string {
  const data = readResultJson(result)
  if (result.isError) return JSON.stringify({ error: (data as Record<string, unknown> | null)?.error ?? 'error' })
  const pick = (t: Record<string, unknown>): Record<string, unknown> => ({
    id: t.id,
    title: t.title,
    status: t.status,
    priority: t.priority,
  })
  const summary = name === 'list_tasks' ? asSummary(data) : null
  if (summary) {
    return JSON.stringify({
      total: summary.total,
      by_status: summary.by_status,
      tasks: summary.tasks.slice(0, STANDALONE_LIST_DEFAULT_LIMIT).map(pick),
    })
  }
  if (Array.isArray(data)) {
    return JSON.stringify(
      data.slice(0, STANDALONE_LIST_MAX_LIMIT).filter((t) => t && typeof t === 'object').map((t) => pick(t as Record<string, unknown>))
    )
  }
  if (data && typeof data === 'object') {
    const record = data as Record<string, unknown>
    if (record.task && typeof record.task === 'object') return JSON.stringify(pick(record.task as Record<string, unknown>))
    // What was opened, changed or created: "it" in the next request.
    if (name === 'open_task') return JSON.stringify({ id: record.task_id, title: record.task_title })
    if (name === 'update_task' && typeof record.id === 'string') return JSON.stringify(pick(record))
    if (name === 'get_task') return JSON.stringify({ ...pick(record), description: String(record.description ?? '').slice(0, 400) })
    return JSON.stringify(record).slice(0, 2000)
  }
  return String(data ?? '').slice(0, 2000)
}
