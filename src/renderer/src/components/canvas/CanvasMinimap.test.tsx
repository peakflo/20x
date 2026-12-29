import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { render, cleanup, fireEvent, act } from '@testing-library/react'
import { CanvasMinimap } from './CanvasMinimap'
import { useCanvasStore, type CanvasPanelData } from '@/stores/canvas-store'
import { setLiveViewport } from '@/stores/canvas-live-viewport'
import { useDrawingStore } from '@/stores/drawing-store'
import type { DrawingObject } from './drawing/types'
import { useTaskStore } from '@/stores/task-store'
import { TaskStatus, type WorkfloTask } from '@/types'
import { CANVAS_UNSEEN_REVIEW_MINI_FILL, CANVAS_TASK_STATUS_STYLES } from './canvas-status-style'

const makePanel = (over: Partial<CanvasPanelData> = {}): CanvasPanelData => ({
  id: 'panel-1',
  type: 'task',
  title: 'Task',
  x: 0,
  y: 0,
  width: 200,
  height: 150,
  zIndex: 1,
  ...over,
})

const figureBase = {
  x: 100,
  y: 100,
  width: 100,
  height: 60,
  stroke: '#3b82f6',
  strokeWidth: 2,
  fill: null,
  opacity: 1,
  zIndex: 1,
}

const makeRectFigure = (id: string, over: Partial<typeof figureBase> = {}): DrawingObject =>
  ({ ...figureBase, id, type: 'rectangle', ...over })

const makeTextFigure = (id: string, over: Partial<typeof figureBase> = {}): DrawingObject => ({
  ...figureBase,
  id,
  type: 'text',
  text: 'Hi',
  fontSize: 18,
  fontFamily: 'sans',
  fontWeight: 400,
  textAlign: 'left',
  ...over,
})

const makeLineFigure = (id: string, over: Partial<typeof figureBase> = {}): DrawingObject =>
  ({ ...figureBase, id, type: 'line', direction: 'se', ...over })

