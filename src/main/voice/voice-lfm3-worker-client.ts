/**
 * Client for the persistent LFM3 Audio worker (`voice-lfm3-worker.py`).
 *
 * One Python process loads the model once and stays warm. Speech recognition,
 * the chat/tool decision, spoken replies and text-to-speech all go through it,
 * one request at a time, as JSON lines over stdin/stdout. Before this, every
 * model step started a new Python process and loaded 1.7 GB again.
 *
 * The client starts the worker lazily (or when asked to prewarm), restarts it
 * after a crash (bounded), kills it when a request hangs, and stops it on
 * `stop()` — the app calls that on quit, on a model change and when voice is
 * switched off.
 */

import { spawn } from 'child_process'
import { EventEmitter } from 'events'
import { join } from 'path'
import { unpackedAsarPath } from './voice-worker-client'

/** The parts of a child process the client uses. Tests pass a fake. */
export interface Lfm3ChildProcess {
  stdin: { write: (chunk: string) => boolean; end: () => void } | null
  stdout: NodeJS.ReadableStream | null
  stderr: NodeJS.ReadableStream | null
  pid?: number
  kill: (signal?: NodeJS.Signals | number) => boolean
  on(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): this
  on(event: 'error', listener: (err: Error) => void): this
}

export type Lfm3Spawn = (command: string, args: string[]) => Lfm3ChildProcess

export interface Lfm3WorkerOptions {
  pythonPath: string
  modelDir: string
  scriptPath?: string
  spawnProcess?: Lfm3Spawn
  /** Model load. The first load on a cold disk can take a while. */
  startTimeoutMs?: number
  /** Default per-request limit. */
  requestTimeoutMs?: number
  /** Crashes tolerated inside `restartWindowMs` before giving up. */
  maxRestarts?: number
  restartWindowMs?: number
  log?: (message: string) => void
}

export type Lfm3WorkerState = 'stopped' | 'starting' | 'ready' | 'failed'

export interface Lfm3AudioChunk {
  pcm: Buffer
  sampleRate: number
  index: number
}

export interface Lfm3StreamHandlers {
  onDecision?: (kind: 'answer' | 'tool_call', ms: number) => void
  onText?: (delta: string) => void
  onAudio?: (chunk: Lfm3AudioChunk) => void
  signal?: AbortSignal
  timeoutMs?: number
}

export interface Lfm3ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool'
  content: string
  tool_calls?: Array<{ type: 'function'; function: { name: string; arguments: Record<string, unknown> } }>
}

export interface Lfm3ChatRequest {
  messages: Lfm3ChatMessage[]
  tools?: unknown[]
  /** Speak a direct answer (streamed audio) instead of returning text only. */
  speak?: boolean
  /** System prompt for the spoken reply (without the tool catalogue). */
  speakSystem?: string
  /** A tool is required: the reply starts with this text and the model goes on from there. */
  prefix?: string
  /** Skip the tool decision and answer. */
  answerOnly?: boolean
  maxTokens?: number
  /** Upper bound on the spoken reply length. */
  maxSeconds?: number
}

export interface Lfm3ChatResult {
  kind: 'answer' | 'tool_call'
  text: string
  spoken?: boolean
  ms: number
  firstAudioMs?: number | null
  /** Worker-side timings, for the latency log. */
  decisionMs?: number
  speakPrefillMs?: number
  /** The interleaved reply came out without audio and was spoken with TTS. */
  ttsFallback?: boolean
}

export interface Lfm3AsrResult {
  text: string
  ms: number
}

export interface Lfm3TtsResult {
  text: string
  ms: number
  audioChunks: number
}

export const LFM3_START_TIMEOUT_MS = 3 * 60 * 1000
export const LFM3_REQUEST_TIMEOUT_MS = 2 * 60 * 1000
/** A failed start is retried on the next request after this long. */
export const LFM3_RETRY_AFTER_FAILURE_MS = 30 * 1000
const MAX_LINE_CHARS = 32 * 1024 * 1024

interface Pending {
  resolve: (value: Record<string, unknown>) => void
  reject: (err: Error) => void
  handlers: Lfm3StreamHandlers
  timer: NodeJS.Timeout
  cleanup: () => void
}

export class Lfm3WorkerError extends Error {
  constructor(
    message: string,
    readonly code: 'timeout' | 'cancelled' | 'crashed' | 'failed' | 'stopped' | 'start_failed'
  ) {
    super(message)
    this.name = 'Lfm3WorkerError'
  }
}

