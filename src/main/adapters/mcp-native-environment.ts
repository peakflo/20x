import { resolve } from 'node:path'

const sdkPosix = ['HOME', 'LOGNAME', 'PATH', 'SHELL', 'TERM', 'USER']
const sdkWindows = ['APPDATA', 'HOMEDRIVE', 'HOMEPATH', 'LOCALAPPDATA', 'PATH', 'PROCESSOR_ARCHITECTURE', 'SYSTEMDRIVE', 'SYSTEMROOT', 'TEMP', 'USERNAME', 'USERPROFILE', 'PROGRAMFILES']
const codexPosix = ['HOME', 'LOGNAME', 'PATH', 'SHELL', 'USER', '__CF_USER_TEXT_ENCODING', 'LANG', 'LC_ALL', 'TERM', 'TMPDIR', 'TZ']
const certificates = ['CODEX_CA_CERTIFICATE', 'SSL_CERT_FILE', 'REQUESTS_CA_BUNDLE', 'CURL_CA_BUNDLE', 'NODE_EXTRA_CA_CERTS', 'GIT_SSL_CAINFO', 'CARGO_HTTP_CAINFO', 'PIP_CERT', 'BUNDLE_SSL_CA_CERT', 'npm_config_cafile', 'NPM_CONFIG_CAFILE']
function select(env: NodeJS.ProcessEnv, keys: string[]): NodeJS.ProcessEnv {
  return Object.fromEntries(keys.flatMap(key => env[key] !== undefined && !env[key]!.startsWith('()') ? [[key, env[key]]] : []))
}
export const cursorMcpEnvironment = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv => select(env, process.platform === 'win32' ? sdkWindows : sdkPosix)
export function codexMcpEnvironment(env: NodeJS.ProcessEnv, cwd: string): NodeJS.ProcessEnv {
  const result = select(env, process.platform === 'win32' ? sdkWindows : codexPosix)
  for (const key of certificates) if (env[key]) result[key] = resolve(cwd, env[key]!)
  return result
}
/** Pi can expand arguments, paths and secret expressions itself. Keep those native. */
export function needsPiNativeExpansion(server: { command?: string; args?: string[]; env?: Record<string, string> }): boolean {
  if (/(^|[\\/])(npm|npx)(\.cmd|\.exe)?$/i.test(server.command ?? '')) return true
  return [server.command ?? '', ...server.args ?? [], ...Object.values(server.env ?? {})].some(value => /\$|~|^!/.test(value))
}

export function needsCursorNativeLaunch(server: { command?: string; args?: string[] }): boolean {
  return /\s/.test(server.command ?? '') || [server.command ?? '', ...server.args ?? []].some(value => value === '.' || value.startsWith('./') || value === '~' || value.startsWith('~/'))
}
