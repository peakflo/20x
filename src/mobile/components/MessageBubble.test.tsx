import { describe, it, expect, vi, afterEach } from 'vitest'
import { render, fireEvent, cleanup, screen, waitFor } from '@testing-library/react'
import { ActivityBlockView, MessageActivityGroup, MessageBubble } from './MessageBubble'
import { groupActivity } from '@shared/transcript-activity'
import type { AgentMessage } from '../stores/agent-store'
import { ArtifactType, type Artifact } from '@shared/artifacts'

vi.mock('../lib/artifact-api', () => ({
  mobileArtifactApi: {
    scan: vi.fn().mockResolvedValue([]),
    // 'text' — ArtifactContentKind.TEXT's value; factories can't reference
    // top-level imports, since vi.mock is hoisted above them.
    read: vi.fn().mockResolvedValue({ kind: 'text', content: '<p>chart</p>' }),
    mcpCall: vi.fn()
  }
}))

function makeQuestionMessage(): AgentMessage {
  return {
    id: 'q-1',
    role: 'assistant',
    content: 'Approval required',
    timestamp: new Date('2026-03-10T00:00:00.000Z'),
    partType: 'question',
    tool: {
      name: 'permission',
      status: 'pending',
      questions: [
        {
          header: 'Permission',
          question: 'Allow write?',
          options: [{ label: 'Yes', description: 'Allow once' }]
        }
      ]
    }
  }
}

describe('MessageBubble question actions', () => {
  afterEach(() => {
    cleanup()
  })
  it('does not allow submitting non-active questions', () => {
    const onAnswer = vi.fn()
    const { queryByText, getByText } = render(
      <MessageBubble message={makeQuestionMessage()} onAnswer={onAnswer} canAnswerQuestion={false} />
    )

    fireEvent.click(getByText('Yes'))

    expect(queryByText('Submit')).toBeNull()
    expect(onAnswer).not.toHaveBeenCalled()
  })

  it('submits active question once', () => {
    const onAnswer = vi.fn()
    const { getByText, queryByText } = render(
      <MessageBubble message={makeQuestionMessage()} onAnswer={onAnswer} canAnswerQuestion={true} />
    )

    fireEvent.click(getByText('Yes'))
    fireEvent.click(getByText('Submit'))

    expect(onAnswer).toHaveBeenCalledTimes(1)
    expect(onAnswer).toHaveBeenCalledWith('Yes')
    expect(queryByText('Submit')).toBeNull()
  })
})

