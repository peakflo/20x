import { delimiter, join } from 'node:path'
import { expect, it } from 'vitest'
import { selectMcpNode, unpackedMcpWorkerPath } from './mcp-worker-runtime'

it('skips an old PATH runtime and selects a supported external Node', () => {
  const tried: string[] = []
  expect(selectMcpNode(['/synthetic/old', '/synthetic/new'].join(delimiter), file => {
    tried.push(file)
    return file.includes('old') ? '16.13.2' : '22.23.5'
  })).toBe(join('/synthetic/new', 'node'))
  expect(tried).toEqual([join('/synthetic/old', 'node'), join('/synthetic/new', 'node')])
})
it('returns no runtime when none can run the bridge', () => {
  expect(selectMcpNode('/synthetic', () => { throw new Error('not installed') })).toBeNull()
})
it('uses real worker files outside asar on both path styles', () => {
  expect(unpackedMcpWorkerPath('/App/Resources/app.asar/out/main/mcp-servers/command-worker.js'))
    .toBe('/App/Resources/app.asar.unpacked/out/main/mcp-servers/command-worker.js')
  expect(unpackedMcpWorkerPath('C:\\App\\app.asar\\out\\bridge.js'))
    .toBe('C:\\App\\app.asar.unpacked\\out\\bridge.js')
})
