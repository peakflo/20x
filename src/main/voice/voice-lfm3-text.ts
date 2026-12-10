/**
 * Text generation with the local LFM3 Audio model, for standalone voice tool
 * calling.
 *
 * Runs the MLX-VLM Python runtime that the LFM3 speech path already uses. The
 * chat template of the checkpoint renders the tool catalogue natively, so the
 * model answers with its own `<tool_call>` block or with plain text. Nothing
 * leaves the machine.
 */

import { spawn } from 'child_process'
import type { StandaloneGenerate, StandaloneGenerateRequest } from './voice-standalone-loop'

/** Kept inline so the packaged app needs no extra file. Reads JSON on stdin. */
export const LFM3_TOOL_RUNNER_PY = `
import json, sys
req = json.load(sys.stdin)
from mlx_vlm import load, generate
model, processor = load(req["model"])
tok = getattr(processor, "tokenizer", processor)
prompt = tok.apply_chat_template(req["messages"], tools=req.get("tools") or None, add_generation_prompt=True, tokenize=False)
res = generate(model, processor, prompt, max_tokens=int(req.get("max_tokens", 256)), temperature=0.0, verbose=False)
sys.stdout.write("\\n@@LFM3_RESULT@@" + json.dumps({"text": getattr(res, "text", str(res))}))
`

const RESULT_MARKER = '@@LFM3_RESULT@@'

export interface Lfm3TextOptions {
  pythonPath: string
  modelDir: string
  maxTokens?: number
  timeoutMs?: number
}

export function createLfm3TextGenerator(options: Lfm3TextOptions): StandaloneGenerate {
  return (request: StandaloneGenerateRequest) =>
    new Promise<string>((resolve, reject) => {
      const child = spawn(options.pythonPath, ['-I', '-c', LFM3_TOOL_RUNNER_PY], {
        stdio: ['pipe', 'pipe', 'pipe'],
      })
      let stdout = ''
      let stderr = ''
      const timer = setTimeout(() => {
        child.kill('SIGKILL')
        reject(new Error('timed out'))
      }, options.timeoutMs ?? 120_000)
      child.stdout.on('data', (chunk: Buffer) => {
        stdout += chunk.toString('utf8')
      })
      child.stderr.on('data', (chunk: Buffer) => {
        stderr = (stderr + chunk.toString('utf8')).slice(-4000)
      })
      child.on('error', (err) => {
        clearTimeout(timer)
        reject(err)
      })
      child.on('close', (code) => {
        clearTimeout(timer)
        const at = stdout.lastIndexOf(RESULT_MARKER)
        if (code !== 0 || at < 0) {
          reject(new Error(stderr.trim().split('\n').pop() || `exit code ${code}`))
          return
        }
        try {
          const parsed = JSON.parse(stdout.slice(at + RESULT_MARKER.length)) as { text?: unknown }
          resolve(typeof parsed.text === 'string' ? parsed.text : '')
        } catch (err) {
          reject(err instanceof Error ? err : new Error('bad output'))
        }
      })
      child.stdin.end(
        JSON.stringify({
          model: options.modelDir,
          messages: request.messages,
          tools: request.tools,
          max_tokens: options.maxTokens ?? 256,
        })
      )
    })
}
