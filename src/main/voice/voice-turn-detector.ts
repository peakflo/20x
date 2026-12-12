/**
 * Decides, from loudness alone, when the user speaks and when they have stopped.
 *
 * Nothing here is an absolute level. A laptop microphone, a headset and a quiet
 * speaker differ by 30 dB, so speech is whatever stands out from the quietest
 * moments of the last few seconds.
 */

const SAMPLE_RATE = 16000
const FRAME_MS = 50
const FRAME_BYTES = ((SAMPLE_RATE * FRAME_MS) / 1000) * 2
/** The room is measured over this long. Speech has dips inside it; steady noise has none. */
const WINDOW_FRAMES = 4000 / FRAME_MS
/** Nothing is decided on less than this. */
const MIN_FRAMES = 500 / FRAME_MS
/** Below this (-54 dBFS) nothing counts, whatever the room. */
const MIN_LEVEL = 0.002
/** Speech starts this far above the room (9.5 dB)... */
const START_FACTOR = 3
/** ...and lasts while it is this far above it (6 dB). */
const KEEP_FACTOR = 2
/**
 * Sound far below the speaker (20 dB) is the room, or somebody else in it. Not
 * less: automatic gain often lets the first words through 15 dB too loud.
 */
const SPEAKER_SHARE = 0.1
/** This much loud audio is speech, with one unbroken run: a key click is shorter. */
const SPEECH_FRAMES = 250 / FRAME_MS
const SPEECH_RUN = 150 / FRAME_MS
/** So is a resumed sentence. One loud frame alone does not restart the pause. */
const RESUME_RUN = 100 / FRAME_MS
/** Assumed until the room has been heard. */
const UNKNOWN_ROOM = 0.004
/** Samples this small are digital silence: no microphone sounds like that. */
const DIGITAL_SILENCE = 2 / 32768

export class VoiceTurnDetector {
  /** The user has said something. */
  heard = false
  /** Time since the user last spoke. */
  silenceMs = 0
  /** Audio received. Counted from the samples, so a slow sender is not an idle user. */
  audioMs = 0
  chunks = 0
  /** Loudest sample, 0..1. */
  peak = 0
  private levels: number[] = []
  private loudest = 0
  /** How loud the user speaks, on average. */
  private speaker = 0
  private run = 0
  private sumSquares = 0
  private samples = 0

  /** Takes audio of any length. Returns true when the user started to speak in it. */
  push(pcm: Buffer): boolean {
    this.chunks += 1
    const before = this.heard
    for (let at = 0; at + 1 < pcm.length; at += FRAME_BYTES) {
      this.frame(pcm.subarray(at, Math.min(at + FRAME_BYTES, pcm.length & ~1)))
    }
    return this.heard && !before
  }

  /** Nothing but zeros arrived: muted, the wrong device, or blocked by the system. */
  get isDigitalSilence(): boolean {
    return this.peak <= DIGITAL_SILENCE
  }

  /**
   * Something clearly louder than the room was there, though it was not
   * recognised as speech. The model had better decide than nobody.
   */
  get hasSound(): boolean {
    return this.loudest >= MIN_LEVEL * 2 && this.loudest >= this.floor() * KEEP_FACTOR
  }

  /** Levels for the log, in dBFS. */
  stats(): { audioMs: number; chunks: number; peakDb: number; rmsDb: number; roomDb: number } {
    return {
      audioMs: Math.round(this.audioMs),
      chunks: this.chunks,
      peakDb: toDb(this.peak),
      rmsDb: toDb(this.samples ? Math.sqrt(this.sumSquares / this.samples) : 0),
      roomDb: toDb(this.floor()),
    }
  }

  private frame(pcm: Buffer): void {
    const count = pcm.length / 2
    let sum = 0
    for (let i = 0; i < count; i++) {
      const value = pcm.readInt16LE(i * 2) / 32768
      sum += value * value
      this.peak = Math.max(this.peak, Math.abs(value))
    }
    this.sumSquares += sum
    this.samples += count
    const ms = (count / SAMPLE_RATE) * 1000
    this.audioMs += ms

    const level = Math.sqrt(sum / count)
    this.loudest = Math.max(this.loudest, level)
    this.levels.push(level)
    if (this.levels.length > WINDOW_FRAMES) this.levels.shift()

    if (!this.heard) {
      this.heard = this.windowHasSpeech()
      return
    }
    const loud = level >= this.threshold(KEEP_FACTOR)
    this.run = loud ? this.run + 1 : 0
    if (loud) this.speaker += (level - this.speaker) * 0.1
    this.silenceMs = this.run >= RESUME_RUN ? 0 : this.silenceMs + ms
  }

  /** Looks back over the window, so words that came before the room was known count too. */
  private windowHasSpeech(): boolean {
    if (this.levels.length < MIN_FRAMES) return false
    const threshold = this.threshold(START_FACTOR)
    let total = 0
    let run = 0
    let longest = 0
    let last = 0
    this.levels.forEach((level, i) => {
      run = level >= threshold ? run + 1 : 0
      if (run > 0) {
        total += 1
        last = i
      }
      longest = Math.max(longest, run)
    })
    if (total < SPEECH_FRAMES || longest < SPEECH_RUN) return false
    const loud = this.levels.filter((level) => level >= threshold)
    this.speaker = loud.reduce((sum, level) => sum + level, 0) / loud.length
    this.silenceMs = (this.levels.length - 1 - last) * FRAME_MS
    return true
  }

  private threshold(factor: number): number {
    return Math.max(MIN_LEVEL, this.floor() * factor, this.speaker * SPEAKER_SHARE)
  }

  /** The room: the quietest tenth of the window, without digital silence. */
  private floor(): number {
    const real = this.levels.filter((level) => level > DIGITAL_SILENCE / 2).sort((a, b) => a - b)
    // Too little to tell a voice from the room, as after a start in exact zeros.
    if (real.length < MIN_FRAMES) return UNKNOWN_ROOM
    return real[Math.floor(real.length / 10)]
  }
}

function toDb(level: number): number {
  return level > 0 ? Math.round(20 * Math.log10(level)) : -120
}
