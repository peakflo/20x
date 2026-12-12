import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest'
import { VoiceCapture } from './voice-capture'

/** The microphone must never be left open with nothing to close it. */

const track = { stop: vi.fn() }
const stream = { getTracks: () => [track] }
let grant: () => void = () => undefined
const getUserMedia = vi.fn((_constraints: MediaStreamConstraints) => new Promise((resolve) => (grant = () => resolve(stream))))

beforeEach(() => {
  vi.clearAllMocks()
  vi.stubGlobal(
    'AudioContext',
    class {
      state = 'running'
      audioWorklet = { addModule: async () => undefined }
      createMediaStreamSource = () => ({ connect: vi.fn(), disconnect: vi.fn() })
    }
  )
  vi.stubGlobal(
    'AudioWorkletNode',
    class {
      port = {}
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
