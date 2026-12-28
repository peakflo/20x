import type { ServerResponse } from 'node:http'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { once } from 'node:events'
import { createReadStream, createWriteStream } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export const REMOTE_MCP_INACTIVITY_TIMEOUT_MS = 30 * 60 * 1000

const calls = new Map<string, Set<() => void>>()

/** GET notifications and POST replies share activity within one upstream MCP session. */
export function noteRemoteMcpData(key: string): void {
  for (const renew of calls.get(key) ?? []) renew()
}

export function watchRemoteMcpCall(key: string, expired: () => void): () => void {
  let timer: ReturnType<typeof setTimeout>
  let generation = 0
  let closed = false
  const renew = (): void => {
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
  return () => {
    closed = true
    clearTimeout(timer)
    group.delete(renew)
    if (!group.size && calls.get(key) === group) calls.delete(key)
  }
}

/**
 * Hold watched JSON replies in a private spool until complete. This lets an
 * interrupted partial JSON reply become a valid MCP error without an unbounded
 * memory buffer. SSE remains streamed with backpressure.
 */
export async function forwardRemoteMcpResponse(
  response: Response, res: ServerResponse, key: string, signal: AbortSignal,
  headers: Record<string, string>, watched: boolean, releaseDeadline: () => void
): Promise<void> {
  const json = /application\/json/i.test(response.headers.get('content-type') ?? '')
  const writeHeaders = (): void => { res.writeHead(response.status, headers) }
  if (!response.body) { releaseDeadline(); writeHeaders(); res.end(); return }
  if (!json || !watched) {
    writeHeaders()
    for await (const chunk of Readable.fromWeb(response.body as never)) {
      noteRemoteMcpData(key)
      if (!res.write(chunk)) await once(res, 'drain', { signal })
    }
    releaseDeadline()
    res.end()
    return
  }
  const directory = await mkdtemp(join(tmpdir(), '20x-mcp-response-'))
  const file = join(directory, 'reply.json')
  try {
    await pipeline(Readable.fromWeb(response.body as never), new Transform({
      transform(chunk, _encoding, done) { noteRemoteMcpData(key); done(null, chunk) }
    }), createWriteStream(file, { mode: 0o600 }), { signal })
    releaseDeadline()
    writeHeaders()
    await pipeline(createReadStream(file), res, { signal })
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}
