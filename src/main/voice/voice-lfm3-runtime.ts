/**
 * The Python runtime LFM3 Audio runs in.
 *
 * LFM3 Audio is an MLX model. It runs in a Python environment with `mlx-vlm`,
 * not in the optional Node speech runtime. Before this module the only ways to
 * point 20x at one were the `VOICE_LFM3_PYTHON` environment variable or a
 * `lfm3-audio/.venv312` folder next to the app checkout, so a normal launch
 * found nothing and voice was silently off with LFM3 selected.
 *
 * This module finds a working Python in the usual places, checks it in a fraction
 * of a second (it imports nothing heavy), and can create one in the app data
 * directory: `python3 -m venv` + `pip install mlx-vlm==<pinned>`.
 */

import { spawn } from 'child_process'
import { existsSync, readdirSync } from 'fs'
import { mkdir, rm } from 'fs/promises'
import { homedir } from 'os'
import { dirname, join } from 'path'
import type { VoiceLfm3RuntimeSource, VoiceLfm3RuntimeStatus } from '../../shared/voice'

/**
 * What one-click setup installs. The same version the LFM3 worker was written
 * and tested against (voice-lfm3-worker.py uses `mlx_vlm.generate.common`).
 * It pulls in mlx, mlx-audio, numpy and transformers.
 */
export const LFM3_RUNTIME_PACKAGES = ['mlx-vlm==0.8.4']

/** Python versions one-click setup accepts, best first. mlx-audio needs 3.11+. */
const SUPPORTED_MINORS = [12, 13, 11]

/** The environment one-click setup creates: `<userData>/lfm3-runtime/venv`. */
export function lfm3ManagedVenvDir(userDataDir: string): string {
  return join(userDataDir, 'lfm3-runtime', 'venv')
}

function venvPython(venvDir: string): string {
  return process.platform === 'win32' ? join(venvDir, 'Scripts', 'python.exe') : join(venvDir, 'bin', 'python')
}

/** LFM3 Audio is an MLX model: Apple Silicon only. */
export function isLfm3PlatformSupported(platform = process.platform, arch = process.arch): boolean {
  return platform === 'darwin' && arch === 'arm64'
}

export interface Lfm3PythonCandidate {
  path: string
  source: VoiceLfm3RuntimeSource
}

export interface Lfm3CandidateOptions {
  /** The path stored in settings ('' or undefined when unset). */
  settingPath?: string | null
  /** `VOICE_LFM3_PYTHON`. */
  envPath?: string | null
  userDataDir: string
  /** `app.getAppPath()`: in development, the repository checkout. */
  appPath?: string | null
  home?: string
  /** Lists a directory. Injected in tests. */
  listDir?: (dir: string) => string[]
}

/**
 * Every place a working LFM3 Python may be, in the order they are tried. An
 * explicit choice (settings, then the environment variable) comes first, then
 * the environment one-click setup creates, then the development layouts.
 */
export function lfm3PythonCandidates(options: Lfm3CandidateOptions): Lfm3PythonCandidate[] {
  const list = options.listDir ?? safeListDir
  const out: Lfm3PythonCandidate[] = []
  const add = (path: string | null | undefined, source: VoiceLfm3RuntimeSource): void => {
    const trimmed = path?.trim()
    if (!trimmed || out.some((c) => c.path === trimmed)) return
    out.push({ path: trimmed, source })
  }
  const devVenv = (root: string): string => join(root, 'lfm3-audio', '.venv312', 'bin', 'python')

  add(options.settingPath, 'setting')
  add(options.envPath, 'env')
  add(venvPython(lfm3ManagedVenvDir(options.userDataDir)), 'app-data')
  if (options.appPath) {
    add(devVenv(dirname(options.appPath)), 'dev')
    add(devVenv(options.appPath), 'dev')
  }
  // 20x task workspaces live in `<userData>/workspaces/<task>/`. The LFM3 setup
  // in PR 719 made its environment there, next to the checkout.
  const workspaces = join(options.userDataDir, 'workspaces')
  for (const name of list(workspaces).sort()) add(devVenv(join(workspaces, name)), 'workspace')
  add(devVenv(options.home ?? homedir()), 'home')
  return out
}

