import { describe, it, expect } from 'vitest'
import {
  STANDALONE_BLOCKED_AGENT_TOOLS,
  STANDALONE_VOICE_TOOLS,
  checkStandaloneToolCall,
  clampSpoken,
  compactToolResultForModel,
  findStandaloneTool,
  formatToolResultForSpeech,
  isAgentControlTool,
  parseModelOutput,
  standaloneToolsForModel,
} from './voice-standalone-tools'
import { listToolsForScope, FULL_ACCESS_SCOPE } from '../mcp-servers/task-management-core'

const text = (value: unknown, isError = false) => ({
  content: [{ type: 'text' as const, text: JSON.stringify(value) }],
  ...(isError ? { isError: true } : {}),
})

describe('standalone tool catalogue', () => {
  it('only lists tools that exist in the task-management MCP server', () => {
    const mcpNames = new Set(listToolsForScope(FULL_ACCESS_SCOPE).map((t) => t.name))
    for (const tool of STANDALONE_VOICE_TOOLS) expect(mcpNames.has(tool.name)).toBe(true)
  })

  it('contains no agent-control tool and no agent-assignment field', () => {
    for (const tool of STANDALONE_VOICE_TOOLS) {
      expect(isAgentControlTool(tool.name)).toBe(false)
      const keys = Object.keys(tool.inputSchema.properties)
      for (const forbidden of ['agent_id', 'auto_start_agent', 'skill_ids', 'auto_complete_without_review', 'repos']) {
        expect(keys).not.toContain(forbidden)
      }
      expect(tool.inputSchema.additionalProperties).toBe(false)
    }
  })

  it('every MCP tool that starts or messages an agent is blocked', () => {
    for (const name of ['start_task', 'send_message', 'respond_to_checkpoint', 'stop_task', 'create_subtask', 'start_sibling_subtask']) {
      expect(STANDALONE_BLOCKED_AGENT_TOOLS.has(name)).toBe(true)
      expect(isAgentControlTool(name)).toBe(true)
      expect(findStandaloneTool(name)).toBeUndefined()
    }
    // Unlisted names that address agents are blocked by pattern too.
    expect(isAgentControlTool('start_agent')).toBe(true)
    expect(isAgentControlTool('message_agent_session')).toBe(true)
  })

  it('renders the catalogue in the chat-template tool shape', () => {
    const tools = standaloneToolsForModel()
    expect(tools.map((t) => t.function.name)).toEqual(STANDALONE_VOICE_TOOLS.map((t) => t.name))
    expect(tools[0].type).toBe('function')
  })
})

describe('parseModelOutput', () => {
  it('reads a native LFM3 tool call and coerces values to the schema', () => {
    const parsed = parseModelOutput(
      '<tool_call>\n<function=list_tasks>\n<parameter=status>\nready_for_review\n</parameter>\n<parameter=limit>\n5\n</parameter>\n</function>\n</tool_call>'
    )
    expect(parsed).toEqual({
      kind: 'tool_call',
      name: 'list_tasks',
      arguments: { status: 'ready_for_review', limit: 5 },
      format: 'native',
    })
  })

  it('reads a JSON tool call', () => {
    expect(parseModelOutput('{"type":"tool_call","tool":"get_task","arguments":{"task_id":"t1"}}')).toEqual({
      kind: 'tool_call',
      name: 'get_task',
      arguments: { task_id: 't1' },
      format: 'json',
    })
    expect(parseModelOutput('```json\n{"name":"get_task","arguments":{"task_id":"t1"}}\n```')).toMatchObject({
      kind: 'tool_call',
      name: 'get_task',
    })
  })

  it('reads a JSON answer and a plain-text answer', () => {
    expect(parseModelOutput('{"type":"answer","text":"Hello."}')).toEqual({ kind: 'answer', text: 'Hello.' })
    expect(parseModelOutput('I can list and create tasks.')).toEqual({ kind: 'answer', text: 'I can list and create tasks.' })
  })

  it('rejects malformed JSON instead of reading it as an answer', () => {
    expect(parseModelOutput('{"tool": "list_tasks", "arguments": {')).toEqual({
      kind: 'invalid',
      error: 'The model returned malformed JSON.',
    })
    expect(parseModelOutput('{"tool": 5}').kind).toBe('invalid')
    expect(parseModelOutput('{"tool":"list_tasks","arguments":[1]}').kind).toBe('invalid')
    expect(parseModelOutput('[1,2]').kind).toBe('invalid')
  })

  it('rejects malformed native tool calls', () => {
    expect(parseModelOutput('<tool_call><function=list_tasks>').kind).toBe('invalid')
    expect(parseModelOutput('<tool_call>\nhello\n</tool_call>').kind).toBe('invalid')
    expect(
      parseModelOutput(
        '<tool_call>\n<function=get_task>\n<parameter=task_id>\na\n</parameter>\n<parameter=task_id>\nb\n</parameter>\n</function>\n</tool_call>'
      ).kind
    ).toBe('invalid')
    expect(parseModelOutput('   ').kind).toBe('invalid')
    expect(parseModelOutput('x'.repeat(20_000)).kind).toBe('invalid')
  })

  it('strips hidden reasoning', () => {
    expect(parseModelOutput('<think>plan</think>Sure.')).toEqual({ kind: 'answer', text: 'Sure.' })
  })
})

