import { Sparkles, X } from 'lucide-react'

/**
 * The predicted next message, shown as the final transcript message.
 * Shared by desktop and mobile web. Using it only fills the composer; nothing
 * is sent until the user sends it.
 */
interface PromptSuggestionCardProps {
  text: string
  onAccept: () => void
  onDismiss: () => void
  /** Touch devices have no Tab key, so the hint reads "Tap". */
  touch?: boolean
}

/** Keep the input's description available when the virtualizer unmounts the card. */
export function PromptSuggestionDescription({ id, text, touch }: { id: string; text: string; touch?: boolean }) {
  return (
    <span id={id} hidden>
      {touch ? `Suggested message: ${text}. Tap it to use it.` : `Suggested message: ${text}. Press Tab to use it, Escape to dismiss.`}
    </span>
  )
}

export function PromptSuggestionCard({ text, onAccept, onDismiss, touch = false }: PromptSuggestionCardProps) {
  return (
    <div data-testid="prompt-suggestion-card" className="flex justify-end">
      <div className="flex max-w-[85%] items-start gap-1 rounded-lg border border-dashed border-primary/60 bg-primary/10 py-1.5 pl-3 pr-1.5">
        <button
          type="button"
          data-testid="prompt-suggestion-accept"
          onMouseDown={(event) => event.preventDefault()}
          onClick={onAccept}
          aria-label={`Use suggested message: ${text}`}
          className="min-w-0 flex-1 text-start"
        >
          <span className="flex items-center gap-1.5 text-[11px] font-medium text-muted-foreground">
            <Sparkles className="h-3 w-3 shrink-0 text-primary" />
            Suggested next message
            <span
              data-testid="prompt-suggestion-hint"
              className="rounded border border-border px-1.5 text-[10px] leading-4 text-foreground"
            >
              {touch ? 'Tap' : 'Tab'}
            </span>
          </span>
          <span
            dir="auto"
            data-testid="prompt-suggestion-text"
            className="mt-1 block whitespace-pre-wrap break-words text-start text-sm text-foreground"
          >
            {text}
          </span>
        </button>
        <button
          type="button"
          data-testid="prompt-suggestion-dismiss"
          onMouseDown={(event) => event.preventDefault()}
          onClick={onDismiss}
          aria-label="Dismiss suggestion"
          title="Dismiss"
          className="shrink-0 rounded p-1 text-muted-foreground hover:text-foreground"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>
    </div>
  )
}
