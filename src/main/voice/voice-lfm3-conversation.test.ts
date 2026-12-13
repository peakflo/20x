import { describe, it, expect } from 'vitest'
import { VOICE_CHAT_MAX_ENTRIES, VOICE_CHAT_MAX_TURNS, VoiceChatMemory } from './voice-lfm3-conversation'

const turn = (n: number, size = 10) => [
  { role: 'user' as const, content: `question ${n}`.padEnd(size, '.') },
  { role: 'assistant' as const, content: `answer ${n}` },
]

describe('VoiceChatMemory', () => {
  it('keeps whole turns, newest last', () => {
    const memory = new VoiceChatMemory()
    memory.addTurn(turn(1))
    memory.addTurn(turn(2))
    expect(memory.history().map((m) => m.content)).toEqual([
      'question 1',
      'answer 1',
      'question 2',
      'answer 2',
    ])
  })

  it(`keeps at most ${VOICE_CHAT_MAX_TURNS} turns`, () => {
    const memory = new VoiceChatMemory()
    for (let i = 1; i <= 25; i++) memory.addTurn(turn(i))
    expect(memory.turnCount).toBe(VOICE_CHAT_MAX_TURNS)
    expect(memory.history()[0].content).toBe('question 16')
    expect(memory.history().at(-1)?.content).toBe('answer 25')
  })

  it('drops the oldest turns when the history is too long, but never the newest', () => {
    const memory = new VoiceChatMemory({ maxChars: 500 })
    memory.addTurn(turn(1, 300))
    memory.addTurn(turn(2, 300))
    expect(memory.turnCount).toBe(1)
    expect(memory.history()[0].content).toMatch(/^question 2/)
    memory.addTurn(turn(3, 2000))
    expect(memory.turnCount).toBe(1)
  })

  it('counts tool calls in the size and keeps them in order', () => {
    const memory = new VoiceChatMemory()
    memory.addTurn([
      { role: 'user', content: 'what is high priority' },
      { role: 'assistant', content: '', tool_calls: [{ type: 'function', function: { name: 'list_tasks', arguments: { priority: 'high' } } }] },
      { role: 'tool', content: '[{"id":"1","title":"A"}]' },
      { role: 'assistant', content: 'A is high priority.' },
    ])
    expect(memory.history().map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'assistant'])
  })

  it('forgets everything after a quiet spell', () => {
    let now = 1000
    const memory = new VoiceChatMemory({ idleResetMs: 60_000 }, () => now)
    memory.addTurn(turn(1))
    memory.addEntry({ role: 'user', text: 'hi' })
    now += 59_000
    expect(memory.history()).toHaveLength(2)
    now += 61_000
    expect(memory.history()).toEqual([])
    memory.addEntry({ role: 'user', text: 'new' })
    expect(memory.view().map((e) => e.text)).toEqual(['new'])
  })

  it('clears on request', () => {
    const memory = new VoiceChatMemory()
    memory.addTurn(turn(1))
    memory.addEntry({ role: 'user', text: 'hi' })
    memory.clear()
    expect(memory.history()).toEqual([])
    expect(memory.view()).toEqual([])
  })

  it('keeps a bounded list of overlay lines and lets a pending reply be updated', () => {
    const memory = new VoiceChatMemory()
    for (let i = 0; i < VOICE_CHAT_MAX_ENTRIES + 5; i++) memory.addEntry({ role: 'user', text: `line ${i}` })
    expect(memory.view()).toHaveLength(VOICE_CHAT_MAX_ENTRIES)
    const id = memory.addEntry({ role: 'assistant', text: 'The', pending: true })
    memory.updateEntry(id, { text: 'The capital', pending: undefined })
    expect(memory.view().at(-1)).toEqual({ id, role: 'assistant', text: 'The capital' })
    memory.removeEntry(id)
    expect(memory.view().at(-1)?.text).toBe(`line ${VOICE_CHAT_MAX_ENTRIES + 4}`)
  })

  it('keeps the place of a turn that finishes after the next one began', () => {
    const memory = new VoiceChatMemory()
    const slow = memory.reserveTurn()
    expect(memory.history()).toEqual([])
    memory.addTurn([{ role: 'user', content: 'second' }])
    memory.setTurn(slow, [{ role: 'user', content: 'first' }, { role: 'assistant', content: 'a long reply' }])
    memory.setReply(slow, 'a long...')
    expect(memory.history().map((m) => m.content)).toEqual(['first', 'a long...', 'second'])
    memory.clear()
    memory.setTurn(slow, [{ role: 'user', content: 'first' }])
    expect(memory.history()).toEqual([]) // forgotten stays forgotten
  })
})
