import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { createHash } from 'crypto'
import { mkdtemp, mkdir, writeFile, rm, stat } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { VoiceModelManager, sha256OfFile } from './voice-model-manager'
import { VOICE_MODEL_MANIFEST, isManifestVerified } from './voice-model-manifest'
import type { VoiceModelManifestEntry } from '../../shared/voice'

const CONTENT = Buffer.from('a tiny stand-in for a speech model file')
const DIGEST = createHash('sha256').update(CONTENT).digest('hex')

function verifiedEntry(): VoiceModelManifestEntry {
  const file = (name: string) => ({
    name,
    url: `https://example.invalid/${name}`,
    sha256: DIGEST,
    sizeBytes: CONTENT.length,
  })
  return {
    id: 'test-model',
    label: 'Test model',
    description: 'A stand-in used by the tests.',
    languages: ['en'],
    license: 'Apache-2.0',
    licenseUrl: 'https://example.invalid/license',
    minMemoryBytes: 1,
    files: [file('encoder.onnx'), file('decoder.onnx'), file('joiner.onnx'), file('tokens.txt')],
    roles: {
      encoder: 'encoder.onnx',
      decoder: 'decoder.onnx',
      joiner: 'joiner.onnx',
      tokens: 'tokens.txt',
    },
  }
}

let root: string
let added: VoiceModelManifestEntry | null = null

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'voice-models-'))
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
  if (added) {
    VOICE_MODEL_MANIFEST.splice(VOICE_MODEL_MANIFEST.indexOf(added), 1)
    added = null
  }
})

function addToManifest(entry: VoiceModelManifestEntry): VoiceModelManifestEntry {
  VOICE_MODEL_MANIFEST.push(entry)
  added = entry
  return entry
}

describe('voice model manifest', () => {
  it('marks an entry without a recorded checksum as not downloadable', () => {
    for (const entry of VOICE_MODEL_MANIFEST) {
      const verified = entry.files.every((f) => /^[a-f0-9]{64}$/.test(f.sha256))
      expect(isManifestVerified(entry)).toBe(verified)
    }
  })
})