describe('CanvasMinimap', () => {
  beforeEach(() => {
    useCanvasStore.setState({
      viewport: { x: 0, y: 0, zoom: 1 },
      panels: [],
      edges: [],
    })
    useDrawingStore.setState({ objects: [] })
  })

  afterEach(cleanup)

  it('renders nothing when there are no panels and no figures', () => {
    const { container } = render(<CanvasMinimap containerWidth={800} containerHeight={600} />)
    expect(container.querySelector('svg')).toBeNull()
  })

  it('shows the minimap and renders figures when there are no panels', () => {
    useDrawingStore.setState({ objects: [makeRectFigure('f1')] })
    const { container } = render(<CanvasMinimap containerWidth={800} containerHeight={600} />)
    expect(container.querySelector('svg')).toBeTruthy()
    const figRect = [...container.querySelectorAll('rect')].find(
      (r) => r.getAttribute('stroke') === '#3b82f6'
    )
    expect(figRect).toBeTruthy()
  })

  it('renders text figures as faint blocks in the text color', () => {
    useDrawingStore.setState({ objects: [makeTextFigure('f1')] })
    const { container } = render(<CanvasMinimap containerWidth={800} containerHeight={600} />)
    const textRect = [...container.querySelectorAll('rect')].find(
      (r) => r.getAttribute('fill') === '#3b82f6' && r.getAttribute('opacity') === '0.3'
    )
    expect(textRect).toBeTruthy()
  })

  it('renders line figures as lines', () => {
    useDrawingStore.setState({ objects: [makeLineFigure('f1')] })
    const { container } = render(<CanvasMinimap containerWidth={800} containerHeight={600} />)
    const line = [...container.querySelectorAll('line')].find(
      (l) => l.getAttribute('stroke') === '#3b82f6'
    )
    expect(line).toBeTruthy()
  })

  it('includes figures in the map bounds (figures far from panels stay visible)', () => {
    useCanvasStore.setState({ panels: [makePanel()] })
    useDrawingStore.setState({
      objects: [makeRectFigure('f1', { x: 2000, y: 1500 })],
    })
    const { container } = render(<CanvasMinimap containerWidth={800} containerHeight={600} />)
    const figRect = [...container.querySelectorAll('rect')].find(
      (r) => r.getAttribute('stroke') === '#3b82f6'
    ) as SVGRectElement
    expect(figRect).toBeTruthy()
    const x = Number(figRect.getAttribute('x'))
    const y = Number(figRect.getAttribute('y'))
    // Inside the minimap's inner area (12px padding on all sides)
    expect(x).toBeGreaterThanOrEqual(12)
    expect(x).toBeLessThanOrEqual(180 - 12)
    expect(y).toBeGreaterThanOrEqual(12)
    expect(y).toBeLessThanOrEqual(120 - 12)
  })

  /** Emulate InfiniteCanvas re-publishing the live viewport after a store write. */
  const syncLiveViewport = () => setLiveViewport(useCanvasStore.getState().viewport)

  it('zoom buttons zoom around the container center, keeping it fixed', () => {
    // Pan so the canvas origin is nowhere near the container center.
    useCanvasStore.setState({ panels: [makePanel()], viewport: { x: 120, y: 90, zoom: 1 } })
    syncLiveViewport()
    const { container } = render(<CanvasMinimap containerWidth={800} containerHeight={600} />)

    const clickZoom = (title: string) => {
      const btn = [...container.querySelectorAll('button')].find(
        (b) => b.getAttribute('title') === title
      )
      expect(btn).toBeTruthy()
      fireEvent.click(btn!)
      syncLiveViewport()
    }

    clickZoom('Zoom in (Ctrl+=)')
    let vp = useCanvasStore.getState().viewport
    expect(vp.zoom).toBeCloseTo(1.2)
    // The canvas point under the container center (400, 300) must not move.
    expect((400 - vp.x) / vp.zoom).toBeCloseTo(280)
    expect((300 - vp.y) / vp.zoom).toBeCloseTo(210)

    clickZoom('Zoom out (Ctrl+-)')
    vp = useCanvasStore.getState().viewport
    expect(vp.zoom).toBeCloseTo(1)
    expect((400 - vp.x) / vp.zoom).toBeCloseTo(280)
    expect((300 - vp.y) / vp.zoom).toBeCloseTo(210)
  })

  it('zoom slider keeps the container center fixed', () => {
    useCanvasStore.setState({ panels: [makePanel()], viewport: { x: 120, y: 90, zoom: 1 } })
    const { container } = render(<CanvasMinimap containerWidth={800} containerHeight={600} />)
    const slider = container.querySelector('input[type="range"]') as HTMLInputElement
    expect(slider).toBeTruthy()

    fireEvent.change(slider, { target: { value: '200' } })
    const vp = useCanvasStore.getState().viewport
    expect(vp.zoom).toBe(2)
    expect((400 - vp.x) / vp.zoom).toBeCloseTo(280)
    expect((300 - vp.y) / vp.zoom).toBeCloseTo(210)
  })

  it('keeps a map drag inside its bounds', () => {
    useCanvasStore.setState({ panels: [makePanel()] })
    const { container } = render(<CanvasMinimap containerWidth={800} containerHeight={600} />)
    const svg = container.querySelector('svg.cursor-crosshair') as SVGSVGElement

    fireEvent.mouseDown(svg, { clientX: 10000, clientY: 10000 })
    const viewport = useCanvasStore.getState().viewport
    expect(Math.abs(viewport.x)).toBeLessThan(5000)
    expect(Math.abs(viewport.y)).toBeLessThan(5000)
  })

  describe('review unseen state', () => {
    const reviewTask = (id: string, seenAt: string | null): WorkfloTask =>
      ({ id, title: id, status: TaskStatus.ReadyForReview, review_entered_at: '2026-01-02T00:00:00.000Z', review_seen_at: seenAt }) as WorkfloTask
    const rectFor = (container: HTMLElement, x: number) =>
      [...container.querySelectorAll('rect[data-review-seen]')].find((r) => Number(r.getAttribute('x')) === x)

    afterEach(() => useTaskStore.setState({ tasks: [] }))

    it('draws unseen review tasks in pink-400 and dims seen ones, and updates when marked seen', () => {
      useTaskStore.setState({ tasks: [reviewTask('t-unseen', null), reviewTask('t-seen', '2026-01-02T00:00:05.000Z')] })
      useCanvasStore.setState({
        panels: [
          makePanel({ id: 'p1', refId: 't-unseen', x: 0 }),
          makePanel({ id: 'p2', refId: 't-seen', x: 300 }),
        ],
      })
      const { container } = render(<CanvasMinimap containerWidth={800} containerHeight={600} />)

      const rects = [...container.querySelectorAll('rect[data-review-seen]')]
      const unseen = rects.find((r) => r.getAttribute('data-review-seen') === 'unseen')!
      const seen = rects.find((r) => r.getAttribute('data-review-seen') === 'seen')!
      expect(unseen.getAttribute('fill')).toBe(CANVAS_UNSEEN_REVIEW_MINI_FILL)
      expect(seen.getAttribute('fill')).toBe(CANVAS_TASK_STATUS_STYLES[TaskStatus.ReadyForReview].miniFill)
      expect(seen.getAttribute('fill')).not.toBe(unseen.getAttribute('fill'))
      expect(Number(seen.getAttribute('opacity'))).toBeLessThan(1)
      const unseenX = Number(unseen.getAttribute('x'))

      act(() => {
        useTaskStore.setState({ tasks: [reviewTask('t-unseen', '2026-01-02T00:00:09.000Z'), reviewTask('t-seen', '2026-01-02T00:00:05.000Z')] })
      })
      expect(rectFor(container, unseenX)?.getAttribute('data-review-seen')).toBe('seen')
      expect(container.querySelector(`rect[fill="${CANVAS_UNSEEN_REVIEW_MINI_FILL}"]`)).toBeNull()
    })
  })
})
