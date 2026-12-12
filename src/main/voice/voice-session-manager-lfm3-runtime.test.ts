import { describe, it, expect, vi } from 'vitest'
import { EventEmitter } from 'events'
import { VoiceSessionManager } from './voice-session-manager'
import type { VoiceWorkerClient } from './voice-worker-client'
import type { VoiceSpeechService } from './voice-speech-service'
import type { Lfm3WorkerClient } from './voice-lfm3-worker-client'
import type { VoiceLfm3RuntimeStatus, VoiceSnapshot } from '../../shared/voice'

/**
 * LFM3 Audio selected, voice on, and the LFM3 Python runtime missing: the user
 * report "no mic button shown after the model is in use". The session manager
 * must say why, look for the runtime again when asked, and load LFM3 the moment
 * a runtime is found or set up — no restart.
 */

const LFM3 = 'lfm3-audio-2b-mlx-4bit'

class FakeWorker extends EventEmitter {
  load = vi.fn(async (model: { id: string; family?: string }) => {
    this.emit('status', { state: 'ready', modelId: model.id, engine: model.family ?? 'fake' })
  })
  unload = vi.fn()
  stop = vi.fn()
  setRuntimeModulePath = vi.fn()
  setLfm3PythonPath = vi.fn()
  isRunning = false
  isLoaded = false
}

function runtimeStatus(patch: Partial<VoiceLfm3RuntimeStatus>): VoiceLfm3RuntimeStatus {
  return {
    ready: false,
    pythonPath: null,
    source: null,
    pythonVersion: null,
    mlxVlmVersion: null,
    customPath: '',
    error: null,
    checked: [],
    managedDir: '/data/lfm3-runtime/venv',
    packages: ['mlx-vlm==0.8.4'],
    platformSupported: true,
    installing: false,
    percent: 0,
    log: '',
    ...patch,
  }
}

const MISSING = runtimeStatus({ error: 'LFM3 needs its Python runtime (Python 3.12 with mlx-vlm).' })
const FOUND = runtimeStatus({ ready: true, pythonPath: '/venv/bin/python', source: 'app-data', mlxVlmVersion: '0.8.4' })

function makeManager(detectResults: VoiceLfm3RuntimeStatus[]) {
  const store: Record<string, string> = { voice_enabled: 'true', voice_model_id: LFM3, voice_tts_engine: 'lfm3' }
  const notify = vi.fn()
  const worker = new FakeWorker()
  const speech = {
    setSpeakingListener: vi.fn(),
    setAudioListener: vi.fn(),
    setRuntimeModulePath: vi.fn(),
    setLfm3Client: vi.fn(),
    setEngine: vi.fn(async () => undefined),
    prepare: vi.fn(async () => undefined),
    shutdown: vi.fn(),
  }
  const db = {
    getSetting: vi.fn((key: string) => store[key]),
    setSetting: vi.fn((key: string, value: string) => {
      store[key] = value
    }),
  }
  const lfm3Clients: Array<{ pythonPath: string; modelDir: string }> = []
  const detect = vi.fn(async () => detectResults.shift() ?? FOUND)
  const install = vi.fn(async (onProgress: (p: { percent: number; output: string }) => void) => {
    onProgress({ percent: 50, output: 'Installing mlx-vlm==0.8.4…\n' })
    detectResults.unshift(FOUND)
    return '/venv/bin/python'
  })
  const manager = new VoiceSessionManager({
    db: db as never,
    agents: {} as never,
    notify,
    modelRootDir: '/tmp/voice-models-test',
    runtimeRootDir: '/tmp/voice-runtime-test-absent',
    userDataDir: '/data',
    worker: worker as unknown as VoiceWorkerClient,
    speech: speech as unknown as VoiceSpeechService,
    detectLfm3Runtime: detect,
    installLfm3Runtime: install,
    createLfm3Client: (pythonPath, modelDir) => {
      const client = { pythonPath, modelDir, start: vi.fn(async () => undefined), warm: vi.fn(async () => undefined), stop: vi.fn() }
      lfm3Clients.push(client)
      return client as unknown as Lfm3WorkerClient
    },
  })
  ;(manager as unknown as { models: { resolve: () => Promise<unknown>; list: () => Promise<unknown[]> } }).models.resolve =
    async () => ({ id: LFM3, family: 'lfm3-audio-mlx', dir: '/models/lfm3' })
  ;(manager as unknown as { models: { list: () => Promise<unknown[]> } }).models.list = async () => [
    { id: LFM3, active: true, installed: true },
  ]
  return { manager, worker, notify, detect, install, store, lfm3Clients }
}