describe('MessageBubble message layout', () => {
  afterEach(() => {
    cleanup()
  })

  it('shows a SCAD model card inside a message that names the file', () => {
    const message: AgentMessage = { id: 'case', role: 'assistant', content: 'See zero2w_case.scad', timestamp: new Date(), partType: 'text' }
    const artifact = { id: 'model', taskId: 'task', type: ArtifactType.FILE, title: 'Case', path: 'attachments/zero2w_case.scad', updatedAt: 1, reloadTrigger: 0 }
    const view = render(<MessageBubble message={message} artifacts={[artifact]} onOpenArtifact={vi.fn()} />)
    expect(view.getByRole('button', { name: 'Show 3D' })).toBeTruthy()
  })

  it('renders agent text full width without card bubble chrome while keeping user bubbles', () => {
    const assistantMessage: AgentMessage = {
      id: 'assistant-1',
      role: 'assistant',
      content: 'Here is the result',
      timestamp: new Date('2026-03-10T00:00:00.000Z'),
      partType: 'text'
    }
    const userMessage: AgentMessage = {
      id: 'user-1',
      role: 'user',
      content: 'Thanks',
      timestamp: new Date('2026-03-10T00:00:00.000Z'),
      partType: 'text'
    }

    const { rerender } = render(<MessageBubble message={assistantMessage} />)
    const assistantBubble = document.querySelector('.overflow-hidden')

    expect(assistantBubble?.classList.contains('w-full')).toBe(true)
    expect(assistantBubble?.classList.contains('bg-card')).toBe(false)
    expect(assistantBubble?.classList.contains('rounded-md')).toBe(false)

    rerender(<MessageBubble message={userMessage} />)
    const userBubble = document.querySelector('.overflow-hidden')

    expect(userBubble?.classList.contains('rounded-md')).toBe(true)
    expect(userBubble?.classList.contains('bg-secondary')).toBe(true)
  })

  it('renders tool calls as compact expandable rows without a card bubble', () => {
    const toolMessage: AgentMessage = {
      id: 'tool-1',
      role: 'assistant',
      content: 'Bash',
      timestamp: new Date('2026-03-10T00:00:00.000Z'),
      partType: 'tool',
      tool: {
        name: 'Bash',
        status: 'success',
        title: 'pnpm test',
        input: 'pnpm test',
        output: 'pass'
      }
    }

    const { getByRole, queryByText, getByText } = render(<MessageBubble message={toolMessage} />)
    const toolButton = getByRole('button', { name: /Bash pnpm test/i })
    const toolContainer = toolButton.parentElement

    expect(toolContainer?.classList.contains('w-full')).toBe(true)
    expect(toolContainer?.classList.contains('bg-card')).toBe(false)
    expect(toolContainer?.classList.contains('rounded-md')).toBe(false)
    expect(queryByText('Output')).toBeNull()

    fireEvent.click(toolButton)

    expect(getByText('Output')).toBeTruthy()
    expect(getByText('pass')).toBeTruthy()
  })

  it('shows tool descriptions in compact rows and exact commands in expanded details', () => {
    const command = `cd "/Users/dmitryvedenyapin/Library/Application Support/20x/workspaces/vebrwpyobv88637krcachtxa/workflow-builder" && git add packages/ui/app/business-context/graph/page.tsx && git commit -q -F - <<'MSG'
fix(ui): move custom-property editor from Overview into the Properties tab

The "add custom property" controls were on the Overview (main) tab, so users
who went to Properties to add a field saw only the read-only cube params.
MSG
git push 2>&1 | tail -2`

    const toolMessage: AgentMessage = {
      id: 'tool-description',
      role: 'assistant',
      content: 'Bash',
      timestamp: new Date('2026-03-10T00:00:00.000Z'),
      partType: 'tool',
      tool: {
        name: 'Bash',
        status: 'success',
        input: JSON.stringify({
          command,
          description: 'Commit and push placement fix'
        }, null, 2),
        output: 'pass'
      }
    }

    const { getByRole, queryByText, getByText } = render(<MessageBubble message={toolMessage} />)
    const toolButton = getByRole('button', { name: /Bash Commit and push placement fix/i })
    expect(queryByText(/workflow-builder/)).toBeNull()
    expect(queryByText('Command')).toBeNull()

    fireEvent.click(toolButton)

    expect(getByText('Command')).toBeTruthy()
    expect(getByText((_, element) => element?.tagName === 'PRE' && element.textContent === command)).toBeTruthy()
  })

  it('shows only filenames for file editing tool subtitles', () => {
    const filePath = '/Users/dmitryvedenyapin/Library/Application Support/20x/workspaces/vebrwpyobv88637krcachtxa/workflow-builder/packages/ui/app/business-context/graph/page.tsx'

    const toolMessage: AgentMessage = {
      id: 'tool-edit',
      role: 'assistant',
      content: 'Edit',
      timestamp: new Date('2026-03-10T00:00:00.000Z'),
      partType: 'tool',
      tool: {
        name: 'Edit',
        status: 'success',
        input: JSON.stringify({
          replace_all: false,
          file_path: filePath,
          old_string: '              {/* Properties Tab */}',
          new_string: '              {/* Properties Tab */}'
        }, null, 2),
        output: 'updated'
      }
    }

    const { getByRole, queryByRole } = render(<MessageBubble message={toolMessage} />)

    expect(getByRole('button', { name: /Edit page\.tsx/i })).toBeTruthy()
    expect(queryByRole('button', { name: /workflow-builder/i })).toBeNull()
  })

  it('shows only filenames for read tool subtitles', () => {
    const filePath = '/Users/dmitryvedenyapin/Library/Application Support/20x/workspaces/vebrwpyobv88637krcachtxa/workflow-builder/packages/cubejs/lib/custom-dimensions.js'

    const toolMessage: AgentMessage = {
      id: 'tool-read',
      role: 'assistant',
      content: 'Read',
      timestamp: new Date('2026-03-10T00:00:00.000Z'),
      partType: 'tool',
      tool: {
        name: 'Read',
        status: 'success',
        input: JSON.stringify({ file_path: filePath }, null, 2),
        output: 'const customDimensions = []'
      }
    }

    const { getByRole, queryByRole } = render(<MessageBubble message={toolMessage} />)

    expect(getByRole('button', { name: /Read custom-dimensions\.js/i })).toBeTruthy()
    expect(queryByRole('button', { name: /workflow-builder/i })).toBeNull()
  })
})

