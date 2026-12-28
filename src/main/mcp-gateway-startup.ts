/** A local gateway failure must not prevent the rest of the app from starting. */
export async function startMcpGatewaySafely(start: () => Promise<number>, warn = console.warn): Promise<void> {
  try { await start() } catch { warn('MCP gateway could not start. Credentialed servers are unavailable; other app features can continue.') }
}
