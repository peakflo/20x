export function shouldFollowTranscriptScroll(
  wasFollowing: boolean,
  previousScrollTop: number,
  scrollTop: number,
  distanceFromBottom: number,
  bottomThreshold: number
): boolean {
  if (distanceFromBottom < bottomThreshold) return true
  // New content can increase scrollHeight before the follow scroll runs. Only
  // an upward movement of the viewport represents leaving follow mode.
  return wasFollowing && scrollTop >= previousScrollTop - 1
}
