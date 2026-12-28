import type { ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import { once } from 'node:events'

export const REMOTE_MCP_INACTIVITY_TIMEOUT_MS = 30 * 60 * 1000

const calls = new Map<string, Set<() => void>>()

/** GET notifications renew calls within the same route and upstream MCP session. */
export function noteRemoteMcpData(key: string): void {
  for (const renew of calls.get(key) ?? []) renew()
}

export function watchRemoteMcpCall(key: string, expired: () => void): { renew: () => void; close: () => void } {
  let timer: ReturnType<typeof setTimeout>
  let generation = 0
  let closed = false
  const renew = (): void => {
    if (closed) return
    clearTimeout(timer)
    const current = ++generation
    timer = setTimeout(() => {
      if (!closed && current === generation) expired()
    }, REMOTE_MCP_INACTIVITY_TIMEOUT_MS)
    timer.unref?.()
  }
  const group = calls.get(key) ?? new Set<() => void>()
  calls.set(key, group)
  group.add(renew)
  renew()
  return { renew, close: () => {
    closed = true
    clearTimeout(timer)
    group.delete(renew)
    if (!group.size && calls.get(key) === group) calls.delete(key)
  } }
}

/** Forward the first body byte immediately; never retain response data on disk. */
export async function forwardRemoteMcpResponse(
  response: Response, res: ServerResponse, signal: AbortSignal,
  headers: Record<string, string>, releaseDeadline: () => void, responseActivity: () => void
): Promise<void> {
  if (response.body) for await (const chunk of Readable.fromWeb(response.body as never)) {
    responseActivity()
    if (!res.headersSent) res.writeHead(response.status, headers)
    if (!res.write(chunk)) await once(res, 'drain', { signal })
  }
  releaseDeadline()
  if (!res.headersSent) res.writeHead(response.status, headers)
  res.end()
}