describe('MessageActivityGroup inline HTML renders', () => {
  afterEach(() => cleanup())

  function makeToolMessage(output: Record<string, unknown>): AgentMessage {
    return {
      id: 'tool-html-render',
      role: 'assistant',
      content: '',
      timestamp: new Date('2026-03-10T00:00:00.000Z'),
      partType: 'tool',
      tool: {
        name: 'html_render',
        status: 'success',
        input: JSON.stringify({ title: 'Q3 revenue' }),
        output: JSON.stringify(output)
      }
    }
  }

  it('renders an inline HTML artifact in the message flow, not just as a card above the list', async () => {
    const artifact: Artifact = {
      id: 'task-1:workpiece:artifact_chart_abc12345',
      taskId: 'task-1',
      type: ArtifactType.HTML,
      title: 'Q3 revenue',
      path: 'artifacts/artifact_chart_abc12345/index.html',
      inline: true,
      heightHint: 320,
      updatedAt: 1,
      reloadTrigger: 0
    }

    render(
      <MessageActivityGroup
        messages={[makeToolMessage({ artifact_id: 'artifact_chart_abc12345', path: artifact.path, title: 'Q3 revenue' })]}
        artifacts={[artifact]}
        onOpenArtifact={vi.fn()}
      />
    )

    expect(screen.getByTestId('inline-html-render').textContent).not.toContain('Q3 revenue')
    await waitFor(() => expect(screen.getByTitle('Q3 revenue').getAttribute('srcdoc')).toContain('<p>chart</p>'))

    // Sits at message level — not nested inside the indented tool-call
    // column (.border-l.pl-2) that the ToolCallMessage row above it uses.
    expect(screen.getByTitle('Q3 revenue').closest('.border-l.pl-2')).toBeNull()
  })

  it('shows the page without inline toolbar actions', async () => {
    const artifact: Artifact = {
      id: 'task-1:workpiece:artifact_chart_abc12345',
      taskId: 'task-1',
      type: ArtifactType.HTML,
      title: 'Q3 revenue',
      path: 'artifacts/artifact_chart_abc12345/index.html',
      inline: true,
      updatedAt: 1,
      reloadTrigger: 0
    }
    render(
      <MessageActivityGroup
        messages={[makeToolMessage({ artifact_id: 'artifact_chart_abc12345', path: artifact.path, title: 'Q3 revenue' })]}
        artifacts={[artifact]}
        onOpenArtifact={vi.fn()}
      />
    )

    await waitFor(() => expect(screen.getByTitle('Q3 revenue').getAttribute('srcdoc')).toContain('<p>chart</p>'))
    expect(screen.getByTestId('inline-html-render').querySelector('button')).toBeNull()
  })

  it('does not render an InlineHtmlRender for a non-inline HTML artifact', () => {
    const artifact: Artifact = {
      id: 'task-1:workpiece:artifact_report_xyz98765',
      taskId: 'task-1',
      type: ArtifactType.HTML,
      title: 'Report',
      path: 'artifacts/artifact_report_xyz98765/index.html',
      updatedAt: 1,
      reloadTrigger: 0
    }

    render(
      <MessageActivityGroup
        messages={[makeToolMessage({ artifact_id: 'artifact_report_xyz98765', path: artifact.path, title: 'Report' })]}
        artifacts={[artifact]}
        onOpenArtifact={vi.fn()}
      />
    )

    expect(screen.queryByTitle('Report')).toBeNull()
  })
})

