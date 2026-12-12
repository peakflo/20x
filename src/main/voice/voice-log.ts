/**
 * One short line per step of a voice turn, for "I spoke and nothing happened".
 *
 * `<userData>/logs/voice.log`, and the console. Levels, timings and the device
 * name only: never audio, and never what was said.
 */

import { appendFile, mkdir, rename, stat } from 'fs/promises'
import { dirname } from 'path'

const MAX_BYTES = 1024 * 1024

export type VoiceLog = (event: string, fields?: Record<string, unknown>) => void

export function createVoiceLog(path: string, maxBytes = MAX_BYTES): VoiceLog & { flush: () => Promise<void> } {
  let queue: Promise<void> = mkdir(dirname(path), { recursive: true }).then(
    () => undefined,
    () => undefined
  )
  const log = (event: string, fields: Record<string, unknown> = {}): void => {
    const line = formatVoiceLogLine(event, fields)
    console.info(`[voice] ${line}`)
    queue = queue
      .then(async () => {
        const size = await stat(path).then((s) => s.size, () => 0)
        if (size > maxBytes) await rename(path, `${path}.1`)
        await appendFile(path, `${new Date().toISOString()} ${line}\n`)
      })
      // A log that cannot be written must not disturb the turn.
      .catch(() => undefined)
  }
  return Object.assign(log, { flush: () => queue })
}

export function formatVoiceLogLine(event: string, fields: Record<string, unknown> = {}): string {
  const parts = Object.entries(fields)
    .filter(([, value]) => value !== undefined && value !== null && value !== '')
    .map(([key, value]) => `${key}=${typeof value === 'string' && /[\s"]/.test(value) ? JSON.stringify(value) : String(value)}`)
  return [event, ...parts].join(' ').replace(/[\r\n]+/g, ' ')
}
