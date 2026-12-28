import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'

const { probeForAuth } = vi.hoisted(() => ({ probeForAuth: vi.fn() }))
vi.mock('@/lib/ipc-client', () => ({
  mcpServerApi: { getAll: vi.fn().mockResolvedValue([]), probeForAuth }
}))
import { ToolsMcpSettings } from './ToolsMcpSettings'
import { useMcpStore } from '@/stores/mcp-store'

beforeEach(() => {
  vi.useFakeTimers()
  useMcpStore.setState({ servers: [], oauthStatuses: {}, authRequired: {}, error: null })
  probeForAuth.mockReset().mockResolvedValue({ requiresAuth: true })
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

describe('first MCP server authentication', () => {
  it('probes the entered URL even when no servers are saved', async () => {
    render(<ToolsMcpSettings />)
    await act(async () => {})
    fireEvent.click(screen.getByRole('button', { name: 'Add Server' }))
    fireEvent.click(screen.getByRole('button', { name: 'Remote' }))
    fireEvent.change(screen.getByLabelText('URL'), { target: { value: 'https://mcp.cloudflare.com/mcp' } })
    expect(screen.getByText('Checking authentication...')).toBeInTheDocument()
    await act(async () => { await vi.advanceTimersByTimeAsync(800) })
    expect(probeForAuth).toHaveBeenCalledWith('https://mcp.cloudflare.com/mcp')
    expect(screen.getByText('OAuth Required')).toBeInTheDocument()
  })

  it('lets the dialog show errors from IPC instead of converting them to false', async () => {
    probeForAuth.mockRejectedValueOnce(new Error('network error'))
    render(<ToolsMcpSettings />)
    await act(async () => {})
    fireEvent.click(screen.getByRole('button', { name: 'Add Server' }))
    fireEvent.click(screen.getByRole('button', { name: 'Remote' }))
    fireEvent.change(screen.getByLabelText('URL'), { target: { value: 'https://mcp.cloudflare.com/mcp' } })
    await act(async () => { await vi.advanceTimersByTimeAsync(800) })
    expect(screen.getByRole('alert')).toHaveTextContent('Could not check authentication')
  })
})
