/**
 * Hearing the user talk over an LFM3 reply.
 *
 * The microphone stays open while LFM3 speaks, so it hears the user and the
 * loudspeaker. Chromium's echo canceller removes most of the loudspeaker, but
 * how much is left differs by machine, volume and headset, and one mistake
 * makes LFM3 interrupt itself. So this detector does not rely on it alone.
 *
 * Audio counts as the user only when all of this holds:
 *  1. Loud enough: above an absolute level, above the room, and above what the
 *     loudspeaker is expected to leave behind at its current loudness.
 *  2. Long enough: `INTERRUPT_LOUD_MS` inside `INTERRUPT_WINDOW_MS`. A key
 *     click or a knock is shorter.
 *  3. A voice: part of it has a pitch. A cough or a rustle is mostly noise.
 *  4. Not the reply itself: 20x knows exactly what it is playing, so audio that
 *     matches it (at any delay up to `ECHO_MAX_DELAY_MS`) is echo.
 *
 * LFM3 replies use this, and agent answers that are read while LFM3 listens.
 * Agent answers in every other mode keep `BargeInGate`.
 */

import { VOICE_SAMPLE_RATE } from '@shared/voice'

/** Quietest level (RMS, 0..1) that may be a person while LFM3 is speaking. */
export const INTERRUPT_LEVEL = 0.02
/** How far above the quietest recent audio the user must be. */
export const INTERRUPT_FLOOR_FACTOR = 3
/** Loudness of leftover echo, as a share of what the loudspeaker is playing.
 * Raised when echo louder than this is recognised. */
export const INTERRUPT_ECHO_SHARE = 0.3
/** This much loud audio... */
export const INTERRUPT_LOUD_MS = 200
/** ...inside this window, so the dips between syllables do not reset it. */
export const INTERRUPT_WINDOW_MS = 500
/** And this much of it must be voiced. */
export const INTERRUPT_VOICED_MS = 100
/** Match with the playback (0..1) above which the audio is echo. */
export const INTERRUPT_ECHO_MATCH = 0.5
/** Audio kept from before the first loud moment: soft first sounds. */
export const INTERRUPT_LEAD_MS = 300

/** Rate of the playback reference. Enough for speech, cheap to search. */
export const ECHO_REFERENCE_RATE = 4000
/** Loudspeaker, room and microphone delay that is searched. */
export const ECHO_MAX_DELAY_MS = 600
/** How much microphone audio is compared with the playback. */
const ECHO_COMPARE_MS = 400
/** How much of the recent playback the detector asks for. */
export const ECHO_REFERENCE_MS = ECHO_COMPARE_MS + ECHO_MAX_DELAY_MS

const FRAME_MS = 50
const FRAME_SAMPLES = (VOICE_SAMPLE_RATE * FRAME_MS) / 1000
const FLOOR_FRAMES = 20
const FLOOR_MIN_FRAMES = 6
const KEEP_MS = INTERRUPT_WINDOW_MS + INTERRUPT_LEAD_MS + 200

interface Frame {
  samples: Float32Array
  pcm: Uint8Array
  ms: number
  loud: boolean
  voiced: boolean
}

export class InterruptDetector {
  private frames: Frame[] = []
  private levels: number[] = []
  /** Measured on this machine, so it is kept from one reply to the next. */
  private echoShare = INTERRUPT_ECHO_SHARE

  /**
   * `playback` returns the last `ms` of what the loudspeaker played, oldest
   * first, at `ECHO_REFERENCE_RATE`.
   */
  constructor(private readonly playback: (ms: number) => Float32Array) {}

  reset(): void {
    this.frames = []
    this.levels = []
  }

  /** Something loud is going on and it is not decided yet. */
  get undecided(): boolean {
    return this.recent().some((frame) => frame.loud && frame.voiced)
  }

  /** Keeps audio without judging it, so a later interruption has its first words. */
  keep(chunk: Uint8Array): void {
    for (const pcm of split(chunk)) this.add(pcm, false, false)
  }

