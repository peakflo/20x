import { describe, it, expect } from 'vitest'
import {
  OVERVIEW_GAP,
  OVERVIEW_HEADER,
  OVERVIEW_MAX_THUMB_WIDTH,
  OVERVIEW_THUMB_ASPECT,
  centredPanelRect,
  easeOverview,
  flipTransform,
  interpolateViewport,
  moveOverviewIndex,
  overviewGrid,
  panelScreenRect,
} from './unread-overview-layout'

describe('overviewGrid', () => {
  it('returns no cells for nothing to show or no room', () => {
    expect(overviewGrid(0, 1200, 800).cells).toEqual([])
    expect(overviewGrid(3, 0, 800).cells).toEqual([])
  })

  it('fits every preview inside the container below the header, with panel proportions', () => {
    for (const count of [1, 2, 5, 9, 17, 40]) {
      const { cells } = overviewGrid(count, 1400, 860)
      expect(cells).toHaveLength(count)
      for (const cell of cells) {
        expect(cell.x).toBeGreaterThanOrEqual(0)
        expect(cell.x + cell.width).toBeLessThanOrEqual(1400)
        expect(cell.y).toBeGreaterThanOrEqual(OVERVIEW_HEADER)
        expect(cell.y + cell.height).toBeLessThanOrEqual(860)
        expect(cell.width).toBeLessThanOrEqual(OVERVIEW_MAX_THUMB_WIDTH)
        expect(cell.height / cell.width).toBeCloseTo(OVERVIEW_THUMB_ASPECT, 5)
      }
    }
  })

  it('does not overlap previews and centres a short last row', () => {
    const { cols, cells } = overviewGrid(5, 1400, 860)
    expect(cols).toBe(3)
    for (let i = 0; i < cells.length; i++) {
      for (let j = i + 1; j < cells.length; j++) {
        const a = cells[i]
        const b = cells[j]
        const overlap = a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height
        expect(overlap).toBe(false)
      }
    }
    const lastRow = cells.slice(3)
    const left = lastRow[0].x
    const right = lastRow[1].x + lastRow[1].width
    expect((left + right) / 2).toBeCloseTo(700, 5)
    expect(lastRow[1].x - (lastRow[0].x + lastRow[0].width)).toBeCloseTo(OVERVIEW_GAP, 5)
  })
})

describe('moveOverviewIndex', () => {
  // 7 items in 3 columns:
  // 0 1 2
  // 3 4 5
  // 6
  it('wraps left/right and Tab through the list', () => {
    expect(moveOverviewIndex(0, 'left', 3, 7)).toBe(6)
    expect(moveOverviewIndex(6, 'right', 3, 7)).toBe(0)
    expect(moveOverviewIndex(2, 'next', 3, 7)).toBe(3)
    expect(moveOverviewIndex(3, 'previous', 3, 7)).toBe(2)
  })

  it('moves by rows and stops at the edges', () => {
    expect(moveOverviewIndex(4, 'up', 3, 7)).toBe(1)
    expect(moveOverviewIndex(1, 'up', 3, 7)).toBe(1)
    expect(moveOverviewIndex(1, 'down', 3, 7)).toBe(4)
    expect(moveOverviewIndex(3, 'down', 3, 7)).toBe(6)
    expect(moveOverviewIndex(6, 'down', 3, 7)).toBe(6)
  })

  it('drops into a short last row from a column it does not have', () => {
    expect(moveOverviewIndex(5, 'down', 3, 7)).toBe(6)
  })

  it('handles an empty list and a stale index', () => {
    expect(moveOverviewIndex(0, 'right', 3, 0)).toBe(-1)
    expect(moveOverviewIndex(9, 'right', 3, 4)).toBe(0)
  })
})

describe('FLIP geometry', () => {
  it('maps a panel to screen space with the viewport', () => {
    expect(panelScreenRect({ x: 100, y: 50, width: 1000, height: 800 }, { x: 10, y: 20, zoom: 0.5 }))
      .toEqual({ x: 60, y: 45, width: 500, height: 400 })
  })

  it('builds an invert transform that draws the grid cell at the panel', () => {
    const to = { x: 100, y: 100, width: 200, height: 150 }
    const from = { x: 0, y: 50, width: 400, height: 300 }
    expect(flipTransform(from, to)).toBe('translate(-100px, -50px) scale(2, 2)')
    expect(flipTransform(to, to)).toBe('translate(0px, 0px) scale(1, 1)')
  })

  it('centres a new panel in the view', () => {
    const rect = centredPanelRect({ x: 0, y: 0, zoom: 0.5 }, 1200, 800)
    expect(rect.x + rect.width / 2).toBeCloseTo(600)
    expect(rect.y + rect.height / 2).toBeCloseTo(400)
  })
})

describe('viewport flight', () => {
  it('eases from 0 to 1 monotonically', () => {
    expect(easeOverview(0)).toBe(0)
    expect(easeOverview(1)).toBe(1)
    let previous = 0
    for (let t = 0.05; t <= 1; t += 0.05) {
      const v = easeOverview(t)
      expect(v).toBeGreaterThanOrEqual(previous)
      previous = v
    }
    // Decelerating curve: well past halfway at the midpoint.
    expect(easeOverview(0.5)).toBeGreaterThan(0.7)
  })

  it('starts and ends exactly at the given viewports', () => {
    const from = { x: 0, y: 0, zoom: 0.2 }
    const to = { x: -3000, y: -900, zoom: 1 }
    expect(interpolateViewport(from, to, 0, 1200, 800)).toBe(from)
    expect(interpolateViewport(from, to, 1, 1200, 800)).toBe(to)
  })

  it('zooms on a log scale and moves the screen centre in a straight line', () => {
    const from = { x: 0, y: 0, zoom: 0.25 }
    const to = { x: -1000, y: -500, zoom: 1 }
    const mid = interpolateViewport(from, to, 0.5, 1000, 800)
    expect(mid.zoom).toBeCloseTo(0.5)
    const centre = (vp: { x: number; y: number; zoom: number }) => ({ x: (500 - vp.x) / vp.zoom, y: (400 - vp.y) / vp.zoom })
    const a = centre(from)
    const b = centre(to)
    const m = centre(mid)
    expect(m.x).toBeCloseTo((a.x + b.x) / 2)
    expect(m.y).toBeCloseTo((a.y + b.y) / 2)
  })
})
