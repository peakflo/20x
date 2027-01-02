export enum TaskShortcutAction {
  COMPLETE = 'complete',
  RUN = 'run',
  SNOOZE = 'snooze',
  OPEN_DETAILS = 'open_details',
  OPEN_CHANGES = 'open_changes',
  OPEN_OUTPUT = 'open_output',
  OPEN_ARTIFACT = 'open_artifact',
  OPEN_PR = 'open_pr',
  COPY_PR_URL = 'copy_pr_url',
  COPY_PR_BRANCH = 'copy_pr_branch'
}

export type ChordCommand =
  | { type: 'view'; view: 'dashboard' | 'tasks' | 'skills' }
  | { type: 'task'; action: TaskShortcutAction }
  | { type: 'canvas' | 'parent' | 'subtasks' | 'taskAudio' | 'mastermindAudio' | 'unreadOverview' }

const CHORD_COMMANDS: Record<string, ChordCommand> = {
  gd: { type: 'view', view: 'dashboard' },
  gt: { type: 'view', view: 'tasks' },
  gs: { type: 'view', view: 'skills' },
  gc: { type: 'canvas' },
  gp: { type: 'parent' },
  gu: { type: 'unreadOverview' },
  od: { type: 'task', action: TaskShortcutAction.OPEN_DETAILS },
  oc: { type: 'task', action: TaskShortcutAction.OPEN_CHANGES },
  oo: { type: 'task', action: TaskShortcutAction.OPEN_OUTPUT },
  oa: { type: 'task', action: TaskShortcutAction.OPEN_ARTIFACT },
  op: { type: 'task', action: TaskShortcutAction.OPEN_PR },
  os: { type: 'subtasks' },
  yp: { type: 'task', action: TaskShortcutAction.COPY_PR_URL },
  yb: { type: 'task', action: TaskShortcutAction.COPY_PR_BRANCH },
  vt: { type: 'taskAudio' },
  vm: { type: 'mastermindAudio' }
}

export function getChordCommand(firstKey: string, secondKey: string): ChordCommand | null {
  return CHORD_COMMANDS[`${firstKey.toLowerCase()}${secondKey.toLowerCase()}`] ?? null
}

/** How long a chord starter (O, G, Y, V) waits for its second key. */
export const CHORD_TIMEOUT_MS = 1200

const MODIFIER_KEYS = new Set(['Shift', 'Control', 'Alt', 'AltGraph', 'Meta', 'OS', 'CapsLock', 'Fn', 'FnLock'])

/** True for keydown events that only press a modifier. They never complete or cancel a chord. */
export function isModifierKeyEvent(event: Pick<KeyboardEvent, 'key'>): boolean {
  return MODIFIER_KEYS.has(event.key)
}

/**
 * Normalised, lower-case key for shortcut matching.
 *
 * `event.key` depends on the active keyboard layout and modifiers, so a
 * non-Latin layout reports 'о' where the user pressed the physical O key. For
 * such keys fall back to `event.code` (KeyO → 'o'), which is layout independent.
 * Returns '' for modifier-only and other non-printable keys.
 */
export function getShortcutKey(event: Pick<KeyboardEvent, 'key' | 'code'>): string {
  if (isModifierKeyEvent(event)) return ''
  if (/^[a-z]$/i.test(event.key)) return event.key.toLowerCase()
  const physical = /^Key([A-Z])$/.exec(event.code ?? '')
  if (physical) return physical[1].toLowerCase()
  return event.key.length === 1 ? event.key.toLowerCase() : ''
}

export interface ChordTracker {
  /** Remember a chord starter. Replaces any chord that was already pending. */
  start(starter: string): void
  /** Whether a chord starter is waiting for its second key (and has not timed out). */
  isPending(): boolean
  /**
   * Resolve the second key of the pending chord and clear the pending state.
   * Returns null when no chord was pending or the pair is not a chord.
   */
  complete(secondKey: string): ChordCommand | null
  /** Drop any pending chord without resolving it. */
  cancel(): void
}

