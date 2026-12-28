import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { McpServerFormDialog } from './McpServerFormDialog'
import type { McpServer } from '@/types'

const cloudflare = 'https://mcp.cloudflare.com/mcp'
const oauth = {
  probeForAuth: vi.fn<(url: string) => Promise<boolean>>(),
  startOAuthFlow: vi.fn().mockResolvedValue({}),
  submitManualClientId: vi.fn().mockResolvedValue({}),
  revokeOAuthToken: vi.fn().mockResolvedValue(undefined)
}
const props = { open: true, onClose: vi.fn(), onSubmit: vi.fn(), oauth }
const server = { id: 'cf', name: 'Cloudflare', type: 'remote', url: cloudflare, args: [], headers: {}, environment: {}, oauth_metadata: {} } as unknown as McpServer

beforeEach(() => {
  vi.useFakeTimers()
  oauth.probeForAuth.mockReset().mockResolvedValue(true)
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
})
async function probe() {
  await act(async () => { await vi.advanceTimersByTimeAsync(800) })
}
function enterUrl(url = cloudflare) {
  fireEvent.change(screen.getByLabelText('URL'), { target: { value: url } })
}

describe('MCP URL authentication detection', () => {
  it('shows checking immediately and OAuth Required without reopening', async () => {
    render(<McpServerFormDialog {...props} />)
    fireEvent.click(screen.getByRole('button', { name: 'Remote' }))
    enterUrl()
    expect(screen.getByText('Checking authentication...')).toBeInTheDocument()
    expect(oauth.probeForAuth).not.toHaveBeenCalled()
    await probe()
    expect(oauth.probeForAuth).toHaveBeenCalledWith(cloudflare)
    expect(screen.getByText('OAuth Required')).toBeInTheDocument()
  })

  it('hides the checking state after a successful unauthenticated probe', async () => {
    oauth.probeForAuth.mockResolvedValue(false)
    render(<McpServerFormDialog {...props} server={server} />)
    await probe()
    expect(screen.queryByText('Checking authentication...')).not.toBeInTheDocument()
    expect(screen.queryByText('OAuth Required')).not.toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('does not probe an invalid URL or an unchanged connected server', async () => {
    render(<McpServerFormDialog {...props} server={server} oauthConnected />)
    await probe()
    expect(oauth.probeForAuth).not.toHaveBeenCalled()
    expect(screen.getByText('OAuth Connected')).toBeInTheDocument()
    enterUrl('https://')
    await probe()
    expect(oauth.probeForAuth).not.toHaveBeenCalled()
  })

  it('ignores an older negative result while checking the latest URL', async () => {
    let finishOld!: (value: boolean) => void
    let finishNew!: (value: boolean) => void
    oauth.probeForAuth
      .mockImplementationOnce(() => new Promise((resolve) => { finishOld = resolve }))
      .mockImplementationOnce(() => new Promise((resolve) => { finishNew = resolve }))
    render(<McpServerFormDialog {...props} server={server} />)
    await probe()
    enterUrl('https://other.example/mcp')
    await probe()
    await act(async () => { finishOld(false) })
    expect(screen.getByText('Checking authentication...')).toBeInTheDocument()
    await act(async () => { finishNew(true) })
    expect(screen.getByText('OAuth Required')).toBeInTheDocument()
  })

  it('ignores stale failures after a newer positive result', async () => {
    let rejectOld!: (reason: Error) => void
    oauth.probeForAuth.mockImplementationOnce(() => new Promise((_, reject) => { rejectOld = reject }))
    render(<McpServerFormDialog {...props} server={server} />)
    await probe()
    enterUrl('https://other.example/mcp')
    await probe()
    await act(async () => { rejectOld(new Error('timeout')) })
    expect(screen.getByText('OAuth Required')).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('shows a failed probe and retries without closing', async () => {
    oauth.probeForAuth.mockRejectedValueOnce(new Error('network failed'))
    render(<McpServerFormDialog {...props} server={server} />)
    await probe()
    expect(screen.getByRole('alert')).toHaveTextContent('Could not check authentication')
    expect(screen.queryByRole('button', { name: 'Connect' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(screen.getByText('Checking authentication...')).toBeInTheDocument()
    await probe()
    expect(screen.getByText('OAuth Required')).toBeInTheDocument()
  })

  it('discards an in-flight probe when URL is cleared or type changes', async () => {
    let finish!: (value: boolean) => void
    oauth.probeForAuth.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve }))
    render(<McpServerFormDialog {...props} server={server} />)
    await probe()
    enterUrl('')
    await act(async () => { finish(true) })
    expect(screen.queryByText('OAuth Required')).not.toBeInTheDocument()
    expect(screen.queryByText('Checking authentication...')).not.toBeInTheDocument()
    enterUrl()
    fireEvent.click(screen.getByRole('button', { name: 'Local' }))
    await probe()
    expect(oauth.probeForAuth).toHaveBeenCalledTimes(1)
  })

  it('probes when switching a populated URL back to remote', async () => {
    render(<McpServerFormDialog {...props} server={server} />)
    fireEvent.click(screen.getByRole('button', { name: 'Local' }))
    await probe()
    expect(oauth.probeForAuth).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Remote' }))
    await probe()
    expect(screen.getByText('OAuth Required')).toBeInTheDocument()
  })

  it('does not overwrite the next dialog with a result from a closed dialog', async () => {
    let finish!: (value: boolean) => void
    oauth.probeForAuth.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve }))
    const { rerender } = render(<McpServerFormDialog {...props} server={server} />)
    await probe()
    rerender(<McpServerFormDialog {...props} server={server} open={false} />)
    rerender(<McpServerFormDialog {...props} server={server} />)
    await probe()
    await act(async () => { finish(false) })
    expect(screen.getByText('OAuth Required')).toBeInTheDocument()
  })
})
