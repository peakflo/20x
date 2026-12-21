/**
 * Whether `url` is the enterprise API or a path beneath it.
 *
 * Used to decide where the enterprise JWT may be sent. `url.startsWith(apiUrl)`
 * is NOT safe for that: with apiUrl `https://api.example.com`, the look-alike
 * `https://api.example.com.evil.net/` also matches and would receive the token.
 * Compare the parsed origin exactly, and require a path-segment boundary.
 */
export function isEnterpriseApiUrl(url: string | null | undefined, apiUrl: string | null | undefined): boolean {
  if (!url || !apiUrl) return false
  try {
    const target = new URL(url)
    const base = new URL(apiUrl)
    if (target.origin !== base.origin || target.username || target.password) return false
    const basePath = base.pathname.replace(/\/+$/, '')
    return basePath === '' || target.pathname === basePath || target.pathname.startsWith(`${basePath}/`)
  } catch {
    return false
  }
}
