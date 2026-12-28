/** Shared by the main process, the desktop renderer and mobile web. */

/** Event name sent through `sendToRenderer` (and so over the mobile WebSocket). */
export const PROMPT_SUGGESTION_CHANNEL = 'prompt-suggestion'

/** Labs setting key. Off by default. */
export const SUGGEST_NEXT_PROMPT_SETTING = 'suggest_next_prompt'

export interface PromptSuggestionEvent {
  taskId: string
  sessionId: string
  /** The run (turn) that produced this suggestion. */
  runId: string
  /** The suggested message, or null when the suggestion was cleared. */
  text: string | null
}

export function isSuggestNextPromptEnabled(value: string | null | undefined): boolean {
  return value === 'true' || value === '1'
}

/**
 * Add a display-only message before grouping and measuring the transcript.
 * Keep the same row key when the suggestion changes or wraps. The session
 * history and the messages used for sending and answering stay unchanged.
 */
export function withPromptSuggestion<M extends { id: string; timestamp: Date }>(
  messages: readonly M[],
  text: string | null
) {
  const last = messages[messages.length - 1]
  if (!last || !text) return messages
  const suggestion = {
    id: `prompt-suggestion:${last.id}`,
    role: 'user',
    partType: 'prompt-suggestion',
    content: text,
    timestamp: last.timestamp
  } as const
  return [...messages, suggestion]
}

/**
 * A suggestion may only fill an empty draft. Whitespace-only counts as empty
 * so a stray space does not hide it, but any real text means the user has
 * started typing and a late accept must never prepend to it.
 */
export function canAcceptSuggestion(draft: string, suggestion: string | null | undefined): suggestion is string {
  return !!suggestion && suggestion.trim().length > 0 && draft.trim().length === 0
}
