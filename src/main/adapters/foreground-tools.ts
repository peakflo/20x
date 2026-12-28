export type ForegroundTool = { partId: string; toolName: string; startTime: number; lastActivityTime: number; input?: Record<string, unknown>; foreground: true }
/** Preserve the original start time across partial updates. */
export function updateForegroundTool(tools: Map<string, ForegroundTool>, id: string, name: string, finished: boolean, input?: Record<string, unknown>, activity = true): void {
  if (finished) tools.delete(id)
  else {
    const now = Date.now()
    tools.set(id, { ...tools.get(id), partId: id, toolName: tools.get(id)?.toolName || name, startTime: tools.get(id)?.startTime ?? now, lastActivityTime: activity ? now : tools.get(id)?.lastActivityTime ?? now, input: input ?? tools.get(id)?.input, foreground: true })
  }
}

/** SDK timer and status messages are not evidence of tool output. */
export function claudeMessageHasActivity(value: unknown): boolean {
  const msg = value as { type?: string; message?: { content?: unknown }; event?: { type?: string; delta?: { text?: string; thinking?: string; partial_json?: string } } } | null
  if (!msg) return false
  if (msg.type === 'assistant' || msg.type === 'user') {
    const content = msg.message?.content
    if (typeof content === 'string') return !!content
    return Array.isArray(content) && content.some(block => {
      const value = block as { type?: string; text?: string; thinking?: string }
      return value?.type === 'tool_use' || value?.type === 'tool_result' || value?.type === 'image' || !!(value?.text || value?.thinking)
    })
  }
  const event = msg.type === 'stream_event' ? msg.event : undefined
  return event?.type === 'content_block_delta' && !!(event.delta?.text || event.delta?.thinking || event.delta?.partial_json)
}
