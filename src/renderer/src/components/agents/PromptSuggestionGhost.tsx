/**
 * Faded "ghost" text shown inside an empty composer. Shared by desktop and
 * mobile web. It sits over the textarea (same padding, never over the toolbar),
 * ignores pointer events except on the hint, and follows the text direction.
 */
interface PromptSuggestionGhostProps {
  text: string
  onAccept: () => void
  /** Touch devices have no Tab key, so the hint reads "Tap". */
  touch?: boolean
  /** Id of the visually hidden description; point the textarea's aria-describedby at it. */
  descriptionId?: string
  /** Horizontal padding that matches the textarea it overlays. */
  className?: string
}

export function PromptSuggestionGhost({ text, onAccept, touch = false, descriptionId, className = 'pl-5 pr-2' }: PromptSuggestionGhostProps) {
  return (
    <div
      data-testid="prompt-suggestion-ghost"
      className={`pointer-events-none absolute inset-0 flex items-center gap-2 overflow-hidden ${className}`}
    >
      <span id={descriptionId} className="sr-only">
        {touch ? `Suggested message: ${text}. Tap the hint to use it.` : `Suggested message: ${text}. Press Tab to use it, Escape to dismiss.`}
      </span>
      <span
        dir="auto"
        data-testid="prompt-suggestion-text"
        aria-hidden="true"
        className="min-w-0 flex-1 truncate text-start text-sm leading-[22px] text-muted-foreground/60"
        title={text}
      >
        {text}
      </span>
      <button
        type="button"
        data-testid="prompt-suggestion-hint"
        tabIndex={-1}
        onMouseDown={(event) => event.preventDefault()}
        onClick={onAccept}
        aria-label={`Use suggested message: ${text}`}
        className="pointer-events-auto shrink-0 rounded border border-border/60 px-1.5 py-px text-[10px] font-medium leading-4 text-muted-foreground/80 hover:text-foreground"
      >
        {touch ? 'Tap' : 'Tab'}
      </button>
    </div>
  )
}
