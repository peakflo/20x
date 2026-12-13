import { describe, it, expect, vi, afterEach } from 'vitest'
import { EventEmitter } from 'events'
import { PassThrough } from 'stream'
import { Lfm3WorkerClient, Lfm3WorkerError, type Lfm3ChildProcess } from './voice-lfm3-worker-client'

/** A stand-in for the Python worker: the test plays its side of the protocol. */
class FakeProcess extends EventEmitter {
  stdout = new PassThrough()
  stderr = new PassThrough()
  written: Array<Record<string, unknown>> = []
  killed: Array<NodeJS.Signals | number | undefined> = []
  stdin = {
    write: (chunk: string): boolean => {
      for (const line of chunk.split('\n').filter(Boolean)) this.written.push(JSON.parse(line))
      return true
    },
    end: (): void => undefined,
  }
  kill = (signal?: NodeJS.Signals | number): boolean => {
    this.killed.push(signal)
    setImmediate(() => this.emit('exit', null, typeof signal === 'string' ? signal : 'SIGTERM'))
    return true
  }
  send(message: Record<string, unknown>): void {
    this.stdout.write(`${JSON.stringify(message)}\n`)
  }
  /** The last request of one kind. */
  last(op: string): Record<string, unknown> {
    const found = [...this.written].reverse().find((m) => m.op === op)
    if (!found) throw new Error(`no ${op} request`)
    return found
  }
}

function setup(options: { requestTimeoutMs?: number; autoReady?: boolean; maxRestarts?: number } = {}) {
  const processes: FakeProcess[] = []
  const spawnProcess = vi.fn((command: string, args: string[]) => {
    void command
    void args
    const child = new FakeProcess()
    processes.push(child)
    if (options.autoReady !== false) setImmediate(() => child.send({ type: 'ready', loadMs: 1234, sampleRate: 24000 }))
    return child as unknown as Lfm3ChildProcess
  })
  const client = new Lfm3WorkerClient({
    pythonPath: '/venv/bin/python',
    modelDir: '/models/lfm3',
    scriptPath: '/app/voice-lfm3-worker.py',
    spawnProcess,
    ...(options.requestTimeoutMs ? { requestTimeoutMs: options.requestTimeoutMs } : {}),
    ...(options.maxRestarts !== undefined ? { maxRestarts: options.maxRestarts } : {}),
  })
  const current = (): FakeProcess => processes[processes.length - 1]
  return { client, spawnProcess, processes, current }
}

const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

async function waitFor<T>(read: () => T | undefined, tries = 50): Promise<T> {
  for (let i = 0; i < tries; i++) {
    const value = read()
    if (value !== undefined) return value
    await tick()
  }
  throw new Error('timed out waiting')
}