/**
 * Chord state as a plain object instead of React state or a timer. Expiry is
 * checked against the clock on each key, so the pending state cannot be lost
 * by a re-render or by an effect being torn down and set up again, and it
 * cannot linger after a timer was cleared.
 */
export function createChordTracker(now: () => number = () => Date.now()): ChordTracker {
  let pending: { starter: string; startedAt: number } | null = null
  const expire = () => {
    if (pending && now() - pending.startedAt > CHORD_TIMEOUT_MS) pending = null
  }
  return {
    start(starter) {
      pending = { starter: starter.toLowerCase(), startedAt: now() }
    },
    isPending() {
      expire()
      return pending !== null
    },
    complete(secondKey) {
      expire()
      if (!pending) return null
      const { starter } = pending
      pending = null
      return getChordCommand(starter, secondKey)
    },
    cancel() {
      pending = null
    }
  }
}

const TASK_SHORTCUT_EVENT = '20x:task-shortcut'
const SHORTCUT_FEEDBACK_EVENT = '20x:shortcut-feedback'

export interface TaskShortcutDetail {
  action: TaskShortcutAction
  taskId: string
}

export const KEYBOARD_SHORTCUT_GROUPS = [
  {
    label: 'Navigation',
    shortcuts: [
      { keys: ['J'], label: 'Next visible task (on Canvas: next task panel)' },
      { keys: ['K'], label: 'Previous visible task (on Canvas: previous task panel)' },
      { keys: ['Enter'], label: 'Open selected task' },
      { keys: ['Esc'], label: 'Close or clear selection' },
      { keys: ['G', 'D'], label: 'Go to Dashboard' },
      { keys: ['G', 'C'], label: 'Open selected task on Canvas or go to Canvas' },
      { keys: ['G', 'P'], label: 'Go to parent task' },
      { keys: ['G', 'U'], label: 'Show unread tasks on Canvas (again to close)' },
      { keys: ['G', 'T'], label: 'Go to Tasks' },
      { keys: ['G', 'S'], label: 'Go to Skills' },
      { keys: ['/'], label: 'Focus search' },
      { keys: ['I'], label: 'Focus message composer' },
      { keys: ['Tab'], label: 'Use the suggested next message' },
      { keys: ['Type'], label: 'Just start typing to focus composer' },
      { keys: ['Cmd/Ctrl', 'K'], label: 'Open command palette' },
      { keys: ['Cmd/Ctrl', '1–4'], label: 'Switch main view' }
    ]
  },
  {
    label: 'Task actions',
    shortcuts: [
      { keys: ['C'], label: 'Create task' },
      { keys: ['E'], label: 'Complete selected task' },
      { keys: ['H'], label: 'Snooze selected task' },
      { keys: ['R'], label: 'Run or resume selected task' },
      { keys: ['W'], label: 'Nudge agent to continue' },
      { keys: ['Shift', 'H'], label: 'Run heartbeat now' },
      { keys: ['#'], label: 'Delete selected task' },
      { keys: ['?'], label: 'Show keyboard shortcuts' }
    ]
  },
  {
    label: 'Task panels',
    shortcuts: [
      { keys: ['O', 'D'], label: 'Open Details' },
      { keys: ['O', 'C'], label: 'Open Changes' },
      { keys: ['O', 'O'], label: 'Open Output' },
      { keys: ['O', 'A'], label: 'Open newest artifact' },
      { keys: ['O', 'P'], label: 'Open newest pull request' },
      { keys: ['O', 'S'], label: 'Choose a subtask to open' },
      { keys: ['Y', 'P'], label: 'Copy pull-request URL' },
      { keys: ['Y', 'B'], label: 'Copy pull-request branch' }
    ]
  },
  {
    label: 'Audio',
    shortcuts: [
      { keys: ['V', 'T'], label: 'Toggle task audio' },
      { keys: ['V', 'M'], label: 'Toggle Mastermind audio' }
    ]
  }
] as const

