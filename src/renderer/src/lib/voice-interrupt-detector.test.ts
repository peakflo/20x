import { describe, it, expect } from 'vitest'
import { VOICE_SAMPLE_RATE } from '@shared/voice'
import { ECHO_REFERENCE_RATE, InterruptDetector, downsample, echoMatch } from './voice-interrupt-detector'

/**
 * Hearing the user over LFM3's own voice. The signals are synthetic: a "voice"
 * is a pitch that glides, with its harmonics and syllables.
 */

const RATE = VOICE_SAMPLE_RATE
const BATCH = RATE / 10

function voice(seconds: number, pitch: number, level: number, seed = 1): Float32Array {
  const out = new Float32Array(Math.round(seconds * RATE))
  let phase = 0
  for (let i = 0; i < out.length; i++) {
    const t = i / RATE
    phase += (2 * Math.PI * pitch * (1 + 0.25 * Math.sin(2 * Math.PI * (0.7 + seed * 0.13) * t + seed))) / RATE
    const syllable = 0.55 + 0.45 * Math.sin(2 * Math.PI * (3 + seed * 0.3) * t + seed * 2)
    let sum = 0
    for (let h = 1; h <= 6; h++) sum += Math.sin(phase * h + h * seed) / h
    out[i] = sum * syllable * level
  }
  return out
}

let random = 1
function noise(ms: number, level: number, decayMs = Infinity): Float32Array {
  return new Float32Array(Math.round((ms * RATE) / 1000)).map((_, i) => {
    random = (random * 16807) % 2147483647
    return ((random / 2147483647) * 2 - 1) * level * Math.exp(-i / RATE / (decayMs / 1000))
  })
}

function mix(length: number, ...parts: Array<[Float32Array, number, number]>): Float32Array {
  const out = new Float32Array(length)
  for (const [signal, atMs, gain] of parts) {
    const at = Math.round((atMs * RATE) / 1000)
    for (let i = 0; i < signal.length && at + i < length; i++) out[at + i] += signal[i] * gain
  }
  return out
}

function pcm(samples: Float32Array): Uint8Array {
  const bytes = new Uint8Array(samples.length * 2)
  const view = new DataView(bytes.buffer)
  samples.forEach((v, i) => view.setInt16(i * 2, Math.round(Math.max(-1, Math.min(1, v)) * 32767), true))
  return bytes
}

/** Plays `speaker` while the microphone hears `mic`. Returns when it fired and what it gave. */
function listen(speaker: Float32Array, mic: Float32Array): { atMs: number; audio: Uint8Array } | null {
  let now = 0
  const detector = new InterruptDetector((ms) => {
    const out = new Float32Array((ms * RATE) / 1000)
    for (let i = 0; i < out.length; i++) out[i] = speaker[now - out.length + i] ?? 0
    return downsample(out, RATE / ECHO_REFERENCE_RATE)
  })
  for (let i = 0; i + BATCH <= mic.length; i += BATCH) {
    now = i + BATCH
    const words = detector.push(pcm(mic.subarray(i, now)))
    if (words) return { atMs: (now / RATE) * 1000, audio: new Uint8Array(Buffer.concat(words)) }
  }
  return null
}

const REPLY = voice(6, 200, 0.08)
const USER = voice(1.5, 120, 0.12, 3)

describe('InterruptDetector', () => {
  it('hears the user within half a second, over the leftover echo', () => {
    const heard = listen(REPLY, mix(REPLY.length, [REPLY, 120, 0.05], [USER, 2000, 1], [noise(6000, 0.002), 0, 1]))
    expect(heard).not.toBeNull()
    expect(heard!.atMs).toBeGreaterThan(2000)
    expect(heard!.atMs).toBeLessThanOrEqual(2500)
  })

  it('hands over the first word, with a little from before it', () => {
    const mic = mix(REPLY.length, [USER, 2000, 1])
    const heard = listen(REPLY, mic)!
    const startMs = heard.atMs - (heard.audio.length / 2 / RATE) * 1000
    expect(startMs).toBeLessThanOrEqual(2000)
    expect(startMs).toBeGreaterThanOrEqual(1600)
    // Unchanged and in order: it is the microphone audio itself.
    const from = (startMs * RATE) / 1000
    expect(heard.audio).toEqual(pcm(mic.subarray(from, from + heard.audio.length / 2)))
  })

  it.each([0.02, 0.1, 0.4, 1])('does not interrupt itself when its echo comes back at %s', (gain) => {
    for (const delayMs of [30, 150, 400]) {
      expect(listen(REPLY, mix(REPLY.length, [REPLY, delayMs, gain], [noise(6000, 0.002), 0, 1]))).toBeNull()
    }
  })

  it('still hears a user who is louder than an echo it has recognised', () => {
    const heard = listen(REPLY, mix(REPLY.length, [REPLY, 150, 0.4], [USER, 3000, 1.5]))
    expect(heard?.atMs).toBeGreaterThan(3000)
  })

  it('ignores a key click, typing, a knock and a cough', () => {
    const echo: [Float32Array, number, number] = [REPLY, 120, 0.03]
    const keys = Array.from({ length: 20 }, (_, i): [Float32Array, number, number] => [noise(40, 0.5, 8), 1000 + i * 144, 1])
    expect(listen(REPLY, mix(REPLY.length, echo, [noise(30, 0.8, 5), 2000, 1]))).toBeNull()
    expect(listen(REPLY, mix(REPLY.length, echo, ...keys))).toBeNull()
    expect(listen(REPLY, mix(REPLY.length, echo, [noise(120, 0.8, 40), 2000, 1]))).toBeNull()
    expect(listen(REPLY, mix(REPLY.length, echo, [noise(350, 0.4, 180), 2000, 1]))).toBeNull()
  })

  it('gives words kept from before the reply to whoever is still talking when it starts', () => {
    const detector = new InterruptDetector((ms) => new Float32Array((ms * ECHO_REFERENCE_RATE) / 1000))
    const speech = pcm(USER)
    const batch = BATCH * 2
    for (let i = 0; i < 3; i++) detector.keep(speech.subarray(i * batch, (i + 1) * batch))
    let words: Uint8Array[] | null = null
    for (let i = 3; i < 8 && !words; i++) words = detector.push(speech.subarray(i * batch, (i + 1) * batch))
    expect(words).not.toBeNull()
    expect(Buffer.concat(words!).length).toBeGreaterThanOrEqual(batch * 5)
  })
})

describe('echoMatch', () => {
  it('finds the same sound at any delay, and not in another voice', () => {
    const played = downsample(REPLY.subarray(0, RATE), 4)
    const mic = played.subarray(1000, 2600).map((v) => v * 0.1)
    expect(echoMatch(mic, played)).toBeGreaterThan(0.99)
    expect(echoMatch(downsample(USER.subarray(0, 6400), 4), played)).toBeLessThan(0.5)
    expect(echoMatch(mic, new Float32Array(4000))).toBe(0)
  })
})
