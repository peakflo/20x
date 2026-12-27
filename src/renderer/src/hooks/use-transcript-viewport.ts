import { useLayoutEffect, type RefObject } from 'react'

/** Move a pinned transcript to the actual DOM bottom. */
export function pinTranscriptToBottom(
  viewport: HTMLElement | null,
  followingRef: RefObject<boolean>,
  previousScrollTopRef: RefObject<number>
): void {
  if (!viewport || !followingRef.current || !viewport.clientHeight) return
  viewport.scrollTop = viewport.scrollHeight - viewport.clientHeight
  // A taller viewport clamps scrollTop before reflow can grow the list.
  // This upward movement did not come from the user.
  previousScrollTopRef.current = viewport.scrollTop
}

/** A taller draft or a shorter panel can cover the last row without changing
 * the virtual list's size. Keep a pinned transcript at the actual DOM bottom. */
export function useTranscriptViewport(
  scrollRef: RefObject<HTMLDivElement | null>,
  followingRef: RefObject<boolean>,
  previousScrollTopRef: RefObject<number>,
  enabled: boolean
): void {
  useLayoutEffect(() => {
    const viewport = scrollRef.current
    if (!enabled || !viewport || typeof ResizeObserver === 'undefined') return

    const observer = new ResizeObserver(() => pinTranscriptToBottom(viewport, followingRef, previousScrollTopRef))
    observer.observe(viewport)
    return () => observer.disconnect()
  }, [enabled, followingRef, previousScrollTopRef, scrollRef])
}
