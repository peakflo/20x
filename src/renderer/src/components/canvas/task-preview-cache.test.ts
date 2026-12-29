import { describe, it, expect, beforeEach } from 'vitest'
import { clearTaskPreviews, getTaskPreview, previewLinesFrom, rememberTaskPreview } from './task-preview-cache'
import type { AgentMessage } from '@/stores/agent-store'

const msg = (role: AgentMessage['role'], content: string, extra: Partial<AgentMessage> = {}): AgentMessage =>
  ({ id: Math.random().toString(36), role, content, timestamp: new Date(0), ...extra }) as AgentMessage

describe('task preview cache', () => {
  beforeEach(() => clearTaskPreviews())

  it('keeps the last text lines in order, skipping tools, system rows and blanks', () => {
    const lines = previewLinesFrom([
      msg('user', 'first'),
      msg('assistant', 'second'),
      msg('system', 'internal'),
      msg('assistant', 'ran a tool', { tool: { name: 'bash', status: 'done' } }),
      msg('assistant', '   '),
      msg('user', 'third'),
      msg('assistant', 'fourth'),
      msg('assistant', 'fifth'),
    ])
    expect(lines.map((l) => l.text)).toEqual(['second', 'third', 'fourth', 'fifth'])
  })

  it('collapses whitespace and truncates long messages', () => {
    const [line] = previewLinesFrom([msg('assistant', `a\n\n b ${'x'.repeat(400)}`)])
    expect(line.text.startsWith('a b x')).toBe(true)
    expect(line.text.length).toBe(321)
    expect(line.text.endsWith('…')).toBe(true)
  })

  it('remembers previews per task and ignores empty transcripts', () => {
    rememberTaskPreview('t1', [msg('assistant', 'hello')])
    rememberTaskPreview('t1', [])
    expect(getTaskPreview('t1')).toEqual([{ role: 'assistant', text: 'hello' }])
    expect(getTaskPreview('t2')).toBeUndefined()
  })
})
