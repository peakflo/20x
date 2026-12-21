/**
 * Decides whether a URL is the app's own renderer.
 *
 * The main window has the full preload bridge (terminal, filesystem, secrets,
 * enterprise tokens). A prefix test such as `url.startsWith('http://localhost:')`
 * treats ANY local web server as "the app", including an attacker-controlled
 * page, an XSS-able loopback helper (e.g. the OAuth callback server), or another
 * dev tool. Only the exact dev-server origin, or a file URL inside the packaged
 * renderer directory, may be loaded into the privileged window.
 */
export function isAppUrl(url: string, opts: { devServerUrl?: string | null; rendererDirFileUrl?: string | null }): boolean {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return false
  }

  if (opts.devServerUrl) {
    try {
      return parsed.origin === new URL(opts.devServerUrl).origin
    } catch {
      return false
    }
  }

  if (parsed.protocol !== 'file:' || !opts.rendererDirFileUrl) return false
  const root = opts.rendererDirFileUrl.endsWith('/') ? opts.rendererDirFileUrl : `${opts.rendererDirFileUrl}/`
  return parsed.href === opts.rendererDirFileUrl || parsed.href.startsWith(root)
}

/** Permissions that are safe for embedded (non-app) web content. */
const EMBEDDED_ALLOWED_PERMISSIONS = new Set(['clipboard-sanitized-write', 'fullscreen'])

/** Permissions the app's own window may use. Voice/media is decided separately. */
const APP_ALLOWED_PERMISSIONS = new Set([
  'clipboard-sanitized-write', 'clipboard-read', 'fullscreen', 'notifications'
])

export function isPermissionAllowed(permission: string, isAppWindow: boolean): boolean {
  return (isAppWindow ? APP_ALLOWED_PERMISSIONS : EMBEDDED_ALLOWED_PERMISSIONS).has(permission)
}
