/**
 * Playback of spoken answers (design §5.7).
 *
 * The renderer plays audio and nothing else. It never produces speech, never
 * decides what may be spoken, and keeps no recording.
 *
 * Sentences arrive one at a time while the rest are still being produced, so
 * each one is scheduled to start exactly where the previous one ends. That is
 * what makes an answer sound continuous even though the model is barely faster
 * than speech.
 *
 * There is one playback object for the whole window, so two answers can never
 * talk over each other. The AudioContext is created once and reused: Chromium
 * allows only a few per document, and `close()` frees the slot asynchronously.
 */

export interface VoicePlaybackHandlers {
  /** 0..1 loudness, for the audio state indicator. */
  onLevel?: (level: number) => void
  /** Called when every queued sentence has finished playing. */
  onDrained?: () => void
}

/** One sentence on the loudspeaker's clock, in seconds. */
interface Scheduled {
  speechId: string
  startAt: number
  /** Earlier than its last sample when a `stop` cut it. */
  endAt: number
  samples: Float32Array
  sampleRate: number
}

/** How long played audio is kept, to recognise its echo in the microphone. */
const PLAYED_KEEP_SECONDS = 2

/** A gap this small is inaudible and protects against a late first chunk. */
const SCHEDULING_LEAD_SECONDS = 0.06

export class VoicePlayback {
  private context: AudioContext | null = null
  private analyser: AnalyserNode | null = null
  private sources = new Set<AudioBufferSourceNode>()
  private speechId: string | null = null
  private nextStartTime = 0
  private pending = 0
  private scheduled: Scheduled[] = []
  /** Seconds of the current passage that were heard and are no longer in `scheduled`. */
  private heardBefore = 0
  private levelTimer: number | null = null
  private handlers: VoicePlaybackHandlers = {}

  get isPlaying(): boolean {
    return this.speechId !== null
  }

  get currentSpeechId(): string | null {
    return this.speechId
  }

  /**
   * True while sentences are queued or sounding.
   *
   * A passage can open and produce nothing — the worker may fail before its
   * first sentence. Without this the caller could wait for an end that never
   * comes.
   */
  get hasQueuedAudio(): boolean {
    return this.pending > 0
  }

  /**
   * Opens a new passage. Any passage still playing is dropped.
   *
   * Opening the passage that is already open does nothing. Main announces the
   * start on every push, not once per passage, and each of those announcements
   * used to drop what was queued — so every new sentence cut off the sentence
   * before it whenever the voice produced faster than it played.
   */
  start(speechId: string, handlers: VoicePlaybackHandlers = {}): void {
    if (this.speechId === speechId) return
    this.stop()
    this.handlers = handlers
    this.speechId = speechId
    this.pending = 0
    this.nextStartTime = 0
    this.heardBefore = 0
  }

  /** How much of the current passage has been heard, in milliseconds. */
  get playedMs(): number {
    const now = this.context?.currentTime ?? 0
    let seconds = this.heardBefore
    for (const item of this.scheduled) {
      if (item.speechId === this.speechId) seconds += Math.max(0, Math.min(now, item.endAt) - item.startAt)
    }
    return Math.round(seconds * 1000)
  }

  /**
   * What the loudspeaker played during the last `ms`, oldest first, silence
   * included, at `rate` samples a second.
   */
  recentOutput(ms: number, rate: number): Float32Array {
    const out = new Float32Array(Math.round((ms / 1000) * rate))
    const from = (this.context?.currentTime ?? 0) - ms / 1000
    for (const item of this.scheduled) {
      const step = item.sampleRate / rate
      const first = Math.max(0, Math.ceil((item.startAt - from) * rate))
      const last = Math.min(out.length, Math.floor((item.endAt - from) * rate))
      for (let i = first; i < last; i++) {
        // Averaging is enough of a filter for comparing speech.
        const at = Math.floor((from + i / rate - item.startAt) * item.sampleRate)
        const end = Math.min(item.samples.length, Math.floor(at + step))
        let sum = 0
        for (let j = Math.max(0, at); j < end; j++) sum += item.samples[j]
        if (end > at) out[i] = sum / (end - at)
      }
    }
    return out
  }