  /**
   * Takes one batch of microphone audio. Returns null until the user is
   * talking, then the audio from just before their first word.
   */
  push(chunk: Uint8Array): Uint8Array[] | null {
    let reference: Float32Array | null = null
    for (const pcm of split(chunk)) {
      const samples = toFloat(pcm)
      const level = rms(samples)
      reference ??= this.playback(ECHO_REFERENCE_MS)
      const loud = level >= this.threshold(peakLevel(reference))
      this.levels.push(level)
      if (this.levels.length > FLOOR_FRAMES) this.levels.shift()
      this.add(pcm, loud, loud && isVoiced(samples), samples)
    }

    const recent = this.recent()
    const loudMs = total(recent.filter((f) => f.loud))
    const voicedMs = total(recent.filter((f) => f.voiced))
    if (loudMs < INTERRUPT_LOUD_MS || voicedMs < INTERRUPT_VOICED_MS) return null

    if (echoMatch(this.tail(ECHO_COMPARE_MS), reference ?? new Float32Array(0)) >= INTERRUPT_ECHO_MATCH) {
      // LFM3 hears itself. Start counting again, above this loudness.
      const playing = peakLevel(reference ?? new Float32Array(0))
      const heard = Math.max(...recent.map((f) => rms(f.samples)))
      if (playing > 0) this.echoShare = Math.min(2, Math.max(this.echoShare, (heard / playing) * 1.2))
      for (const frame of this.frames) frame.loud = frame.voiced = false
      return null
    }
    return this.take()
  }

  /** The audio from just before the first loud moment, and a fresh start. */
  take(): Uint8Array[] {
    const released = this.release()
    this.reset()
    return released
  }

  private threshold(playing: number): number {
    const floor = this.levels.length >= FLOOR_MIN_FRAMES ? Math.min(...this.levels) : 0
    return Math.max(INTERRUPT_LEVEL, floor * INTERRUPT_FLOOR_FACTOR, playing * this.echoShare)
  }

  private add(pcm: Uint8Array, loud: boolean, voiced: boolean, samples = toFloat(pcm)): void {
    this.frames.push({ samples, pcm, ms: (samples.length / VOICE_SAMPLE_RATE) * 1000, loud, voiced })
    while (total(this.frames) > KEEP_MS && this.frames.length > 1) this.frames.shift()
  }

  /** The frames of the last `INTERRUPT_WINDOW_MS`. */
  private recent(): Frame[] {
    let ms = 0
    let from = this.frames.length
    while (from > 0 && ms < INTERRUPT_WINDOW_MS) ms += this.frames[--from].ms
    return this.frames.slice(from)
  }

  private tail(ms: number): Float32Array {
    const wanted = Math.round((VOICE_SAMPLE_RATE * ms) / 1000)
    const all = concat(this.frames.map((f) => f.samples))
    return downsample(all.subarray(Math.max(0, all.length - wanted)), VOICE_SAMPLE_RATE / ECHO_REFERENCE_RATE)
  }

  private release(): Uint8Array[] {
    const first = this.frames.findIndex((f) => f.loud)
    let from = Math.max(0, first)
    let lead = 0
    while (from > 0 && lead < INTERRUPT_LEAD_MS) lead += this.frames[--from].ms
    return this.frames.slice(from).map((f) => f.pcm)
  }
}

/**
 * How well `mic` matches the playback at its best delay, 0..1. Both are at
 * `ECHO_REFERENCE_RATE` and end now.
 */
export function echoMatch(mic: Float32Array, playback: Float32Array): number {
  const n = mic.length
  if (n === 0 || playback.length < n) return 0
  let micEnergy = 0
  for (let i = 0; i < n; i++) micEnergy += mic[i] * mic[i]
  if (micEnergy < 1e-9) return 0

  let energy = 0
  for (let i = 0; i < n; i++) energy += playback[i] * playback[i]
  let best = 0
  for (let start = 0; start + n <= playback.length; start++) {
    if (start > 0) {
      energy += playback[start + n - 1] ** 2 - playback[start - 1] ** 2
    }
    if (energy < 1e-6) continue
    let sum = 0
    for (let i = 0; i < n; i++) sum += mic[i] * playback[start + i]
    best = Math.max(best, Math.abs(sum) / Math.sqrt(micEnergy * energy))
  }
  return best
}

