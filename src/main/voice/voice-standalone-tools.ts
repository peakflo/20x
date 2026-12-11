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
 *  - Any tool that starts, stops or messages an agent session is refused by
 *    name, even if someone adds it to the catalogue by mistake.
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
  inputSchema: StandaloneObjectSchema
  /** One line for the confirmation card. */
  summarize: (args: Record<string, unknown>) => string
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

/** Spoken lists stay short. */
export const STANDALONE_LIST_DEFAULT_LIMIT = 10
export const STANDALONE_LIST_MAX_LIMIT = 25

const quote = (value: unknown): string => `“${String(value ?? '')}”`

/**
 * The allow-list. Every tool here exists in the task-management MCP server with
 * the same name; the schemas below are a strict subset of the MCP schemas.
 */
export const STANDALONE_VOICE_TOOLS: readonly StandaloneToolSpec[] = [
  {
    name: 'list_tasks',
    description: 'List tasks, newest first, optionally filtered by status or priority.',
    mutating: false,
    inputSchema: {
      type: 'object',
      properties: {
        status: { type: 'string', enum: LIST_STATUSES, description: 'Only tasks with this status' },
        priority: { type: 'string', enum: PRIORITIES, description: 'Only tasks with this priority' },
        limit: { type: 'integer', minimum: 1, maximum: STANDALONE_LIST_MAX_LIMIT, description: 'How many tasks' },
      },
      additionalProperties: false,
    },
    summarize: (args) => `List tasks${args.status ? ` with status ${String(args.status)}` : ''}`,
    prepare: (args) => ({
      ...args,
      limit: Math.min(Number(args.limit ?? STANDALONE_LIST_DEFAULT_LIMIT), STANDALONE_LIST_MAX_LIMIT),
    }),
  },
  {
    name: 'get_task',
    description: 'Get one task by its ID.',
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
    description: 'Search tasks by title keywords.',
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
    description: 'Create a new task. It is not assigned to an agent and nothing starts.',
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
    description: 'Change the title, description, priority, labels or status of one task.',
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
    summarize: (args) => {
      const changes = Object.keys(args).filter((key) => key !== 'task_id')
      return `Update task ${String(args.task_id)}${changes.length ? `: ${changes.join(', ')}` : ''}`
    },
  },
]

// ── Agent tools are never reachable ─────────────────────────

/**
 * Task-management MCP tools that start, stop, steer or message a coding-agent
 * session. Standalone mode must never run these, whatever the model says.
 */
