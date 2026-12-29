import { describe, it, expect, vi } from 'vitest'
import { createContentModeStore, writeContentState, CANVAS_CONTENT_STATE_ATTR } from './canvas-content-store'

describe('content mode store', () => {
  it('tells mode listeners every change and mount listeners only cold <-> mounted', () => {
    const store = createContentModeStore()
    const mode = vi.fn()
    const mount = vi.fn()
    store.subscribeMode('a', mode)
    store.subscribeMount('a', mount)

    store.apply({ a: 'warm' })
    store.apply({ a: 'live' })
    store.apply({ a: 'warm' })
    store.apply({ a: 'cold' }, true)

    expect(mode.mock.calls.map((c) => c[0])).toEqual(['warm', 'live', 'warm', 'cold'])
    expect(mount.mock.calls).toEqual([[true, false], [false, true]])
    expect(store.getMode('a')).toBe('cold')
    expect(store.isMounted('a')).toBe(false)
  })

  it('reports cold to the mode listener of a panel dropped from the plan', () => {
    const store = createContentModeStore()
    const mode = vi.fn()
    store.apply({ a: 'live' })
    store.subscribeMode('a', mode)
    store.apply({})
    expect(mode).toHaveBeenCalledWith('cold')
  })

  it('counts transition mounts until the panel commits them; urgent mounts are not counted', () => {
    const store = createContentModeStore()
    store.subscribeMount('a', () => {})
    store.subscribeMount('b', () => {})
    store.apply({ a: 'warm', b: 'cold' })
    expect(store.uncommittedMounts()).toBe(1)
    store.markCommitted('a')
    expect(store.uncommittedMounts()).toBe(0)

    store.apply({ a: 'warm', b: 'live' }, true)
    expect(store.uncommittedMounts()).toBe(0)
  })

  it('does not wait for panels nobody renders', () => {
    const store = createContentModeStore()
    store.apply({ ghost: 'live' })
    expect(store.uncommittedMounts()).toBe(0)
  })

  it('stops waiting when a pending mount is cancelled', () => {
    const store = createContentModeStore()
    store.subscribeMount('a', () => {})
    store.apply({ a: 'warm' })
    store.apply({ a: 'cold' })
    expect(store.uncommittedMounts()).toBe(0)
  })

  it('unsubscribes and resets', () => {
    const store = createContentModeStore()
    const mode = vi.fn()
    const off = store.subscribeMode('a', mode)
    off()
    store.apply({ a: 'live' })
    expect(mode).not.toHaveBeenCalled()
    store.reset()
    expect(store.getMode('a')).toBeUndefined()
  })

  it('writes the mode as a DOM attribute', () => {
    const el = document.createElement('div')
    writeContentState(el, 'warm')
    expect(el.getAttribute(CANVAS_CONTENT_STATE_ATTR)).toBe('warm')
    writeContentState(el, undefined)
    expect(el.hasAttribute(CANVAS_CONTENT_STATE_ATTR)).toBe(false)
  })
})
