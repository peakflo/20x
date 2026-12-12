import { create } from 'zustand'
import type { PromptSuggestionEvent } from '@shared/prompt-suggestion'
import { onPromptSuggestion, promptSuggestionApi } from '@/lib/ipc-client'

interface PromptSuggestionState {
  /** Latest live suggestion per task. */
  byTask: Record<string, PromptSuggestionEvent & { text: string }>
  /** Runs whose suggestion the user dismissed with Escape. */
  dismissed: Record<string, true>
  /** Applies a pushed event: text means set, null means cleared. */
  apply: (event: PromptSuggestionEvent) => void
  dismiss: (runId: string) => void
  /** Loads the suggestion that was produced before this view mounted. */
  hydrate: (taskId: string) => Promise<void>
  /** Subscribes to live events. Returns an unsubscribe function. */
  init: () => () => void
}

let subscribers = 0
let unsubscribeIpc: (() => void) | null = null

export const usePromptSuggestionStore = create<PromptSuggestionState>((set, get) => ({
  byTask: {},
  dismissed: {},

  apply: (event) => {
    set((state) => {
      const byTask = { ...state.byTask }
      if (event.text && event.text.trim()) {
        byTask[event.taskId] = { ...event, text: event.text }
      } else if (byTask[event.taskId] && byTask[event.taskId].sessionId === event.sessionId) {
        delete byTask[event.taskId]
      }
      return { byTask }
    })
  },

  dismiss: (runId) => set((state) => ({ dismissed: { ...state.dismissed, [runId]: true } })),

  hydrate: async (taskId) => {
    try {
      const event = await promptSuggestionApi.get(taskId)
      if (event && !get().byTask[taskId]) get().apply(event)
    } catch {
      // Suggestions are optional; a missing bridge just means none.
    }
  },

  init: () => {
    subscribers++
    if (subscribers === 1) {
      try {
        unsubscribeIpc = onPromptSuggestion((event) => get().apply(event))
      } catch {
        // No bridge (tests, web): suggestions stay off.
      }
    }
    return () => {
      subscribers = Math.max(0, subscribers - 1)
      if (subscribers === 0) {
        unsubscribeIpc?.()
        unsubscribeIpc = null
      }
    }
  }
}))

/** The suggestion to show for a task, or null when absent or dismissed for its run. */
export function selectPromptSuggestion(state: PromptSuggestionState, taskId: string | undefined): (PromptSuggestionEvent & { text: string }) | null {
  if (!taskId) return null
  const suggestion = state.byTask[taskId]
  if (!suggestion || state.dismissed[suggestion.runId]) return null
  return suggestion
}
