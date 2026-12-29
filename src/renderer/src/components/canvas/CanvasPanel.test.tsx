import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { render, cleanup, act, waitFor } from '@testing-library/react'
import { readFileSync } from 'fs'
import { resolve } from 'path'
import { canvasContentStore } from './canvas-content-store'
import { CanvasPanel } from './CanvasPanel'
import { useCanvasStore, type CanvasPanelData } from '@/stores/canvas-store'
import { useTaskStore } from '@/stores/task-store'
import { TaskStatus } from '@/types'
import type { WorkfloTask } from '@/types'
import { CANVAS_UNSEEN_REVIEW_TITLE_BG, CANVAS_SEEN_REVIEW_TITLE_TEXT } from './canvas-status-style'

// The embedded TaskWorkspace is irrelevant to the title bar.
vi.mock('./TaskPanelContent', () => ({ TaskPanelContent: () => null }))

const ENTERED_AT = '2026-01-02T00:00:00.000Z'

function makeTask(overrides: Partial<WorkfloTask> = {}): WorkfloTask {
  return {
    id: 'task-1',
    title: 'Review me',
    status: TaskStatus.ReadyForReview,
    review_entered_at: ENTERED_AT,
    review_seen_at: null,
    ...overrides,
  } as WorkfloTask
}

const panel: CanvasPanelData = {
  id: 'panel-1',
  type: 'task',
  title: 'Review me',
  refId: 'task-1',
  x: 0,
  y: 0,
  width: 400,
  height: 300,
  zIndex: 1,
} as CanvasPanelData

const unseenDot = (container: HTMLElement) => container.querySelector('[data-canvas-review-unseen="true"]')
const titleEl = (container: HTMLElement) => container.querySelector('[data-review-seen]') as HTMLElement | null