const NUDGE_MESSAGES = [
  'Keep going and take the next useful step.',
  'Continue from where you stopped.',
  'Carry on until the task is ready.',
  'Please keep working toward completion.'
] as const
let nudgeMessageIndex = 0

export function getNextNudgeMessage(): string {
  const message = NUDGE_MESSAGES[nudgeMessageIndex % NUDGE_MESSAGES.length]
  nudgeMessageIndex += 1
  return message
}

export function isKeyboardInput(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  return target.isContentEditable
    || ['INPUT', 'TEXTAREA', 'SELECT', 'WEBVIEW'].includes(target.tagName)
    || !!target.closest('[contenteditable="true"], .xterm')
}

export function isGlobalShortcutBlocked(event: KeyboardEvent, allowInputForPendingChord = false): boolean {
  return event.defaultPrevented
    || event.metaKey
    || event.ctrlKey
    || event.altKey
    || (!allowInputForPendingChord && isKeyboardInput(event.target))
    || !!document.querySelector('[role="dialog"], [role="alertdialog"]')
}

// Whether focus last moved by mouse or touch. A clicked button keeps focus, but
// its owner is not tabbing through the page.
let focusFromPointer = false
if (typeof window !== 'undefined') {
  window.addEventListener('pointerdown', () => { focusFromPointer = true }, true)
  window.addEventListener('keyup', (event) => { if (event.key === 'Tab') focusFromPointer = false }, true)
}

/**
 * Tab pressed outside the composer that should use the suggested next message.
 * Text fields, terminals and dialogs keep their Tab, and so does a control the
 * user reached with the keyboard.
 */
export function isSuggestionShortcut(event: KeyboardEvent): boolean {
  if (event.key !== 'Tab' || event.shiftKey || event.repeat || isGlobalShortcutBlocked(event)) return false
  const target = event.target
  if (!(target instanceof HTMLElement) || target === document.body || target === document.documentElement) return true
  return focusFromPointer
}

function isUsableComposer(el: HTMLTextAreaElement): boolean {
  return !el.disabled
    && el.offsetParent !== null
    // Composers inside the canvas stay mounted while another view is shown
    // (the canvas container is merely visibility:hidden) — skip those.
    && window.getComputedStyle(el).visibility !== 'hidden'
}

export function findComposerElement(): HTMLTextAreaElement | null {
  // On the canvas several task panels host composers at once — prefer the one
  // inside the selected panel so 'I' and just-start-typing reach the selected
  // task, mirroring the single-workspace tasks view.
  const selectedPanel = document.querySelector('[data-canvas-panel-selected="true"]')
  const preferred = selectedPanel?.querySelector<HTMLTextAreaElement>('[data-testid="transcript-composer"] textarea')
  if (preferred && isUsableComposer(preferred)) return preferred
  const candidates = [
    '[data-testid="transcript-composer"] textarea',
    'textarea[aria-label="Kickoff instructions"]',
    'textarea[placeholder="Write a message..."]',
    'textarea[placeholder="Add kickoff instructions…"]'
  ]
  for (const selector of candidates) {
    // The canvas can host several composers at once — take the first usable
    // (visible) one instead of only ever considering the first DOM match.
    for (const el of Array.from(document.querySelectorAll<HTMLTextAreaElement>(selector))) {
      if (isUsableComposer(el)) return el
    }
  }
  // Fallback: any visible composer textarea inside the task workspace
  const fallback = document.querySelector<HTMLTextAreaElement>('[data-voice-composer] textarea')
  if (fallback && isUsableComposer(fallback)) return fallback
  return null
}

