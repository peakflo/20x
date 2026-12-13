import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest'
import { mkdtemp, readFile, rm } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { createVoiceLog, formatVoiceLogLine } from './voice-log'

describe('voice log', () => {
  let dir = ''
  beforeEach(async () => {
    vi.spyOn(console, 'info').mockImplementation(() => undefined)
    dir = await mkdtemp(join(tmpdir(), 'voice-log-'))
  })
  afterEach(async () => {
    vi.restoreAllMocks()
    await rm(dir, { recursive: true, force: true })
  })

  it('writes one line per step, in order, and creates the directory', async () => {
    const path = join(dir, 'logs', 'voice.log')
    const log = createVoiceLog(path)
    log('turn start', { turn: 't1', mode: 'command', device: 'MacBook Pro Microphone', detail: undefined })
    log('turn end', { turn: 't1', reason: 'pause' })
    await log.flush()
    const lines = (await readFile(path, 'utf8')).trim().split('\n')
    expect(lines).toHaveLength(2)
    expect(lines[0]).toMatch(/^\d{4}-.*Z turn start turn=t1 mode=command device="MacBook Pro Microphone"$/)
    expect(lines[1]).toContain('turn end turn=t1 reason=pause')
  })

  it('keeps one old file and starts again when the log is full', async () => {
    const path = join(dir, 'voice.log')
    const log = createVoiceLog(path, 10)
    log('a long enough line')
    log('next')
    await log.flush()
    expect(await readFile(`${path}.1`, 'utf8')).toContain('a long enough line')
    expect(await readFile(path, 'utf8')).toContain('next')
  })

  it('cannot be split into two lines by a value', () => {
    expect(formatVoiceLogLine('error', { message: 'one\ntwo' })).not.toContain('\n')
  })
})