export const STANDALONE_BLOCKED_AGENT_TOOLS: ReadonlySet<string> = new Set([
  'start_task',
  'stop_task',
  'send_message',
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

/** True for any name that addresses an agent session, listed or not. */
export function isAgentControlTool(name: string): boolean {
  const n = name.trim().toLowerCase()
  if (STANDALONE_BLOCKED_AGENT_TOOLS.has(n)) return true
  return /(^|_)(start|stop|send|respond|checkpoint|message|messages|subtask|subtasks|session|agent|agents|approval|approvals)(_|$)/.test(n)
}

const TOOL_BY_NAME = new Map<string, StandaloneToolSpec>()
for (const tool of STANDALONE_VOICE_TOOLS) {
  // The catalogue itself is checked once at load, so a mistake fails loudly.
  if (isAgentControlTool(tool.name)) {
    throw new Error(`Standalone voice catalogue must not contain agent tool ${tool.name}`)
  }
  TOOL_BY_NAME.set(tool.name, tool)
}

export function findStandaloneTool(name: string): StandaloneToolSpec | undefined {
  if (isAgentControlTool(name)) return undefined
  return TOOL_BY_NAME.get(name)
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

export type ToolCallCheck =
  | { ok: true; tool: StandaloneToolSpec; arguments: Record<string, unknown> }
  | { ok: false; reason: 'blocked_agent_tool' | 'unknown_tool' | 'invalid_arguments'; message: string; errors?: string[] }

/** The one gate every model-produced call passes before it can run. */
export function checkStandaloneToolCall(name: unknown, args: unknown): ToolCallCheck {
  if (typeof name !== 'string' || !name.trim()) {
    return { ok: false, reason: 'unknown_tool', message: 'The model did not name a tool.' }
  }
  if (isAgentControlTool(name)) {
    return {
      ok: false,
      reason: 'blocked_agent_tool',
      message: 'Standalone voice mode cannot start or message a coding agent.',
    }
  }
  const tool = TOOL_BY_NAME.get(name)
  if (!tool) {
    return { ok: false, reason: 'unknown_tool', message: `The tool ${name} is not available to voice commands.` }
  }
  const checked = validateArguments(tool.inputSchema, args ?? {})
  if (!checked.ok) {
    return {
      ok: false,
      reason: 'invalid_arguments',
      message: `The request for ${name} was not valid: ${checked.errors[0]}.`,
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

/** Tools in the chat-template shape (`{type:'function', function:{...}}`). */
export function standaloneToolsForModel(): Array<{
  type: 'function'
  function: { name: string; description: string; parameters: StandaloneObjectSchema }
}> {
  return STANDALONE_VOICE_TOOLS.map((tool) => ({
    type: 'function' as const,
    function: { name: tool.name, description: tool.description, parameters: tool.inputSchema },
  }))
}

/**
 * The decision prompt, with the tool catalogue. It must not force a tool call:
 * most turns are questions or chat and are answered directly.
 */
export const STANDALONE_SYSTEM_PROMPT = [
  'You are the voice assistant inside 20x, a task manager. You talk with the user out loud.',
  'Answer general questions, chat and follow-ups directly and briefly, in one or two short sentences, without calling any tool.',
  'Only call a tool when the user asks about their 20x tasks or wants to create or change a task.',
  'Never call create_task or update_task unless the user clearly asked to create or change a task.',
  'Never invent task IDs; use list_tasks or find_similar_tasks to find them.',
  'You cannot start, stop or message coding agents.',
].join(' ')

/**
 * The prompt for a spoken reply. LFM3 answers in its interleaved text+audio
 * voice-chat mode, which works best with a short prompt and no tool catalogue.
 * Tool results already in the conversation are still visible to it.
 */
export const STANDALONE_SPEAK_PROMPT = [
  'You are the friendly voice assistant in the 20x app.',
  'You can chat about anything and answer general questions from your own knowledge.',
  'When the conversation contains task data from a tool, answer from that data only and never read out task IDs.',
  'Keep every reply short: one or two spoken sentences.',
  'Respond with interleaved text and audio.',
].join(' ')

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

const humanStatus = (status: unknown): string => String(status ?? 'unknown').replace(/_/g, ' ')

function titlesOf(tasks: Array<Record<string, unknown>>, max = 3): string {
  const names = tasks.slice(0, max).map((t) => quote(t.title))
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
      const noun = tasks.length === 1 ? 'task' : 'tasks'
      const lead =
        name === 'find_similar_tasks'
          ? `Found ${tasks.length} matching ${noun}`
          : `There ${tasks.length === 1 ? 'is' : 'are'} ${tasks.length}${qualifier} ${noun}`
      return clampSpoken(`${lead}: ${titlesOf(tasks)}${tasks.length > 3 ? ', and more' : ''}.`)
    }
    case 'get_task': {
      const task = data && typeof data === 'object' ? (data as Record<string, unknown>) : null
      if (!task?.title) return 'That task was not found.'
      return clampSpoken(
        `${quote(task.title)} is ${humanStatus(task.status)}${task.priority ? `, ${String(task.priority)} priority` : ''}.`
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
    default:
      return 'Done.'
  }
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
  if (Array.isArray(data)) {
    return JSON.stringify(
      data.slice(0, STANDALONE_LIST_MAX_LIMIT).filter((t) => t && typeof t === 'object').map((t) => pick(t as Record<string, unknown>))
    )
  }
  if (data && typeof data === 'object') {
    const record = data as Record<string, unknown>
    if (record.task && typeof record.task === 'object') return JSON.stringify(pick(record.task as Record<string, unknown>))
    if (name === 'get_task') return JSON.stringify({ ...pick(record), description: String(record.description ?? '').slice(0, 400) })
    return JSON.stringify(record).slice(0, 2000)
  }
  return String(data ?? '').slice(0, 2000)
}
