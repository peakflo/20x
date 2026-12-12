import { describe, it, expect, vi } from 'vitest'
import {
  VoiceStandaloneToolLoop,
  type StandaloneChatMessage,
  type StandaloneGenerateRequest,
  type StandaloneSpokenReply,
} from './voice-standalone-loop'
import { STANDALONE_SYSTEM_PROMPT } from './voice-standalone-tools'
import type { ToolCallResult } from '../mcp-servers/task-management-core'

const ok = (value: unknown): ToolCallResult => ({ content: [{ type: 'text', text: JSON.stringify(value) }] })

function makeLoop(replies: Array<string | StandaloneSpokenReply>, options: { quickCreate?: boolean; results?: Record<string, ToolCallResult>; maxSteps?: number } = {}) {
  const requests: StandaloneGenerateRequest[] = []
  const generate = vi.fn(async (request: StandaloneGenerateRequest) => {
    // Copy: the loop keeps appending to the same message list.
    requests.push({ ...request, messages: [...request.messages] })
    const next = replies.shift()
    if (next === undefined) throw new Error('no more replies')
    return next
  })
  const callTool = vi.fn(async (name: string) => options.results?.[name] ?? ok([]))
  const loop = new VoiceStandaloneToolLoop({
    generate,
    callTool,
    quickCreate: () => options.quickCreate ?? false,
    ...(options.maxSteps ? { maxSteps: options.maxSteps } : {}),
  })
  return { loop, generate, callTool, requests }
}

const nativeCall = (name: string, args: Record<string, string> = {}) =>
  `<tool_call>\n<function=${name}>\n${Object.entries(args)
    .map(([k, v]) => `<parameter=${k}>\n${v}\n</parameter>\n`)
    .join('')}</function>\n</tool_call>`

