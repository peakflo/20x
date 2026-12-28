import { expect, it, vi } from 'vitest'
import { updateForegroundTool, type ForegroundTool } from './foreground-tools'
it('keeps a foreground call start stable across updates and removes finished calls', () => {
  const tools = new Map<string, ForegroundTool>()
  const clock = vi.spyOn(Date, 'now').mockReturnValue(100)
  updateForegroundTool(tools, 'id', 'wait_for_subtasks', false)
  clock.mockReturnValue(200)
  updateForegroundTool(tools, 'id', 'wait_for_subtasks', false)
  expect(tools.get('id')).toMatchObject({ startTime: 100, foreground: true })
  updateForegroundTool(tools, 'id', '', true)
  expect(tools.size).toBe(0)
  clock.mockRestore()
})