describe('CanvasPanel review unseen indicator', () => {
  beforeEach(() => {
    useCanvasStore.setState({ selectedPanelId: null, connectingFromId: null })
  })
  afterEach(() => {
    cleanup()
    useTaskStore.setState({ tasks: [] })
  })

  it('shows the unseen dot and a bolder title, then clears when the task is marked seen', () => {
    useTaskStore.setState({ tasks: [makeTask()] })
    const { container } = render(<CanvasPanel panel={panel} />)

    expect(unseenDot(container)).toBeTruthy()
    expect(titleEl(container)?.dataset.reviewSeen).toBe('unseen')
    expect(titleEl(container)?.className).toContain('font-semibold')

    act(() => {
      useTaskStore.setState({ tasks: [makeTask({ review_seen_at: '2026-01-02T00:00:05.000Z' })] })
    })

    expect(unseenDot(container)).toBeNull()
    expect(titleEl(container)?.dataset.reviewSeen).toBe('seen')
    expect(titleEl(container)?.className).toContain('font-medium')
  })

  it('tints the unseen title bar and mutes the title once seen', () => {
    useTaskStore.setState({ tasks: [makeTask()] })
    const { container } = render(<CanvasPanel panel={panel} />)
    const bar = () => container.querySelector('[data-canvas-title-bar="true"]') as HTMLElement
    expect(bar().className).toContain(CANVAS_UNSEEN_REVIEW_TITLE_BG)
    expect(titleEl(container)?.className).toContain('text-foreground')

    act(() => {
      useTaskStore.setState({ tasks: [makeTask({ review_seen_at: '2026-01-02T00:00:05.000Z' })] })
    })
    expect(bar().className).not.toContain(CANVAS_UNSEEN_REVIEW_TITLE_BG)
    expect(bar().className).toContain('bg-pink-500/10')
    expect(titleEl(container)?.className).toContain(CANVAS_SEEN_REVIEW_TITLE_TEXT)
  })

  it('shows the dot again when the task re-enters review after being seen', () => {
    useTaskStore.setState({ tasks: [makeTask({ review_seen_at: '2026-01-02T00:00:05.000Z' })] })
    const { container } = render(<CanvasPanel panel={panel} />)
    expect(unseenDot(container)).toBeNull()

    act(() => {
      useTaskStore.setState({
        tasks: [makeTask({ review_entered_at: '2026-01-03T00:00:00.000Z', review_seen_at: '2026-01-02T00:00:05.000Z' })],
      })
    })
    expect(unseenDot(container)).toBeTruthy()
  })

  it('shows no indicator for tasks outside review', () => {
    useTaskStore.setState({ tasks: [makeTask({ status: TaskStatus.AgentWorking, review_entered_at: null })] })
    const { container } = render(<CanvasPanel panel={panel} />)
    expect(unseenDot(container)).toBeNull()
    expect(titleEl(container)).toBeNull()
  })

  describe('content modes', () => {
    const content = (c: HTMLElement) => c.querySelector('[data-canvas-content-mounted]') as HTMLElement

    it('cold: shows the cheap preview and mounts no full view', () => {
      useTaskStore.setState({ tasks: [makeTask()] })
      const { container } = render(<CanvasPanel panel={panel} contentMode="cold" />)
      expect(content(container).dataset.canvasContentMounted).toBe('false')
      expect(container.querySelector('[data-canvas-preview="true"]')?.textContent).toContain('Review me')
    })

    it('warm: keeps the full view mounted but hidden behind the preview', () => {
      useTaskStore.setState({ tasks: [makeTask()] })
      const { container } = render(<CanvasPanel panel={panel} contentMode="warm" />)
      expect(content(container).dataset.canvasContentMounted).toBe('true')
      // globals.css hides the full view (content-visibility) from this attribute.
      expect(content(container).dataset.canvasContentState).toBe('warm')
      expect(container.querySelector('[data-canvas-full-view]')).toBeTruthy()
      expect(container.querySelector('[data-canvas-preview="true"]')).toBeTruthy()
    })

    it('live: shows the full view (the preview is hidden by CSS)', () => {
      useTaskStore.setState({ tasks: [makeTask()] })
      const { container } = render(<CanvasPanel panel={panel} contentMode="live" />)
      expect(content(container).dataset.canvasContentMounted).toBe('true')
      expect(content(container).dataset.canvasContentState).toBe('live')
      expect(container.querySelector('[data-canvas-full-view]')).toBeTruthy()
    })

    it('globals.css hides the warm full view and the live preview', () => {
      const css = readFileSync(resolve(__dirname, '../../styles/globals.css'), 'utf8').replace(/\s+/g, ' ')
      expect(css).toContain('[data-canvas-content-state="warm"] > [data-canvas-full-view] { content-visibility: hidden; }')
      expect(css).toContain('[data-canvas-content-state="live"] > [data-canvas-full-view] ~ [data-canvas-preview] { display: none; }')
    })

    describe('managed by the canvas content store', () => {
      afterEach(() => canvasContentStore.reset())

      it('mounts on cold -> warm, flips live/warm as a DOM attribute without re-rendering, unmounts on cold', () => {
        useTaskStore.setState({ tasks: [makeTask()] })
        const { container } = render(<CanvasPanel panel={panel} contentManaged />)
        expect(content(container).dataset.canvasContentMounted).toBe('false')

        act(() => { canvasContentStore.apply({ [panel.id]: 'warm' }, true) })
        expect(content(container).dataset.canvasContentMounted).toBe('true')
        expect(content(container).dataset.canvasContentState).toBe('warm')
        const full = container.querySelector('[data-canvas-full-view]')

        // live <-> warm: attribute only, same full view element.
        canvasContentStore.apply({ [panel.id]: 'live' })
        expect(content(container).dataset.canvasContentState).toBe('live')
        canvasContentStore.apply({ [panel.id]: 'warm' })
        expect(content(container).dataset.canvasContentState).toBe('warm')
        expect(container.querySelector('[data-canvas-full-view]')).toBe(full)

        act(() => { canvasContentStore.apply({ [panel.id]: 'cold' }, true) })
        expect(content(container).dataset.canvasContentMounted).toBe('false')
        expect(container.querySelector('[data-canvas-full-view]')).toBeNull()
      })

      it('reports a transition mount as committed once it renders', async () => {
        useTaskStore.setState({ tasks: [makeTask()] })
        const { container } = render(<CanvasPanel panel={panel} contentManaged />)
        act(() => { canvasContentStore.apply({ [panel.id]: 'warm' }) })
        await waitFor(() => expect(content(container).dataset.canvasContentMounted).toBe('true'))
        expect(canvasContentStore.uncommittedMounts()).toBe(0)
      })
    })
  })
})
