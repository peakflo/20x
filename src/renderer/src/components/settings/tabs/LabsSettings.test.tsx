import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { LabsSettings } from './LabsSettings'

const settings = vi.hoisted(() => ({ get: vi.fn(), set: vi.fn(async () => undefined) }))
vi.mock('@/lib/ipc-client', () => ({ settingsApi: settings }))

describe('LabsSettings', () => {
  afterEach(() => {
    cleanup()
    vi.clearAllMocks()
  })

  it('is off by default and explains the cost', async () => {
    settings.get.mockResolvedValue(null)
    render(<LabsSettings />)
    const toggle = await screen.findByRole('switch', { name: 'Suggest next prompt' })
    await waitFor(() => expect(toggle).not.toBeDisabled())
    expect(toggle).toHaveAttribute('aria-checked', 'false')
    expect(screen.getByText(/Each is an extra request on your plan/)).toBeInTheDocument()
    expect(screen.getByText(/Turning it on applies to new or resumed sessions/)).toBeInTheDocument()
  })

  it('persists the toggle', async () => {
    settings.get.mockResolvedValue(null)
    render(<LabsSettings />)
    const toggle = await screen.findByRole('switch', { name: 'Suggest next prompt' })
    await waitFor(() => expect(toggle).not.toBeDisabled())
    fireEvent.click(toggle)
    expect(settings.set).toHaveBeenCalledWith('suggest_next_prompt', 'true')
  })

  it('reads an enabled setting', async () => {
    settings.get.mockResolvedValue('true')
    render(<LabsSettings />)
    const toggle = await screen.findByRole('switch', { name: 'Suggest next prompt' })
    await waitFor(() => expect(toggle).toHaveAttribute('aria-checked', 'true'))
  })
})
