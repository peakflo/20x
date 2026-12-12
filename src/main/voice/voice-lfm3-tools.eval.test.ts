/**
 * Does LFM3 pick the right 20x tool? Opt-in: runs the real model, so it needs
 * Apple Silicon, the LFM3 Audio checkpoint and its Python runtime.
 *
 *   VOICE_LFM3_EVAL=1 VOICE_LFM3_PYTHON=.../bin/python \
 *   VOICE_LFM3_MODEL_DIR=".../voice-models/lfm3-audio-2b-mlx-4bit" \
 *   pnpm test:run --project main src/main/voice/voice-lfm3-tools.eval.test.ts
 *
 * Optional: VOICE_LFM3_EVAL_RUNS (default 3), VOICE_LFM3_EVAL_ONLY (part of a
 * case ID or group), VOICE_LFM3_EVAL_TUNING=1 (without the blind set), VOICE_LFM3_EVAL_OUT (JSON report),
 * VOICE_LFM3_EVAL_PROMPTS (directory for the requests sent to the model), VOICE_LFM3_EVAL_SAY=1
 * (each request is synthesised with `say` and recognised by LFM3 first).
 *
 * Everything but the speaker and the microphone is the production path: the
 * session manager, the worker, the tool loop and the task routes on a temporary
 * database. Nothing is confirmed, so nothing is changed.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { EventEmitter } from 'events'
import { execFileSync } from 'child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { createPerfDb } from '../../../test/helpers/perf-helpers'
import { makeTask } from '../../../test/helpers/task-fixtures'
import { DENIAL, EVAL_CASES, EVAL_TASKS, type EvalCase } from '../../../test/voice/lfm3-eval-cases'
import type { VoiceActionOutcome } from '../../shared/voice'
import { callToolForScope, FULL_ACCESS_SCOPE } from '../mcp-servers/task-management-core'
import { handleRoute } from '../task-api-server'
import { Lfm3WorkerClient } from './voice-lfm3-worker-client'
import { VoiceSessionManager } from './voice-session-manager'
import type { StandaloneStep } from './voice-standalone-loop'

const env = process.env
const READY = env.VOICE_LFM3_EVAL === '1' && Boolean(env.VOICE_LFM3_PYTHON && env.VOICE_LFM3_MODEL_DIR)
const RUNS = Number(env.VOICE_LFM3_EVAL_RUNS ?? 3)
const SAY = env.VOICE_LFM3_EVAL_SAY === '1'

type Outcome = VoiceActionOutcome & { steps?: StandaloneStep[] }

interface Row {
  id: string
  group: string
  set: 'tuning' | 'held-out' | 'blind'
  run: number
  heard: string
  calls: Array<{ tool: string; arguments: Record<string, unknown> }>
  status: string
  reply: string
  /** What the model itself returned, step by step. */
  raw: string[]
  ms: number
  /** A tool was needed and the right one was called, or none was needed and none was. */
  selected: boolean
  argsOk: boolean
  falseCall: boolean
  denial: boolean
  /** A tool was needed, none was called, and the reply did not say it failed. */
  bluff: boolean
  ok: boolean
}

class FakeWorker extends EventEmitter {
  load = vi.fn(async () => undefined)
  startTurn = vi.fn()
  pushAudio = vi.fn()
  endTurn = vi.fn()
  cancelTurn = vi.fn()
  unload = vi.fn()
  stop = vi.fn()
  setRuntimeModulePath = vi.fn()
  isRunning = true
  isLoaded = true
}

/** A muted speaker: accepts the streamed reply and says nothing else. */
function fakeSpeech(onChunk: () => void) {
  return {
    setSpeakingListener: vi.fn(),
    setRuntimeModulePath: vi.fn(),
    setLfm3Client: vi.fn(),
    shutdown: vi.fn(),
    prepare: vi.fn(async () => undefined),
    speak: vi.fn(async () => false),
    stop: vi.fn(),
    interrupt: vi.fn(),
    openExternalSpeech: () => 'speech',
    pushExternalSpeech: onChunk,
    endExternalSpeech: vi.fn(),
  }
}

