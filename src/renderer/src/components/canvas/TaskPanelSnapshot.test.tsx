import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { render, cleanup, fireEvent, act } from '@testing-library/react'
import { TaskPanelSnapshot, snapshotLooksStale } from './TaskPanelSnapshot'
import { clearSnapshotStore, recordSnapshot, setSnapshotApi, requestSnapshotInfo, flushSnapshotRequests } from './canvas-snapshot-store'
import { useTaskStore } from '@/stores/task-store'
import { useCanvasStore } from '@/stores/canvas-store'
import { TaskStatus, type WorkfloTask } from '@/types'
import type { CanvasSnapshotRecord } from '@/types/electron'

const rec = (over: Partial<CanvasSnapshotRecord> = {}): CanvasSnapshotRecord => ({
  taskId: 't1', version: 'u1#0', url: 'canvas-snapshot://img/a.webp', width: 200, height: 100, captureZoom: 1,
  panelWidth: 1020, panelHeight: 780, file: 'a', bytes: 1, capturedAt: 1, ...over,
})

function setTask(over: Partial<WorkfloTask> = {}) {
  useTaskStore.setState({ tasks: [{ id: 't1', title: 'T', status: TaskStatus.ReadyForReview, updated_at: 'u1', ...over } as WorkfloTask] })
}

describe('TaskPanelSnapshot', () => {
  beforeEach(() => {
    clearSnapshotStore()
    setSnapshotApi({ list: async () => ({ t1: { version: 'u1#0', snapshot: null } }) })
    setTask()
  })
  afterEach(() => {
    cleanup()
    setSnapshotApi(undefined)
    clearSnapshotStore()
  })

  const view = (w = 1020, h = 780) => render(<TaskPanelSnapshot taskId="t1" panelId="p1" panelWidth={w} panelHeight={h} />)

  it('renders nothing without a snapshot', () => {
    const { container } = view()
    expect(container.querySelector('[data-canvas-snapshot]')).toBeNull()
  })

  it('shows the image, marks it loaded once decoded, and is not stale for the current version', async () => {
    const { container } = view()
    await act(async () => { await flushSnapshotRequests() })
    act(() => recordSnapshot('t1', rec()))
    const img = container.querySelector('img')!
    expect(img.getAttribute('src')).toBe('canvas-snapshot://img/a.webp')
    const el = container.querySelector('[data-canvas-snapshot]')!
    expect(el.hasAttribute('data-canvas-snapshot-loaded')).toBe(false)
    fireEvent.load(img)
    expect(el.hasAttribute('data-canvas-snapshot-loaded')).toBe(true)
    expect(el.getAttribute('data-canvas-snapshot-stale')).toBeNull()
  })

  it('marks the image outdated when the task changed, is running, or the panel was resized', async () => {
    act(() => recordSnapshot('t1', rec()))
    const { container, rerender } = view()
    setTask({ updated_at: 'u2' })
    requestSnapshotInfo('t1', 'u2')
    setSnapshotApi({ list: async () => ({ t1: { version: 'u2#0', snapshot: rec() } }) })
    await act(async () => { await flushSnapshotRequests() })
    expect(container.querySelector('[data-canvas-snapshot-stale="true"]')).toBeTruthy()
    expect(container.textContent).toContain('outdated')

    expect(snapshotLooksStale({ stale: false, running: true, resized: false })).toBe(true)
    expect(snapshotLooksStale({ stale: false, running: false, resized: true })).toBe(true)
    expect(snapshotLooksStale({ stale: false, running: false, resized: false })).toBe(false)
    rerender(<TaskPanelSnapshot taskId="t1" panelId="p1" panelWidth={500} panelHeight={780} />)
    expect(container.querySelector('[data-canvas-snapshot-stale="true"]')).toBeTruthy()
  })

  it('a click on the image selects the panel (which mounts its live view)', () => {
    act(() => recordSnapshot('t1', rec()))
    useCanvasStore.setState({ selectedPanelId: null })
    const { container } = view()
    fireEvent.mouseDown(container.querySelector('[data-canvas-snapshot]')!, { button: 0 })
    expect(useCanvasStore.getState().selectedPanelId).toBe('p1')
  })
})
