export function shouldFollowTranscriptScroll(
  wasFollowing: boolean,
  previousScrollTop: number,
  scrollTop: number,
  distanceFromBottom: number,
  bottomThreshold: number
): boolean {
  // Shrinking content can clamp the viewport to the bottom.
  if (distanceFromBottom <= 1) return true

  // Even a small upward scroll must pause follow. Streaming can increase
  // the distance without moving the viewport, so preserve the choice at rest.
  const movement = scrollTop - previousScrollTop
  if (movement < -1) return false
  return wasFollowing || (movement > 0 && distanceFromBottom < bottomThreshold)
}