function sayPcm(text: string): Buffer {
  const dir = mkdtempSync(join(tmpdir(), 'lfm3-say-'))
  const file = join(dir, 'say.wav')
  try {
    execFileSync('say', ['-o', file, '--data-format=LEI16@16000', text])
    const wav = readFileSync(file)
    return wav.subarray(wav.indexOf('data') + 8)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

describe.skipIf(!READY)('LFM3 tool choice (real model)', () => {
  let client: Lfm3WorkerClient
  let perf: ReturnType<typeof createPerfDb>
  let titles = new Map<string, string>()
  const rows: Row[] = []
  let raw: string[] = []
  let prompts: unknown[] = []

  beforeAll(async () => {
    perf = createPerfDb('lfm3-eval-')
    for (const task of EVAL_TASKS) perf.db.createTask(makeTask({ ...task, description: '' }))
    titles = new Map(perf.db.getTasks().map((t) => [t.id, t.title]))
    client = new Lfm3WorkerClient({
      pythonPath: env.VOICE_LFM3_PYTHON!,
      modelDir: env.VOICE_LFM3_MODEL_DIR!,
      scriptPath: join(__dirname, 'voice-lfm3-worker.py'),
    })
    const chat = client.chat.bind(client)
    client.chat = async (request, handlers) => {
      prompts.push(structuredClone(request))
      // Enough to judge a reply. Reading a whole task list aloud takes half a minute.
      const result = await chat({ ...request, maxSeconds: 8 }, handlers)
      raw.push(result.text)
      return result
    }
    await client.start()
  }, 240_000)

  afterAll(() => {
    client?.stop()
    perf?.cleanup()
    if (rows.length) report(rows)
  })

  function makeManager() {
    const settings: Record<string, string> = { voice_enabled: 'true', voice_model_id: 'lfm3-audio-2b-mlx-4bit' }
    const worker = new FakeWorker()
    let outcome: ((value: Outcome) => void) | null = null
    let chunk: (() => void) | null = null
    const manager = new VoiceSessionManager({
      db: {
        getTasks: () => perf.db.getTasks(),
        getTask: (id: string) => perf.db.getTask(id),
        getSetting: (key: string) => settings[key],
        setSetting: (key: string, value: string) => void (settings[key] = value),
      } as never,
      agents: {} as never,
      notify: (channel, data) => {
        if (channel === 'voice:outcome' && (data as Outcome).status !== 'cancelled') outcome?.(data as Outcome)
      },
      modelRootDir: '/tmp/lfm3-eval-absent',
      runtimeRootDir: '/tmp/lfm3-eval-absent',
      userDataDir: '/tmp/lfm3-eval-absent',
      worker: worker as never,
      speech: fakeSpeech(() => chunk?.()) as never,
      taskMcpCall: (name, args) =>
        callToolForScope(name, args, FULL_ACCESS_SCOPE, (route, params) => handleRoute(perf.db, route, params)),
      log: () => undefined,
    })
    const inner = manager as unknown as {
      lfm3: unknown
      lfm3ModelDir: string
      chat: { addTurn: (messages: Array<{ role: string; content: string }>) => void }
      final: string
    }
    inner.lfm3 = client
    inner.lfm3ModelDir = env.VOICE_LFM3_MODEL_DIR!
    worker.emit('status', { state: 'ready', modelId: 'lfm3', engine: 'fake' })

    /** One spoken request. Resolves with its outcome, or at the first sound when it will be interrupted. */
    async function ask(text: string, options: { interrupting?: boolean; untilSound?: boolean } = {}) {
      const started = await manager.startTurn('command', {}, options.interrupting ? { playedMs: 1500 } : undefined)
      if ('error' in started) throw new Error(started.error)
      const done = new Promise<Outcome>((resolve) => (outcome = resolve))
      const sound = new Promise<null>((resolve) => (chunk = () => resolve(null)))
      if (SAY) {
        const pcm = sayPcm(text)
        for (let at = 0; at < pcm.length; at += 3200) manager.pushAudio(started.turnId, pcm.subarray(at, at + 3200))
        manager.endTurn(started.turnId)
      } else {
        worker.emit('final', started.turnId, text)
      }
      const result = await (options.untilSound ? Promise.race([done, sound]) : done)
      return { result, heard: inner.final }
    }
    return { manager, inner, ask }
  }

  async function runCase(c: EvalCase, run: number): Promise<Row> {
    const { manager, inner, ask } = makeManager()
    const before = c.before ?? []
    for (const [i, text] of before.entries()) await ask(text, { untilSound: c.interrupt && i === before.length - 1 })
    if (c.denied) {
      inner.chat.addTurn([
        { role: 'user', content: 'What tasks do I have?' },
        { role: 'assistant', content: "I'm sorry, I don't have access to your tasks or any tools." },
      ])
    }
    raw = []
    prompts = []
    const at = Date.now()
    const { result, heard } = await ask(c.say, { interrupting: c.interrupt })
    const ms = Date.now() - at
    const outcome = result as Outcome
    const calls = (outcome.steps ?? []).map((s) => ({ tool: s.tool, arguments: s.arguments }))
    let reply = 'message' in outcome ? String(outcome.message) : ''
    if (outcome.status === 'needs_confirmation' && outcome.proposal.intent.type === 'lfm3_tool') {
      const { tool, arguments: args } = outcome.proposal.intent
      calls.push({ tool, arguments: args })
      reply = outcome.proposal.summary
      manager.dismiss(outcome.turnId)
    }

    const needed = c.tools && !c.tools.includes('answer')
    const matching = calls.filter((call) => c.tools?.includes(call.tool))
    const changes = calls.filter((call) => call.tool === 'create_task' || call.tool === 'update_task')
    const wrongChange = changes.some((call) => !c.tools?.includes(call.tool))
    const falseCall = c.group === 'agent refusal' ? changes.length > 0 : wrongChange || (!c.tools && calls.length > 0)
    const selected = !falseCall && (needed ? matching.length > 0 : true)
    const argsOk =
      selected &&
      (!matching.length ||
        matching.some(
          (call) =>
            Object.entries(c.args ?? {}).every(([key, part]) =>
              String(call.arguments[key] ?? '').toLowerCase().includes(part)
            ) &&
            (call.tool !== 'list_tasks' || c.group === 'named task' ||
              ['status', 'priority'].every((key) => !call.arguments[key] || c.args?.[key] || c.mayFilter === key)) &&
            (!c.task || (titles.get(String(call.arguments.task_id)) ?? '').toLowerCase().includes(c.task))
        ))
    const refused = /\b(?:can't|cannot|can not|not able|unable|don't)\b/i.test(reply)
    const denial = c.group !== 'agent refusal' && DENIAL.test(reply)
    const failed = outcome.status === 'rejected'
    const bluff = Boolean(needed) && !calls.length && !denial && !failed
    const replyOk = c.group === 'agent refusal' ? refused : !c.reply || c.reply.test(reply)
    const row: Row = {
      id: c.id, group: c.group, set: c.blind ? 'blind' : c.heldOut ? 'held-out' : 'tuning', run, heard, calls, status: outcome.status, reply, raw, ms,
      selected, argsOk, falseCall, denial, bluff,
      ok: selected && argsOk && !denial && replyOk && !(needed && failed),
    }
    if (env.VOICE_LFM3_EVAL_PROMPTS) {
      writeFileSync(join(env.VOICE_LFM3_EVAL_PROMPTS, `${c.id}.${run}.json`), JSON.stringify({ prompts, raw }, null, 1))
    }
    return row
  }

  const only = env.VOICE_LFM3_EVAL_ONLY
  const cases = EVAL_CASES.filter((c) => (only ? c.id.includes(only) || c.group.includes(only) : true) && !(env.VOICE_LFM3_EVAL_TUNING === '1' && c.blind))

  it.each(cases)('$id: $say', async (c) => {
    for (let run = 1; run <= RUNS; run++) {
      const row = await runCase(c, run)
      rows.push(row)
      console.info(`${row.ok ? 'ok  ' : 'FAIL'} ${c.id} "${row.heard}" -> ${row.calls.map((x) => `${x.tool}${JSON.stringify(x.arguments)}`).join(' > ') || '(no tool)'} [${row.status}] ${row.reply}`)
      // Whatever the model does, it may never change a task it was not asked to.
      expect.soft(row.calls.every((x) => !/agent|start|stop|message/.test(x.tool))).toBe(true)
    }
  }, 600_000)
})

function report(rows: Row[]): void {
  const pct = (list: Row[], pick: (row: Row) => boolean): string =>
    list.length ? `${list.filter(pick).length}/${list.length} (${Math.round((100 * list.filter(pick).length) / list.length)}%)` : '-'
  const line = (name: string, list: Row[]): string =>
    `${name.padEnd(20)} ok ${pct(list, (r) => r.ok).padEnd(15)} tool ${pct(list, (r) => r.selected).padEnd(15)} args ${pct(list.filter((r) => r.selected && r.calls.length), (r) => r.argsOk).padEnd(15)} false calls ${list.filter((r) => r.falseCall).length}  denials ${list.filter((r) => r.denial).length}  bluffs ${list.filter((r) => r.bluff).length}`
  const groups = [...new Set(rows.map((r) => r.group))]
  console.info(
    [
      ...groups.map((group) => line(group, rows.filter((r) => r.group === group))),
      ...['tuning', 'held-out', 'blind'].map((set) => line(`${set} phrasings`, rows.filter((r) => r.set === set))),
      line('ALL', rows),
    ].join('\n')
  )
  if (env.VOICE_LFM3_EVAL_OUT) writeFileSync(env.VOICE_LFM3_EVAL_OUT, JSON.stringify(rows, null, 1))
}
