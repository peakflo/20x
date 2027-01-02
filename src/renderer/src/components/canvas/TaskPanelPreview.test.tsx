import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { render, cleanup } from '@testing-library/react'
import { TaskPanelPreview } from './TaskPanelPreview'
import { useTaskStore } from '@/stores/task-store'
import { clearTaskPreviews, rememberTaskPreview, setTaskPreviewFetcher } from './task-preview-cache'
import { TaskStatus, type WorkfloTask } from '@/types'
import type { AgentMessage } from '@/stores/agent-store'

const msg = (role: AgentMessage['role'], content: string, extra: Partial<AgentMessage> = {}): AgentMessage =>
  ({ id: Math.random().toString(36), role, content, timestamp: new Date(0), ...extra }) as AgentMessage

describe('TaskPanelPreview', () => {
  beforeEach(() => {
    clearTaskPreviews()
    setTaskPreviewFetcher(null)
    useTaskStore.setState({
      tasks: [{ id: 't1', title: 'Fix rounding', description: 'Rounding drifts', status: TaskStatus.ReadyForReview, updated_at: '2026-12-01' } as WorkfloTask],
    })
  })
  afterEach(() => {
    cleanup()
    setTaskPreviewFetcher(undefined)
  })

  it('shows the transcript like the live view: user right, agent left, newest last, no tools', () => {
    rememberTaskPreview('t1', [
      msg('user', 'please fix **export**'),
      msg('assistant', 'Tool completed', { partType: 'tool', tool: { name: 'Bash', status: 'success', input: 'npx vitest' } }),
      msg('assistant', 'npx vitest run', { partType: 'task_progress', taskProgress: { taskId: 'b', status: 'completed', description: 'npx vitest run' } as never }),
      msg('assistant', '**Changes:**\n- moved `round()`\n- added tests', { partType: 'text' }),
      msg('user', 'thanks'),
    ])
    const { container } = render(<TaskPanelPreview taskId="t1" />)
    const rows = [...container.querySelectorAll<HTMLElement>('[data-canvas-preview-line]')]
    expect(rows.map((r) => r.dataset.role)).toEqual(['user', 'assistant', 'user'])
    expect(rows[0].className).toContain('justify-end')
    expect(rows[0].querySelector('.bg-secondary')).toBeTruthy()
    expect(rows[1].className).not.toContain('justify-end')
    expect(rows[2].textContent).toBe('thanks')
    // Markdown is rendered, not shown raw or flattened.
    expect(rows[1].querySelector('strong')?.textContent).toBe('Changes:')
    expect(rows[1].querySelectorAll('li')).toHaveLength(2)
    expect(container.textContent).not.toContain('**')
    expect(container.textContent).not.toContain('npx vitest')
    expect(container.textContent).not.toContain('Tool completed')
  })
})
