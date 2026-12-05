import { createHash } from 'crypto'
import { describe, expect, it, vi } from 'vitest'
import { RunnerHttpError, type RunnerApi, type WireArtifact } from './api-client'
import { EnterpriseRunnerService, sessionRecordKey, type EnterpriseRunnerServiceDeps } from './runner-service'
import { fetchStoredBytes, isAllowedDownloadUrl, STORED_FILE_MESSAGES } from './spaces-stored-file'
import { SpacesArtifactCache } from './spaces-artifact-cache'
import { toArtifactContent } from './spaces-artifacts'
import { ArtifactContentKind } from '../../shared/artifacts'

const SIGNED = 'https://storage.googleapis.com/bucket/obj?X-Goog-Signature=SIGNEDSECRET123'
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01])
const ZIP = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0x00, 0xff, 0xfe])
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex')

function stored(id: string, filename: string, bytes: Buffer, mimeType: string, sizeBytes = bytes.length): WireArtifact {
  const receipt = JSON.stringify({ storedPath: `tenant/artifacts/${id}/RECEIPT-PATH`, sha256: sha(bytes), sizeBytes, mimeType })
  return {
    artifactId: id, title: filename, type: 'file', previewFilename: filename, fileCount: 1, totalBytes: sizeBytes,
    createdAt: null, updatedAt: '2026-12-05T10:00:00Z',
    files: [{ filename, encoding: 'stored', sizeBytes, updatedAt: '2026-12-05T10:00:00Z', content: receipt }]
  }
}

function setup(artifacts: WireArtifact[], bytes: Buffer, over: Partial<RunnerApi> = {}) {
  const data = new Map<string, string>([[sessionRecordKey('t1'), JSON.stringify({ remoteSessionId: 's1' })]])
  const api = {
    listArtifacts: vi.fn(async () => artifacts),
    getArtifactDownload: vi.fn(async (_id: string, name: string) => ({ url: SIGNED, name })),
    ...over
  } as unknown as RunnerApi & { listArtifacts: ReturnType<typeof vi.fn>; getArtifactDownload: ReturnType<typeof vi.fn> }
  const fetchImpl = vi.fn(async () => new Response(new Uint8Array(bytes))) as unknown as typeof fetch & ReturnType<typeof vi.fn>
  const deps: EnterpriseRunnerServiceDeps = {
    api, fetchImpl,
    store: { get: (k) => data.get(k), set: (k, v) => void data.set(k, v), delete: (k) => void data.delete(k) },
    getTask: () => undefined, getAgent: () => undefined, getServerTaskStatus: () => null,
    isSignedIn: () => true, getApiUrl: () => 'https://api.peakflo.ai', currentUserId: () => 'me',
    getRepoDir: () => null, restartOnRunner: async () => undefined, emitState: () => undefined
  }
  const service = new EnterpriseRunnerService(deps)
  const cacheOf = () => (service as unknown as { cache: SpacesArtifactCache }).cache.snapshot()
  return { service, api, fetchImpl, cacheOf }
}

