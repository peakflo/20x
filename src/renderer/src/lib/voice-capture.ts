/**
 * Microphone capture for voice control (design §5.1 "Renderer process").
 *
 * The renderer captures audio and nothing else. It does no recognition, keeps
 * no recording, and never writes audio to disk. Audio leaves as 16 kHz mono
 * signed 16-bit PCM in about 100 ms batches.
 *
 * There is one capture object for the whole window, so two components can never
 * hold the microphone at the same time.
 *
 * The AudioContext and the worklet are created once and then reused. Chromium
 * allows only a small number of AudioContexts per document (six), and
 * `close()` frees the slot asynchronously, so a context per turn stops working
 * after a few turns. Only the microphone stream is per turn.
 */

import { VOICE_SAMPLE_RATE, type VoiceCaptureReport } from '@shared/voice'

/** Send about this much audio per IPC message. */
const BATCH_SAMPLES = VOICE_SAMPLE_RATE / 10
/** The audio thread hands over this much at a time. At most this is lost at the end. */
const STEP_SAMPLES = VOICE_SAMPLE_RATE / 25
/** No frames, or only zeros, for this long is worth telling the user. */
export const MIC_SILENT_MS = 3000
/** Samples this small are digital silence. A real microphone always has some noise. */
const DIGITAL_SILENCE = 2 / 32768
/** Audio handled this long after it was recorded is worth a line in the log. */
const LATE_SECONDS = 1

interface WorkletMessage {
  samples: Int16Array
  level: number
  peak: number
  /** Audio clock when the last sample was recorded, in seconds. */
  at: number
}

/**
 * Runs inside the audio thread. It only converts float samples to 16-bit and
 * reports levels, so it cannot stall the user interface.
 *
 * The audio thread works in 8 ms steps. They are joined here: one message per
 * step meant 125 a second, and with a render behind each one a busy window fell
 * behind, so the words reached the recogniser late or not at all.
 */
const WORKLET_SOURCE = `
class VoicePcmProcessor extends AudioWorkletProcessor {
  constructor() {
    super()
    this.clear()
  }
  clear() {
    this.samples = new Int16Array(${STEP_SAMPLES})
    this.filled = 0
    this.sum = 0
    this.peak = 0
  }
  process(inputs) {
    const channel = inputs[0] && inputs[0][0]
    if (!channel) return true
    for (let i = 0; i < channel.length; i++) {
      const clamped = Math.max(-1, Math.min(1, channel[i]))
      this.samples[this.filled++] = clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff
      this.sum += clamped * clamped
      this.peak = Math.max(this.peak, Math.abs(clamped))
      if (this.filled === this.samples.length) {
        const { samples, peak } = this
        this.port.postMessage(
          { samples, peak, level: Math.sqrt(this.sum / samples.length), at: currentTime },
          [samples.buffer]
        )
        this.clear()
      }
    }
    return true
  }
}
registerProcessor('voice-pcm', VoicePcmProcessor)
`

export interface VoiceCaptureHandlers {
  /** One batch of 16-bit little-endian PCM. */
  onAudio: (chunk: Uint8Array) => void
  /** 0..1 microphone level, for the audio state indicator. */
  onLevel?: (level: number) => void
  /** The open microphone delivers nothing (true), or has started to (false). */
  onSilent?: (silent: boolean) => void
  /** Facts for the voice log. */
  onReport?: (report: VoiceCaptureReport) => void
  onError?: (message: string) => void
}

export class VoiceCapture {
  // Reused for the lifetime of the window.
  private context: AudioContext | null = null
  private node: AudioWorkletNode | null = null
  private ready: Promise<void> | null = null
  // Per turn.
  private stream: MediaStream | null = null
  private source: MediaStreamAudioSourceNode | null = null
  private pending = new Int16Array(BATCH_SAMPLES)
  private pendingCount = 0
  private pendingLevel = 0
  private health: ReturnType<typeof setInterval> | null = null
  private lastFrameAt = 0
  private heardSound = false
  private silent = false
  private late = false
  private handlers: VoiceCaptureHandlers | null = null
  /** Counts `stop` calls, so one made while the microphone is opening is kept. */
  private stops = 0

  get isCapturing(): boolean {
    return this.stream !== null
  }

  /** Builds the audio graph once. Later turns reuse it. */
  private async ensureGraph(): Promise<void> {
    if (this.ready) return this.ready
    this.ready = (async () => {
      const context = new AudioContext({ sampleRate: VOICE_SAMPLE_RATE })
      const blob = new Blob([WORKLET_SOURCE], { type: 'application/javascript' })
      const url = URL.createObjectURL(blob)
      try {
        await context.audioWorklet.addModule(url)
      } finally {
        URL.revokeObjectURL(url)
      }
      const node = new AudioWorkletNode(context, 'voice-pcm')
      node.port.onmessage = (event: MessageEvent<WorkletMessage>) => {
        // Frames that arrive between turns are dropped: no handlers, no audio.
        if (!this.handlers) return
        this.noteFrame(event.data, context.currentTime)
        this.collect(event.data.samples, event.data.level)
      }
      this.context = context
      this.node = node
    })().catch((err) => {
      // Let the next turn try again rather than fail for ever.
      this.ready = null
      throw err
    })
    return this.ready
  }

