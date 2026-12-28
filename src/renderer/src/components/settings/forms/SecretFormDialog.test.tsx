import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { SecretFormDialog } from './SecretFormDialog'
afterEach(cleanup)
it.each(['PATH', 'NODE_OPTIONS'])('shows a refused %s save and keeps the dialog and fields open', async name => {
  const onClose = vi.fn()
  const onSubmit = vi.fn().mockRejectedValue(new Error('Invalid environment variable name: reserved name'))
  render(<SecretFormDialog open onClose={onClose} onSubmit={onSubmit} />)
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Synthetic' } })
  fireEvent.change(screen.getByLabelText('Environment Variable'), { target: { value: name } })
  fireEvent.change(screen.getByLabelText('Value'), { target: { value: 'synthetic-value' } })
  fireEvent.submit(screen.getByLabelText('Name').closest('form')!)
  expect(await screen.findByRole('alert')).toHaveTextContent('reserved name')
  expect(onClose).not.toHaveBeenCalled()
  expect(screen.getByLabelText('Environment Variable')).toHaveValue(name)
})