function lastStatus(notify: ReturnType<typeof vi.fn>): VoiceSnapshot {
  const calls = notify.mock.calls.filter(([channel]) => channel === 'voice:status')
  return calls[calls.length - 1][1] as VoiceSnapshot
}

describe('LFM3 Python runtime in the session manager', () => {
  it('reports the missing runtime instead of silently disabling voice', async () => {
    const ctx = makeManager([MISSING])
    await ctx.manager.prepareEngine()
    const snapshot = await ctx.manager.snapshot()
    expect(snapshot.engine).toEqual({ state: 'engine_missing', message: MISSING.error })
    expect(snapshot.lfm3Runtime).toMatchObject({ ready: false, error: MISSING.error })
    expect(ctx.worker.load).not.toHaveBeenCalled()
  })

  it('loads LFM3 with the runtime it finds, without VOICE_LFM3_PYTHON', async () => {
    const ctx = makeManager([FOUND])
    await ctx.manager.prepareEngine()
    expect(ctx.worker.setLfm3PythonPath).toHaveBeenLastCalledWith('/venv/bin/python')
    expect(ctx.lfm3Clients[0]).toMatchObject({ pythonPath: '/venv/bin/python', modelDir: '/models/lfm3' })
    expect((await ctx.manager.snapshot()).engine).toMatchObject({ state: 'ready', engine: 'lfm3-audio-mlx' })
  })

  it('a Python chosen in settings is stored and loads LFM3 at once, and the renderer hears about it', async () => {
    const ctx = makeManager([MISSING])
    await ctx.manager.prepareEngine()
    ctx.notify.mockClear()

    const status = await ctx.manager.setLfm3PythonPath('/venv/bin/python')
    expect(ctx.store.voice_lfm3_python).toBe('/venv/bin/python')
    expect(status.ready).toBe(true)
    expect(ctx.worker.load).toHaveBeenCalled()
    const event = lastStatus(ctx.notify)
    expect(event.engine).toMatchObject({ state: 'ready', engine: 'lfm3-audio-mlx' })
    expect(event.lfm3Runtime?.ready).toBe(true)
    expect(ctx.notify).toHaveBeenCalledWith('voice:lfm3Runtime', expect.objectContaining({ ready: true }))
  })

  it('one-click setup reports progress, then loads LFM3', async () => {
    const ctx = makeManager([MISSING])
    await ctx.manager.prepareEngine()
    ctx.notify.mockClear()

    await ctx.manager.installLfm3Runtime()
    const progress = ctx.notify.mock.calls.filter(([channel]) => channel === 'voice:lfm3Runtime').map(([, s]) => s)
    expect(progress[0]).toMatchObject({ installing: true, percent: 0 })
    expect(progress.some((s) => s.installing && s.log.includes('mlx-vlm'))).toBe(true)
    expect(lastStatus(ctx.notify).engine).toMatchObject({ state: 'ready', engine: 'lfm3-audio-mlx' })
  })

  it('a failed setup leaves the reason in the runtime status', async () => {
    const ctx = makeManager([MISSING])
    ctx.install.mockImplementationOnce(async () => {
      throw new Error('Python 3.12 was not found.')
    })
    await expect(ctx.manager.installLfm3Runtime()).rejects.toThrow(/not found/)
    expect(ctx.manager.getLfm3Runtime()).toMatchObject({ installing: false, error: 'Python 3.12 was not found.' })
  })
})
