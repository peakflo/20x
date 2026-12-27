import { describe, expect, it } from 'vitest'
import { pinTranscriptToBottom } from './use-transcript-viewport'

function viewport(scrollTop: number, scrollHeight = 1000, clientHeight = 400) {
  return { scrollTop, scrollHeight, clientHeight } as HTMLElement
}

describe('pinTranscriptToBottom', () => {
  it('moves a followed transcript to the bottom and records it as not user movement', () => {
    const el = viewport(300)
    const previous = { current: 300 }
    pinTranscriptToBottom(el, { current: true }, previous)
    expect(el.scrollTop).toBe(600)
    expect(previous.current).toBe(600)
  })

  it('leaves a transcript the user scrolled up alone', () => {
    const el = viewport(300)
    const previous = { current: 300 }
    pinTranscriptToBottom(el, { current: false }, previous)
    expect(el.scrollTop).toBe(300)
    expect(previous.current).toBe(300)
  })

  it('does nothing for a hidden or missing viewport', () => {
    const hidden = viewport(0, 1000, 0)
    pinTranscriptToBottom(hidden, { current: true }, { current: 0 })
    expect(hidden.scrollTop).toBe(0)
    expect(() => pinTranscriptToBottom(null, { current: true }, { current: 0 })).not.toThrow()
  })
})
