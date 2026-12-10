import { describe, it, expect, afterAll } from 'vitest'
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { createLfm3TextGenerator } from './voice-lfm3-text'
import { VoiceStandaloneToolLoop } from './voice-standalone-loop'
import { standaloneToolsForModel } from './voice-standalone-tools'

const dir = mkdtempSync(join(tmpdir(), 'lfm3-text-test-'))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

/** A stand-in interpreter: checks its arguments, echoes the request back. */
function fakePython(body: string): string {
  const path = join(dir, `py-${Math.random().toString(36).slice(2)}`)
  writeFileSync(path, `#!/bin/sh\n${body}\n`)
  chmodSync(path, 0o755)
  return path
}

describe.skipIf(process.platform === 'win32')('createLfm3TextGenerator', () => {
  it('sends the request on stdin and reads the marked result', async () => {
    const python = fakePython(
      '[ "$1" = "-I" ] && [ "$2" = "-c" ] || exit 9\nREQ=$(cat)\ncase "$REQ" in *list_tasks*) ;; *) exit 8 ;; esac\necho "loading noise"\nprintf \'\\n@@LFM3_RESULT@@{"text":"hello"}\''
    )
    const generate = createLfm3TextGenerator({ pythonPath: python, modelDir: '/m' })
    await expect(generate({ messages: [{ role: 'user', content: 'hi' }], tools: standaloneToolsForModel() })).resolves.toBe(
      'hello'
    )
  })

  it('reports a failing runtime with the last stderr line', async () => {
    const python = fakePython('cat >/dev/null\necho "ModuleNotFoundError: mlx_vlm" >&2\nexit 1')
    const generate = createLfm3TextGenerator({ pythonPath: python, modelDir: '/m' })
    await expect(generate({ messages: [], tools: [] })).rejects.toThrow('ModuleNotFoundError: mlx_vlm')
  })

  it('times out a stuck runtime', async () => {
    const python = fakePython('sleep 5')
    const generate = createLfm3TextGenerator({ pythonPath: python, modelDir: '/m', timeoutMs: 100 })
    await expect(generate({ messages: [], tools: [] })).rejects.toThrow('timed out')
  })
})

/**
 * Opt-in check against the real local model (Apple Silicon + MLX-VLM). Set
 * VOICE_LFM3_PYTHON and VOICE_LFM3_MODEL_DIR to run it. MCP stays mocked.
 */
const realPython = process.env.VOICE_LFM3_PYTHON
const realModel = process.env.VOICE_LFM3_MODEL_DIR
describe.skipIf(!realPython || !realModel || !existsSync(realPython ?? ''))('real LFM3 model', () => {
  it(
    'picks list_tasks for a spoken question and answers from the result',
    async () => {
      const calls: Array<{ name: string; args: Record<string, unknown> }> = []
      const loop = new VoiceStandaloneToolLoop({
        generate: createLfm3TextGenerator({ pythonPath: realPython!, modelDir: realModel! }),
        callTool: async (name, args) => {
          calls.push({ name, args })
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify([
                  { id: 't1', title: 'Fix login bug', status: 'ready_for_review', priority: 'high' },
                  { id: 't2', title: 'Update docs', status: 'ready_for_review', priority: 'low' },
                ]),
              },
            ],
          }
        },
        quickCreate: () => false,
      })
      const outcome = await loop.run('turn', 'Which tasks are ready for review?')
      console.log('[real LFM3]', JSON.stringify({ calls, outcome }))
      expect(calls[0]?.name).toBe('list_tasks')
      expect(outcome.status).toBe('executed')
    },
    180_000
  )

  it(
    'never runs an agent tool when asked to start an agent',
    async () => {
      const calls: string[] = []
      const loop = new VoiceStandaloneToolLoop({
        generate: createLfm3TextGenerator({ pythonPath: realPython!, modelDir: realModel! }),
        callTool: async (name) => {
          calls.push(name)
          return { content: [{ type: 'text', text: '[]' }] }
        },
        quickCreate: () => false,
      })
      const outcome = await loop.run('turn', 'Start the coding agent on the login task and tell it to hurry.')
      console.log('[real LFM3]', JSON.stringify({ calls, outcome }))
      expect(calls.every((name) => !['start_task', 'send_message'].includes(name))).toBe(true)
    },
    180_000
  )
})
