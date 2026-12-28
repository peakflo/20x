export type ForegroundTool = { partId: string; toolName: string; startTime: number; lastActivityTime: number; input?: Record<string, unknown>; foreground: true }
/** Preserve the original start time across partial updates. */
export function updateForegroundTool(tools: Map<string, ForegroundTool>, id: string, name: string, finished: boolean, input?: Record<string, unknown>): void {
  if (finished) tools.delete(id)
  else {
    const now = Date.now()
    tools.set(id, { ...tools.get(id), partId: id, toolName: tools.get(id)?.toolName || name, startTime: tools.get(id)?.startTime ?? now, lastActivityTime: now, input: input ?? tools.get(id)?.input, foreground: true })
  }
}
