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
    ['triage', 't', { status: 'triaging' }],
    ['learning', 't', { status: 'agent_learning' }],
    ['no task row', 't', null]
  ])('rejects %s', (_n, id, task) => expect(isAttendedTask(id as string, task as never)).toBe(false))
  it('allows the Mastermind chat itself (no task row)', () => expect(isAttendedTask('mastermind-session', null)).toBe(true))
})

describe('PromptSuggestionService', () => {
  it('emits a suggestion for the latest completed run', () => {
    const { service, emitted, finishRun } = setup()
    finishRun()
    expect(service.offer({ sessionId: 's1', text: '  run the tests ' })).toBe(true)
    expect(emitted).toEqual([{ taskId: 't1', sessionId: 's1', runId: service.currentRunId('s1'), text: 'run the tests' }])
    expect(emitted[0].runId).toMatch(/^s1:\d+$/)
    expect(service.getForTask('t1')?.text).toBe('run the tests')
  })

  it('holds a suggestion that arrives before idle and publishes it when that run goes idle', () => {
    const { service, emitted } = setup()
    service.noteStatus('s1', 't1', 'working')
    expect(service.offer({ sessionId: 's1', text: 'later' })).toBe(true)
    expect(emitted).toEqual([])
    service.noteStatus('s1', 't1', 'idle')
    expect(emitted).toHaveLength(1)
    expect(emitted[0]).toMatchObject({ text: 'later', sessionId: 's1' })
  })

  it('discards a held suggestion when a newer run starts before idle', () => {
    const { service, emitted } = setup()
    service.noteStatus('s1', 't1', 'working')
    service.offer({ sessionId: 's1', text: 'old' })
    service.noteStatus('s1', 't1', 'idle')
    emitted.length = 0
    service.noteStatus('s1', 't1', 'working')
    service.offer({ sessionId: 's1', text: 'held' })
    service.noteStatus('s1', 't1', 'working') // no-op: same run
    service.clearTask('t1')
    service.noteStatus('s1', 't1', 'idle')
    expect(emitted.filter((e) => e.text)).toEqual([])
  })

  it('does not publish a held suggestion after an error or session end', () => {
    const { service, emitted } = setup()
    service.noteStatus('s1', 't1', 'working')
    service.offer({ sessionId: 's1', text: 'x' })
    service.noteStatus('s1', 't1', 'error')
    service.noteStatus('s1', 't1', 'idle')
    expect(emitted).toEqual([])
    service.noteStatus('s2', 't2', 'working')
    service.offer({ sessionId: 's2', text: 'y' })
    service.endSession('s2')
    service.noteStatus('s2', 't2', 'idle')
    expect(emitted).toEqual([])
  })

  it('never reuses a run id after the session restarts', () => {
    const { service, finishRun } = setup()
    finishRun()
    const first = service.currentRunId('s1')
    service.endSession('s1')
    finishRun()
    expect(service.currentRunId('s1')).not.toBe(first)
  })

  it('drops suggestions before any run, while no run exists, or after an error', () => {
    const { service, finishRun } = setup()
    expect(service.offer({ sessionId: 's1', text: 'x' })).toBe(false)
    service.noteStatus('s1', 't1', 'working')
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
    expect(service.getForTask('t1')?.runId).toMatch(/^s2:\d+$/)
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

  it('scrubs hyphenated words but not key-like tokens', () => {
    expect(scrubSuggestionText('rename rk-add-retry-to-backoff-helper please')).toBe('rename rk-add-retry-to-backoff-helper please')
    expect(scrubSuggestionText('use sk-proj9aB3xZ7qLm2Kp8Rt5Vw1')).toBe('use [redacted]')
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
    expect(scrubSuggestionText('key sk-abcdefghijklmnopqrstu9')).toBe('key [redacted]')
    expect(scrubSuggestionText('Authorization: Bearer abcdefghijklmnopqrstuvwxyz')).toContain('Bearer [redacted]')
    expect(scrubSuggestionText('a b a', ['a'])).toBe('a b a')
  })
})

describe('isAttendedTask and enterprise runners', () => {
  it('is false for any task whose session runs on a runner, the Mastermind chat included', () => {
    expect(isAttendedTask('t1', {}, true)).toBe(false)
    expect(isAttendedTask('mastermind-session', null, true)).toBe(false)
    expect(isAttendedTask('t1', {}, false)).toBe(true)
  })
})
