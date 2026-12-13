import { describe, it, expect } from 'vitest'
import {
  STANDALONE_BLOCKED_AGENT_TOOLS,
  STANDALONE_HANDOFF_TOOL,
  STANDALONE_VOICE_TOOLS,
  checkStandaloneToolCall,
  clampSpoken,
  dropUnaskedDetails,
  alignFilters,
  compactToolResultForModel,
  findStandaloneTool,
  indexCatalogue,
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
    for (const tool of STANDALONE_VOICE_TOOLS) expect(mcpNames.has(tool.name)).toBe(tool.name !== STANDALONE_HANDOFF_TOOL)
  })

  it('takes only a text for Mastermind, always asks first, and blocks every other way to it', () => {
    const tool = findStandaloneTool(STANDALONE_HANDOFF_TOOL)!
    expect(tool).toMatchObject({ mutating: true, byRuleOnly: true })
    expect(Object.keys(tool.inputSchema.properties)).toEqual(['text'])
    expect(checkStandaloneToolCall(STANDALONE_HANDOFF_TOOL, { text: 'plan my week' })).toMatchObject({ ok: true })
    for (const args of [{}, { text: '' }, { text: 'x'.repeat(4001) }, { text: 'x', agent_id: 'a' }, { text: 1 }, { text: null }]) {
      expect(checkStandaloneToolCall(STANDALONE_HANDOFF_TOOL, args).ok).toBe(false)
    }
    for (const name of ['Ask_Mastermind', ' ask_mastermind', 'start_mastermind', 'mastermind', 'ask_mastermind_now', 'start_task', 'stop_task', 'start_session']) {
      expect(isAgentControlTool(name)).toBe(true)
      expect(checkStandaloneToolCall(name, { text: 'x' })).toMatchObject({ ok: false, reason: 'blocked_agent_tool' })
    }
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

  it('reaches exactly seven MCP tools, and no other', () => {
    const reachable = listToolsForScope(FULL_ACCESS_SCOPE).map((t) => t.name).filter((name) => findStandaloneTool(name))
    expect(reachable.sort()).toEqual(
      ['create_task', 'find_similar_tasks', 'get_task', 'list_tasks', 'open_task', 'send_message', 'update_task']
    )
  })

  it('lets only the exact message tool past the agent block', () => {
    expect(isAgentControlTool('send_message')).toBe(false)
    for (const name of ['Send_Message', ' send_message', 'send_messages', 'send_message_to_agent', 'get_messages', 'message_agent', 'send_approval', 'respond_to_checkpoint', 'resume_session']) {
      expect(isAgentControlTool(name)).toBe(true)
      expect(findStandaloneTool(name)).toBeUndefined()
      expect(checkStandaloneToolCall(name, { task_id: 't1', text: 'hi' })).toMatchObject({ ok: false, reason: 'blocked_agent_tool' })
    }
  })

  it('fails at load when the catalogue has another agent tool or a wider message tool', () => {
    const message = STANDALONE_VOICE_TOOLS.find((t) => t.name === 'send_message')!
    for (const name of STANDALONE_BLOCKED_AGENT_TOOLS) {
      expect(() => indexCatalogue([...STANDALONE_VOICE_TOOLS, { ...message, name }])).toThrow(name)
    }
    expect(() => indexCatalogue([{ ...message, name: 'nudge_agent' }])).toThrow('nudge_agent')
    expect(() => indexCatalogue([{ ...message, mutating: false }])).toThrow('confirmed')
    const wider = { ...message.inputSchema, properties: { ...message.inputSchema.properties, approved: { type: 'boolean' as const } } }
    expect(() => indexCatalogue([{ ...message, inputSchema: wider }])).toThrow('only task_id and text')
    const handoff = findStandaloneTool(STANDALONE_HANDOFF_TOOL)!
    expect(() => indexCatalogue([{ ...handoff, mutating: false }])).toThrow('confirmed')
    expect(() => indexCatalogue([{ ...handoff, byRuleOnly: false }])).toThrow()
    expect(() => indexCatalogue([{ ...handoff, inputSchema: { ...handoff.inputSchema, properties: { ...handoff.inputSchema.properties, agent_id: { type: 'string' as const } } } }])).toThrow('only text')
  })

  it('every MCP tool that starts, stops or answers an agent is blocked', () => {
    for (const name of ['start_task', 'respond_to_checkpoint', 'stop_task', 'create_subtask', 'start_sibling_subtask']) {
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
    // Opening and messaging are up to the rules, not the model.
    expect(tools.map((t) => t.function.name)).toEqual(['list_tasks', 'get_task', 'find_similar_tasks', 'create_task', 'update_task'])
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
    expect(checkStandaloneToolCall('respond_to_checkpoint', { task_id: 't1', approved: true })).toMatchObject({
      ok: false,
      reason: 'blocked_agent_tool',
    })
    // A tool that exists in MCP but is not allow-listed is still refused.
    expect(checkStandaloneToolCall('html_render', {})).toMatchObject({ ok: false, reason: 'unknown_tool' })
  })

  it('checks open_task and send_message strictly', () => {
    expect(checkStandaloneToolCall('open_task', { task_id: 't1' }).ok).toBe(true)
    expect(checkStandaloneToolCall('send_message', { task_id: 't1', text: 'hi' })).toMatchObject({ ok: true, arguments: { task_id: 't1', text: 'hi' } })
    for (const [name, args] of [
      ['open_task', {}],
      ['open_task', { task_id: 't1', where: 'canvas' }],
      ['send_message', { task_id: 't1' }],
      ['send_message', { task_id: 't1', text: '  ' }],
      ['send_message', { task_id: 't1', text: 'x'.repeat(2001) }],
      ['send_message', { task_id: 't1', text: ['hi'] }],
      ['send_message', { task_id: 't1', text: 'hi', approved: true }],
    ] as const) {
      expect(checkStandaloneToolCall(name, args)).toMatchObject({ ok: false, reason: 'invalid_arguments' })
    }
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
      '“Docs” is in progress, low priority.'
    )
    expect(formatToolResultForSpeech('create_task', { title: 'X' }, text({ success: true, task: { id: 't', title: 'X' } }))).toBe(
      'Created “X”.'
    )
    expect(formatToolResultForSpeech('update_task', { task_id: 't', status: 'completed' }, text({ title: 'Docs' }))).toBe(
      'Updated “Docs”. It is now completed.'
    )
    expect(formatToolResultForSpeech('find_similar_tasks', { title_keywords: 'z' }, text([]))).toBe('No matching tasks were found.')
  })

  it('counts from the totals, not from the tasks that were returned', () => {
    const tasks = ['A', 'B', 'C', 'D'].map((title, i) => ({ id: String(i), title, status: 'not_started' }))
    const all = text({ total: 712, by_status: { completed: 700, not_started: 10, agent_working: 2 }, tasks })
    expect(formatToolResultForSpeech('list_tasks', { limit: 10 }, all)).toBe(
      'You have 12 open tasks: 2 in progress and 10 not started. The newest are “A”, “B” and “C”.'
    )
    expect(formatToolResultForSpeech('list_tasks', { limit: 1 }, all)).toContain('The newest is “A”.')
    const one = text({ total: 1, by_status: { agent_working: 1 }, tasks: [tasks[0]] })
    expect(formatToolResultForSpeech('list_tasks', { status: 'agent_working', limit: 10 }, one)).toBe('You have 1 task in progress: “A”.')
    const none = text({ total: 0, by_status: {}, tasks: [] })
    expect(formatToolResultForSpeech('list_tasks', { status: 'completed', limit: 10 }, none)).toBe('You have no completed tasks.')
    expect(formatToolResultForSpeech('list_tasks', { priority: 'high', limit: 10 }, none)).toBe('You have no high priority tasks.')
    expect(JSON.parse(compactToolResultForModel('list_tasks', all))).toMatchObject({ total: 712, tasks: [{ id: '0' }, {}, {}, {}] })
  })

  it('says the status of what it found, and shortens long titles', () => {
    const found = [{ id: '1', title: 'Dark mode', status: 'completed', priority: 'low' }]
    expect(formatToolResultForSpeech('find_similar_tasks', {}, text(found))).toBe('“Dark mode” is completed, low priority.')
    expect(formatToolResultForSpeech('find_similar_tasks', {}, text([...found, { id: '2', title: 'Modes', status: 'agent_working' }]))).toBe(
      'The closest match: “Dark mode” is completed. Also found: “Modes” is in progress.'
    )
    const long = formatToolResultForSpeech('get_task', {}, text({ title: 'very long title '.repeat(20), status: 'completed' }))
    expect(long.length).toBeLessThan(120)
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

describe('repairs before validation', () => {
  const args = (name: string, value: unknown) => {
    const check = checkStandaloneToolCall(name, value)
    return check.ok ? check.arguments : check.reason
  }

  it('fixes near misses of the fixed values', () => {
    expect(args('list_tasks', { status: 'In progress' })).toEqual({ status: 'agent_working' })
    expect(args('list_tasks', { status: 'critical' })).toEqual({ priority: 'critical' })
    expect(args('list_tasks', { status: '', priority: 'High priority' })).toEqual({ priority: 'high' })
    expect(args('list_tasks', { status: 'null' })).toEqual({})
    expect(args('update_task', { task_id: 'x', status: 'done' })).toEqual({ task_id: 'x', status: 'completed' })
  })

  it('still refuses everything else', () => {
    expect(args('list_tasks', { status: 'bananas' })).toBe('invalid_arguments')
    // "In progress" is how an agent run is driven; voice cannot set it.
    expect(args('update_task', { task_id: 'x', status: 'in progress' })).toBe('invalid_arguments')
    expect(args('list_tasks', { agent_id: 'a' })).toBe('invalid_arguments')
    // The code asks for totals; the model cannot.
    expect(args('list_tasks', { summary: true })).toBe('invalid_arguments')
    expect(args('start_task', { task_id: 'x' })).toBe('blocked_agent_tool')
  })

  it('makes list filters match the words', () => {
    const made = { status: 'agent_working', priority: 'critical' }
    expect(alignFilters(made, 'Any critical tasks right now?')).toEqual({ priority: 'critical' })
    expect(alignFilters(made, 'What is in progress?')).toEqual({ status: 'agent_working' })
    expect(alignFilters(made, 'And which ones are critical?', { status: 'ready_for_review' })).toEqual({
      status: 'ready_for_review',
      priority: 'critical',
    })
    expect(alignFilters({}, 'List the urgent tasks')).toEqual({ priority: 'critical' })
  })

  it('drops details nobody asked for', () => {
    const made = { title: 'Fix search', description: 'Ensure compliance.', priority: 'high', labels: ['x'] }
    expect(dropUnaskedDetails(made, 'Create a task to fix search')).toEqual({ title: 'Fix search' })
    expect(dropUnaskedDetails(made, 'Create a high priority task to fix search')).toEqual({ title: 'Fix search', priority: 'high' })
    expect(dropUnaskedDetails({ task_id: 'x', title: 'Docs', status: 'completed' }, 'Mark docs as done')).toEqual({ task_id: 'x', status: 'completed' })
    expect(dropUnaskedDetails({ task_id: 'x', title: 'Docs' }, 'Rename it to docs')).toEqual({ task_id: 'x', title: 'Docs' })
  })
})