describe('checkStandaloneToolCall', () => {
  it('accepts a valid call', () => {
    const check = checkStandaloneToolCall('create_task', { title: 'Fix login', priority: 'high' })
    expect(check.ok).toBe(true)
  })

  it('rejects unknown tools and agent tools', () => {
    expect(checkStandaloneToolCall('delete_everything', {})).toMatchObject({ ok: false, reason: 'unknown_tool' })
    expect(checkStandaloneToolCall('', {})).toMatchObject({ ok: false, reason: 'unknown_tool' })
    expect(checkStandaloneToolCall(42, {})).toMatchObject({ ok: false, reason: 'unknown_tool' })
    expect(checkStandaloneToolCall('start_task', { task_id: 't1' })).toMatchObject({ ok: false, reason: 'blocked_agent_tool' })
    expect(checkStandaloneToolCall('send_message', { task_id: 't1', text: 'hi' })).toMatchObject({
      ok: false,
      reason: 'blocked_agent_tool',
    })
    // A tool that exists in MCP but is not allow-listed is still refused.
    expect(checkStandaloneToolCall('html_render', {})).toMatchObject({ ok: false, reason: 'unknown_tool' })
  })

  it('rejects unknown keys, including agent-assignment fields', () => {
    expect(checkStandaloneToolCall('create_task', { title: 'x', agent_id: 'a1' })).toMatchObject({
      ok: false,
      reason: 'invalid_arguments',
    })
    expect(checkStandaloneToolCall('update_task', { task_id: 't', auto_start_agent: true })).toMatchObject({
      ok: false,
      reason: 'invalid_arguments',
    })
  })

  it('rejects wrong types, bad enums and missing required arguments', () => {
    expect(checkStandaloneToolCall('get_task', {})).toMatchObject({ ok: false, reason: 'invalid_arguments' })
    expect(checkStandaloneToolCall('get_task', { task_id: 7 })).toMatchObject({ ok: false, reason: 'invalid_arguments' })
    expect(checkStandaloneToolCall('list_tasks', { limit: '5' })).toMatchObject({ ok: false, reason: 'invalid_arguments' })
    expect(checkStandaloneToolCall('list_tasks', { limit: 2.5 })).toMatchObject({ ok: false, reason: 'invalid_arguments' })
    expect(checkStandaloneToolCall('list_tasks', { limit: 1000 })).toMatchObject({ ok: false, reason: 'invalid_arguments' })
    expect(checkStandaloneToolCall('list_tasks', { status: 'list' })).toMatchObject({ ok: false, reason: 'invalid_arguments' })
    expect(checkStandaloneToolCall('create_task', { title: '   ' })).toMatchObject({ ok: false, reason: 'invalid_arguments' })
    expect(checkStandaloneToolCall('create_task', { title: 'x', labels: 'bug' })).toMatchObject({
      ok: false,
      reason: 'invalid_arguments',
    })
    expect(checkStandaloneToolCall('create_task', { title: 'x', labels: [1] })).toMatchObject({
      ok: false,
      reason: 'invalid_arguments',
    })
    expect(checkStandaloneToolCall('create_task', null)).toMatchObject({ ok: false })
    expect(checkStandaloneToolCall('create_task', ['x'])).toMatchObject({ ok: false })
  })

  it('does not let a voice command move a task into an agent-driving status', () => {
    expect(checkStandaloneToolCall('update_task', { task_id: 't', status: 'agent_working' })).toMatchObject({ ok: false })
    expect(checkStandaloneToolCall('update_task', { task_id: 't', status: 'triaging' })).toMatchObject({ ok: false })
    expect(checkStandaloneToolCall('update_task', { task_id: 't', status: 'completed' }).ok).toBe(true)
  })
})

describe('spoken result formatting', () => {
  it('summarises a task list with a count and the first titles', () => {
    const spoken = formatToolResultForSpeech(
      'list_tasks',
      { status: 'ready_for_review' },
      text([{ title: 'A' }, { title: 'B' }, { title: 'C' }, { title: 'D' }])
    )
    expect(spoken).toBe('There are 4 ready for review tasks: “A”, “B” and “C”, and more.')
    expect(formatToolResultForSpeech('list_tasks', {}, text([]))).toBe('There are no tasks.')
    expect(formatToolResultForSpeech('list_tasks', {}, text([{ title: 'Only' }]))).toBe('There is 1 task: “Only”.')
  })

  it('summarises get, create, update and search', () => {
    expect(formatToolResultForSpeech('get_task', { task_id: 't' }, text({ title: 'Docs', status: 'agent_working', priority: 'low' }))).toBe(
      '“Docs” is agent working, low priority.'
    )
    expect(formatToolResultForSpeech('create_task', { title: 'X' }, text({ success: true, task: { id: 't', title: 'X' } }))).toBe(
      'Created “X”.'
    )
    expect(formatToolResultForSpeech('update_task', { task_id: 't', status: 'completed' }, text({ title: 'Docs' }))).toBe(
      'Updated “Docs”. It is now completed.'
    )
    expect(formatToolResultForSpeech('find_similar_tasks', { title_keywords: 'z' }, text([]))).toBe('No matching tasks were found.')
  })

  it('speaks errors from the MCP result', () => {
    expect(formatToolResultForSpeech('get_task', { task_id: 'x' }, text({ error: 'Task not found' }, true))).toBe(
      'That did not work: Task not found.'
    )
  })

  it('keeps spoken replies short and free of markup', () => {
    const long = 'word '.repeat(200)
    expect(clampSpoken(long).length).toBeLessThanOrEqual(321)
    expect(clampSpoken('**Bold** <b>tag</b>')).toBe('Bold tag')
    expect(clampSpoken('Ready: - A (high) - B (low)')).toBe('Ready: A (high) , B (low)'.replace(' ,', ','))
  })

  it('gives the model a compact view of the result', () => {
    const view = compactToolResultForModel('list_tasks', text([{ id: '1', title: 'A', status: 's', priority: 'p', description: 'long' }]))
    expect(JSON.parse(view)).toEqual([{ id: '1', title: 'A', status: 's', priority: 'p' }])
  })
})
