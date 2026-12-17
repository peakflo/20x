import { describe, expect, it } from 'vitest'
import { shouldFollowTranscriptScroll } from './transcript-scroll'

describe('shouldFollowTranscriptScroll', () => {
  it('keeps following when streaming grows the content without an upward scroll', () => {
    expect(shouldFollowTranscriptScroll(true, 400, 400, 180, 100)).toBe(true)
    expect(shouldFollowTranscriptScroll(true, 400, 450, 130, 100)).toBe(true)
  })

  it('respects small upward scrolls inside the bottom threshold, even during streaming', () => {
    expect(shouldFollowTranscriptScroll(true, 400, 364, 36, 100)).toBe(false)
    expect(shouldFollowTranscriptScroll(false, 364, 364, 56, 100)).toBe(false)
    expect(shouldFollowTranscriptScroll(false, 364, 380, 40, 100)).toBe(true)
    // Content can shrink and clamp the viewport to the bottom.
    expect(shouldFollowTranscriptScroll(true, 400, 350, 0, 100)).toBe(true)
  })

  it('stops following after the user scrolls up and resumes at the bottom', () => {
    expect(shouldFollowTranscriptScroll(true, 400, 250, 330, 100)).toBe(false)
    expect(shouldFollowTranscriptScroll(false, 250, 300, 280, 100)).toBe(false)
    expect(shouldFollowTranscriptScroll(false, 300, 480, 100, 100)).toBe(false)
    expect(shouldFollowTranscriptScroll(false, 480, 481, 99, 100)).toBe(true)
  })
})