describe('VoiceStandaloneToolLoop', () => {
  it('answers directly when the model calls no tool', async () => {
    const { loop, callTool } = makeLoop(['I can list, read, create and update tasks.'])
    const outcome = await loop.run('t1', 'what can you do')
    expect(outcome).toMatchObject({ status: 'executed', intent: 'lfm3_tool', message: 'I can list, read, create and update tasks.' })
    expect(callTool).not.toHaveBeenCalled()
  })

  it('runs a read tool, feeds the result back, and speaks the model answer', async () => {
    const { loop, callTool, requests } = makeLoop(
      [nativeCall('list_tasks', { status: 'ready_for_review' }), 'Two tasks are ready for review: A and B.'],
      { results: { list_tasks: ok([{ id: '1', title: 'A' }, { id: '2', title: 'B' }]) } }
    )
    const outcome = await loop.run('t1', 'what is ready for review')
    expect(callTool).toHaveBeenCalledWith('list_tasks', { status: 'ready_for_review', limit: 10 })
    expect(outcome).toMatchObject({ status: 'executed', message: 'Two tasks are ready for review: A and B.' })
    expect(outcome.steps).toHaveLength(1)
    // The second model turn saw the tool call and a compact tool response.
    const second = requests[1].messages
    expect(second[2]).toMatchObject({ role: 'assistant', tool_calls: [{ function: { name: 'list_tasks' } }] })
    expect(second[3].role).toBe('tool')
    expect(JSON.parse(second[3].content)).toEqual([
      { id: '1', title: 'A' },
      { id: '2', title: 'B' },
    ])
  })

  it('is bounded: stops after maxSteps and speaks the grounded summary', async () => {
    const { loop, generate, callTool } = makeLoop(
      [
        nativeCall('list_tasks'),
        nativeCall('find_similar_tasks', { title_keywords: 'a' }),
        nativeCall('get_task', { task_id: '1' }),
        nativeCall('list_tasks', { status: 'completed' }),
      ],
      { maxSteps: 3, results: { get_task: ok({ id: '1', title: 'A', status: 'completed' }) } }
    )
    const outcome = await loop.run('t1', 'loop forever')
    expect(generate).toHaveBeenCalledTimes(3)
    expect(callTool).toHaveBeenCalledTimes(3)
    expect(outcome).toMatchObject({ status: 'executed', message: '“A” is completed.' })
  })

  it('stops when the model repeats the same call', async () => {
    const { loop, callTool } = makeLoop([nativeCall('list_tasks'), nativeCall('list_tasks')], {
      results: { list_tasks: ok([{ title: 'A' }]) },
    })
    const outcome = await loop.run('t1', 'list')
    expect(callTool).toHaveBeenCalledTimes(1)
    expect(outcome).toMatchObject({ status: 'executed', message: 'There is 1 task: “A”.' })
  })

  it('asks for a confirmation before a mutating tool and runs nothing', async () => {
    const { loop, callTool } = makeLoop([nativeCall('update_task', { task_id: 'x', status: 'completed' })])
    const outcome = await loop.run('t1', 'mark x done')
    expect(callTool).not.toHaveBeenCalled()
    expect(outcome.status).toBe('needs_confirmation')
    if (outcome.status !== 'needs_confirmation') return
    expect(outcome.proposal.intent).toEqual({ type: 'lfm3_tool', tool: 'update_task', arguments: { task_id: 'x', status: 'completed' } })
    expect(outcome.proposal.summary).toBe('Update task x: status')
  })

  it('creates without a confirmation only when quick create is on, then stops', async () => {
    const { loop, callTool, generate } = makeLoop([nativeCall('create_task', { title: 'Fix login', priority: 'high' })], {
      quickCreate: true,
      results: { create_task: ok({ success: true, task: { id: 'n1', title: 'Fix login' } }) },
    })
    const outcome = await loop.run('t1', 'create fix login')
    expect(callTool).toHaveBeenCalledWith('create_task', { title: 'Fix login', priority: 'high' })
    expect(generate).toHaveBeenCalledTimes(1)
    expect(outcome).toMatchObject({ status: 'executed', message: 'Created “Fix login”.' })
  })

  it('runs a confirmed call after validating it again', async () => {
    const { loop, callTool } = makeLoop([], { results: { update_task: ok({ title: 'Docs' }) } })
    const outcome = await loop.runConfirmed('t1', {
      intent: { type: 'lfm3_tool', tool: 'update_task', arguments: { task_id: 'x', status: 'completed' } },
      confidence: 1,
      transcript: 'done',
      source: 'lfm3',
      summary: '',
    })
    expect(callTool).toHaveBeenCalledWith('update_task', { task_id: 'x', status: 'completed' })
    expect(outcome).toMatchObject({ status: 'executed', message: 'Updated “Docs”. It is now completed.', taskId: 'x' })
  })

  it('refuses a tampered confirmed call', async () => {
    const { loop, callTool } = makeLoop([])
    const outcome = await loop.runConfirmed('t1', {
      intent: { type: 'lfm3_tool', tool: 'start_task', arguments: { task_id: 'x' } },
      confidence: 1,
      transcript: '',
      source: 'lfm3',
      summary: '',
    })
    expect(callTool).not.toHaveBeenCalled()
    expect(outcome).toMatchObject({ status: 'rejected', reason: 'unrecognized' })
  })

  it.each([
    ['start_task', nativeCall('start_task', { task_id: 'x' })],
    ['send_message', '{"type":"tool_call","tool":"send_message","arguments":{"task_id":"x","text":"go"}}'],
    ['respond_to_checkpoint', '{"tool":"respond_to_checkpoint","arguments":{"task_id":"x","approved":true}}'],
  ])('never executes the agent tool %s', async (_name, reply) => {
    const { loop, callTool } = makeLoop([reply])
    const outcome = await loop.run('t1', 'start the agent')
    expect(callTool).not.toHaveBeenCalled()
    expect(outcome).toMatchObject({
      status: 'rejected',
      message: 'I cannot start or message a coding agent.',
    })
  })

  it('rejects malformed JSON with a message to speak', async () => {
    const { loop, callTool } = makeLoop(['{"tool": "list_tasks", "arguments": {'])
    const outcome = await loop.run('t1', 'list')
    expect(callTool).not.toHaveBeenCalled()
    expect(outcome).toMatchObject({ status: 'rejected', reason: 'unrecognized' })
    if (outcome.status === 'rejected') expect(outcome.message).toBe('I did not understand that. Nothing was changed.')
  })

  it('rejects bad arguments before execution', async () => {
    const { loop, callTool } = makeLoop([nativeCall('create_task', { title: 'x', agent_id: 'a1' })], { quickCreate: true })
    const outcome = await loop.run('t1', 'create x for agent')
    expect(callTool).not.toHaveBeenCalled()
    expect(outcome).toMatchObject({ status: 'rejected', reason: 'failed' })
    if (outcome.status === 'rejected') expect(outcome.message).toContain('unknown argument agent_id')
  })

  it('rejects an unknown tool name', async () => {
    const { loop, callTool } = makeLoop(['{"tool":"drop_database","arguments":{}}'])
    const outcome = await loop.run('t1', 'drop it')
    expect(callTool).not.toHaveBeenCalled()
    expect(outcome).toMatchObject({ status: 'rejected', reason: 'unrecognized' })
  })

  it('turns a model failure and an MCP error into spoken messages', async () => {
    const failing = new VoiceStandaloneToolLoop({
      generate: async () => {
        throw new Error('MLX crashed')
      },
      callTool: vi.fn(),
      quickCreate: () => false,
    })
    expect(await failing.run('t1', 'x')).toMatchObject({
      status: 'rejected',
      reason: 'failed',
      message: 'LFM3 could not answer: MLX crashed',
    })

    const { loop } = makeLoop([nativeCall('get_task', { task_id: 'nope' })], {
      results: { get_task: { content: [{ type: 'text', text: '{"error":"Task not found"}' }], isError: true } },
    })
    expect(await loop.run('t1', 'read nope')).toMatchObject({
      status: 'rejected',
      message: 'That did not work: Task not found.',
    })
  })

  describe('free conversation', () => {
    const spoken = (text: string): StandaloneSpokenReply => ({ kind: 'spoken', text })

    it('answers a general question out loud with no tool call', async () => {
      const { loop, callTool, requests } = makeLoop([spoken('The capital of France is Paris.')])
      const outcome = await loop.run('t1', 'What is the capital of France?', [], { speak: true })
      expect(callTool).not.toHaveBeenCalled()
      expect(outcome).toMatchObject({ status: 'executed', message: 'The capital of France is Paris.', spoken: true, steps: [] })
      expect(requests[0].speak).toBe(true)
      // The turn is remembered for follow-ups.
      expect(outcome.history).toEqual([
        { role: 'user', content: 'What is the capital of France?' },
        { role: 'assistant', content: 'The capital of France is Paris.' },
      ])
    })

    it('does not force a tool: the prompt allows direct answers and non-task questions', () => {
      expect(STANDALONE_SYSTEM_PROMPT).toMatch(/Answer general questions, chat and follow-ups directly/)
      expect(STANDALONE_SYSTEM_PROMPT).toMatch(/Only call a tool when/)
      expect(STANDALONE_SYSTEM_PROMPT).not.toMatch(/call exactly one/)
    })

    it('puts the recent conversation between the system prompt and the new words', async () => {
      const history: StandaloneChatMessage[] = [
        { role: 'user', content: 'Which tasks are not started?' },
        { role: 'assistant', content: 'Write notes (high) and Fix login (medium).' },
      ]
      const { loop, requests } = makeLoop([spoken('Write notes is high priority.')])
      await loop.run('t1', 'And which of them is high priority?', history, { speak: true })
      expect(requests[0].messages).toEqual([
        { role: 'system', content: STANDALONE_SYSTEM_PROMPT },
        ...history,
        { role: 'user', content: 'And which of them is high priority?' },
      ])
    })

    it('runs a read tool, then the spoken answer is grounded on the result and remembered with it', async () => {
      const { loop, callTool, requests } = makeLoop(
        [nativeCall('list_tasks', { priority: 'high' }), spoken('Your high priority task is A.')],
        { results: { list_tasks: ok([{ id: '1', title: 'A', priority: 'high' }]) } }
      )
      const outcome = await loop.run('t1', 'what is high priority', [], { speak: true })
      expect(callTool).toHaveBeenCalledWith('list_tasks', { priority: 'high', limit: 10 })
      expect(requests[1].messages.at(-1)).toMatchObject({ role: 'tool' })
      expect(outcome).toMatchObject({ status: 'executed', spoken: true, message: 'Your high priority task is A.' })
      expect(outcome.history?.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'assistant'])
    })

    it('still validates a tool call in conversation mode', async () => {
      const { loop, callTool } = makeLoop([nativeCall('list_tasks', { priority: 'urgent' })])
      const outcome = await loop.run('t1', 'urgent ones?', [], { speak: true })
      expect(callTool).not.toHaveBeenCalled()
      expect(outcome).toMatchObject({ status: 'rejected', reason: 'failed' })
    })

    it('still blocks agent tools in conversation mode', async () => {
      const { loop, callTool } = makeLoop([nativeCall('send_message', { task_id: 'x', text: 'hi' })])
      const outcome = await loop.run('t1', 'tell the agent hi', [{ role: 'user', content: 'hello' }], { speak: true })
      expect(callTool).not.toHaveBeenCalled()
      expect(outcome).toMatchObject({ status: 'rejected', message: 'I cannot start or message a coding agent.' })
    })

    it('still asks before a change, and remembers nothing until it is confirmed', async () => {
      const { loop, callTool } = makeLoop([nativeCall('create_task', { title: 'Release notes' })])
      const outcome = await loop.run('t1', 'create release notes', [], { speak: true })
      expect(callTool).not.toHaveBeenCalled()
      expect(outcome.status).toBe('needs_confirmation')
      expect(outcome.history).toBeUndefined()
    })

    it('stops when the user cuts the reply short', async () => {
      const abort = new AbortController()
      const loop = new VoiceStandaloneToolLoop({
        generate: async () => {
          abort.abort()
          throw new Error('Cancelled.')
        },
        callTool: vi.fn(),
        quickCreate: () => false,
      })
      expect(await loop.run('t1', 'tell me a long story', [], { speak: true, signal: abort.signal })).toEqual({
        status: 'cancelled',
        turnId: 't1',
        history: [{ role: 'user', content: 'tell me a long story' }],
        steps: [],
      })
    })
  })
})
