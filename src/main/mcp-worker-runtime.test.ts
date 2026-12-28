import { delimiter, join } from 'node:path'
import { expect, it } from 'vitest'
import { McpNodeResolver, selectMcpNode, unpackedMcpWorkerPath } from './mcp-worker-runtime'

it('skips an old PATH runtime and selects a supported external Node', async () => {
  const tried: string[] = []
  expect(await selectMcpNode(['/synthetic/old', '/synthetic/new'].join(delimiter), async file => {
    tried.push(file)
    return file.includes('old') ? '16.13.2' : '22.23.5'
  })).toBe(join('/synthetic/new', 'node'))
  expect(tried).toEqual([join('/synthetic/old', 'node'), join('/synthetic/new', 'node')])
})
it('returns no runtime when none can run the bridge', async () => {
  expect(await selectMcpNode('/synthetic', async () => { throw new Error('not installed') })).toBeNull()
})
it('uses real worker files outside asar on both path styles', () => {
  expect(unpackedMcpWorkerPath('/App/Resources/app.asar/out/main/mcp-servers/command-worker.js'))
    .toBe('/App/Resources/app.asar.unpacked/out/main/mcp-servers/command-worker.js')
  expect(unpackedMcpWorkerPath('C:\\App\\app.asar\\out\\bridge.js'))
    .toBe('C:\\App\\app.asar.unpacked\\out\\bridge.js')
})

it('joins asynchronous searches and caches a failed search until its retry time', async () => {
  let probes = 0
  let now = 0
  let ticks = 0
  const timer = setInterval(() => { ticks++ }, 1)
  const resolver = new McpNodeResolver(async () => {
    probes++
    await new Promise(resolve => setTimeout(resolve, 10))
    throw new Error('missing')
  }, () => now)
  try {
    await Promise.all([resolver.resolve('/synthetic'), resolver.resolve('/synthetic')])
    const count = probes
    await resolver.resolve('/synthetic')
    expect(probes).toBe(count)
    expect(ticks).toBeGreaterThan(0)
    now = 60_001
    await resolver.resolve('/synthetic')
    expect(probes).toBeGreaterThan(count)
  } finally { clearInterval(timer) }
})

it('rejects runtimes before the unflagged sqlite builtin required by the bridge bundle', async () => {
  for (const version of ['22.0.0', '22.12.0', '23.0.0', '23.3.0']) {
    expect(await selectMcpNode('/synthetic', async () => version)).toBeNull()
  }
  for (const version of ['22.13.0', '23.4.0', '24.0.0']) {
    expect(await selectMcpNode('/synthetic', async () => version)).toBe(join('/synthetic', 'node'))
  }
})
