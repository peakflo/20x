export type ForegroundTool = { partId: string; toolName: string; startTime: number; foreground: true }
/** Preserve the original start time across partial updates. */
export function updateForegroundTool(tools: Map<string, ForegroundTool>, id: string, name: string, finished: boolean): void {
  if (finished) tools.delete(id)
  else if (!tools.has(id)) tools.set(id, { partId: id, toolName: name, startTime: Date.now(), foreground: true })
}