describe('Lfm3WorkerClient', () => {
  let client: Lfm3WorkerClient | null = null
  afterEach(() => {
    client?.stop()
    client = null
    vi.useRealTimers()
  })

  it('starts one persistent process and answers requests over JSON lines', async () => {
    const ctx = setup()
    client = ctx.client
    await ctx.client.start()
    expect(ctx.spawnProcess).toHaveBeenCalledWith('/venv/bin/python', ['-I', '/app/voice-lfm3-worker.py', '/models/lfm3'])
    expect(ctx.client.state).toBe('ready')
    expect(ctx.client.loadMs).toBe(1234)

    const pending = ctx.client.asr(Buffer.from([1, 2, 3, 4]))
    const req = await waitFor(() => ctx.current().written.find((m) => m.op === 'asr'))
    expect(req.pcm16).toBe(Buffer.from([1, 2, 3, 4]).toString('base64'))
    ctx.current().send({ id: req.id, type: 'result', text: ' What is the capital of France? ', ms: 410 })
    await expect(pending).resolves.toEqual({ text: 'What is the capital of France?', ms: 410 })

    // The second request reuses the same warm process.
    const second = ctx.client.asr(Buffer.from([5, 6]))
    const req2 = await waitFor(() => ctx.current().written.filter((m) => m.op === 'asr')[1])
    ctx.current().send({ id: req2.id, type: 'result', text: 'Hi', ms: 300 })
    await second
    expect(ctx.spawnProcess).toHaveBeenCalledTimes(1)
  })

  it('streams the decision, the reply text and audio before the result', async () => {
    const ctx = setup()
    client = ctx.client
    const onDecision = vi.fn()
    const onText = vi.fn()
    const onAudio = vi.fn()
    const pending = ctx.client.chat(
      { messages: [{ role: 'user', content: 'hi' }], speak: true, voice: 'male', speakSystem: 'Be brief.' },
      { onDecision, onText, onAudio }
    )
    const req = await waitFor(() => ctx.current().written.find((m) => m.op === 'chat'))
    expect(req).toMatchObject({ speak: true, voice: 'male', speakSystem: 'Be brief.', messages: [{ role: 'user', content: 'hi' }] })
    const pcm = Buffer.from([0, 1, 2, 3])
    ctx.current().send({ id: req.id, type: 'decision', kind: 'answer', ms: 90 })
    ctx.current().send({ id: req.id, type: 'text', delta: 'Hello' })
    ctx.current().send({ id: req.id, type: 'audio', pcm16: pcm.toString('base64'), sampleRate: 24000, index: 0 })
    // Lines for other requests are ignored.
    ctx.current().send({ id: 'other', type: 'text', delta: 'nope' })
    ctx.current().send({ id: req.id, type: 'result', kind: 'answer', text: 'Hello there.', spoken: true, ms: 2100, firstAudioMs: 800 })
    const result = await pending
    expect(onDecision).toHaveBeenCalledWith('answer', 90)
    expect(onText).toHaveBeenCalledTimes(1)
    expect(onText).toHaveBeenCalledWith('Hello')
    expect(onAudio).toHaveBeenCalledWith({ pcm, sampleRate: 24000, index: 0 })
    expect(result).toEqual({ kind: 'answer', text: 'Hello there.', spoken: true, ms: 2100, firstAudioMs: 800 })
  })

  it('returns a tool call as text for validation by 20x', async () => {
    const ctx = setup()
    client = ctx.client
    const pending = ctx.client.chat({ messages: [{ role: 'user', content: 'list' }], tools: [{}] })
    const req = await waitFor(() => ctx.current().written.find((m) => m.op === 'chat'))
    ctx.current().send({ id: req.id, type: 'result', kind: 'tool_call', text: '<tool_call>x</tool_call>', ms: 900 })
    await expect(pending).resolves.toMatchObject({ kind: 'tool_call', text: '<tool_call>x</tool_call>', spoken: false })
  })

  it('reports a worker error for one request and keeps serving the next', async () => {
    const ctx = setup()
    client = ctx.client
    const failing = ctx.client.tts('hello', 'male')
    const req = await waitFor(() => ctx.current().written.find((m) => m.op === 'tts'))
    expect(req).toMatchObject({ text: 'hello', voice: 'male' })
    ctx.current().send({ id: req.id, type: 'error', message: 'ValueError: bad' })
    await expect(failing).rejects.toMatchObject({ code: 'failed', message: 'ValueError: bad' })
    expect(ctx.client.state).toBe('ready')
  })

  it('fails pending requests when the process crashes, then restarts it warm', async () => {
    const ctx = setup()
    client = ctx.client
    const crashes = vi.fn()
    ctx.client.on('crashed', crashes)
    const pending = ctx.client.asr(Buffer.from([1, 2]))
    await waitFor(() => ctx.current().written.find((m) => m.op === 'asr'))
    ctx.current().stderr.write('Segmentation fault\n')
    await tick()
    ctx.current().emit('exit', 139, null)
    await expect(pending).rejects.toMatchObject({ code: 'crashed' })
    expect(crashes).toHaveBeenCalled()
    // Restarted without waiting for the next request.
    await waitFor(() => (ctx.processes.length === 2 ? true : undefined))
    await waitFor(() => (ctx.client.state === 'ready' ? true : undefined))

    const next = ctx.client.asr(Buffer.from([3]))
    const req = await waitFor(() => ctx.processes[1].written.find((m) => m.op === 'asr'))
    ctx.processes[1].send({ id: req.id, type: 'result', text: 'ok', ms: 1 })
    await expect(next).resolves.toMatchObject({ text: 'ok' })
  })

  it('gives up after repeated crashes instead of looping', async () => {
    const ctx = setup({ maxRestarts: 1 })
    client = ctx.client
    await ctx.client.start()
    ctx.current().emit('exit', 1, null)
    await waitFor(() => (ctx.processes.length === 2 && ctx.client.state === 'ready' ? true : undefined))
    ctx.current().emit('exit', 1, null)
    await tick()
    expect(ctx.client.state).toBe('failed')
    await expect(ctx.client.asr(Buffer.from([1]))).rejects.toBeInstanceOf(Lfm3WorkerError)
    expect(ctx.processes).toHaveLength(2)
  })

  it('reports a model that cannot load', async () => {
    const ctx = setup({ autoReady: false })
    client = ctx.client
    const starting = ctx.client.start()
    await tick()
    ctx.current().send({ type: 'fatal', message: "ModuleNotFoundError: No module named 'mlx_vlm'" })
    await tick()
    ctx.current().emit('exit', 1, null)
    await expect(starting).rejects.toMatchObject({ code: 'start_failed' })
    expect(ctx.client.state).toBe('failed')
    expect(ctx.client.failure).toContain('mlx_vlm')
  })

  it('times out a hung request, kills the process and starts a fresh one', async () => {
    const ctx = setup({ requestTimeoutMs: 50 })
    client = ctx.client
    await ctx.client.start()
    const pending = ctx.client.chat({ messages: [] })
    await expect(pending).rejects.toMatchObject({ code: 'timeout' })
    expect(ctx.processes[0].killed).toContain('SIGKILL')
    await waitFor(() => (ctx.processes.length === 2 ? true : undefined))
  })

  it('cancels a request: tells the worker and rejects at once', async () => {
    const ctx = setup()
    client = ctx.client
    const abort = new AbortController()
    const pending = ctx.client.chat({ messages: [], speak: true }, { signal: abort.signal })
    const req = await waitFor(() => ctx.current().written.find((m) => m.op === 'chat'))
    abort.abort()
    await expect(pending).rejects.toMatchObject({ code: 'cancelled' })
    expect(ctx.current().written).toContainEqual({ op: 'cancel', target: req.id })
    // A late result for the cancelled request is ignored.
    ctx.current().send({ id: req.id, type: 'result', text: 'late' })
    await tick()
  })

  it('stops the process on stop() and starts again on the next request', async () => {
    const ctx = setup()
    client = ctx.client
    await ctx.client.start()
    ctx.client.stop()
    expect(ctx.processes[0].killed).toContain('SIGTERM')
    expect(ctx.client.state).toBe('stopped')
    await tick()
    // The exit of a stopped process is not a crash.
    expect(ctx.processes).toHaveLength(1)
    const pending = ctx.client.asr(Buffer.from([1]))
    const req = await waitFor(() => ctx.processes[1]?.written.find((m) => m.op === 'asr'))
    ctx.processes[1].send({ id: req.id, type: 'result', text: 'again', ms: 1 })
    await expect(pending).resolves.toMatchObject({ text: 'again' })
  })
})
