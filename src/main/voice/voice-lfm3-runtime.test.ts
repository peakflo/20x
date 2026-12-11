import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  LFM3_RUNTIME_PACKAGES,
  detectLfm3Runtime,
  installLfm3Runtime,
  isLfm3PlatformSupported,
  lfm3ManagedVenvDir,
  lfm3PythonCandidates,
  probeLfm3Python,
  type Lfm3PythonProbe,
} from './voice-lfm3-runtime'

/**
 * Finding the Python LFM3 Audio runs in. Before this, only `VOICE_LFM3_PYTHON`
 * or a `lfm3-audio` folder next to the checkout worked, so a normal launch with
 * LFM3 selected had no runtime, and the top-bar microphone vanished.
 */

let root: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'lfm3-runtime-test-'))
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

/** A stand-in Python: a shell script that prints what the probe prints. */
function fakePython(path: string, answer: Record<string, unknown> | null): string {
  mkdirSync(join(path, '..'), { recursive: true })
  const body = answer ? `echo '${JSON.stringify(answer)}'` : 'echo "No module named x" >&2; exit 1'
  writeFileSync(path, `#!/bin/sh\n${body}\n`)
  chmodSync(path, 0o755)
  return path
}

const WORKING = { python: '3.12.8', mlx_vlm: '0.8.4', mlx: true }
const ok: Lfm3PythonProbe = { ok: true, pythonVersion: '3.12.8', mlxVlmVersion: '0.8.4', error: null }

describe('lfm3PythonCandidates', () => {
  it('tries an explicit choice first, then app data, then development layouts and workspaces', () => {
    const userData = '/data/20x'
    const list = lfm3PythonCandidates({
      settingPath: '/chosen/python',
      envPath: '/env/python',
      userDataDir: userData,
      appPath: '/src/20x',
      home: '/Users/me',
      listDir: (dir) => (dir === join(userData, 'workspaces') ? ['task-b', 'task-a'] : []),
    })
    expect(list.map((c) => [c.source, c.path])).toEqual([
      ['setting', '/chosen/python'],
      ['env', '/env/python'],
      ['app-data', join(lfm3ManagedVenvDir(userData), 'bin', 'python')],
      ['dev', '/src/lfm3-audio/.venv312/bin/python'],
      ['dev', '/src/20x/lfm3-audio/.venv312/bin/python'],
      ['workspace', '/data/20x/workspaces/task-a/lfm3-audio/.venv312/bin/python'],
      ['workspace', '/data/20x/workspaces/task-b/lfm3-audio/.venv312/bin/python'],
      ['home', '/Users/me/lfm3-audio/.venv312/bin/python'],
    ])
  })

  it('skips empty choices and duplicates', () => {
    const list = lfm3PythonCandidates({ settingPath: '  ', envPath: '', userDataDir: '/d', home: '/h', listDir: () => [] })
    expect(list.map((c) => c.source)).toEqual(['app-data', 'home'])
  })
})

describe('probeLfm3Python', () => {
  it('accepts a Python that has mlx-vlm and mlx', async () => {
    const py = fakePython(join(root, 'ok', 'python'), WORKING)
    expect(await probeLfm3Python(py)).toEqual(ok)
  })

  it('explains a Python without mlx-vlm, with the command that fixes it', async () => {
    const py = fakePython(join(root, 'bare', 'python'), { python: '3.12.1', mlx_vlm: null, mlx: false })
    const result = await probeLfm3Python(py)
    expect(result.ok).toBe(false)
    expect(result.error).toContain('has no mlx-vlm')
    expect(result.error).toContain(`pip install ${LFM3_RUNTIME_PACKAGES.join(' ')}`)
  })

  it('reports a path that does not exist or does not run', async () => {
    expect((await probeLfm3Python(join(root, 'nope'))).error).toMatch(/does not exist/)
    const broken = fakePython(join(root, 'broken', 'python'), null)
    expect((await probeLfm3Python(broken)).error).toMatch(/did not run/)
  })
})