  async start(handlers: VoiceCaptureHandlers, deviceId?: string): Promise<boolean> {
    if (this.stream) return true
    const stops = this.stops
    try {
      await this.ensureGraph()
      const context = this.context
      const node = this.node
      if (!context || !node) throw new Error('The audio graph is not available.')

      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          ...(deviceId ? { deviceId: { exact: deviceId } } : {}),
          channelCount: 1,
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      })
      if (stops !== this.stops || this.stream) {
        // Stopped, or opened by another call, in the meantime. Without this the
        // microphone would stay open with nothing left to close it.
        stream.getTracks().forEach((track) => track.stop())
        return this.stream !== null
      }
      this.stream = stream
      this.handlers = handlers
      this.source = context.createMediaStreamSource(stream)
      this.source.connect(node)
      // The worklet emits no audio, so it is not connected to the destination:
      // the user never hears their own microphone.
      const track = stream.getTracks()[0]
      track.onended = () => {
        if (this.stream !== stream) return
        this.report('lost', track.label)
        handlers.onError?.('The microphone was disconnected.')
        this.stop()
      }
      this.watchHealth(track)
      this.report('open', track.label, `context ${context.state}${track.muted ? ', track muted' : ''}`)
      // A context can be suspended by the browser between turns. Not awaited:
      // one that cannot resume never answers, and the health check says so.
      if (context.state !== 'running') void context.resume().catch(() => undefined)
      return true
    } catch (err) {
      this.stop()
      const detail = err instanceof Error ? `${err.name}: ${err.message}` : String(err)
      handlers.onReport?.({ event: 'error', detail })
      handlers.onError?.(describe(err))
      return false
    }
  }

  /** Flushes whatever is buffered and releases the microphone. */
  stop(): void {
    this.stops += 1
    this.flush()
    this.source?.disconnect()
    this.stream?.getTracks().forEach((track) => track.stop())
    this.source = null
    this.stream = null
    this.pendingCount = 0
    if (this.health) clearInterval(this.health)
    this.health = null
    if (this.silent) this.handlers?.onSilent?.(false)
    this.silent = false
    this.handlers?.onLevel?.(0)
    this.handlers = null
    // The context and the worklet stay alive for the next turn.
  }

  /** Releases the audio graph as well. Used when voice is switched off. */
  async release(): Promise<void> {
    this.stop()
    const context = this.context
    this.node?.disconnect()
    this.node = null
    this.context = null
    this.ready = null
    await context?.close().catch(() => undefined)
  }

  /** The microphone is open. Says so when it delivers nothing. */
  private watchHealth(track: MediaStreamTrack): void {
    this.lastFrameAt = performance.now()
    this.heardSound = false
    this.silent = false
    this.late = false
    let soundDeadline = this.lastFrameAt + MIC_SILENT_MS
    if (this.health) clearInterval(this.health)
    this.health = setInterval(() => {
      const now = performance.now()
      const noFrames = now - this.lastFrameAt >= MIC_SILENT_MS
      if (this.heardSound) soundDeadline = Infinity
      const silent = noFrames || now >= soundDeadline
      if (silent === this.silent) return
      this.silent = silent
      this.report(
        silent ? 'silent' : 'sound',
        track.label,
        silent ? `${noFrames ? 'no frames' : 'only zeros'}, context ${this.context?.state}${track.muted ? ', track muted' : ''}` : undefined
      )
      this.handlers?.onSilent?.(silent)
    }, 500)
  }

  private noteFrame(frame: WorkletMessage, now: number): void {
    this.lastFrameAt = performance.now()
    if (frame.peak > DIGITAL_SILENCE) this.heardSound = true
    const behind = now - frame.at
    if (this.late || !(behind > LATE_SECONDS)) return
    this.late = true
    this.report('late', undefined, `audio handled ${behind.toFixed(1)} s late`)
  }

  private report(event: VoiceCaptureReport['event'], device?: string, detail?: string): void {
    this.handlers?.onReport?.({ event, ...(device ? { device } : {}), ...(detail ? { detail } : {}) })
  }

  private collect(samples: Int16Array, level: number): void {
    this.pendingLevel = Math.max(this.pendingLevel, level)
    let from = 0
    while (from < samples.length) {
      const part = samples.subarray(from, from + BATCH_SAMPLES - this.pendingCount)
      this.pending.set(part, this.pendingCount)
      this.pendingCount += part.length
      from += part.length
      if (this.pendingCount === BATCH_SAMPLES) this.flush()
    }
  }

  /** Hands over the audio that does not fill a batch yet. The microphone stays open. */
  flush(): void {
    if (this.pendingCount === 0) return
    const buffer = new ArrayBuffer(this.pendingCount * 2)
    const view = new DataView(buffer)
    for (let i = 0; i < this.pendingCount; i++) view.setInt16(i * 2, this.pending[i], true)
    const level = this.pendingLevel
    this.pendingCount = 0
    this.pendingLevel = 0
    this.handlers?.onLevel?.(level)
    this.handlers?.onAudio(new Uint8Array(buffer))
  }
}

function describe(err: unknown): string {
  if (err instanceof DOMException) {
    if (err.name === 'NotAllowedError' || err.name === 'SecurityError') {
      return 'Microphone blocked. Allow it in System Settings, Privacy.'
    }
    if (err.name === 'NotFoundError' || err.name === 'OverconstrainedError') return 'No microphone was found.'
    if (err.name === 'NotReadableError') return 'The microphone is in use by another application.'
  }
  return err instanceof Error ? err.message : 'The microphone could not be opened.'
}

/** The single microphone owner for this window. */
export const voiceCapture = new VoiceCapture()
