/**
 * Stored artifact files (`encoding: "stored"`): large or binary files whose
 * `content` on the artifacts list is only a storage receipt. The bytes come
 * from a short-lived URL returned by the download route.
 *
 * Everything here stays in the main process. The signed URL is used once, is
 * never returned, cached or logged, and gets no `Authorization` header.
 */

import { createHash } from 'crypto'

/** Largest stored file shown inside 20x; bigger ones open in Spaces. */
export const MAX_VIEWABLE_STORED_BYTES = 25 * 1024 * 1024

export const STORED_FILE_MESSAGES = {
  unsupported: 'This file can’t be downloaded in 20x. Open it in Spaces.',
  tooLarge: 'This file is too large to preview in 20x. Open it in Spaces.',
  forbidden: 'You don’t have access to download this file. Open it in Spaces.',
  failed: 'The file could not be downloaded. Try again, or open it in Spaces.'
} as const

export interface StoredReceiptInfo {
  mimeType: string | null
  sha256: string | null
  sizeBytes: number | null
}

const MIME = /^[\w.+-]+\/[\w.+-]+$/

/** Reads only the descriptive fields of a receipt. The receipt is never content. */
export function readStoredReceipt(content: unknown): StoredReceiptInfo {
  let value: { mimeType?: unknown; sha256?: unknown; sizeBytes?: unknown } = {}
  try {
    if (typeof content === 'string') value = JSON.parse(content) ?? {}
  } catch { /* not JSON: nothing to learn */ }
  return {
    mimeType: typeof value.mimeType === 'string' && MIME.test(value.mimeType) ? value.mimeType.toLowerCase() : null,
    sha256: typeof value.sha256 === 'string' && /^[0-9a-f]{64}$/i.test(value.sha256) ? value.sha256.toLowerCase() : null,
    sizeBytes: typeof value.sizeBytes === 'number' && value.sizeBytes >= 0 ? value.sizeBytes : null
  }
}

export class StoredFileError extends Error {
  constructor(readonly reason: keyof typeof STORED_FILE_MESSAGES) {
    super(STORED_FILE_MESSAGES[reason])
    this.name = 'StoredFileError'
  }
}

/** HTTPS only; plain HTTP only for a dev server on the same host as the API. */
export function isAllowedDownloadUrl(url: string, apiUrl: string): boolean {
  try {
    const target = new URL(url)
    if (target.protocol === 'https:') return true
    return target.protocol === 'http:' && target.hostname === new URL(apiUrl).hostname
  } catch {
    return false
  }
}

/**
 * Downloads the bytes, never reading past the limit. Errors carry a fixed
 * message only, so the URL cannot leak through an exception.
 */
export async function fetchStoredBytes(
  url: string,
  opts: { apiUrl: string; fetchImpl?: typeof fetch; maxBytes?: number; sha256?: string | null }
): Promise<Buffer> {
  const max = opts.maxBytes ?? MAX_VIEWABLE_STORED_BYTES
  if (!isAllowedDownloadUrl(url, opts.apiUrl)) throw new StoredFileError('failed')
  let bytes: Buffer
  try {
    // No credentials: the URL is already signed, and the user JWT must not follow it.
    const response = await (opts.fetchImpl ?? fetch)(url)
    if (!response.ok || !response.body) throw new StoredFileError('failed')
    if (Number(response.headers.get('content-length') ?? 0) > max) {
      await response.body.cancel().catch(() => undefined)
      throw new StoredFileError('tooLarge')
    }
    const chunks: Uint8Array[] = []
    let total = 0
    const reader = response.body.getReader()
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > max) {
        await reader.cancel().catch(() => undefined)
        throw new StoredFileError('tooLarge')
      }
      chunks.push(value)
    }
    bytes = Buffer.concat(chunks)
  } catch (error) {
    throw error instanceof StoredFileError ? error : new StoredFileError('failed')
  }
  if (opts.sha256 && createHash('sha256').update(bytes).digest('hex') !== opts.sha256) throw new StoredFileError('failed')
  return bytes
}

const TEXT_MIME = /^(text\/|application\/(json|xml|javascript|x-yaml|yaml|toml|x-sh|sql|x-ndjson)\b|application\/[\w.-]+\+(json|xml)\b)/

/** Text goes to the viewers as text; everything else as base64 (a data URL). */
export function encodeStoredBytes(
  bytes: Buffer,
  kind: 'markdown' | 'html' | 'image' | 'file',
  mimeType: string
): { encoding: 'utf8' | 'base64'; content: string } {
  const textual = kind === 'markdown' || kind === 'html' || (kind !== 'image' && TEXT_MIME.test(mimeType))
  if (textual && !bytes.includes(0)) {
    try {
      return { encoding: 'utf8', content: new TextDecoder('utf-8', { fatal: true }).decode(bytes) }
    } catch { /* not valid UTF-8: treat as binary */ }
  }
  return { encoding: 'base64', content: bytes.toString('base64') }
}