/**
 * Focus a composer. On the canvas the browser must not scroll it into view:
 * the canvas root is `overflow: hidden`, yet focus() still scrolls it to reveal
 * a composer in a partly off-screen panel. That shifts the whole canvas — the
 * panels, the zoom controls and the minimap — out of view, with no way to
 * scroll it back.
 */
export function focusComposerElement(el: HTMLTextAreaElement): void {
  el.focus({ preventScroll: !!el.closest('[data-canvas-root]') })
}

export function focusComposerInput(): boolean {
  const el = findComposerElement()
  if (!el) return false
  focusComposerElement(el)
  return document.activeElement === el
}

export function isPrintableKey(event: KeyboardEvent): boolean {
  return event.key.length === 1 && !event.metaKey && !event.ctrlKey && !event.altKey
}

const SINGLE_KEY_SHORTCUTS = new Set(['j', 'k', 'c', 'e', 'h', 'r', 'w', '#', '?', '/', 'i'])
const CHORD_STARTERS = new Set(['g', 'o', 'y', 'v'])

export function shouldAutoFocusComposer(event: KeyboardEvent, hasPendingChord = false): boolean {
  if (hasPendingChord) return false
  if (isGlobalShortcutBlocked(event)) return false
  if (!isPrintableKey(event)) return false
  const lower = event.key.toLowerCase()
  if (SINGLE_KEY_SHORTCUTS.has(lower) || CHORD_STARTERS.has(lower)) return false
  const composer = findComposerElement()
  return !!composer
}

/**
 * Just start typing: a printable key that is not a shortcut focuses the
 * composer and inserts the character, so the first keystroke is not lost.
 * Returns true when the key was consumed.
 */
export function autoTypeIntoComposer(event: KeyboardEvent, hasPendingChord = false): boolean {
  if (!shouldAutoFocusComposer(event, hasPendingChord)) return false
  const composer = findComposerElement()
  if (!composer) return false
  event.preventDefault()
  focusComposerElement(composer)
  insertIntoComposer(composer, event.key)
  return true
}

export function insertIntoComposer(composer: HTMLTextAreaElement, text: string): void {
  const start = composer.selectionStart ?? composer.value.length
  const end = composer.selectionEnd ?? composer.value.length
  const before = composer.value.slice(0, start)
  const after = composer.value.slice(end)
  const next = before + text + after
  const proto = HTMLTextAreaElement.prototype
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set
  if (setter) setter.call(composer, next)
  else composer.value = next
  const cursor = start + text.length
  composer.setSelectionRange(cursor, cursor)
  composer.dispatchEvent(new Event('input', { bubbles: true }))
  // Ensure auto-resize handlers run
  composer.dispatchEvent(new Event('change', { bubbles: true }))
}

export function dispatchTaskShortcut(detail: TaskShortcutDetail): void {
  window.dispatchEvent(new CustomEvent<TaskShortcutDetail>(TASK_SHORTCUT_EVENT, { detail }))
}

export function onTaskShortcut(listener: (detail: TaskShortcutDetail) => void): () => void {
  const handleEvent = (event: Event) => listener((event as CustomEvent<TaskShortcutDetail>).detail)
  window.addEventListener(TASK_SHORTCUT_EVENT, handleEvent)
  return () => window.removeEventListener(TASK_SHORTCUT_EVENT, handleEvent)
}

export function dispatchShortcutFeedback(message: string, isError = false): void {
  window.dispatchEvent(new CustomEvent(SHORTCUT_FEEDBACK_EVENT, { detail: { message, isError } }))
}

export function onShortcutFeedback(listener: (detail: { message: string; isError: boolean }) => void): () => void {
  const handleEvent = (event: Event) => listener((event as CustomEvent<{ message: string; isError: boolean }>).detail)
  window.addEventListener(SHORTCUT_FEEDBACK_EVENT, handleEvent)
  return () => window.removeEventListener(SHORTCUT_FEEDBACK_EVENT, handleEvent)
}