export class Lfm3WorkerClient extends EventEmitter {
  private child: Lfm3ChildProcess | null = null
  private startPromise: Promise<void> | null = null
  private pending = new Map<string, Pending>()
  private nextId = 1
  private buffer = ''
  private stderrTail = ''
  private crashes: number[] = []
  private stopping = false
  private _state: Lfm3WorkerState = 'stopped'
  private _failure: string | null = null
  private _loadMs: number | null = null
  private failedAt = 0

  constructor(private readonly options: Lfm3WorkerOptions) {
    super()
  }

  get state(): Lfm3WorkerState {
    return this._state
  }

  get failure(): string | null {
    return this._failure
  }

  get loadMs(): number | null {
    return this._loadMs
  }

  get pythonPath(): string {
    return this.options.pythonPath
  }

  get modelDir(): string {
    return this.options.modelDir
  }

  /** Starts the worker if needed and resolves once the model is loaded. */
  start(): Promise<void> {
    if (this._state === 'ready' && this.child) return Promise.resolve()
    if (this.startPromise) return this.startPromise
    if (this._state === 'failed' && Date.now() - this.failedAt < LFM3_RETRY_AFTER_FAILURE_MS) {
      return Promise.reject(new Lfm3WorkerError(this._failure ?? 'The LFM3 worker failed.', 'start_failed'))
    }
    this.stopping = false
    this._state = 'starting'
    this.emit('state', this._state)
    const startPromise = new Promise<void>((resolve, reject) => {
      let settled = false
      const settle = (err?: Error): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        this.off('ready', onReady)
        this.off('startFailed', onFail)
        this.startPromise = null
        if (err) reject(err)
        else resolve()
      }
      const onReady = (): void => settle()
      const onFail = (err: Error): void => settle(err)
      const timer = setTimeout(() => {
        this.kill()
        this.markFailed('The LFM3 model took too long to load.')
        settle(new Lfm3WorkerError('The LFM3 model took too long to load.', 'start_failed'))
      }, this.options.startTimeoutMs ?? LFM3_START_TIMEOUT_MS)
      timer.unref?.()
      this.once('ready', onReady)
      this.once('startFailed', onFail)
      try {
        this.spawnChild()
      } catch (err) {
        settle(new Lfm3WorkerError(err instanceof Error ? err.message : String(err), 'start_failed'))
      }
    })
    this.startPromise = startPromise
    // A failed start is reported to whoever awaits it; nobody may be.
    startPromise.catch(() => undefined)
    return startPromise
  }

  /** Recognises 16 kHz mono 16-bit PCM. */
  async asr(pcm16: Buffer, handlers: Lfm3StreamHandlers = {}): Promise<Lfm3AsrResult> {
    const result = await this.request('asr', { pcm16: pcm16.toString('base64') }, handlers)
    return { text: String(result.text ?? '').trim(), ms: Number(result.ms ?? 0) }
  }

  /** One conversation step: a tool call, or an answer (spoken when asked). */
  async chat(request: Lfm3ChatRequest, handlers: Lfm3StreamHandlers = {}): Promise<Lfm3ChatResult> {
    const result = await this.request('chat', { ...request }, handlers)
    return {
      kind: result.kind === 'tool_call' ? 'tool_call' : 'answer',
      text: String(result.text ?? ''),
      spoken: result.spoken === true,
      ms: Number(result.ms ?? 0),
      firstAudioMs: typeof result.firstAudioMs === 'number' ? result.firstAudioMs : null,
      ...(typeof result.decisionMs === 'number' ? { decisionMs: result.decisionMs } : {}),
      ...(typeof result.speakPrefillMs === 'number' ? { speakPrefillMs: result.speakPrefillMs } : {}),
      ...(result.ttsFallback === true ? { ttsFallback: true } : {}),
    }
  }

  /** Speaks `text` with the LFM3 voice, streaming audio as it is produced. */
  async tts(text: string, handlers: Lfm3StreamHandlers = {}): Promise<Lfm3TtsResult> {
    const result = await this.request('tts', { text }, handlers)
    return { text: String(result.text ?? text), ms: Number(result.ms ?? 0), audioChunks: Number(result.audioChunks ?? 0) }
  }

  /** Prefills system prompts (and their tool catalogues) so the first turn is fast. */
  async warm(prompts: Array<{ system: string; tools?: unknown[] }>): Promise<void> {
    await this.request('warm', { prompts }, {})
  }

  /** Stops the worker and fails whatever was waiting. A later request starts it again. */
  stop(): void {
    this.stopping = true
    this.failAll(new Lfm3WorkerError('The LFM3 worker was stopped.', 'stopped'))
    this.kill()
    this._state = 'stopped'
    this._failure = null
    this.crashes = []
    this.emit('state', this._state)
  }

  // ── Requests ──────────────────────────────────────────────

  private async request(
    op: string,
    payload: Record<string, unknown>,
    handlers: Lfm3StreamHandlers
  ): Promise<Record<string, unknown>> {
    if (handlers.signal?.aborted) throw new Lfm3WorkerError('Cancelled.', 'cancelled')
    await this.start()
    if (handlers.signal?.aborted) throw new Lfm3WorkerError('Cancelled.', 'cancelled')
    const id = String(this.nextId++)
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const timeoutMs = handlers.timeoutMs ?? this.options.requestTimeoutMs ?? LFM3_REQUEST_TIMEOUT_MS
      const onAbort = (): void => {
        const entry = this.pending.get(id)
        if (!entry) return
        this.pending.delete(id)
        entry.cleanup()
        this.write({ op: 'cancel', target: id })
        reject(new Lfm3WorkerError('Cancelled.', 'cancelled'))
      }
      const timer = setTimeout(() => {
        const entry = this.pending.get(id)
        if (!entry) return
        this.pending.delete(id)
        entry.cleanup()
        reject(new Lfm3WorkerError(`The LFM3 model did not answer within ${Math.round(timeoutMs / 1000)} s.`, 'timeout'))
        // A hung generation blocks every request behind it. Start afresh.
        this.options.log?.(`[lfm3-worker] request ${op} timed out; restarting the worker`)
        this.restartAfterHang()
      }, timeoutMs)
      timer.unref?.()
      handlers.signal?.addEventListener('abort', onAbort, { once: true })
      this.pending.set(id, {
        resolve,
        reject,
        handlers,
        timer,
        cleanup: () => {
          clearTimeout(timer)
          handlers.signal?.removeEventListener('abort', onAbort)
        },
      })
      if (!this.write({ id, op, ...payload })) {
        const entry = this.pending.get(id)
        this.pending.delete(id)
        entry?.cleanup()
        reject(new Lfm3WorkerError('The LFM3 worker is not running.', 'crashed'))
      }
    })
  }

  private write(message: Record<string, unknown>): boolean {
    const stdin = this.child?.stdin
    if (!stdin) return false
    try {
      stdin.write(`${JSON.stringify(message)}\n`)
      return true
    } catch {
      return false
    }
  }

  // ── Process ───────────────────────────────────────────────

  private spawnChild(): void {
    const script = this.options.scriptPath ?? defaultLfm3WorkerScript()
    const run = this.options.spawnProcess ?? defaultSpawn
    const child = run(this.options.pythonPath, ['-I', script, this.options.modelDir])
    this.child = child
    this.buffer = ''
    this.stderrTail = ''
    child.stdout?.setEncoding?.('utf8')
    child.stdout?.on('data', (chunk: Buffer | string) => {
      if (this.child !== child) return
      this.onStdout(typeof chunk === 'string' ? chunk : chunk.toString('utf8'))
    })
    child.stderr?.on('data', (chunk: Buffer | string) => {
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
      this.stderrTail = (this.stderrTail + text).slice(-4000)
    })
    child.on('error', (err) => {
      if (this.child !== child) return
      this.options.log?.(`[lfm3-worker] process error: ${err.message}`)
      this.onExit(child, null, null, err.message)
    })
    child.on('exit', (code, signal) => this.onExit(child, code, signal))
  }

  private onStdout(text: string): void {
    this.buffer += text
    if (this.buffer.length > MAX_LINE_CHARS) {
      this.options.log?.('[lfm3-worker] output line too long; restarting')
      this.buffer = ''
      this.restartAfterHang()
      return
    }
    let newline = this.buffer.indexOf('\n')
    while (newline >= 0) {
      const line = this.buffer.slice(0, newline).trim()
      this.buffer = this.buffer.slice(newline + 1)
      if (line) this.onLine(line)
      newline = this.buffer.indexOf('\n')
    }
  }

  private onLine(line: string): void {
    let message: Record<string, unknown>
    try {
      message = JSON.parse(line) as Record<string, unknown>
    } catch {
      this.options.log?.(`[lfm3-worker] ignored a non-protocol line: ${line.slice(0, 200)}`)
      return
    }
    const type = message.type
    if (type === 'ready') {
      this._state = 'ready'
      this._failure = null
      this._loadMs = typeof message.loadMs === 'number' ? message.loadMs : null
      this.emit('state', this._state)
      this.emit('ready', message)
      return
    }
    if (type === 'fatal') {
      this._failure = String(message.message ?? 'The LFM3 model could not be loaded.')
      return
    }
    const id = typeof message.id === 'string' ? message.id : ''
    const entry = id ? this.pending.get(id) : undefined
    if (!entry) return
    switch (type) {
      case 'decision':
        entry.handlers.onDecision?.(message.kind === 'tool_call' ? 'tool_call' : 'answer', Number(message.ms ?? 0))
        return
      case 'text':
        if (typeof message.delta === 'string') entry.handlers.onText?.(message.delta)
        return
      case 'audio':
        if (typeof message.pcm16 === 'string') {
          entry.handlers.onAudio?.({
            pcm: Buffer.from(message.pcm16, 'base64'),
            sampleRate: Number(message.sampleRate ?? 24000),
            index: Number(message.index ?? 0),
          })
        }
        return
      case 'result':
        this.pending.delete(id)
        entry.cleanup()
        entry.resolve(message)
        return
      case 'cancelled':
        this.pending.delete(id)
        entry.cleanup()
        entry.reject(new Lfm3WorkerError('Cancelled.', 'cancelled'))
        return
      case 'error':
        this.pending.delete(id)
        entry.cleanup()
        entry.reject(new Lfm3WorkerError(String(message.message ?? 'The LFM3 model failed.'), 'failed'))
        return
    }
  }

  private onExit(child: Lfm3ChildProcess, code: number | null, signal: NodeJS.Signals | null, reason?: string): void {
    if (this.child !== child) return
    this.child = null
    const wasStarting = this._state === 'starting'
    const detail =
      this._failure ??
      reason ??
      (this.stderrTail.trim().split('\n').pop() || `exit code ${code ?? signal ?? 'unknown'}`)
    this.failAll(new Lfm3WorkerError(`The LFM3 worker stopped: ${detail}`, 'crashed'))
    if (this.stopping) return
    this.options.log?.(`[lfm3-worker] exited (${code ?? signal}): ${detail}`)

    if (wasStarting) {
      this.markFailed(detail)
      this.emit('startFailed', new Lfm3WorkerError(`The LFM3 model could not be loaded: ${detail}`, 'start_failed'))
      return
    }
    // A crash while warm: start again so the next turn is not cold, unless it
    // keeps crashing.
    const now = Date.now()
    const windowMs = this.options.restartWindowMs ?? 5 * 60 * 1000
    this.crashes = this.crashes.filter((at) => now - at < windowMs)
    this.crashes.push(now)
    if (this.crashes.length > (this.options.maxRestarts ?? 3)) {
      this.markFailed(`The LFM3 worker crashed ${this.crashes.length} times: ${detail}`)
      return
    }
    this._state = 'stopped'
    this.emit('state', this._state)
    this.emit('crashed', detail)
    void this.start().catch(() => undefined)
  }

  private markFailed(message: string): void {
    this._state = 'failed'
    this._failure = message
    this.failedAt = Date.now()
    this.emit('state', this._state)
  }

  private restartAfterHang(): void {
    const child = this.child
    if (!child) return
    this.child = null
    this.failAll(new Lfm3WorkerError('The LFM3 worker was restarted.', 'crashed'))
    try {
      child.kill('SIGKILL')
    } catch {
      // already gone
    }
    this._state = 'stopped'
    this.emit('state', this._state)
    void this.start().catch(() => undefined)
  }

  private failAll(err: Error): void {
    const entries = [...this.pending.values()]
    this.pending.clear()
    for (const entry of entries) {
      entry.cleanup()
      entry.reject(err)
    }
  }

  private kill(): void {
    const child = this.child
    this.child = null
    if (!child) return
    try {
      child.stdin?.end()
    } catch {
      // ignore
    }
    try {
      child.kill('SIGTERM')
    } catch {
      // already gone
    }
  }
}

function defaultSpawn(command: string, args: string[]): Lfm3ChildProcess {
  return spawn(command, args, {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    env: { ...process.env, PYTHONUNBUFFERED: '1', TOKENIZERS_PARALLELISM: 'false' },
  }) as unknown as Lfm3ChildProcess
}

/** Copied next to the main bundle by `electron.vite.config.ts`. */
export function defaultLfm3WorkerScript(): string {
  return unpackedAsarPath(join(__dirname, 'voice', 'voice-lfm3-worker.py'))
}
