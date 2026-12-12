import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest'
import { MIC_SILENT_MS, VoiceCapture } from './voice-capture'

/** The microphone must never be left open with nothing to close it. */

const track = { stop: vi.fn(), label: 'USB Mic', muted: false, onended: undefined as (() => void) | undefined }
const stream = { getTracks: () => [track] }
let grant: () => void = () => undefined
let deny: (err: unknown) => void = () => undefined
let port: { onmessage?: (event: { data: unknown }) => void } = {}
let clock = 0
const getUserMedia = vi.fn((_constraints: MediaStreamConstraints) => new Promise((resolve, reject) => {
  grant = () => resolve(stream)
  deny = reject
}))

beforeEach(() => {
  vi.clearAllMocks()
  vi.stubGlobal(
    'AudioContext',
    class {
      state = 'running'
      get currentTime() {
        return clock
      }
      audioWorklet = { addModule: async () => undefined }
      createMediaStreamSource = () => ({ connect: vi.fn(), disconnect: vi.fn() })
    }
  )
  vi.stubGlobal(
    'AudioWorkletNode',
    class {
      port = (port = {})
      disconnect = vi.fn()
    }
  )
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } })
  vi.stubGlobal('URL', { createObjectURL: () => 'blob:x', revokeObjectURL: () => undefined })
})
afterEach(() => void vi.unstubAllGlobals())

describe('VoiceCapture', () => {
  it('asks for echo cancellation', async () => {
    const capture = new VoiceCapture()
    const started = capture.start({ onAudio: vi.fn() })
    await vi.waitFor(() => expect(getUserMedia).toHaveBeenCalled())
    grant()
    expect(await started).toBe(true)
    expect(getUserMedia.mock.calls[0][0].audio).toMatchObject({ echoCancellation: true })
    expect(capture.isCapturing).toBe(true)
  })

  it('closes a microphone that was stopped while it was still opening', async () => {
    const capture = new VoiceCapture()
    const started = capture.start({ onAudio: vi.fn() })
    await vi.waitFor(() => expect(getUserMedia).toHaveBeenCalled())
    capture.stop()
    grant()
    expect(await started).toBe(false)
    expect(track.stop).toHaveBeenCalled()
    expect(capture.isCapturing).toBe(false)
  })
})

describe('what the microphone delivers', () => {
  const handlers = () => ({ onAudio: vi.fn(), onLevel: vi.fn(), onSilent: vi.fn(), onReport: vi.fn(), onError: vi.fn() })
  /** One 40 ms message from the audio thread. */
  const frame = (level: number, at = 0): void =>
    port.onmessage?.({ data: { samples: new Int16Array(640).fill(level * 32767), level, peak: level, at } })

  async function open(h: ReturnType<typeof handlers>): Promise<VoiceCapture> {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'performance'] })
    const capture = new VoiceCapture()
    const started = capture.start(h)
    await vi.waitFor(() => expect(getUserMedia).toHaveBeenCalled())
    grant()
    await started
    return capture
  }
  beforeEach(() => void (clock = 0))
  afterEach(() => void vi.useRealTimers())

  it('hands over 100 ms at a time, with one level for each, and the rest on flush', async () => {
    const h = handlers()
    const capture = await open(h)
    for (let i = 0; i < 6; i++) frame(i === 1 ? 0.5 : 0.1)
    expect(h.onAudio.mock.calls.map(([chunk]) => chunk.length)).toEqual([3200, 3200])
    // A window full of buttons must not render 125 times a second.
    expect(h.onLevel.mock.calls).toEqual([[0.5], [0.1]])
    capture.flush()
    expect(h.onAudio.mock.calls[2][0].length).toBe((6 * 640 - 3200) * 2)
    expect(h.onReport).toHaveBeenCalledWith({ event: 'open', device: 'USB Mic', detail: 'context running' })
  })

  it('says when no frames arrive, and when they do', async () => {
    const h = handlers()
    await open(h)
    vi.advanceTimersByTime(MIC_SILENT_MS + 500)
    expect(h.onSilent.mock.calls).toEqual([[true]])
    expect(h.onReport).toHaveBeenLastCalledWith(
      expect.objectContaining({ event: 'silent', detail: expect.stringContaining('no frames') })
    )
    frame(0.01)
    vi.advanceTimersByTime(500)
    expect(h.onSilent).toHaveBeenLastCalledWith(false)
  })

  it('says when only zeros arrive, but not for a quiet room or a pause', async () => {
    const h = handlers()
    await open(h)
    for (let i = 0; i < 100; i++) {
      frame(0)
      vi.advanceTimersByTime(40)
    }
    expect(h.onSilent.mock.calls).toEqual([[true]])

    getUserMedia.mockClear()
    const quiet = handlers()
    await open(quiet)
    for (let i = 0; i < 200; i++) {
      frame(i < 5 ? 0.0005 : 0)
      vi.advanceTimersByTime(40)
    }
    expect(quiet.onSilent).not.toHaveBeenCalled()
  })

  it('notes once that the window is behind with the audio', async () => {
    const h = handlers()
    await open(h)
    clock = 5
    frame(0.1, 3)
    frame(0.1, 3)
    const late = h.onReport.mock.calls.filter(([report]) => report.event === 'late')
    expect(late).toEqual([[{ event: 'late', detail: 'audio handled 2.0 s late' }]])
  })

  it('reports a microphone that was unplugged', async () => {
    const h = handlers()
    const capture = await open(h)
    track.onended?.()
    expect(h.onError).toHaveBeenCalledWith('The microphone was disconnected.')
    expect(capture.isCapturing).toBe(false)
  })

  it.each([
    ['NotAllowedError', 'Microphone blocked.'],
    ['NotFoundError', 'No microphone was found.'],
    ['NotReadableError', 'in use'],
  ])('explains %s', async (name, message) => {
    const h = handlers()
    const started = new VoiceCapture().start(h)
    await vi.waitFor(() => expect(getUserMedia).toHaveBeenCalled())
    deny(new DOMException('x', name))
    expect(await started).toBe(false)
    expect(h.onError).toHaveBeenCalledWith(expect.stringContaining(message))
    expect(h.onReport).toHaveBeenCalledWith({ event: 'error', detail: `${name}: x` })
  })
})
