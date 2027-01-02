import { describe, it, expect } from 'vitest'
import {
  classifyPanels,
  planContentModes,
  prewarmCandidates,
  keepAliveForDevice,
  CONTENT_LOD_ZOOM,
  CONTENT_LOD_EXIT_ZOOM,
  type PanelGeometry,
} from './canvas-content-plan'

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

describe('level-of-detail hysteresis', () => {
  const input = (zoom: number, wasDetailed: boolean) => ({ visibility: { onScreen: ['a'], nearby: [] }, zoom, panelIds: ['a'], wasDetailed, mountsPerStep: 2 })

  it('enters detail at the LOD zoom and leaves it only below the exit zoom', () => {
    expect(planContentModes([], input(CONTENT_LOD_ZOOM - 0.01, false)).detailed).toBe(false)
    expect(planContentModes([], input(CONTENT_LOD_ZOOM, false)).detailed).toBe(true)
    // Wobbling just under the threshold while detailed keeps the full views shown.
    const between = planContentModes(['a'], input((CONTENT_LOD_ZOOM + CONTENT_LOD_EXIT_ZOOM) / 2, true))
    expect(between.detailed).toBe(true)
    expect(between.modes.a).toBe('live')
    expect(planContentModes(['a'], input(CONTENT_LOD_EXIT_ZOOM - 0.01, true)).detailed).toBe(false)
  })
})

describe('prewarm', () => {
  const panels = [panel('centre', 0, 0, 400, 300), panel('far', 20000, 0, 400, 300)]

  it('lists the panels that will be on screen at the LOD zoom, around the same centre', () => {
    // At zoom 0.3 centred on 'centre'.
    const v = vp(400 - 200 * 0.3, 300 - 150 * 0.3, 0.3)
    expect(prewarmCandidates(panels, v, 800, 600)).toEqual(['centre'])
  })

  it('is empty when detailed already or zoomed far out', () => {
    expect(prewarmCandidates(panels, vp(0, 0, CONTENT_LOD_ZOOM), 800, 600)).toEqual([])
    expect(prewarmCandidates(panels, vp(0, 0, 0.1), 800, 600)).toEqual([])
  })

  it('mounts prewarmed panels hidden (warm) while zoomed out', () => {
    const plan = planContentModes([], { visibility: { onScreen: ['centre'], nearby: [] }, zoom: 0.3, panelIds: ['centre', 'far'], prewarm: ['centre'], mountsPerStep: 2 })
    expect(plan.modes).toEqual({ centre: 'warm', far: 'cold' })
    expect(plan.detailed).toBe(false)
  })
})

describe('keepAliveForDevice', () => {
  it('keeps fewer hidden full views on low-memory devices', () => {
    expect(keepAliveForDevice(16)).toBe(8)
    expect(keepAliveForDevice(8)).toBe(8)
    expect(keepAliveForDevice(4)).toBe(4)
    expect(keepAliveForDevice(2)).toBe(2)
    expect(keepAliveForDevice(undefined)).toBe(6)
  })
})
