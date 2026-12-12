import { describe, it, expect, vi } from 'vitest'
import {
  VoiceStandaloneToolLoop,
  type StandaloneChatMessage,
  type StandaloneGenerateRequest,
  type StandaloneSpokenReply,
} from './voice-standalone-loop'
import { STANDALONE_CAPABILITIES, STANDALONE_SYSTEM_PROMPT } from './voice-standalone-tools'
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
    const { loop, callTool } = makeLoop(['Because of Rayleigh scattering.'])
    const outcome = await loop.run('t1', 'why is the sky blue')
    expect(outcome).toMatchObject({ status: 'executed', intent: 'lfm3_tool', message: 'Because of Rayleigh scattering.' })
    expect(callTool).not.toHaveBeenCalled()
  })

  it('runs a read tool and speaks the result itself', async () => {
    const { loop, callTool, requests } = makeLoop([nativeCall('list_tasks', { status: 'ready_for_review' })], {
      results: { list_tasks: ok({ total: 2, by_status: { ready_for_review: 2 }, tasks: [{ id: '1', title: 'A' }, { id: '2', title: 'B' }] }) },
    })
    const outcome = await loop.run('t1', 'what is ready for review')
    expect(callTool).toHaveBeenCalledWith('list_tasks', { status: 'ready_for_review', limit: 10, summary: true })
    expect(outcome).toMatchObject({ status: 'executed', message: 'You have 2 tasks ready for review: “A” and “B”.' })
    expect(requests).toHaveLength(1)
    expect(outcome.history?.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'assistant'])
  })

  it('is bounded when the model never makes a valid call', async () => {
    const { loop, generate, callTool } = makeLoop(Array(9).fill(nativeCall('list_tasks', { status: 'bananas' })))
    const outcome = await loop.run('t1', 'show my tasks')
    expect(generate).toHaveBeenCalledTimes(2)
    expect(callTool).not.toHaveBeenCalled()
    expect(outcome).toMatchObject({ status: 'rejected', message: 'I could not check your tasks. Please try again.' })
  })

  it('looks the task up, then asks before changing it', async () => {
    const { loop, callTool, requests } = makeLoop(
      [nativeCall('find_similar_tasks', { title_keywords: 'docs' }), nativeCall('update_task', { task_id: 'x', status: 'completed', title: 'Documents' })],
      { results: { find_similar_tasks: ok([{ id: 'x', title: 'Docs' }]) } }
    )
    const outcome = await loop.run('t1', 'mark the docs task as done')
    expect(requests.map((r) => r.prefix)).toEqual([
      '<tool_call>\n<function=find_similar_tasks>\n<parameter=title_keywords>\n',
      '<tool_call>\n<function=update_task>\n<parameter=task_id>\n',
    ])
    expect(callTool.mock.calls.map(([name]) => name)).toEqual(['find_similar_tasks'])
    expect(outcome.status).toBe('needs_confirmation')
    if (outcome.status !== 'needs_confirmation') return
    // The new title was not asked for.
    expect(outcome.proposal.intent).toEqual({ type: 'lfm3_tool', tool: 'update_task', arguments: { task_id: 'x', status: 'completed' } })
    expect(outcome.proposal.summary).toBe('Update “Docs”: completed')
  })

  it.each([
    ['a task that was not found', [], 'x', 'I could not find that task. Nothing was changed.'],
    ['an ID the model made up', [{ id: 'x', title: 'Docs' }], 'y', 'I could not tell which task you mean. Nothing was changed.'],
  ])('never changes %s', async (_name, found, id, message) => {
    const { loop } = makeLoop(
      [nativeCall('find_similar_tasks', { title_keywords: 'docs' }), nativeCall('update_task', { task_id: id, status: 'completed' })],
      { results: { find_similar_tasks: ok(found) } }
    )
    expect(await loop.run('t1', 'mark the docs task as done')).toMatchObject({ status: 'rejected', message })
  })

  it('creates without a confirmation only when quick create is on, then stops', async () => {
    const { loop, callTool, generate } = makeLoop([nativeCall('create_task', { title: 'Fix login', priority: 'high' })], {
      quickCreate: true,
      results: { create_task: ok({ success: true, task: { id: 'n1', title: 'Fix login' } }) },
    })
    const outcome = await loop.run('t1', 'create a high priority task, fix login')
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
      expect(STANDALONE_SYSTEM_PROMPT).toMatch(/Answer chat and general knowledge questions directly/)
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

    it('describes a task in its own words, from the record', async () => {
      const { loop, callTool, requests } = makeLoop(
        [nativeCall('find_similar_tasks', { title_keywords: 'docs' }), nativeCall('get_task', { task_id: 'x' }), spoken('It covers the new API.')],
        { results: { find_similar_tasks: ok([{ id: 'x', title: 'Docs' }]), get_task: ok({ id: 'x', title: 'Docs', description: 'New API' }) } }
      )
      const outcome = await loop.run('t1', 'tell me about the docs task', [], { speak: true })
      expect(callTool).toHaveBeenCalledTimes(2)
      expect(requests[2]).toMatchObject({ answerOnly: true })
      expect(requests[2].messages.at(-1)?.content).toContain('New API')
      expect(outcome).toMatchObject({ status: 'executed', spoken: true, message: 'It covers the new API.' })
    })

    it('still validates a tool call in conversation mode', async () => {
      const { loop, callTool } = makeLoop([nativeCall('list_tasks', { priority: 'whatever' })])
      const outcome = await loop.run('t1', 'and those?', [], { speak: true })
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
  describe('task requests are never answered from imagination', () => {
    it('requires a tool, and tries again when the model gives none', async () => {
      const { loop, requests } = makeLoop(["I don't have access to your tasks.", nativeCall('list_tasks')], {
        results: { list_tasks: ok({ total: 0, by_status: {}, tasks: [] }) },
      })
      const outcome = await loop.run('t1', 'Show me my tasks.')
      expect(requests.map((r) => r.prefix)).toEqual(['<tool_call>\n<function=', '<tool_call>\n<function=list_tasks>\n'])
      expect(outcome).toMatchObject({ status: 'executed', message: 'You have no tasks.' })
    })

    it('says that it failed instead of passing on a denial or a claim', async () => {
      const read = makeLoop(Array(3).fill("I don't have access to your tasks."))
      expect(await read.loop.run('t1', 'Show me my tasks.')).toMatchObject({ status: 'rejected', message: 'I could not check your tasks. Please try again.' })
      const create = makeLoop(Array(3).fill("I've added the task."), { quickCreate: true })
      expect(await create.loop.run('t1', 'Add a task to call Bob')).toMatchObject({ status: 'rejected', message: 'That did not work. Nothing was changed.' })
      expect(create.callTool).not.toHaveBeenCalled()
    })

    it('answers what it can do without asking the model', async () => {
      const { loop, generate } = makeLoop([])
      const what = await loop.run('t1', 'Which MCP tools do you have?')
      expect(what).toMatchObject({ status: 'executed', message: STANDALONE_CAPABILITIES })
      expect(await loop.run('t2', 'Do you have access to my tasks?')).toMatchObject({ message: `Yes. ${STANDALONE_CAPABILITIES}` })
      expect(generate).not.toHaveBeenCalled()
    })

    it('keeps an earlier denial or false claim away from the model', async () => {
      const turn = (user: string, assistant: string): StandaloneChatMessage[] => [
        { role: 'user', content: user },
        { role: 'assistant', content: assistant },
      ]
      const kept = [...turn('Hi', 'Hello!'), ...turn('What can you do?', STANDALONE_CAPABILITIES)]
      const history = [...turn('Any tasks?', "I'm sorry, I don’t have access to your tasks."), ...kept, ...turn('Add milk', "I've added the task.")]
      const { loop, requests } = makeLoop(['Sure.'])
      await loop.run('t1', 'Tell me a joke', history)
      expect(requests[0].messages.slice(1, -1)).toEqual(kept)
    })

    it('drops a tool call that a general question did not ask for', async () => {
      const search = makeLoop([nativeCall('find_similar_tasks', { title_keywords: 'Romeo' }), 'Shakespeare.'])
      expect(await search.loop.run('t1', 'Who wrote Romeo and Juliet?')).toMatchObject({ message: 'Shakespeare.', steps: [] })
      const create = makeLoop([nativeCall('create_task', { title: 'Explain API' }), 'A way for programs to talk.'], { quickCreate: true })
      expect(await create.loop.run('t1', 'Explain what an API is')).toMatchObject({ message: 'A way for programs to talk.' })
      expect(create.callTool).not.toHaveBeenCalled()
      expect(create.requests[1]).toMatchObject({ answerOnly: true })
    })

    it('always asks before a change that was only guessed, even with quick create', async () => {
      const { loop, callTool } = makeLoop([nativeCall('create_task', { title: 'Buy milk' })], { quickCreate: true })
      expect(await loop.run('t1', 'I must remember to buy milk')).toMatchObject({ status: 'needs_confirmation' })
      expect(callTool).not.toHaveBeenCalled()
    })
  })
})
