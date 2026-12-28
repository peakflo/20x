import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { SecretsSettings } from './SecretsSettings'
import { useSecretStore } from '@/stores/secret-store'
vi.mock('@/lib/ipc-client', () => ({ secretApi: { getAll: async () => [], create: async () => { throw new Error('Reserved environment name PATH') } } }))
afterEach(cleanup)
it('keeps the real form open and shows a rejected IPC save', async () => {
  useSecretStore.setState({ secrets: [], error: null })
  render(<SecretsSettings />)
  fireEvent.click(screen.getByRole('button', { name: 'Add Secret' }))
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Synthetic' } })
  fireEvent.change(screen.getByLabelText('Environment Variable'), { target: { value: 'PATH' } })
  fireEvent.change(screen.getByLabelText('Value'), { target: { value: 'synthetic-value' } })
  fireEvent.submit(screen.getByLabelText('Name').closest('form')!)
  expect(await screen.findByRole('alert')).toHaveTextContent('Reserved environment name PATH')
  expect(screen.getByLabelText('Environment Variable')).toHaveValue('PATH')
  expect(useSecretStore.getState().secrets).toEqual([])
})