describe('VoiceModelManager', () => {
  it('refuses to download a model that has no recorded checksum', async () => {
    const entry = addToManifest({
      ...verifiedEntry(),
      id: 'unverified',
      files: verifiedEntry().files.map((f) => ({ ...f, sha256: '' })),
    })
    const fetchImpl = vi.fn()
    const manager = new VoiceModelManager({ rootDir: root, fetchImpl: fetchImpl as never })

    await expect(manager.install(entry.id)).rejects.toThrow(/checksum/i)
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('downloads, verifies, and reports the model as installed', async () => {
    const entry = addToManifest(verifiedEntry())
    const fetchImpl = vi.fn(async () => new Response(CONTENT, { status: 200 }))
    const manager = new VoiceModelManager({ rootDir: root, fetchImpl: fetchImpl as never })

    await manager.install(entry.id)
    expect(fetchImpl).toHaveBeenCalledTimes(4)
    expect(await manager.isInstalled(entry)).toBe(true)
    // The partial file is renamed, never left behind.
    await expect(stat(join(root, entry.id, 'encoder.onnx.part'))).rejects.toThrow()
  })

  it('deletes a file whose checksum does not match', async () => {
    const entry = addToManifest(verifiedEntry())
    const fetchImpl = vi.fn(async () => new Response(Buffer.from('the wrong bytes'), { status: 200 }))
    const manager = new VoiceModelManager({ rootDir: root, fetchImpl: fetchImpl as never })

    await expect(manager.install(entry.id)).rejects.toThrow(/checksum mismatch/i)
    expect(await manager.isInstalled(entry)).toBe(false)
    await expect(stat(join(root, entry.id, 'encoder.onnx'))).rejects.toThrow()
  })

  it('names the expected and actual digest when a checksum does not match', async () => {
    const entry = addToManifest(verifiedEntry())
    const wrong = Buffer.from('the wrong bytes')
    const wrongDigest = createHash('sha256').update(wrong).digest('hex')
    const manager = new VoiceModelManager({
      rootDir: root,
      fetchImpl: (async () => new Response(wrong, { status: 200 })) as never,
    })

    await expect(manager.install(entry.id)).rejects.toThrow(
      `expected ${DIGEST}, got ${wrongDigest}, ${wrong.length} bytes`
    )
  })

  it('keeps verified files after a failure and fetches only the rest on retry', async () => {
    const entry = addToManifest(verifiedEntry())
    let failJoiner = true
    const fetchImpl = vi.fn(async (url: string) => {
      if (failJoiner && url.endsWith('/joiner.onnx')) return new Response(Buffer.from('bad'), { status: 200 })
      return new Response(CONTENT, { status: 200 })
    })
    const manager = new VoiceModelManager({ rootDir: root, fetchImpl: fetchImpl as never })

    await expect(manager.install(entry.id)).rejects.toThrow(/checksum mismatch/i)
    await expect(stat(join(root, entry.id, 'joiner.onnx.part'))).rejects.toThrow()

    failJoiner = false
    fetchImpl.mockClear()
    await manager.install(entry.id)
    expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([
      'https://example.invalid/joiner.onnx',
      'https://example.invalid/tokens.txt',
    ])
    expect(await manager.isInstalled(entry)).toBe(true)
  })

  it('resumes a partial file with a range request and verifies the joined bytes', async () => {
    const entry = addToManifest(verifiedEntry())
    const dir = join(root, entry.id)
    await mkdir(dir, { recursive: true })
    const head = CONTENT.subarray(0, 10)
    await writeFile(join(dir, 'encoder.onnx.part'), head)
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      const range = (init?.headers as Record<string, string> | undefined)?.Range
      if (range === `bytes=${head.length}-`) return new Response(CONTENT.subarray(head.length), { status: 206 })
      return new Response(CONTENT, { status: 200 })
    })
    const manager = new VoiceModelManager({ rootDir: root, fetchImpl: fetchImpl as never })

    await manager.install(entry.id)
    expect(await sha256OfFile(join(dir, 'encoder.onnx'))).toBe(DIGEST)
  })

  it('starts again when the server says a partial file is already complete (416)', async () => {
    const entry = addToManifest(verifiedEntry())
    const dir = join(root, entry.id)
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'encoder.onnx.part'), CONTENT)
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      const range = (init?.headers as Record<string, string> | undefined)?.Range
      if (range) return new Response(null, { status: 416 })
      return new Response(CONTENT, { status: 200 })
    })
    const manager = new VoiceModelManager({ rootDir: root, fetchImpl: fetchImpl as never })

    await manager.install(entry.id)
    expect(await manager.isInstalled(entry)).toBe(true)
    expect(await sha256OfFile(join(dir, 'encoder.onnx'))).toBe(DIGEST)
  })

  it('gives the disk space back when a model is deleted', async () => {
    const entry = addToManifest(verifiedEntry())
    const manager = new VoiceModelManager({
      rootDir: root,
      fetchImpl: (async () => new Response(CONTENT, { status: 200 })) as never,
    })
    await manager.install(entry.id)
    await manager.remove(entry.id)
    expect(await manager.isInstalled(entry)).toBe(false)
    await expect(stat(join(root, entry.id))).rejects.toThrow()
  })

  it('removes every model at once', async () => {
    const entry = addToManifest(verifiedEntry())
    const manager = new VoiceModelManager({
      rootDir: root,
      fetchImpl: (async () => new Response(CONTENT, { status: 200 })) as never,
    })
    await manager.install(entry.id)
    await manager.removeAll()
    await expect(stat(root)).rejects.toThrow()
  })

  it('resolves a model directory installed by hand', async () => {
    const custom = join(root, 'hand-installed')
    await mkdir(custom, { recursive: true })
    await writeFile(join(custom, 'encoder-epoch-99.int8.onnx'), CONTENT)
    await writeFile(join(custom, 'decoder-epoch-99.onnx'), CONTENT)
    await writeFile(join(custom, 'joiner-epoch-99.int8.onnx'), CONTENT)
    await writeFile(join(custom, 'tokens.txt'), CONTENT)

    const manager = new VoiceModelManager({ rootDir: root })
    const resolved = await manager.resolve('nothing-installed', custom)
    expect(resolved).not.toBeNull()
    expect(resolved?.encoder).toContain('encoder-epoch-99.int8.onnx')
    expect(resolved?.tokens).toContain('tokens.txt')
  })

  it('reports nothing when the directory is incomplete', async () => {
    const custom = join(root, 'incomplete')
    await mkdir(custom, { recursive: true })
    await writeFile(join(custom, 'encoder.onnx'), CONTENT)

    const manager = new VoiceModelManager({ rootDir: root })
    expect(await manager.resolve('nothing-installed', custom)).toBeNull()
  })

  it('lists a model with its size, licence, and language', async () => {
    const entry = addToManifest(verifiedEntry())
    const manager = new VoiceModelManager({ rootDir: root })
    const listed = (await manager.list()).find((m) => m.id === entry.id)
    expect(listed).toMatchObject({
      label: 'Test model',
      description: 'A stand-in used by the tests.',
      license: 'Apache-2.0',
      languages: ['en'],
      installed: false,
      downloadable: true,
      sizeBytes: CONTENT.length * 4,
    })
  })
})

