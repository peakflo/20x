import { describe, it, expect } from 'vitest'
import { heardPart, isReplyEcho } from './voice-lfm3-interruption'

const REPLY = 'The capital of France is Paris. It is known for its art, fashion and food.'

describe('heardPart', () => {
  it('keeps whole words, in proportion to the audio, once the length is known', () => {
    expect(heardPart(REPLY, 2500, 5000, true)).toBe('The capital of France is Paris. It is')
    expect(heardPart(REPLY, 5000, 5000, true)).toBe(REPLY)
  })

  it('does not count words that were generated but not yet spoken', () => {
    // All of the text is there, but only two seconds of audio were made.
    const heard = heardPart(REPLY, 1000, 2000, false)
    expect(heard).toBe('The capital of')
  })

  it('is empty when nothing was heard', () => {
    expect(heardPart(REPLY, 0, 5000, true)).toBe('')
    expect(heardPart('', 1000, 1000, false)).toBe('')
  })
})

describe('isReplyEcho', () => {
  it('recognises the reply, with a word misheard', () => {
    expect(isReplyEcho('Capital of France is Paris', REPLY)).toBe(true)
    expect(isReplyEcho('known for its heart fashion and food', REPLY)).toBe(true)
  })

  it('lets the user speak about the same thing', () => {
    expect(isReplyEcho('What is the capital of Japan?', REPLY)).toBe(false)
    expect(isReplyEcho('Is it known for its wine?', REPLY)).toBe(false)
    expect(isReplyEcho('Paris?', REPLY)).toBe(false)
    expect(isReplyEcho('stop', REPLY)).toBe(false)
  })
})
