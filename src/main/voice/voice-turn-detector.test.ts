import { describe, it, expect } from 'vitest'
import { VoiceTurnDetector } from './voice-turn-detector'

const RATE = 16000
const db = (value: number): number => 10 ** (value / 20)

/** Speech-like sound: syllables of 180 ms with 60 ms dips between them. */
function speech(ms: number, level: number): number[] {
  return Array.from({ length: (RATE * ms) / 1000 }, (_, i) => {
    const inSyllable = i % (RATE * 0.24) < RATE * 0.18
    return Math.sin((2 * Math.PI * 140 * i) / RATE) * level * Math.SQRT2 * (inSyllable ? 1 : 0.1)
  })
}
const quiet = (ms: number): number[] => new Array((RATE * ms) / 1000).fill(0)
let seed = 1
const random = (): number => (seed = (seed * 16807) % 2147483647) / 2147483647
const withNoise = (samples: number[], level: number): number[] =>
  samples.map((v) => v + (random() - 0.5) * level * Math.sqrt(12))

/** Feeds 100 ms batches, as the renderer does. Returns when the turn would end, in ms. */
function run(samples: number[], pauseMs = 1600): { detector: VoiceTurnDetector; endMs: number | null } {
  const detector = new VoiceTurnDetector()
  for (let at = 0; at < samples.length; at += RATE / 10) {
    const part = samples.slice(at, at + RATE / 10)
    const pcm = Buffer.alloc(part.length * 2)
    part.forEach((v, i) => pcm.writeInt16LE(Math.round(Math.max(-1, Math.min(1, v)) * 32767), i * 2))
    detector.push(pcm)
    if (detector.heard && detector.silenceMs >= pauseMs) return { detector, endMs: detector.audioMs }
  }
  return { detector, endMs: null }
}

describe('VoiceTurnDetector', () => {
  it.each([
    ['a normal voice', -22, -60],
    ['a quiet voice', -40, -60],
    ['a quiet voice with background noise', -40, -54],
    ['a very quiet voice', -46, -64],
    ['a normal voice in a loud room', -22, -36],
  ])('hears %s and ends after the pause', (_name, voice, room) => {
    const { endMs } = run(withNoise([...quiet(800), ...speech(1500, db(voice)), ...quiet(4000)], db(room)))
    expect(endMs).toBeGreaterThanOrEqual(2300 + 1400)
    expect(endMs).toBeLessThanOrEqual(2300 + 1900)
  })

  it('does not end inside a sentence with a 1.3-second pause in it', () => {
    const sentence = [...quiet(500), ...speech(900, db(-26)), ...quiet(1300), ...speech(900, db(-26)), ...quiet(3000)]
    const { endMs } = run(withNoise(sentence, db(-56)))
    expect(endMs).toBeGreaterThan(3600 + 1400)
  })

  it('follows a voice that the gain control turns down after the first words', () => {
    const sentence = [...quiet(500), ...speech(900, db(-7)), ...quiet(1200), ...speech(900, db(-24)), ...quiet(3000)]
    const { endMs } = run(withNoise(sentence, db(-65)))
    expect(endMs).toBeGreaterThan(3500 + 1400)
  })

  it('hears words that come right after exact digital silence', () => {
    const { endMs } = run([...quiet(1000), ...speech(1200, db(-20)), ...quiet(2500)])
    expect(endMs).not.toBeNull()
  })

  it.each([-30, -45, -58])('does not take steady noise at %i dBFS for speech', (level) => {
    const { detector } = run(withNoise(quiet(10_000), db(level)))
    expect(detector.heard).toBe(false)
    expect(detector.hasSound).toBe(false)
    expect(detector.isDigitalSilence).toBe(false)
  })

  it('does not take key clicks for speech', () => {
    const samples = quiet(10_000)
    for (let at = 8000; at < samples.length; at += 4000) for (let i = 0; i < 200; i++) samples[at + i] = 0.4
    expect(run(withNoise(samples, db(-58))).detector.heard).toBe(false)
  })

  it('tells a dead microphone from a quiet room', () => {
    expect(run(quiet(1000)).detector.isDigitalSilence).toBe(true)
    expect(run(withNoise(quiet(1000), db(-75))).detector.isDigitalSilence).toBe(false)
  })
})