describe('stored Spaces artifact files', () => {
  it('shows a stored image from its fetched bytes, through the image data URL', async () => {
    const { service, api, fetchImpl } = setup([stored('img', 'chart.png', PNG, 'image/png')], PNG)
    await service.listSpacesArtifacts('t1')
    const content = await service.readSpacesArtifact('t1', 'spaces:s1:img')
    expect(api.getArtifactDownload).toHaveBeenCalledWith('img', 'chart.png')
    expect(toArtifactContent(content)).toEqual({ kind: ArtifactContentKind.DATA_URL, content: `data:image/png;base64,${PNG.toString('base64')}`, mimeType: 'image/png' })
    // No credentials follow the signed URL: it is fetched with no options at all.
    expect(fetchImpl.mock.calls[0]).toEqual([SIGNED])
  })

  it('handles a stored binary file, caches the bytes and serves them offline', async () => {
    const { service, api, fetchImpl, cacheOf } = setup([stored('zip', 'logs.zip', ZIP, 'application/zip')], ZIP)
    await service.listSpacesArtifacts('t1')
    expect(cacheOf()[0]).toMatchObject({ content: null, encoding: 'none' }) // nothing until opened
    expect(fetchImpl).not.toHaveBeenCalled()

    const content = await service.readSpacesArtifact('t1', 'spaces:s1:zip')
    expect(content).toMatchObject({ encoding: 'base64', content: ZIP.toString('base64'), mimeType: 'application/zip' })
    expect(cacheOf()[0].content).toBe(ZIP.toString('base64'))

    await service.listSpacesArtifacts('t1') // a refresh of the same revision keeps the bytes
    api.listArtifacts.mockRejectedValue(new RunnerHttpError('fetch failed', null, 'network'))
    expect(await service.readSpacesArtifact('t1', 'spaces:s1:zip')).toMatchObject({ availability: 'cached', content: ZIP.toString('base64') })
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it('drops the cached bytes when the file changes', async () => {
    const artifacts = [stored('zip', 'logs.zip', ZIP, 'application/zip')]
    const { service, cacheOf } = setup(artifacts, ZIP)
    await service.listSpacesArtifacts('t1')
    await service.readSpacesArtifact('t1', 'spaces:s1:zip')
    artifacts[0] = stored('zip', 'logs.zip', PNG, 'application/zip')
    await service.listSpacesArtifacts('t1')
    expect(cacheOf()[0].content).toBeNull()
  })

  it('renders stored markdown as text', async () => {
    const md = Buffer.from('# Big report\n')
    const { service } = setup([stored('md', 'report.md', md, 'text/markdown')], md)
    const content = await service.readSpacesArtifact('t1', 'spaces:s1:md')
    expect(toArtifactContent(content)).toMatchObject({ kind: ArtifactContentKind.TEXT, content: '# Big report\n' })
  })

  it('never renders or caches the receipt, even when the download fails', async () => {
    const { service, cacheOf } = setup([stored('zip', 'logs.zip', ZIP, 'application/zip')], ZIP, {
      getArtifactDownload: vi.fn(async () => { throw new RunnerHttpError('boom', 500, 'server') })
    })
    const listed = await service.listSpacesArtifacts('t1')
    const content = await service.readSpacesArtifact('t1', 'spaces:s1:zip')
    expect(content).toMatchObject({ content: null, unavailableReason: STORED_FILE_MESSAGES.failed })
    expect(() => toArtifactContent(content)).toThrow(STORED_FILE_MESSAGES.failed)
    const everything = JSON.stringify([listed, content, cacheOf()])
    expect(everything).not.toContain('RECEIPT-PATH')
    expect(everything).not.toContain('storedPath')
  })

  it('tells the user to open it in Spaces when the server has no download route (404)', async () => {
    const { service, fetchImpl } = setup([stored('zip', 'logs.zip', ZIP, 'application/zip')], ZIP, {
      getArtifactDownload: vi.fn(async () => { throw new RunnerHttpError('Route not found', 404, 'not-found') })
    })
    const content = await service.readSpacesArtifact('t1', 'spaces:s1:zip')
    expect(content.unavailableReason).toBe(STORED_FILE_MESSAGES.unsupported)
    expect(content.unavailableReason).toContain('Open it in Spaces')
    expect(content.webUrl).toBe('https://app.peakflo.ai/coding-agents/s1')
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('never lets the signed URL reach the renderer, the cache or an error', async () => {
    const ok = setup([stored('img', 'chart.png', PNG, 'image/png')], PNG)
    const listed = await ok.service.listSpacesArtifacts('t1')
    const content = await ok.service.readSpacesArtifact('t1', 'spaces:s1:img')
    expect(JSON.stringify([listed, content, toArtifactContent(content), ok.cacheOf()])).not.toContain('SIGNEDSECRET123')

    const failing = setup([stored('img', 'chart.png', PNG, 'image/png')], PNG)
    failing.fetchImpl.mockRejectedValue(new TypeError(`request to ${SIGNED} failed`))
    const failed = await failing.service.readSpacesArtifact('t1', 'spaces:s1:img')
    expect(JSON.stringify([failed, failing.cacheOf()])).not.toContain('SIGNEDSECRET123')
  })

  it('rejects bytes that do not match the receipt checksum', async () => {
    const { service } = setup([stored('zip', 'logs.zip', ZIP, 'application/zip')], PNG)
    expect(await service.readSpacesArtifact('t1', 'spaces:s1:zip')).toMatchObject({ content: null, unavailableReason: STORED_FILE_MESSAGES.failed })
  })

  it('keeps a file over the cache limit fetch-on-open, without downloading it again on refresh', async () => {
    const big = Buffer.alloc(3 * 1024 * 1024, 7)
    const { service, fetchImpl, cacheOf } = setup([stored('big', 'dump.bin', big, 'application/octet-stream')], big)
    const first = await service.readSpacesArtifact('t1', 'spaces:s1:big')
    expect(first.content).toHaveLength(big.toString('base64').length)
    expect(cacheOf()[0].content).toBeNull()
    await service.readSpacesArtifact('t1', 'spaces:s1:big')
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it('does not download a file too large to preview', async () => {
    const { service, api } = setup([stored('huge', 'video.mp4', PNG, 'video/mp4', 200 * 1024 * 1024)], PNG)
    const content = await service.readSpacesArtifact('t1', 'spaces:s1:huge')
    expect(content.unavailableReason).toBe(STORED_FILE_MESSAGES.tooLarge)
    expect(api.getArtifactDownload).not.toHaveBeenCalled()
  })

  it('does not cache stored bytes that contain a credential, binary included', async () => {
    const secret = Buffer.from(`\0\0AKIAABCDEFGHIJKLMNOP\0`)
    const { service, cacheOf } = setup([stored('s', 'dump.bin', secret, 'application/octet-stream')], secret)
    await service.readSpacesArtifact('t1', 'spaces:s1:s')
    expect(cacheOf()[0].content).toBeNull()
  })

  it('only follows HTTPS URLs (or the API host in development) and stops at the size limit', async () => {
    expect(isAllowedDownloadUrl('https://storage.example/x', 'https://api.peakflo.ai')).toBe(true)
    expect(isAllowedDownloadUrl('http://localhost:3000/x', 'http://localhost:3000')).toBe(true)
    expect(isAllowedDownloadUrl('http://evil.example/x', 'https://api.peakflo.ai')).toBe(false)
    expect(isAllowedDownloadUrl('file:///etc/passwd', 'https://api.peakflo.ai')).toBe(false)
    const fetchImpl = vi.fn(async () => new Response(new Uint8Array(100))) as unknown as typeof fetch
    await expect(fetchStoredBytes(SIGNED, { apiUrl: 'https://api.peakflo.ai', fetchImpl, maxBytes: 10 })).rejects.toThrow(STORED_FILE_MESSAGES.tooLarge)
  })
})
