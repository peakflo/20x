import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, renderHook } from '@testing-library/react'
import { useInView } from './use-in-view'

type Callback = (entries: Array<{ isIntersecting: boolean; intersectionRatio: number }>) => void
const observers: Array<{ callback: Callback; options: IntersectionObserverInit | undefined }> = []

class FakeObserver {
  constructor(callback: Callback, options?: IntersectionObserverInit) {
    observers.push({ callback, options })
  }
  observe = vi.fn()
  disconnect = vi.fn()
}

function attach(bottomInset?: number) {
  const root = { current: document.createElement('div') }
  const { result } = renderHook(() => useInView(root, bottomInset))
  act(() => result.current[0](document.createElement('div')))
  return { result, options: observers[observers.length - 1].options, root }
}

describe('useInView', () => {
  afterEach(() => {
    observers.length = 0
    vi.unstubAllGlobals()
  })

  it('observes the whole root by default', () => {
    vi.stubGlobal('IntersectionObserver', FakeObserver)
    const { options, root } = attach()
    expect(options).toEqual({ root: root.current, rootMargin: '0px 0px -0px 0px' })
  })

  it('ends the visible area above a floating bar when given a bottom inset', () => {
    vi.stubGlobal('IntersectionObserver', FakeObserver)
    expect(attach(64).options?.rootMargin).toBe('0px 0px -64px 0px')
  })

  it('reads the latest intersection and false once the node is removed', () => {
    vi.stubGlobal('IntersectionObserver', FakeObserver)
    const { result } = attach(64)
    expect(result.current[1]).toBe(false)
    act(() => observers[observers.length - 1].callback([{ isIntersecting: true, intersectionRatio: 0.4 }]))
    expect(result.current[1]).toBe(true)
    act(() => result.current[0](null))
    expect(result.current[1]).toBe(false)
  })
})
