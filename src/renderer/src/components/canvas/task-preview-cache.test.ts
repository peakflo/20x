import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import {
  clearTaskPreviews,
  flushPreviewRequests,
  getTaskPreview,
  previewLinesFrom,
  previewLinesFromRows,
  rememberTaskPreview,
  requestTaskPreview,
  setTaskPreviewFetcher,
  subscribeTaskPreview,
} from './task-preview-cache'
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

  it('turns newest-first rows into oldest-first lines, keeping user and assistant text only', () => {
    const lines = previewLinesFromRows([
      { role: 'assistant', content: 'newest' },
      { role: 'tool', content: 'tool output' },
      { role: 'user', content: '  ' },
      { role: 'user', content: 'older' },
    ])
    expect(lines).toEqual([{ role: 'user', text: 'older' }, { role: 'assistant', text: 'newest' }])
  })
})

describe('task preview fetching', () => {
  const rows = (text: string) => [{ role: 'assistant', content: text }]
  let fetcher: ReturnType<typeof vi.fn>

  beforeEach(() => {
    clearTaskPreviews()
    fetcher = vi.fn(async (ids: string[]) => Object.fromEntries(ids.map((id) => [id, rows(`last line of ${id}`)])))
    setTaskPreviewFetcher(fetcher as never)
  })
  afterEach(() => {
    setTaskPreviewFetcher(undefined)
    clearTaskPreviews()
  })

  it('batches the tasks requested together into one IPC call and notifies subscribers per task', async () => {
    const heard: string[] = []
    const offA = subscribeTaskPreview('a', () => heard.push('a'))
    const offB = subscribeTaskPreview('b', () => heard.push('b'))
    requestTaskPreview('a', 'v1')
    requestTaskPreview('b', 'v1')
    requestTaskPreview('a', 'v1')
    await flushPreviewRequests()
    expect(fetcher).toHaveBeenCalledTimes(1)
    expect(fetcher.mock.calls[0][0]).toEqual(['a', 'b'])
    expect(getTaskPreview('a')).toEqual([{ role: 'assistant', text: 'last line of a' }])
    expect(heard.sort()).toEqual(['a', 'b'])
    offA()
    offB()
  })

  it('sends one call per 40 tasks', async () => {
    for (let i = 0; i < 90; i++) requestTaskPreview(`t${i}`, 'v')
    await flushPreviewRequests()
    expect(fetcher.mock.calls.map((c) => c[0].length)).toEqual([40, 40, 10])
  })

  it('caches by updated_at: the same version is not fetched again, a newer one is', async () => {
    requestTaskPreview('a', 'v1')
    await flushPreviewRequests()
    requestTaskPreview('a', 'v1')
    await flushPreviewRequests()
    expect(fetcher).toHaveBeenCalledTimes(1)
    requestTaskPreview('a', 'v2')
    await flushPreviewRequests()
    expect(fetcher).toHaveBeenCalledTimes(2)
  })

  it('flushes on its own after a short delay', async () => {
    vi.useFakeTimers()
    try {
      requestTaskPreview('a', 'v1')
      expect(fetcher).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(20)
      expect(fetcher).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not fetch a task whose full view already remembered its lines, until the task changes', async () => {
    rememberTaskPreview('a', [msg('assistant', 'live text')])
    requestTaskPreview('a', 'v1')
    await flushPreviewRequests()
    expect(fetcher).not.toHaveBeenCalled()
    expect(getTaskPreview('a')).toEqual([{ role: 'assistant', text: 'live text' }])
    requestTaskPreview('a', 'v2')
    await flushPreviewRequests()
    expect(fetcher).toHaveBeenCalledTimes(1)
    expect(getTaskPreview('a')).toEqual([{ role: 'assistant', text: 'last line of a' }])
  })

  it('keeps live lines that arrive while a fetch is under way', async () => {
    let release: (v: unknown) => void = () => {}
    fetcher.mockImplementationOnce(() => new Promise((r) => { release = r }))
    requestTaskPreview('a', 'v1')
    const done = flushPreviewRequests()
    rememberTaskPreview('a', [msg('assistant', 'live text')])
    release({ a: rows('stale fetched text') })
    await done
    expect(getTaskPreview('a')).toEqual([{ role: 'assistant', text: 'live text' }])
  })

  it('retries after a failed fetch', async () => {
    fetcher.mockRejectedValueOnce(new Error('ipc down'))
    requestTaskPreview('a', 'v1')
    await flushPreviewRequests()
    expect(getTaskPreview('a')).toBeUndefined()
    requestTaskPreview('a', 'v1')
    await flushPreviewRequests()
    expect(getTaskPreview('a')).toEqual([{ role: 'assistant', text: 'last line of a' }])
  })

  it('does nothing without the IPC', async () => {
    setTaskPreviewFetcher(null)
    requestTaskPreview('a', 'v1')
    await flushPreviewRequests()
    expect(getTaskPreview('a')).toBeUndefined()
  })
})
