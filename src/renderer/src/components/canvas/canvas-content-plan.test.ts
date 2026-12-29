import { describe, it, expect } from 'vitest'
import { classifyPanels, planContentModes, CONTENT_LOD_ZOOM, type PanelGeometry } from './canvas-content-plan'

const panel = (id: string, x: number, y = 0, width = 400, height = 300): PanelGeometry => ({ id, x, y, width, height })
const vp = (x = 0, y = 0, zoom = 1) => ({ x, y, zoom })

describe('classifyPanels', () => {
  it('splits on-screen panels from the overscan band and drops far ones', () => {
    const panels = [panel('far', 5000), panel('near', 900), panel('on', 100)]
    const v = classifyPanels(panels, vp(), 800, 600, 0.5)
    expect(v.onScreen).toEqual(['on'])
    expect(v.nearby).toEqual(['near'])
  })

  it('orders panels by distance to the viewport centre', () => {
    const panels = [panel('edge', 700), panel('centre', 200, 150)]
    expect(classifyPanels(panels, vp(), 800, 600).onScreen).toEqual(['centre', 'edge'])
  })

  it('uses screen space, so zooming out brings far panels on screen', () => {
    const panels = [panel('far', 3000)]
    expect(classifyPanels(panels, vp(), 800, 600).onScreen).toEqual([])
    expect(classifyPanels(panels, vp(0, 0, 0.2), 800, 600).onScreen).toEqual(['far'])
  })

  it('returns nothing before the container is measured', () => {
    expect(classifyPanels([panel('a', 0)], vp(), 0, 0)).toEqual({ onScreen: [], nearby: [] })
  })
})

describe('planContentModes', () => {
  const ids = ['a', 'b', 'c', 'd', 'e']

  it('mounts a limited batch per step, on-screen panels first, and reports pending work', () => {
    const plan = planContentModes([], { visibility: { onScreen: ['a', 'b', 'c'], nearby: ['d'] }, zoom: 1, panelIds: ids, mountsPerStep: 2 })
    expect(plan.modes).toMatchObject({ a: 'live', b: 'live', c: 'cold', d: 'cold', e: 'cold' })
    expect(plan.pending).toBe(true)

    const next = planContentModes(plan.mounted, { visibility: { onScreen: ['a', 'b', 'c'], nearby: ['d'] }, zoom: 1, panelIds: ids, mountsPerStep: 2 })
    expect(next.modes).toMatchObject({ a: 'live', b: 'live', c: 'live', d: 'warm' })
    expect(next.pending).toBe(false)
  })

  it('keeps recently wanted views mounted but hidden, up to the keep-alive budget', () => {
    let mounted = planContentModes([], { visibility: { onScreen: ['a', 'b'], nearby: [] }, zoom: 1, panelIds: ids }).mounted
    mounted = planContentModes(mounted, { visibility: { onScreen: ['c'], nearby: [] }, zoom: 1, panelIds: ids, keepAlive: 2 }).mounted
    const plan = planContentModes(mounted, { visibility: { onScreen: ['c'], nearby: [] }, zoom: 1, panelIds: ids, keepAlive: 2 })
    // a was wanted least recently and is evicted; b stays warm.
    expect(plan.modes).toMatchObject({ a: 'cold', b: 'warm', c: 'live' })
  })

  it('never evicts a wanted panel, even beyond the keep-alive budget', () => {
    let mounted: string[] = []
    for (let i = 0; i < 5; i++) {
      mounted = planContentModes(mounted, { visibility: { onScreen: ids, nearby: [] }, zoom: 1, panelIds: ids, keepAlive: 1 }).mounted
    }
    expect(mounted.sort()).toEqual([...ids].sort())
  })

  it('shows previews below the readable zoom and mounts nothing new there', () => {
    const live = planContentModes([], { visibility: { onScreen: ['a'], nearby: [] }, zoom: 1, panelIds: ids })
    const zoomedOut = planContentModes(live.mounted, { visibility: { onScreen: ['a', 'b'], nearby: [] }, zoom: CONTENT_LOD_ZOOM - 0.01, panelIds: ids })
    expect(zoomedOut.modes).toMatchObject({ a: 'warm', b: 'cold' })
    expect(zoomedOut.pending).toBe(false)
  })

  it('keeps the selected task live anywhere and at any zoom', () => {
    const plan = planContentModes([], { visibility: { onScreen: [], nearby: [] }, zoom: 0.1, pinnedId: 'e', panelIds: ids, mountsPerStep: 0 })
    expect(plan.modes.e).toBe('live')
  })

  it('drops panels that no longer exist', () => {
    const plan = planContentModes(['gone', 'a'], { visibility: { onScreen: ['a'], nearby: [] }, zoom: 1, panelIds: ['a'] })
    expect(plan.mounted).toEqual(['a'])
    expect(Object.keys(plan.modes)).toEqual(['a'])
  })
})
