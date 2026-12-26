import { useCallback, useEffect, useRef, useState, type RefObject } from 'react'

/**
 * Whether the element is at least partly visible in its scroll container.
 * Attach the returned ref to the element. It reads false while the element is
 * not mounted, so a row the virtualizer has removed counts as out of view.
 * Without IntersectionObserver there is no way to tell, so it reads true.
 */
export function useInView(rootRef: RefObject<Element | null>): readonly [(node: HTMLElement | null) => void, boolean] {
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
    }, { root: rootRef.current })
    observer.observe(node)
    observerRef.current = observer
  }, [rootRef])

  useEffect(() => () => observerRef.current?.disconnect(), [])
  return [ref, inView] as const
}