function safeListDir(dir: string): string[] {
  try {
    return readdirSync(dir)
  } catch {
    return []
  }
}

export interface Lfm3PythonProbe {
  ok: boolean
  pythonVersion: string | null
  mlxVlmVersion: string | null
  error: string | null
}

export type Lfm3ProbeFn = (pythonPath: string) => Promise<Lfm3PythonProbe>

/**
 * Finds the packages without importing them, so the check takes ~0.2 s
 * instead of the seconds an `import mlx_vlm` costs.
 */
const PROBE_SCRIPT = [
  'import importlib.util as u, importlib.metadata as m, json, sys',
  'v = None',
  'try:',
  "    v = m.version('mlx-vlm') if u.find_spec('mlx_vlm') else None",
  'except Exception:',
  '    v = None',
  "print(json.dumps({'python': '%d.%d.%d' % sys.version_info[:3], 'mlx_vlm': v, 'mlx': u.find_spec('mlx') is not None}))",
].join('\n')

/** Runs a short script with one Python and reads its JSON answer. */
export const probeLfm3Python: Lfm3ProbeFn = async (pythonPath) => {
  if (!existsSync(pythonPath)) {
    return { ok: false, pythonVersion: null, mlxVlmVersion: null, error: `${pythonPath} does not exist.` }
  }
  const result = await run(pythonPath, ['-c', PROBE_SCRIPT], { timeoutMs: 15_000 })
  if (result.code !== 0) {
    const reason = result.stderr.trim().split('\n').pop() || `exit code ${result.code}`
    return { ok: false, pythonVersion: null, mlxVlmVersion: null, error: `${pythonPath} did not run: ${reason}` }
  }
  try {
    const parsed = JSON.parse(result.stdout.trim().split('\n').pop() ?? '') as {
      python?: string
      mlx_vlm?: string | null
      mlx?: boolean
    }
    const pythonVersion = parsed.python ?? null
    const mlxVlmVersion = parsed.mlx_vlm ?? null
    if (!mlxVlmVersion || !parsed.mlx) {
      return {
        ok: false,
        pythonVersion,
        mlxVlmVersion,
        error: `${pythonPath} (Python ${pythonVersion ?? '?'}) has no mlx-vlm. Install it with: "${pythonPath}" -m pip install ${LFM3_RUNTIME_PACKAGES.join(' ')}`,
      }
    }
    return { ok: true, pythonVersion, mlxVlmVersion, error: null }
  } catch {
    return { ok: false, pythonVersion: null, mlxVlmVersion: null, error: `${pythonPath} gave an unexpected answer.` }
  }
}

export interface DetectLfm3RuntimeOptions extends Lfm3CandidateOptions {
  probe?: Lfm3ProbeFn
  platformSupported?: boolean
}

/**
 * Tries every candidate that exists and returns the first that works. A path
 * the user set that does not work is reported as the error, even when another
 * candidate works, so a typo is not hidden; the working one is still used.
 */