  /**
   * Queues one sentence.
   *
   * A chunk from an older passage is dropped, so a cancelled answer cannot be
   * heard after the user has moved on.
   */
  play(speechId: string, pcm: Uint8Array, sampleRate: number): void {
    if (speechId !== this.speechId) return
    if (!pcm || pcm.length < 2 || sampleRate <= 0) return

    const context = this.ensureContext()
    if (!context) return
    if (context.state === 'suspended') void context.resume()

    const buffer = toAudioBuffer(context, pcm, sampleRate)
    const source = context.createBufferSource()
    source.buffer = buffer
    source.connect(this.analyser ?? context.destination)

    const startAt = Math.max(context.currentTime + SCHEDULING_LEAD_SECONDS, this.nextStartTime)
    this.nextStartTime = startAt + buffer.duration
    this.forgetOld(context.currentTime)
    this.scheduled.push({
      speechId,
      startAt,
      endAt: this.nextStartTime,
      samples: buffer.getChannelData(0),
      sampleRate,
    })
    this.pending += 1
    source.onended = () => {
      this.sources.delete(source)
      this.pending -= 1
      if (this.pending <= 0 && this.speechId === speechId) this.handlers.onDrained?.()
    }
    this.sources.add(source)
    source.start(startAt)
    this.startLevelReporting()
  }

  /** Stops at once and forgets everything queued. This is barge-in. */
  stop(): void {
    for (const source of this.sources) {
      try {
        source.onended = null
        source.stop()
      } catch {
        /* the sentence had already finished */
      }
    }
    this.sources.clear()
    // What has been played stays known: its echo is still in the room.
    const now = this.context?.currentTime ?? 0
    for (const item of this.scheduled) item.endAt = Math.min(item.endAt, now)
    this.scheduled = this.scheduled.filter((item) => item.endAt > item.startAt)
    this.speechId = null
    this.pending = 0
    this.nextStartTime = 0
    this.stopLevelReporting()
    this.handlers.onLevel?.(0)
  }

  /** Releases the audio graph. Used when spoken answers are switched off. */
  async release(): Promise<void> {
    this.stop()
    const context = this.context
    this.analyser?.disconnect()
    this.analyser = null
    this.context = null
    await context?.close().catch(() => undefined)
  }

  // ── Internals ─────────────────────────────────────────────

  private forgetOld(now: number): void {
    this.scheduled = this.scheduled.filter((item) => {
      if (item.endAt > now - PLAYED_KEEP_SECONDS) return true
      if (item.speechId === this.speechId) this.heardBefore += item.endAt - item.startAt
      return false
    })
  }

  private ensureContext(): AudioContext | null {
    if (this.context) return this.context
    if (typeof AudioContext === 'undefined') return null
    // No sample rate is requested: the samples are resampled by the buffer, and
    // forcing a rate here would fight the output device.
    const context = new AudioContext()
    const analyser = context.createAnalyser()
    analyser.fftSize = 256
    analyser.connect(context.destination)
    this.context = context
    this.analyser = analyser
    return context
  }

  private startLevelReporting(): void {
    if (this.levelTimer !== null || !this.handlers.onLevel || !this.analyser) return
    const data = new Uint8Array(this.analyser.frequencyBinCount)
    const tick = (): void => {
      const analyser = this.analyser
      if (!analyser || !this.speechId) return
      analyser.getByteTimeDomainData(data)
      let sum = 0
      for (let i = 0; i < data.length; i++) {
        const centred = (data[i] - 128) / 128
        sum += centred * centred
      }
      this.handlers.onLevel?.(Math.min(1, Math.sqrt(sum / data.length) * 2))
      this.levelTimer = window.setTimeout(tick, 60)
    }
    tick()
  }

  private stopLevelReporting(): void {
    if (this.levelTimer !== null) window.clearTimeout(this.levelTimer)
    this.levelTimer = null
  }
}

/** Signed 16-bit little-endian PCM to one mono audio buffer. */
export function toAudioBuffer(context: BaseAudioContext, pcm: Uint8Array, sampleRate: number): AudioBuffer {
  const samples = Math.floor(pcm.length / 2)
  const buffer = context.createBuffer(1, samples, sampleRate)
  const channel = buffer.getChannelData(0)
  const view = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength)
  for (let i = 0; i < samples; i++) {
    channel[i] = view.getInt16(i * 2, true) / 32768
  }
  return buffer
}

/** The single speaker for this window. */
export const voicePlayback = new VoicePlayback()
