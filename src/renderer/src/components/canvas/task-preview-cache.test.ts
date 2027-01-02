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
import { buildSystemMessage } from '@shared/system-authority'

const msg = (role: AgentMessage['role'], content: string, extra: Partial<AgentMessage> = {}): AgentMessage =>
  ({ id: Math.random().toString(36), role, content, timestamp: new Date(0), ...extra }) as AgentMessage

describe('task preview cache', () => {
  beforeEach(() => clearTaskPreviews())

  it('keeps only user and agent chat messages: no tools, commands, progress, reasoning or system lines', () => {
    const lines = previewLinesFrom([
      msg('user', 'first'),
      msg('assistant', 'second', { partType: 'text' }),
      msg('system', 'internal'),
      msg('assistant', 'ran a tool', { tool: { name: 'bash', status: 'done' } }),
      msg('assistant', 'Tool completed', { partType: 'tool', tool: { name: 'Bash', status: 'success', input: "python3 - <<'EOF'" } }),
      // Task progress carries the worker's shell command as its content.
      msg('assistant', "python3 - <<'EOF' s=open('/tmp/pr749.md').read()", { partType: 'task_progress', taskProgress: { taskId: 'b1', status: 'completed', description: 'python3' } as never }),
      msg('assistant', 'thinking about it', { partType: 'reasoning' }),
      msg('assistant', 'Retrying', { partType: 'retry' }),
      msg('user', buildSystemMessage({ origin: 'heartbeat', taskId: 't', deliveryId: 'd', generatedAt: 'now' } as never, 'Heartbeat', 'findings')),
      msg('assistant', '   '),
      msg('user', 'third'),
      msg('assistant', 'fourth'),
    ])
    expect(lines).toEqual([
      { role: 'user', text: 'first' },
      { role: 'assistant', text: 'second' },
      { role: 'user', text: 'third' },
      { role: 'assistant', text: 'fourth' },
    ])
  })

  it('keeps the last messages, oldest first, so the newest is at the bottom like the live view', () => {
    const messages = Array.from({ length: 10 }, (_, i) => msg(i % 2 ? 'assistant' : 'user', `m${i}`))
    const lines = previewLinesFrom(messages)
    expect(lines.map((l) => l.text)).toEqual(['m4', 'm5', 'm6', 'm7', 'm8', 'm9'])
    expect(lines.map((l) => l.role)).toEqual(['user', 'assistant', 'user', 'assistant', 'user', 'assistant'])
  })

  it('keeps line breaks and Markdown as written, without cutting the message with an ellipsis', () => {
    const text = `**Changes:**\n- one\n- two\n\n\n\n\`\`\`ts\nconst a = 1\n\`\`\`\n${'long line '.repeat(60)}`
    const [line] = previewLinesFrom([msg('assistant', text)])
    expect(line.text).toBe(text.replace(/\n{3,}/g, '\n\n').trim())
    expect(line.text).not.toContain('…')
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
      { role: 'user', content: buildSystemMessage({ origin: 'heartbeat', taskId: 't', deliveryId: 'd', generatedAt: 'now' } as never, 'Heartbeat', 'findings') },
      { role: 'user', content: 'older\nsecond line' },
    ])
    expect(lines).toEqual([{ role: 'user', text: 'older\nsecond line' }, { role: 'assistant', text: 'newest' }])
  })

  it('gives the same messages from live messages and from stored rows', () => {
    const transcript = [
      msg('user', 'u1'), msg('assistant', 'Tool completed', { partType: 'tool', tool: { name: 'Bash', status: 'success' } }),
      msg('assistant', 'a1', { partType: 'text' }), msg('user', 'u2'), msg('assistant', 'a2\n- item', { partType: 'text' }),
    ]
    // What Database.getTranscriptPreviews returns: user/assistant text parts, newest first.
    const rows = transcript
      .filter((m) => (m.role === 'user' || m.role === 'assistant') && (m.partType === undefined || m.partType === 'text'))
      .reverse()
      .map((m) => ({ role: m.role, content: m.content }))
    expect(previewLinesFromRows(rows)).toEqual(previewLinesFrom(transcript))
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
