import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { render, cleanup, act } from '@testing-library/react'
import { useRef } from 'react'
import { useMarkReviewSeen } from './use-mark-review-seen'
import { useTaskStore } from '@/stores/task-store'
import { TaskStatus, type WorkfloTask } from '@/types'
import { REVIEW_SEEN_DWELL_MS } from '@shared/review-seen'

const task = { id: 't1', status: TaskStatus.ReadyForReview, review_entered_at: '2026-01-02T00:00:00.000Z', review_seen_at: null } as unknown as WorkfloTask

function Probe({ rect }: { rect: Partial<DOMRect> }) {
  const ref = useRef<HTMLDivElement>(null)
  useMarkReviewSeen(task, ref)
  return (
    <div
      ref={(el) => {
        if (el) el.getBoundingClientRect = () => ({ left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0, ...rect }) as DOMRect
        ;(ref as { current: HTMLDivElement | null }).current = el
      }}
    />
  )
}

describe('useMarkReviewSeen visibility', () => {
  const markReviewSeen = vi.fn(async () => {})
  beforeEach(() => {
    vi.useFakeTimers()
    vi.spyOn(document, 'hasFocus').mockReturnValue(true)
    Object.defineProperty(window, 'innerWidth', { value: 1000, configurable: true })
    Object.defineProperty(window, 'innerHeight', { value: 800, configurable: true })
    useTaskStore.setState({ markReviewSeen })
    markReviewSeen.mockClear()
  })
  afterEach(() => {
    cleanup()
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('marks a task seen once it has been on screen for the dwell time', () => {
    render(<Probe rect={{ left: 100, top: 100, right: 600, bottom: 500, width: 500, height: 400 }} />)
    act(() => { vi.advanceTimersByTime(REVIEW_SEEN_DWELL_MS + 10) })
    expect(markReviewSeen).toHaveBeenCalledWith('t1')
  })

  it('does not mark a task whose view is mounted but panned off screen', () => {
    render(<Probe rect={{ left: 1200, top: 100, right: 1700, bottom: 500, width: 500, height: 400 }} />)
    act(() => { vi.advanceTimersByTime(REVIEW_SEEN_DWELL_MS * 5) })
    expect(markReviewSeen).not.toHaveBeenCalled()
  })

  it('does not mark a task that only peeks in at the edge', () => {
    render(<Probe rect={{ left: 950, top: 100, right: 1450, bottom: 500, width: 500, height: 400 }} />)
    act(() => { vi.advanceTimersByTime(REVIEW_SEEN_DWELL_MS * 5) })
    expect(markReviewSeen).not.toHaveBeenCalled()
  })

  it('does not mark a canvas task while the unread overview covers the canvas, and does once it closes', () => {
    const root = document.createElement('div')
    root.setAttribute('data-canvas-root', 'true')
    const overlay = document.createElement('div')
    overlay.setAttribute('data-canvas-unread-overview', 'open')
    root.appendChild(overlay)
    document.body.appendChild(root)
    try {
      render(<Probe rect={{ left: 100, top: 100, right: 600, bottom: 500, width: 500, height: 400 }} />, { container: root.appendChild(document.createElement('div')) })
      act(() => { vi.advanceTimersByTime(REVIEW_SEEN_DWELL_MS * 3) })
      expect(markReviewSeen).not.toHaveBeenCalled()
      overlay.remove()
      act(() => { vi.advanceTimersByTime(REVIEW_SEEN_DWELL_MS + 10) })
      expect(markReviewSeen).toHaveBeenCalledWith('t1')
    } finally {
      root.remove()
    }
  })
})