/** True when the frame has a pitch between about 75 and 400 Hz. */
function isVoiced(samples: Float32Array): boolean {
  if (!isSustained(samples)) return false
  // Below 1 kHz only: that is where the pitch is, and where hiss is not.
  const x = downsample(lowPass(samples, 16), 4)
  const rate = VOICE_SAMPLE_RATE / 4
  const longest = Math.floor(rate / 75)
  const n = x.length - longest
  if (n <= longest) return false
  let mean = 0
  for (const v of x) mean += v / x.length
  for (let i = 0; i < x.length; i++) x[i] -= mean
  for (let lag = Math.floor(rate / 400); lag <= longest; lag++) {
    let sum = 0
    let a = 0
    let b = 0
    for (let i = 0; i < n; i++) {
      sum += x[i] * x[i + lag]
      a += x[i] * x[i]
      b += x[i + lag] * x[i + lag]
    }
    // Both halves must carry the sound: a click beside silence can match itself.
    if (a > 0 && b > 0.2 * a && a > 0.2 * b && sum > 0.55 * Math.sqrt(a * b)) return true
  }
  return false
}

/** A vowel lasts through the frame. A key click is over in a few milliseconds. */
function isSustained(samples: Float32Array): boolean {
  const size = VOICE_SAMPLE_RATE / 100
  let low = Infinity
  let high = 0
  for (let i = 0; i + size <= samples.length; i += size) {
    const level = rms(samples.subarray(i, i + size))
    low = Math.min(low, level)
    high = Math.max(high, level)
  }
  return low > 0.15 * high
}

/** Running average over `size` samples. */
function lowPass(samples: Float32Array, size: number): Float32Array {
  const out = new Float32Array(samples.length)
  let sum = 0
  for (let i = 0; i < samples.length; i++) {
    sum += samples[i] - (i >= size ? samples[i - size] : 0)
    out[i] = sum / size
  }
  return out
}

/** Loudest 50 ms of the playback. */
function peakLevel(playback: Float32Array): number {
  const size = (ECHO_REFERENCE_RATE * FRAME_MS) / 1000
  let peak = 0
  for (let i = 0; i + size <= playback.length; i += size) peak = Math.max(peak, rms(playback.subarray(i, i + size)))
  return peak
}

function split(chunk: Uint8Array): Uint8Array[] {
  const size = FRAME_SAMPLES * 2
  const out: Uint8Array[] = []
  for (let i = 0; i + 1 < chunk.length; i += size) out.push(chunk.subarray(i, Math.min(i + size, chunk.length & ~1)))
  return out
}

function toFloat(pcm: Uint8Array): Float32Array {
  const view = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength)
  const out = new Float32Array(Math.floor(pcm.length / 2))
  for (let i = 0; i < out.length; i++) out[i] = view.getInt16(i * 2, true) / 32768
  return out
}

/** Averages every `factor` samples into one. */
export function downsample(samples: Float32Array, factor: number): Float32Array {
  const out = new Float32Array(Math.floor(samples.length / factor))
  for (let i = 0; i < out.length; i++) {
    let sum = 0
    for (let j = 0; j < factor; j++) sum += samples[i * factor + j]
    out[i] = sum / factor
  }
  return out
}

function rms(samples: Float32Array): number {
  if (samples.length === 0) return 0
  let sum = 0
  for (const v of samples) sum += v * v
  return Math.sqrt(sum / samples.length)
}

function total(frames: Frame[]): number {
  return frames.reduce((sum, f) => sum + f.ms, 0)
}

function concat(parts: Float32Array[]): Float32Array {
  const out = new Float32Array(parts.reduce((n, p) => n + p.length, 0))
  let at = 0
  for (const part of parts) {
    out.set(part, at)
    at += part.length
  }
  return out
}
