import { describe, it, expect } from 'vitest'
import { PromptSuggestionService, isAttendedTask, scrubSuggestionText } from './prompt-suggestions'
import { PROMPT_SUGGESTION_CHANNEL } from '../shared/prompt-suggestion'

function setup() {
  const emitted: any[] = []
  const service = new PromptSuggestionService((channel, event) => {
    expect(channel).toBe(PROMPT_SUGGESTION_CHANNEL)
    emitted.push(event)
  })
  const finishRun = (sessionId = 's1', taskId = 't1') => {
    service.noteStatus(sessionId, taskId, 'working')
    service.noteStatus(sessionId, taskId, 'idle')
  }
  return { service, emitted, finishRun }
}

describe('isAttendedTask', () => {
  it('allows a normal task', () => expect(isAttendedTask('t', {})).toBe(true))
  it.each([
    ['delegated child', 't', { parent_task_id: 'p' }],
    ['auto-start', 't', { auto_start_agent: true }],
    ['heartbeat', 'heartbeat-1', {}],
    ['mastermind', 'mastermind-session', {}],
    ['no task row', 't', null]
  ])('rejects %s', (_n, id, task) => expect(isAttendedTask(id as string, task as never)).toBe(false))
  it('rejects runner sessions', () => expect(isAttendedTask('t', {}, () => true)).toBe(false))
})

describe('PromptSuggestionService', () => {
  it('emits a suggestion for the latest completed run', () => {
    const { service, emitted, finishRun } = setup()
    finishRun()
    expect(service.offer({ sessionId: 's1', text: '  run the tests ' })).toBe(true)
    expect(emitted).toEqual([{ taskId: 't1', sessionId: 's1', runId: 's1:1', text: 'run the tests' }])
    expect(service.getForTask('t1')?.text).toBe('run the tests')
  })

  it('drops suggestions while a run is working, before any run, or after an error', () => {
    const { service, finishRun } = setup()
    expect(service.offer({ sessionId: 's1', text: 'x' })).toBe(false)
    service.noteStatus('s1', 't1', 'working')
    expect(service.offer({ sessionId: 's1', text: 'x' })).toBe(false)
    service.noteStatus('s1', 't1', 'error')
    expect(service.offer({ sessionId: 's1', text: 'x' })).toBe(false)
    finishRun()
    expect(service.offer({ sessionId: 's1', text: 'x' })).toBe(true)
  })

  it('clears when a new turn starts, and a stale offer is then dropped', () => {
    const { service, emitted, finishRun } = setup()
    finishRun()
    service.offer({ sessionId: 's1', text: 'first' })
    service.noteStatus('s1', 't1', 'working')
    expect(emitted.at(-1)).toMatchObject({ text: null })
    expect(service.getForTask('t1')).toBeNull()
    expect(service.offer({ sessionId: 's1', text: 'stale' })).toBe(false)
  })

  it('clears on send, session end and agent switch', () => {
    const { service, emitted, finishRun } = setup()
    finishRun()
    service.offer({ sessionId: 's1', text: 'a' })
    service.clearTask('t1')
    expect(emitted.at(-1)).toMatchObject({ taskId: 't1', text: null })
    expect(service.getForTask('t1')).toBeNull()

    service.offer({ sessionId: 's1', text: 'b' })
    service.endSession('s1')
    expect(service.getForTask('t1')).toBeNull()
    expect(service.offer({ sessionId: 's1', text: 'c' })).toBe(false)
  })

  it('drops an automatic continuation', () => {
    const { service, finishRun } = setup()
    finishRun()
    expect(service.offer({ sessionId: 's1', text: 'x', automatic: true })).toBe(false)
  })

  it('drops a repeat of a previous prompt that had attachments (case-insensitive, trimmed)', () => {
    const { service, finishRun } = setup()
    finishRun()
    expect(service.offer({ sessionId: 's1', text: ' Fix THE bug ', lastPrompt: { text: 'fix the bug', hasAttachments: true } })).toBe(false)
    expect(service.offer({ sessionId: 's1', text: 'fix the bug', lastPrompt: { text: 'fix the bug', hasAttachments: false } })).toBe(true)
    expect(service.offer({ sessionId: 's1', text: 'other', lastPrompt: { text: 'fix the bug', hasAttachments: true } })).toBe(true)
  })

  it('shows only the task\'s latest completed run after the session is re-keyed', () => {
    const { service, finishRun } = setup()
    finishRun()
    service.offer({ sessionId: 's1', text: 'a' })
    service.renameSession('s1', 's2')
    expect(service.getForTask('t1')).toBeNull()
    expect(service.offer({ sessionId: 's2', text: 'b' })).toBe(true)
    expect(service.getForTask('t1')?.runId).toBe('s2:1')
  })

  it('keeps one suggestion per session and caps at 256 sessions', () => {
    const { service, finishRun } = setup()
    for (let i = 0; i < 300; i++) {
      finishRun(`s${i}`, `t${i}`)
      service.offer({ sessionId: `s${i}`, text: `n${i}` })
    }
    expect(service.getForTask('t0')).toBeNull()
    expect(service.getForTask('t299')?.text).toBe('n299')
    finishRun('s299', 't299')
    service.offer({ sessionId: 's299', text: 'newer' })
    expect(service.getForTask('t299')?.text).toBe('newer')
  })

  it('scrubs text before emitting', () => {
    const emitted: any[] = []
    const service = new PromptSuggestionService((_c, e) => emitted.push(e), (t) => scrubSuggestionText(t, ['hunter2-secret']))
    service.noteStatus('s', 't', 'working')
    service.noteStatus('s', 't', 'idle')
    service.offer({ sessionId: 's', text: 'use hunter2-secret and ghp_abcdefghijklmnopqrstuvwxyz0123' })
    expect(emitted[0].text).toBe('use [redacted] and [redacted]')
  })
})

describe('scrubSuggestionText', () => {
  it('redacts common token shapes and ignores short secret values', () => {
    expect(scrubSuggestionText('key sk-abcdefghijklmnopqrstu')).toBe('key [redacted]')
    expect(scrubSuggestionText('Authorization: Bearer abcdefghijklmnopqrstuvwxyz')).toContain('Bearer [redacted]')
    expect(scrubSuggestionText('a b a', ['a'])).toBe('a b a')
  })
})