describe('detectLfm3Runtime', () => {
  it('finds the environment in a 20x task workspace with no settings and no env variable (the user report)', async () => {
    const userData = join(root, 'userData')
    const py = fakePython(join(userData, 'workspaces', 'task-1', 'lfm3-audio', '.venv312', 'bin', 'python'), WORKING)
    const status = await detectLfm3Runtime({
      userDataDir: userData,
      appPath: join(root, 'elsewhere', '20x'),
      home: join(root, 'home'),
      platformSupported: true,
    })
    expect(status).toMatchObject({ ready: true, pythonPath: py, source: 'workspace', mlxVlmVersion: '0.8.4', error: null })
  })

  it('prefers the environment one-click setup made', async () => {
    const userData = join(root, 'userData')
    const managed = fakePython(join(lfm3ManagedVenvDir(userData), 'bin', 'python'), WORKING)
    fakePython(join(userData, 'workspaces', 'task-1', 'lfm3-audio', '.venv312', 'bin', 'python'), WORKING)
    const status = await detectLfm3Runtime({ userDataDir: userData, home: join(root, 'home'), platformSupported: true })
    expect(status).toMatchObject({ ready: true, pythonPath: managed, source: 'app-data' })
  })

  it('still works from a broken chosen path, and says the chosen path is wrong', async () => {
    const userData = join(root, 'userData')
    fakePython(join(lfm3ManagedVenvDir(userData), 'bin', 'python'), WORKING)
    const status = await detectLfm3Runtime({
      settingPath: join(root, 'typo', 'python'),
      userDataDir: userData,
      home: join(root, 'home'),
      platformSupported: true,
    })
    expect(status.ready).toBe(true)
    expect(status.source).toBe('app-data')
    expect(status.customPath).toBe(join(root, 'typo', 'python'))
    expect(status.error).toMatch(/does not exist/)
  })

  it('reports what is missing and what was checked when nothing works', async () => {
    const userData = join(root, 'userData')
    const bare = fakePython(join(lfm3ManagedVenvDir(userData), 'bin', 'python'), { python: '3.12.1', mlx_vlm: null, mlx: false })
    const status = await detectLfm3Runtime({ userDataDir: userData, home: join(root, 'home'), platformSupported: true })
    expect(status.ready).toBe(false)
    expect(status.pythonPath).toBeNull()
    expect(status.checked).toEqual([bare])
    expect(status.error).toContain('has no mlx-vlm')
  })

  it('asks for setup when no candidate exists at all', async () => {
    const status = await detectLfm3Runtime({ userDataDir: join(root, 'empty'), home: join(root, 'home'), platformSupported: true })
    expect(status.ready).toBe(false)
    expect(status.checked).toEqual([])
    expect(status.error).toMatch(/Set up LFM3 runtime/)
    expect(status.packages).toEqual(LFM3_RUNTIME_PACKAGES)
  })

  it('says plainly that LFM3 needs Apple Silicon elsewhere', async () => {
    const status = await detectLfm3Runtime({ userDataDir: root, platformSupported: false })
    expect(status).toMatchObject({ ready: false, platformSupported: false })
    expect(status.error).toMatch(/Apple Silicon/)
    expect(isLfm3PlatformSupported('linux', 'x64')).toBe(false)
    expect(isLfm3PlatformSupported('darwin', 'arm64')).toBe(true)
  })
})

describe('installLfm3Runtime', () => {
  it.runIf(isLfm3PlatformSupported())('asks for Python 3.12 when none is found', async () => {
    await expect(installLfm3Runtime(root, () => undefined, { findPython: async () => null })).rejects.toThrow(
      /Python 3\.12 was not found/
    )
  })

  it.runIf(isLfm3PlatformSupported())('reports the failing step with the end of its output', async () => {
    const progress: string[] = []
    await expect(
      installLfm3Runtime(root, (p) => progress.push(p.output), {
        findPython: async () => ({ path: '/usr/bin/python3.12', version: '3.12.8' }),
        runCommand: async () => ({ code: 1, stdout: '', stderr: 'Error: no space left on device' }),
      })
    ).rejects.toThrow(/Creating the Python environment failed: Error: no space left on device/)
    expect(progress.join('')).toContain('Using Python 3.12.8')
  })
})