describe('ActivityBlockView', () => {
  afterEach(() => {
    cleanup()
  })

  const t0 = new Date('2026-03-10T00:00:00.000Z').getTime()
  function msg(id: string, partial: Partial<AgentMessage>, seconds = 0): AgentMessage {
    return { id, role: 'assistant', content: '', timestamp: new Date(t0 + seconds * 1000), ...partial }
  }
  const transcript: AgentMessage[] = [
    msg('u1', { role: 'user', content: 'Fix it', partType: 'text' }),
    msg('r1', { partType: 'reasoning', content: 'Plan the fix' }, 1),
    msg('t1', { partType: 'tool', content: 'Read', tool: { name: 'Read', status: 'completed', title: 'src/app.ts' } }, 2),
    msg('t2', { partType: 'tool', content: 'Bash', tool: { name: 'Bash', status: 'completed', title: 'pnpm test' } }, 72),
    msg('a1', { partType: 'text', content: 'Done' }, 73)
  ]

  function firstBlock(messages: AgentMessage[]) {
    const item = groupActivity(messages).find((entry) => entry.type === 'activity')
    if (!item || item.type !== 'activity') throw new Error('expected a block')
    return item.block
  }

  it('starts collapsed with a "Worked for" summary and opens to show the steps', () => {
    const onOpenChange = vi.fn()
    const block = firstBlock(transcript)
    const { rerender } = render(<ActivityBlockView block={block} open={false} onOpenChange={onOpenChange} running={false} />)

    const header = screen.getByRole('button', { name: /Worked for 1m 12s · 2 steps · 1 file read · 1 command/ })
    expect(header.getAttribute('aria-expanded')).toBe('false')
    expect(screen.queryByText('Thinking')).toBeNull()

    fireEvent.click(header)
    expect(onOpenChange).toHaveBeenCalledWith(block.id, true)

    rerender(<ActivityBlockView block={block} open onOpenChange={onOpenChange} running={false} />)
    expect(screen.getByText('Thinking')).toBeTruthy()
    expect(screen.getByRole('button', { name: /Bash pnpm test/ })).toBeTruthy()
  })

  it('shows the live summary while running', () => {
    const block = firstBlock([
      ...transcript.slice(0, 3),
      msg('n1', { partType: 'text', content: 'Running the **tests**' }, 3),
      msg('t2', { partType: 'tool', content: 'Bash', tool: { name: 'Bash', status: 'running' } }, 4),
      msg('n2', { partType: 'text', content: 'Tests are still running' }, 5)
    ])
    render(<ActivityBlockView block={block} open={false} onOpenChange={vi.fn()} running />)
    expect(screen.getByRole('button', { name: /Running the tests · 2 steps so far/ })).toBeTruthy()
  })

  it('shows child agent tools in the running step count', () => {
    const block = firstBlock([
      transcript[0],
      msg('agent', { partType: 'tool', content: 'Agent', tool: { name: 'Agent', status: 'running' } }, 1),
      msg('child', {
        partType: 'task_progress',
        taskProgress: { taskId: 'child-1', status: 'running', description: 'Fix bug', usage: { total_tokens: 5000, tool_uses: 86, duration_ms: 720000 } }
      }, 2)
    ])
    render(<ActivityBlockView block={block} open={false} onOpenChange={vi.fn()} running />)
    expect(screen.getByRole('button', { name: /Working… · 87 steps so far/ })).toBeTruthy()
  })

  it('keeps an unrecovered failure visible while collapsed', () => {
    const onOpenChange = vi.fn()
    const block = firstBlock([
      transcript[0],
      msg('t1', { partType: 'tool', content: 'Bash', tool: { name: 'Bash', status: 'error', error: 'Error: exit code 1' } }, 1)
    ])
    render(<ActivityBlockView block={block} open={false} onOpenChange={onOpenChange} running={false} />)
    expect(screen.getByTestId('activity-failure').textContent).toContain('Bash: exit code 1')
    fireEvent.click(screen.getByRole('button', { name: 'Details' }))
    expect(onOpenChange).toHaveBeenCalledWith(block.id, true)
  })
})
