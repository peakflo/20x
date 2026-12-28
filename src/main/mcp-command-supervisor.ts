import { primeMcpWorkerRuntime, unpackedMcpWorkerPath } from './mcp-worker-runtime'
import { fork, type ChildProcess } from 'node:child_process'
import type { McpCommandSpec, McpCommandWorkerMessage, McpCommandHostMessage } from './mcp-command-protocol'

type Callbacks = { message(message: unknown): void; closed(diagnostic?: string): void }
type Entry = Callbacks & { pid?: number; ready: Promise<void>; resolve(): void; reject(error: Error): void }

/** Shares only a guardian, never an MCP process, between one session's servers. */
export class McpCommandSupervisor {
  private worker?: ChildProcess
  private entries = new Map<string, Entry>()
  private stopping?: Promise<void>
  private ended = false
  private startQueue: Promise<void> = Promise.resolve()
  private closedWaiters = new Map<string, Set<() => void>>()

  constructor(private readonly workerPath: string) {}

  private post(message: McpCommandHostMessage): void {
    if (!this.worker?.connected) throw new Error('MCP command guardian is not available')
    this.worker.send(message, error => {
      if (error) this.entries.get(message.key)?.reject(new Error('MCP command guardian disconnected'))
    })
  }

  start(key: string, spec: McpCommandSpec, callbacks: Callbacks): Promise<void> {
    const operation = this.startQueue.then(() => this.startOne(key, spec, callbacks))
    this.startQueue = operation.catch(() => undefined)
    return operation
  }

  private async startOne(key: string, spec: McpCommandSpec, callbacks: Callbacks): Promise<void> {
    if (this.ended) throw new Error('MCP session has ended')
    if (this.worker && !this.worker.connected && this.worker.exitCode === null && this.worker.signalCode === null) {
      await new Promise<void>(resolve => this.worker!.once('exit', () => resolve()))
    }
    const existing = this.entries.get(key)
    if (existing) return existing.ready
    if (this.stopping) return Promise.reject(new Error('MCP session has ended'))
    if (!this.worker) {
      const runtime = await primeMcpWorkerRuntime({ PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR,
        TEMP: process.env.TEMP, SystemRoot: process.env.SystemRoot })
      if (this.ended) throw new Error('MCP session has ended')
      if (!runtime) throw new Error('MCP command relay needs Node.js 22.13 or newer (23.x requires 23.4)')
      this.worker = fork(unpackedMcpWorkerPath(this.workerPath), [], {
        execPath: runtime.execPath, execArgv: [], env: runtime.env,
        stdio: ['ignore', 'ignore', 'ignore', 'ipc']
      })
      const worker = this.worker
      worker.on('message', (message: McpCommandWorkerMessage) => {
        const entry = this.entries.get(message.key)
        if (!entry) return
        if (message.kind === 'started') { entry.pid = message.pid; entry.resolve() }
        if (message.kind === 'message') entry.message(message.message)
        if (message.kind === 'error') { entry.reject(new Error('MCP command failed')); entry.closed() }
        if (message.kind === 'closed') {
          this.entries.delete(message.key)
          for (const done of this.closedWaiters.get(message.key) ?? []) done()
          this.closedWaiters.delete(message.key)
          entry.reject(new Error('MCP command stopped'))
          entry.closed(message.diagnostic)
          if (!this.entries.size && worker.connected) worker.disconnect()
        }
      })
      const died = (): void => {
        // If the guardian itself crashes, the live host still knows each group.
        for (const entry of this.entries.values()) {
          if (entry.pid) { try { process.kill(-entry.pid, 'SIGKILL') } catch { /* gone */ } }
          entry.reject(new Error('MCP command guardian stopped'))
          entry.closed()
        }
        this.entries.clear()
        for (const waiters of this.closedWaiters.values()) for (const done of waiters) done()
        this.closedWaiters.clear()
        if (this.worker === worker) this.worker = undefined
      }
      worker.once('exit', died)
      worker.once('error', died)
    }
    let resolve!: () => void
    let reject!: (error: Error) => void
    const ready = new Promise<void>((ok, fail) => { resolve = ok; reject = fail })
    this.entries.set(key, { ...callbacks, ready, resolve, reject })
    this.post({ kind: 'start', key, spec })
    return ready
  }

  send(key: string, message: unknown): void { this.post({ kind: 'send', key, message }) }
  stop(key: string): Promise<void> {
    if (!this.entries.has(key)) return Promise.resolve()
    const stopped = new Promise<void>(resolve => {
      const waiters = this.closedWaiters.get(key) ?? new Set<() => void>()
      waiters.add(resolve)
      this.closedWaiters.set(key, waiters)
    })
    if (this.worker?.connected) this.post({ kind: 'stop', key })
    return stopped
  }

  close(): Promise<void> {
    this.ended = true
    if (this.stopping) return this.stopping
    const worker = this.worker
    if (!worker) return this.startQueue
    this.stopping = new Promise<void>(resolve => {
      const timer = setTimeout(() => {
        for (const entry of this.entries.values()) {
          if (entry.pid) { try { process.kill(-entry.pid, 'SIGKILL') } catch { /* gone */ } }
        }
        worker.kill('SIGKILL')
      }, 1500)
      worker.once('exit', () => { clearTimeout(timer); resolve() })
      if (worker.connected) worker.disconnect()
      else worker.kill('SIGTERM')
    })
    return this.stopping
  }
}