export async function detectLfm3Runtime(options: DetectLfm3RuntimeOptions): Promise<VoiceLfm3RuntimeStatus> {
  const probe = options.probe ?? probeLfm3Python
  const platformSupported = options.platformSupported ?? isLfm3PlatformSupported()
  const base: VoiceLfm3RuntimeStatus = {
    ready: false,
    pythonPath: null,
    source: null,
    pythonVersion: null,
    mlxVlmVersion: null,
    customPath: options.settingPath?.trim() ?? '',
    error: null,
    checked: [],
    managedDir: lfm3ManagedVenvDir(options.userDataDir),
    packages: LFM3_RUNTIME_PACKAGES,
    platformSupported,
    installing: false,
    percent: 0,
    log: '',
  }
  if (!platformSupported) {
    return { ...base, error: 'LFM3 Audio runs on Apple Silicon Macs only.' }
  }

  let firstError: string | null = null
  for (const candidate of lfm3PythonCandidates(options)) {
    const explicit = candidate.source === 'setting' || candidate.source === 'env'
    // Implicit locations that are absent are not worth a line in the report.
    if (!explicit && !existsSync(candidate.path)) continue
    base.checked.push(candidate.path)
    const result = await probe(candidate.path)
    if (result.ok) {
      return {
        ...base,
        ready: true,
        pythonPath: candidate.path,
        source: candidate.source,
        pythonVersion: result.pythonVersion,
        mlxVlmVersion: result.mlxVlmVersion,
        error: candidate.source === 'setting' || !base.customPath ? null : firstError,
      }
    }
    if (!firstError || candidate.source === 'setting') firstError = result.error
  }
  return {
    ...base,
    error:
      firstError ??
      'LFM3 needs its Python runtime (Python 3.12 with mlx-vlm). Click “Set up LFM3 runtime”, or choose a Python that has mlx-vlm.',
  }
}

// ── One-click setup ──────────────────────────────────────────

export interface Lfm3InstallProgress {
  percent: number
  output: string
}

/** Pythons that can create the environment, best first. GUI apps get a short PATH, so absolute paths come first. */
export function basePythonCandidates(home = homedir(), envPath = process.env.PATH ?? ''): string[] {
  const out: string[] = []
  const add = (p: string): void => {
    if (!out.includes(p)) out.push(p)
  }
  const pathDirs = envPath.split(':').filter(Boolean)
  for (const minor of SUPPORTED_MINORS) {
    const name = `python3.${minor}`
    add(`/opt/homebrew/bin/${name}`)
    add(`/usr/local/bin/${name}`)
    add(`/Library/Frameworks/Python.framework/Versions/3.${minor}/bin/${name}`)
    add(join(home, '.pyenv', 'shims', name))
    for (const dir of pathDirs) add(join(dir, name))
  }
  // Last resort: whatever `python3` is, if its version is supported.
  add('/opt/homebrew/bin/python3')
  add('/usr/local/bin/python3')
  for (const dir of pathDirs) add(join(dir, 'python3'))
  return out
}

/** The first Python 3.11–3.13 on this Mac, or null. */
export async function findBasePython(candidates = basePythonCandidates()): Promise<{ path: string; version: string } | null> {
  for (const path of candidates) {
    if (!existsSync(path)) continue
    const result = await run(path, ['-c', 'import sys; print("%d.%d.%d" % sys.version_info[:3])'], { timeoutMs: 10_000 })
    if (result.code !== 0) continue
    const version = result.stdout.trim()
    const minor = Number(version.split('.')[1])
    if (version.startsWith('3.') && SUPPORTED_MINORS.includes(minor)) return { path, version }
  }
  return null
}

/**
 * Creates `<userData>/lfm3-runtime/venv` and installs the pinned packages into
 * it. Returns the Python of the new environment. Progress is coarse: pip does
 * not report a total, so each package it collects moves the bar a little.
 */
