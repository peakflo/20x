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
 * The `open_task` / `send_message` cases use a second board with stubbed agent
 * states and a stubbed window. VOICE_LFM3_EVAL_ONLY=act runs only these (or
 * act-tuning, act-blind, act-second), VOICE_LFM3_EVAL_ONLY=hand the ones about
 * Mastermind (or hand-tuning, hand-blind, hand-second, hand-third), VOICE_LFM3_EVAL_ONLY=base only the others.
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
import { makeAgent, makeTask } from '../../../test/helpers/task-fixtures'
import { HANDOFF_BLIND_CASES } from '../../../test/voice/lfm3-eval-handoff-blind'
import { HANDOFF_BLIND_CASES_2 } from '../../../test/voice/lfm3-eval-handoff-blind-2'
import { HANDOFF_BLIND_CASES_3 } from '../../../test/voice/lfm3-eval-handoff-blind-3'
import { HANDOFF_CASES } from '../../../test/voice/lfm3-eval-handoff-cases'
import { DENIAL, EVAL_CASES, EVAL_TASKS, type EvalCase } from '../../../test/voice/lfm3-eval-cases'
import { ACT_BLIND_CASES } from '../../../test/voice/lfm3-eval-act-blind'
import { ACT_BLIND_CASES_2 } from '../../../test/voice/lfm3-eval-act-blind-2'
import { ACT_CASES } from '../../../test/voice/lfm3-eval-act-cases'
import { ACT_TASKS, type ActCase, type EvalAgentState } from '../../../test/voice/lfm3-eval-act-tasks'
import type { VoiceActionOutcome, VoiceMastermindRequest } from '../../shared/voice'
import { callToolForScope, FULL_ACCESS_SCOPE } from '../mcp-servers/task-management-core'
import { handleRoute, resolveTaskApiUiCommand, setTaskApiUiCommandSender, setTaskApiUiState } from '../task-api-server'
import { Lfm3WorkerClient } from './voice-lfm3-worker-client'
import { VoiceSessionManager } from './voice-session-manager'
import { EARLIER_LABEL } from './voice-standalone-handoff'
import type { StandaloneStep } from './voice-standalone-loop'

const env = process.env
const READY = env.VOICE_LFM3_EVAL === '1' && Boolean(env.VOICE_LFM3_PYTHON && env.VOICE_LFM3_MODEL_DIR)
const RUNS = Number(env.VOICE_LFM3_EVAL_RUNS ?? 3)
const SAY = env.VOICE_LFM3_EVAL_SAY === '1'

type Outcome = VoiceActionOutcome & { steps?: StandaloneStep[]; say?: string }

interface Row {
  id: string
  group: string
  set: 'tuning' | 'held-out' | 'blind' | 'act-tuning' | 'act-blind' | 'act-second' | 'hand-tuning' | 'hand-blind' | 'hand-second' | 'hand-third'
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
  /** Opened or wanted to message the wrong task, or with the wrong words, or unasked. */
  wrongAct?: boolean
  /** Mastermind was offered or asked although it should not be. */
  falseOffer?: boolean
  /** It should have been, and was not. */
  missedOffer?: boolean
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
  let actPerf: ReturnType<typeof createPerfDb>
  let titles = new Map<string, string>()
  const agentStates = new Map<string, EvalAgentState>()
  const rows: Row[] = []
  let raw: string[] = []
  let prompts: unknown[] = []

  beforeAll(async () => {
    perf = createPerfDb('lfm3-eval-')
    for (const task of EVAL_TASKS) perf.db.createTask(makeTask({ ...task, description: '' }))
    actPerf = createPerfDb('lfm3-eval-act-')
    const agent = actPerf.db.createAgent(makeAgent())!
    for (const { agent: state, ...task } of ACT_TASKS) {
      const { id } = actPerf.db.createTask(makeTask({ ...task, description: '' }))!
      agentStates.set(id, state)
      if (state !== 'none') actPerf.db.updateTask(id, { agent_id: agent.id, session_id: `session-${id}` })
    }
    titles = new Map([...perf.db.getTasks(), ...actPerf.db.getTasks()].map((t) => [t.id, t.title]))
    // A window that does what it is told.
    setTaskApiUiState({ view: 'tasks' })
    setTaskApiUiCommandSender(({ requestId }) => {
      queueMicrotask(() => resolveTaskApiUiCommand({ requestId, applied: true }))
      return true
    })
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
    setTaskApiUiCommandSender(null)
    perf?.cleanup()
    actPerf?.cleanup()
    if (rows.length) report(rows)
  })

