import { useCallback, useEffect, useRef, useState, type RefObject } from 'react'

/**
 * Whether the element is at least partly visible in its scroll container.
 * Attach the returned ref to the element. It reads false while the element is
 * not mounted, so a row the virtualizer has removed counts as out of view.
 * Without IntersectionObserver there is no way to tell, so it reads true.
 *
 * `bottomInset` (px) ends the visible area that far above the bottom of the
 * root, for a root that continues behind a floating bar. It defaults to 0.
 */
export function useInView(
  rootRef: RefObject<Element | null>,
  bottomInset = 0
): readonly [(node: HTMLElement | null) => void, boolean] {
  const [inView, setInView] = useState(false)
  const observerRef = useRef<IntersectionObserver | null>(null)

  const ref = useCallback((node: HTMLElement | null) => {
    observerRef.current?.disconnect()
    observerRef.current = null
    if (!node) {
      setInView(false)
      return
    }
    if (typeof IntersectionObserver === 'undefined') {
      setInView(true)
      return
    }
    const observer = new IntersectionObserver((entries) => {
      const latest = entries[entries.length - 1]
      if (latest) setInView(latest.isIntersecting && latest.intersectionRatio > 0)
    }, { root: rootRef.current, rootMargin: `0px 0px -${Math.max(0, bottomInset)}px 0px` })
    observer.observe(node)
    observerRef.current = observer
  }, [rootRef, bottomInset])

  useEffect(() => () => observerRef.current?.disconnect(), [])
  return [ref, inView] as const
}