describe('sha256OfFile', () => {
  it('matches the digest of the bytes on disk', async () => {
    const path = join(root, 'sample.bin')
    await writeFile(path, CONTENT)
    expect(await sha256OfFile(path)).toBe(DIGEST)
  })
})

describe('the shipped catalogue', () => {
  it('offers a choice of models, each with a verified checksum', () => {
    expect(VOICE_MODEL_MANIFEST.length).toBeGreaterThanOrEqual(3)
    for (const entry of VOICE_MODEL_MANIFEST) {
      expect(isManifestVerified(entry), `${entry.id} has no checksum`).toBe(true)
      expect(entry.description.length).toBeGreaterThan(10)
      expect(entry.license).toBeTruthy()
      expect(entry.licenseUrl).toMatch(/^https:\/\//)
    }
  })

  it('pins every download to one revision, never to a branch', () => {
    for (const entry of VOICE_MODEL_MANIFEST) {
      for (const file of entry.files) {
        expect(file.url, `${entry.id}/${file.name}`).not.toMatch(/\/resolve\/(main|master)\//)
        expect(file.url).toMatch(/\/resolve\/[a-f0-9]{40}\//)
      }
    }
  })

  it('records a well-formed SHA-256 and byte size for every file', () => {
    for (const entry of VOICE_MODEL_MANIFEST) {
      for (const file of entry.files) {
        const where = `${entry.id}/${file.name}`
        // A 40-character hex value is a git blob SHA-1, not the file's SHA-256.
        expect(file.sha256, where).toMatch(/^[a-f0-9]{64}$/)
        expect(Number.isInteger(file.sizeBytes) && file.sizeBytes > 0, where).toBe(true)
      }
    }
  })

  it('downloads each model from a single revision, with unique local names', () => {
    for (const entry of VOICE_MODEL_MANIFEST) {
      const revisions = new Set(entry.files.map((f) => f.url.match(/\/resolve\/([a-f0-9]{40})\//)?.[1]))
      expect([...revisions], entry.id).toHaveLength(1)
      const names = entry.files.map((f) => f.name)
      expect(new Set(names).size, entry.id).toBe(names.length)
    }
  })

  it('records the LFM3 chat template as it is at the pinned revision, not on main', () => {
    const lfm3 = VOICE_MODEL_MANIFEST.find((e) => e.id === 'lfm3-audio-2b-mlx-4bit')!
    const template = lfm3.files.find((f) => f.name === 'chat_template.jinja')!
    expect(template.url).toContain('/resolve/f73a8a6666f3160377d20b4119035b23d6533cc6/')
    // 50aefbc5… / 9,342 bytes is the later file on main; the pinned URL serves this one.
    expect(template.sha256).toBe('8769fc2ac03684665a009b1908fee359e418329019dd83dbc57152167e448099')
    expect(template.sizeBytes).toBe(9_328)
  })

  it('gives Sherpa models the four streaming roles and leaves unified audio roles separate', () => {
    for (const entry of VOICE_MODEL_MANIFEST) {
      if (entry.family === 'lfm3-audio-mlx') {
        expect(entry.roles).toBeUndefined()
        continue
      }
      expect(entry.roles).toBeDefined()
      const names = entry.files.map((f) => f.name)
      expect(names).toContain(entry.roles!.encoder)
      expect(names).toContain(entry.roles!.decoder)
      expect(names).toContain(entry.roles!.joiner)
      expect(names).toContain(entry.roles!.tokens)
    }
  })

  it('marks the model in use', async () => {
    const manager = new VoiceModelManager({ rootDir: root })
    const listed = await manager.list(VOICE_MODEL_MANIFEST[1].id)
    expect(listed.filter((m) => m.active)).toHaveLength(1)
    expect(listed.find((m) => m.active)?.id).toBe(VOICE_MODEL_MANIFEST[1].id)
  })
})