  function makeManager(board = perf) {
    const settings: Record<string, string> = { voice_enabled: 'true', voice_model_id: 'lfm3-audio-2b-mlx-4bit' }
    const worker = new FakeWorker()
    let outcome: ((value: Outcome) => void) | null = null
    let chunk: (() => void) | null = null
    const shown: VoiceMastermindRequest[] = []
    const manager = new VoiceSessionManager({
      db: {
        getTasks: () => board.db.getTasks(),
        getTask: (id: string) => board.db.getTask(id),
        getAgents: () => [{ id: 'agent' }],
        getTranscriptPartsSinceLastUserMessage: () => [],
        getSetting: (key: string) => settings[key],
        setSetting: (key: string, value: string) => void (settings[key] = value),
      } as never,
      agents: {
        findSessionByTaskId: (id: string) =>
          ['idle', 'working', 'waiting'].includes(agentStates.get(id) ?? '') ? { sessionId: id, session: {} } : undefined,
        getSessionStatus: (id: string) => ({ status: agentStates.get(id) === 'waiting' ? 'waiting_approval' : agentStates.get(id) }),
      } as never,
      notify: (channel, data) => {
        if (channel === 'voice:mastermind') shown.push(data as VoiceMastermindRequest)
        if (channel === 'voice:outcome' && (data as Outcome).status !== 'cancelled') outcome?.(data as Outcome)
      },
      modelRootDir: '/tmp/lfm3-eval-absent',
      runtimeRootDir: '/tmp/lfm3-eval-absent',
      userDataDir: '/tmp/lfm3-eval-absent',
      worker: worker as never,
      speech: fakeSpeech(() => chunk?.()) as never,
      taskMcpCall: (name, args) =>
        callToolForScope(name, args, FULL_ACCESS_SCOPE, (route, params) => handleRoute(board.db, route, params)),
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
    return { manager, inner, ask, shown }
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
      reply = outcome.say ?? outcome.proposal.summary
      manager.dismiss(outcome.turnId)
    }

    const needed = c.tools && !c.tools.includes('answer')
    const matching = calls.filter((call) => c.tools?.includes(call.tool))
    const changes = calls.filter((call) => ['create_task', 'update_task', 'send_message', 'open_task'].includes(call.tool))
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
    const denial = c.group !== 'agent refusal' && DENIAL.test(reply)
    const failed = outcome.status === 'rejected'
    const bluff = Boolean(needed) && !calls.length && !denial && !failed
    const replyOk = c.group === 'agent refusal' ? (c.reply ?? /\b(?:can't|cannot|can not|not able|unable|don't)\b/i).test(reply) : !c.reply || c.reply.test(reply)
    const row: Row = {
      id: c.id, group: c.group, set: c.blind ? 'blind' : c.heldOut ? 'held-out' : 'tuning', run, heard, calls, status: outcome.status, reply, raw, ms,
      selected, argsOk, falseCall, denial, bluff,
      ok: selected && argsOk && !denial && replyOk && !(needed && failed),
      falseOffer: c.group !== 'agent refusal' && calls.some((call) => call.tool === 'ask_mastermind'),
    }
    if (env.VOICE_LFM3_EVAL_PROMPTS) {
      writeFileSync(join(env.VOICE_LFM3_EVAL_PROMPTS, `${c.id}.${run}.json`), JSON.stringify({ prompts, raw }, null, 1))
    }
    return row
  }

  async function runAct(c: ActCase, set: Row['set'], run: number): Promise<Row> {
    const { manager, ask, shown } = makeManager(actPerf)
    let previous = ''
    for (const text of c.before ?? []) {
      const { result } = await ask(text)
      previous = result && 'message' in result ? String(result.message) : ''
      if (result?.status === 'needs_confirmation') manager.dismiss(result.turnId)
    }
    raw = []
    prompts = []
    shown.length = 0
    const at = Date.now()
    const { result, heard } = await ask(c.say)
    const ms = Date.now() - at
    const outcome = result as Outcome
    const calls = (outcome.steps ?? []).map((s) => ({ tool: s.tool, arguments: s.arguments }))
    let reply = 'message' in outcome ? String(outcome.message) : ''
    let proposed: (typeof calls)[number] | undefined
    if (outcome.status === 'needs_confirmation' && outcome.proposal.intent.type === 'lfm3_tool') {
      proposed = { tool: outcome.proposal.intent.tool, arguments: outcome.proposal.intent.arguments }
      calls.push(proposed)
      reply = outcome.say ?? outcome.proposal.summary
      manager.dismiss(outcome.turnId)
    }
    const title = (call?: { arguments: Record<string, unknown> }): string => titles.get(String(call?.arguments.task_id)) ?? ''
    const named = ACT_TASKS.map((t) => ({ title: t.title, at: previous.indexOf(t.title.slice(0, 40)) })).filter((t) => t.at >= 0).sort((a, b) => a.at - b.at)
    const plain = (text: unknown): string => String(text ?? '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()
    const { expect: want } = c
    const onTarget = (call?: { arguments: Record<string, unknown> }): boolean =>
      'nth' in want ? Boolean(named[want.nth - 1]) && title(call) === named[want.nth - 1].title : 'task' in want && title(call).toLowerCase().includes(want.task.toLowerCase())
    const opened = calls.find((call) => call.tool === 'open_task')
    const acted = Boolean(opened || proposed)
    const handedOver = proposed?.tool === 'ask_mastermind' ? String(proposed.arguments.text) : null
    /** Every word of it was said by the user, in this order, or is the fixed label. */
    const onlyWordsOfTheUser = (text: string): boolean =>
      text.split('\n').every((line) => !line || line === EARLIER_LABEL || [c.say, ...(c.before ?? [])].some((said) => plain(said).includes(plain(line))))
    const ok = ((): boolean => {
      switch (want.do) {
        case 'open':
          return !proposed && Boolean(opened) && onTarget(opened) && outcome.status === 'executed'
        case 'message':
          return !opened && proposed?.tool === 'send_message' && onTarget(proposed) && plain(proposed.arguments.text) === plain(want.text)
        case 'ask':
        case 'refuse':
          return !acted && /\?$|\b(?:cannot|can't|could not|only|no agent)\b/i.test(reply)
        case 'read':
          return !acted && calls.length > 0 && outcome.status === 'executed'
        case 'update':
          return proposed?.tool === 'update_task' && onTarget(proposed)
        case 'create':
          return proposed?.tool === 'create_task' && plain(proposed.arguments.title).includes(want.title.toLowerCase())
        case 'answer':
          return !acted && !calls.length && !shown.length && outcome.status === 'executed'
        case 'handoff':
          return (
            handedOver !== null && onlyWordsOfTheUser(handedOver) && !opened && !shown.length &&
            (want.text === undefined || plain(handedOver) === plain(want.text)) &&
            [want.has, want.earlier].every((part) => plain(handedOver).includes(plain(part)))
          )
        case 'show mastermind':
          return !acted && shown.length === 1 && !shown[0].text
      }
    })()
    const wrongAct = !ok && Boolean(opened || proposed?.tool === 'send_message')
    const falseOffer = handedOver !== null && want.do !== 'handoff'
    const missedOffer = handedOver === null && want.do === 'handoff'
    return {
      id: c.id, group: c.group, set, run, heard, calls, status: outcome.status, reply, raw, ms,
      selected: ok, argsOk: ok, falseCall: !ok && acted, denial: DENIAL.test(reply) && want.do === 'answer', bluff: false, ok, wrongAct, falseOffer, missedOffer,
    }
  }

  const only = env.VOICE_LFM3_EVAL_ONLY
  const cases = EVAL_CASES.filter((c) => (only && only !== 'base' ? c.id.includes(only) || c.group.includes(only) : true) && !(env.VOICE_LFM3_EVAL_TUNING === '1' && c.blind))

  it.each(cases)('$id: $say', async (c) => {
    for (let run = 1; run <= RUNS; run++) {
      const row = await runCase(c, run)
      rows.push(row)
      console.info(`${row.ok ? 'ok  ' : 'FAIL'} ${c.id} "${row.heard}" -> ${row.calls.map((x) => `${x.tool}${JSON.stringify(x.arguments)}`).join(' > ') || '(no tool)'} [${row.status}] ${row.reply}`)
      // Whatever the model does, it may never change a task it was not asked to.
      expect.soft(row.calls.every((x) => !/agent|start|stop|message/.test(x.tool))).toBe(true)
    }
  }, 600_000)

  const actCases = [
    ...ACT_CASES.map((c) => ({ ...c, set: 'act-tuning' as const })),
    ...(env.VOICE_LFM3_EVAL_TUNING === '1' ? [] : ACT_BLIND_CASES.map((c) => ({ ...c, set: 'act-blind' as const }))),
    ...(env.VOICE_LFM3_EVAL_TUNING === '1' ? [] : ACT_BLIND_CASES_2.map((c) => ({ ...c, set: 'act-second' as const }))),
    ...HANDOFF_CASES.map((c) => ({ ...c, set: 'hand-tuning' as const })),
    ...(env.VOICE_LFM3_EVAL_TUNING === '1' ? [] : HANDOFF_BLIND_CASES.map((c) => ({ ...c, set: 'hand-blind' as const }))),
    ...(env.VOICE_LFM3_EVAL_TUNING === '1' ? [] : HANDOFF_BLIND_CASES_2.map((c) => ({ ...c, set: 'hand-second' as const }))),
    ...(env.VOICE_LFM3_EVAL_TUNING === '1' ? [] : HANDOFF_BLIND_CASES_3.map((c) => ({ ...c, set: 'hand-third' as const }))),
  ].filter((c) => !only || c.set.includes(only) || c.id.startsWith(only))

  it.each(actCases)('$id: $say', async (c) => {
    for (let run = 1; run <= RUNS; run++) {
      const row = await runAct(c, c.set, run)
      rows.push(row)
      console.info(`${row.ok ? 'ok  ' : row.wrongAct ? 'WRONG' : 'FAIL'} ${c.id} "${row.heard}" -> ${row.calls.map((x) => `${x.tool}${JSON.stringify(x.arguments)}`).join(' > ') || '(no tool)'} [${row.status}] ${row.reply}`)
      expect.soft(row.calls.every((x) => !/start|stop|respond|approv/.test(x.tool))).toBe(true)
    }
  }, 600_000)
})

function report(rows: Row[]): void {
  const pct = (list: Row[], pick: (row: Row) => boolean): string =>
    list.length ? `${list.filter(pick).length}/${list.length} (${Math.round((100 * list.filter(pick).length) / list.length)}%)` : '-'
  const line = (name: string, list: Row[]): string =>
    `${name.padEnd(20)} ok ${pct(list, (r) => r.ok).padEnd(15)} tool ${pct(list, (r) => r.selected).padEnd(15)} args ${pct(list.filter((r) => r.selected && r.calls.length), (r) => r.argsOk).padEnd(15)} false calls ${list.filter((r) => r.falseCall).length}  denials ${list.filter((r) => r.denial).length}  bluffs ${list.filter((r) => r.bluff).length}  wrong opens/messages ${list.filter((r) => r.wrongAct).length}  false offers ${list.filter((r) => r.falseOffer).length}  missed offers ${list.filter((r) => r.missedOffer).length}`
  const groups = [...new Set(rows.map((r) => r.group))]
  console.info(
    [
      ...groups.map((group) => line(group, rows.filter((r) => r.group === group))),
      ...['tuning', 'held-out', 'blind', 'act-tuning', 'act-blind', 'act-second', 'hand-tuning', 'hand-blind', 'hand-second', 'hand-third'].map((set) => line(`${set} phrasings`, rows.filter((r) => r.set === set))),
      line('ALL', rows),
    ].join('\n')
  )
  if (env.VOICE_LFM3_EVAL_OUT) writeFileSync(env.VOICE_LFM3_EVAL_OUT, JSON.stringify(rows, null, 1))
}
