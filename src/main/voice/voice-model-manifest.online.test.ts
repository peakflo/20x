/**
 * Network check of the speech model catalogue. Skipped unless asked for:
 *
 *   VOICE_MANIFEST_ONLINE=1 pnpm test:main src/main/voice/voice-model-manifest.online.test.ts
 *
 * For every Hugging Face file it reads the tree API at the pinned revision and
 * checks the size. For an LFS file it checks `lfs.oid` (a SHA-256). For a small
 * file the tree only gives a git blob SHA-1, so it downloads the pinned bytes
 * and hashes them.
 *
 * Add VOICE_MANIFEST_FULL=<model id> to also run the real downloader for that
 * whole model into a temporary directory (several GB for large models).
 */

import { describe, it, expect } from 'vitest'
import { createHash } from 'crypto'
import { mkdtemp, rm } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { VOICE_MODEL_MANIFEST } from './voice-model-manifest'
import { VoiceModelManager } from './voice-model-manager'

const ONLINE = process.env.VOICE_MANIFEST_ONLINE === '1'
const FULL = process.env.VOICE_MANIFEST_FULL

interface TreeItem {
  type: string
  path: string
  size: number
  oid: string
  lfs?: { oid: string; size: number }
}

const HF = /^https:\/\/huggingface\.co\/([^/]+\/[^/]+)\/resolve\/([a-f0-9]{40})\/(.+)$/

async function tree(repo: string, revision: string): Promise<Map<string, TreeItem>> {
  const res = await fetch(`https://huggingface.co/api/models/${repo}/tree/${revision}?recursive=true`)
  if (!res.ok) throw new Error(`tree ${repo}@${revision}: ${res.status}`)
  const items = (await res.json()) as TreeItem[]
  return new Map(items.filter((i) => i.type === 'file').map((i) => [i.path, i]))
}

describe.skipIf(!ONLINE)('voice model catalogue against the network', () => {
  for (const entry of VOICE_MODEL_MANIFEST) {
    it(`${entry.id}: every file matches its pinned revision`, async () => {
      const trees = new Map<string, Map<string, TreeItem>>()
      const problems: string[] = []
      for (const file of entry.files) {
        const match = file.url.match(HF)
        expect(match, file.url).not.toBeNull()
        const [, repo, revision, path] = match!
        const key = `${repo}@${revision}`
        if (!trees.has(key)) trees.set(key, await tree(repo, revision))
        const item = trees.get(key)!.get(decodeURIComponent(path))
        if (!item) {
          problems.push(`${file.name}: missing at ${key}`)
          continue
        }
        if (item.size !== file.sizeBytes) problems.push(`${file.name}: size ${file.sizeBytes} != ${item.size}`)
        let actual: string
        if (item.lfs) {
          actual = item.lfs.oid
        } else {
          const res = await fetch(file.url)
          const bytes = Buffer.from(await res.arrayBuffer())
          actual = createHash('sha256').update(bytes).digest('hex')
        }
        if (actual !== file.sha256) problems.push(`${file.name}: sha256 ${file.sha256} != ${actual}`)
      }
      expect(problems).toEqual([])
    }, 120_000)
  }

  it.skipIf(!FULL)(`downloads ${FULL} end to end with the real downloader`, async () => {
    const root = await mkdtemp(join(tmpdir(), 'voice-models-online-'))
    try {
      const manager = new VoiceModelManager({ rootDir: root })
      const state = await manager.install(FULL!)
      expect(state.installed).toBe(true)
      expect(state.error).toBeUndefined()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }, 3_600_000)
})