export async function installLfm3Runtime(
  userDataDir: string,
  onProgress: (progress: Lfm3InstallProgress) => void,
  deps: { findPython?: typeof findBasePython; runCommand?: typeof run } = {}
): Promise<string> {
  if (!isLfm3PlatformSupported()) throw new Error('LFM3 Audio runs on Apple Silicon Macs only.')
  const exec = deps.runCommand ?? run
  const base = await (deps.findPython ?? findBasePython)()
  if (!base) {
    throw new Error(
      'Python 3.12 was not found. Install it (for example `brew install python@3.12`, or from python.org), then click “Set up LFM3 runtime” again.'
    )
  }
  const venvDir = lfm3ManagedVenvDir(userDataDir)
  onProgress({ percent: 2, output: `Using Python ${base.version} at ${base.path}\n` })

  // A half-made environment from an earlier failed attempt is replaced.
  await rm(venvDir, { recursive: true, force: true })
  await mkdir(dirname(venvDir), { recursive: true })
  onProgress({ percent: 5, output: `Creating ${venvDir}\n` })
  await step(exec, base.path, ['-m', 'venv', venvDir], 'Creating the Python environment failed', onProgress, 10)

  const python = venvPython(venvDir)
  onProgress({ percent: 12, output: 'Updating pip…\n' })
  await step(exec, python, ['-m', 'pip', 'install', '--upgrade', 'pip'], 'Updating pip failed', onProgress, 20)

  onProgress({ percent: 20, output: `Installing ${LFM3_RUNTIME_PACKAGES.join(' ')} (about 700 MB)…\n` })
  let percent = 20
  await step(
    exec,
    python,
    ['-m', 'pip', 'install', '--progress-bar', 'off', ...LFM3_RUNTIME_PACKAGES],
    'Installing mlx-vlm failed',
    (p) => {
      // About 70 packages: each "Collecting" line is a little progress.
      if (/^(Collecting|Downloading|Using cached)/m.test(p.output)) percent = Math.min(95, percent + 1)
      onProgress({ percent, output: p.output })
    },
    95
  )
  onProgress({ percent: 97, output: 'Checking the runtime…\n' })
  const check = await probeLfm3Python(python)
  if (!check.ok) throw new Error(check.error ?? 'The new LFM3 runtime does not work.')
  onProgress({ percent: 100, output: `LFM3 runtime ready: mlx-vlm ${check.mlxVlmVersion}, Python ${check.pythonVersion}.\n` })
  return python
}

async function step(
  exec: typeof run,
  command: string,
  args: string[],
  failure: string,
  onProgress: (progress: Lfm3InstallProgress) => void,
  donePercent: number
): Promise<void> {
  const result = await exec(command, args, {
    timeoutMs: 30 * 60_000,
    onOutput: (output) => onProgress({ percent: -1, output }),
  })
  if (result.code !== 0) {
    const tail = (result.stderr || result.stdout).trim().split('\n').slice(-3).join(' ')
    throw new Error(`${failure}: ${tail || `exit code ${result.code}`}`)
  }
  onProgress({ percent: donePercent, output: '' })
}

interface RunResult {
  code: number
  stdout: string
  stderr: string
}

function run(
  command: string,
  args: string[],
  options: { timeoutMs: number; onOutput?: (text: string) => void }
): Promise<RunResult> {
  return new Promise((resolve) => {
    let stdout = ''
    let stderr = ''
    let settled = false
    const finish = (result: RunResult): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(result)
    }
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(command, args, {
        env: { ...process.env, PYTHONUNBUFFERED: '1', PIP_DISABLE_PIP_VERSION_CHECK: '1' },
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch (err) {
      resolve({ code: -1, stdout: '', stderr: err instanceof Error ? err.message : String(err) })
      return
    }
    const timer = setTimeout(() => {
      child.kill()
      finish({ code: -1, stdout, stderr: `${stderr}\nTimed out.` })
    }, options.timeoutMs)
    child.stdout?.on('data', (chunk: Buffer) => {
      const text = chunk.toString()
      stdout = (stdout + text).slice(-20_000)
      options.onOutput?.(text)
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      const text = chunk.toString()
      stderr = (stderr + text).slice(-20_000)
      options.onOutput?.(text)
    })
    child.on('error', (err) => finish({ code: -1, stdout, stderr: `${stderr}${err.message}` }))
    child.on('close', (code) => finish({ code: code ?? -1, stdout, stderr }))
  })
}
