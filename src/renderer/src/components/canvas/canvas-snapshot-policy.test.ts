import { describe, it, expect } from 'vitest'
import { nearCentrePanels, needsLiveAtRest, snapshotTooBlurry, snapshotVisibility, type SnapshotPanelInfo } from './canvas-snapshot-policy'

const fresh: SnapshotPanelInfo = { fresh: true, captureZoom: 1, running: false }

describe('needsLiveAtRest', () => {
  it('waits while the snapshot state is unknown (the image or preview shows meanwhile)', () => {
    expect(needsLiveAtRest(undefined, 1)).toBe(false)
  })

  it('needs the live view without a fresh snapshot, for a running task, or past the capture zoom', () => {
    expect(needsLiveAtRest({ ...fresh, fresh: false }, 1)).toBe(true)
    expect(needsLiveAtRest({ ...fresh, running: true }, 1)).toBe(true)
    expect(needsLiveAtRest(fresh, 1.2)).toBe(true)
  })

  it('lets a fresh snapshot stand in at or below its capture zoom (with a little slack)', () => {
    expect(needsLiveAtRest(fresh, 1)).toBe(false)
    expect(needsLiveAtRest(fresh, 0.6)).toBe(false)
    expect(needsLiveAtRest(fresh, 1.05)).toBe(false)
  })

  it('counts a missing capture zoom as blurry', () => {
    expect(snapshotTooBlurry({ captureZoom: 0 }, 0.5)).toBe(true)
  })
})

describe('nearCentrePanels', () => {
  const vp = { x: 0, y: 0, zoom: 1 }
  it('lists the panel holding the centre and panels whose centre is close, nearest first, at most 2', () => {
    const panels = [
      { id: 'corner', x: 0, y: 0, width: 100, height: 100 },
      { id: 'centre', x: 300, y: 200, width: 200, height: 200 },
      { id: 'big', x: 0, y: 250, width: 800, height: 100 },
      { id: 'close', x: 450, y: 280, width: 60, height: 60 },
    ]
    expect(nearCentrePanels(panels, vp, 800, 600)).toEqual(['centre', 'big'])
    expect(nearCentrePanels(panels, vp, 800, 600, 4)).toEqual(['centre', 'big', 'close'])
  })

  it('returns nothing before the canvas is measured', () => {
    expect(nearCentrePanels([{ id: 'a', x: 0, y: 0, width: 10, height: 10 }], vp, 0, 0)).toEqual([])
  })
})

describe('snapshotVisibility', () => {
  const visibility = { onScreen: ['centre', 'edge', 'nosnap', 'running'], nearby: ['next'] }
  const info = (id: string): SnapshotPanelInfo | undefined => ({
    centre: fresh,
    edge: fresh,
    nosnap: { fresh: false, captureZoom: 0, running: false },
    running: { ...fresh, running: true },
  } as Record<string, SnapshotPanelInfo>)[id]

  it('at rest: near-centre panels plus panels whose image cannot stand in; nothing in the overscan band', () => {
    expect(snapshotVisibility({ visibility, nearCentre: ['centre'], info, zoom: 1, moving: false }))
      .toEqual({ onScreen: ['centre', 'nosnap', 'running'], nearby: [] })
  })

  it('while moving: near-centre panels with a fresh image show the image', () => {
    expect(snapshotVisibility({ visibility, nearCentre: ['centre'], info, zoom: 1, moving: true }))
      .toEqual({ onScreen: ['nosnap', 'running'], nearby: [] })
  })

  it('zoomed in past the capture zoom, every on-screen panel goes live at rest', () => {
    expect(snapshotVisibility({ visibility, nearCentre: [], info, zoom: 1.5, moving: false }).onScreen)
      .toEqual(['centre', 'edge', 'nosnap', 'running'])
  })
})
