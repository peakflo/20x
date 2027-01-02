import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useCanvasStore, DEFAULT_PANEL_WIDTH, DEFAULT_PANEL_HEIGHT, type Viewport } from '@/stores/canvas-store'
import { getLiveViewport } from '@/stores/canvas-live-viewport'
import { useTaskStore } from '@/stores/task-store'
import { isReviewUnseen } from '@shared/review-seen'
import { createChordTracker, getShortcutKey } from '@/lib/keyboard-shortcuts'
import type { WorkfloTask } from '@/types'
import { TaskPanelPreview } from './TaskPanelPreview'
import {
  OVERVIEW_ANIMATION_MS,
  OVERVIEW_EASING,
  flipTransform,
  moveOverviewIndex,
  overviewGrid,
  panelScreenRect,
  prefersReducedMotion,
  type OverviewMove,
  type Rect,
} from './unread-overview-layout'

interface UnreadOverviewProps {
  containerWidth: number
  containerHeight: number
  /**
   * Focus the picked task's panel on the canvas. Returns the viewport the
   * canvas is flying to, or null when the panel is gone.
   */
  onFocusTask: (taskId: string) => Viewport | null
}

const ARROW_MOVES: Record<string, OverviewMove> = {
  ArrowLeft: 'left',
  ArrowRight: 'right',
  ArrowUp: 'up',
  ArrowDown: 'down',
}

/** Newest review first: what just finished is what you most likely want. */
function byReviewEnteredDesc(a: WorkfloTask, b: WorkfloTask): number {
  return (b.review_entered_at ?? '').localeCompare(a.review_entered_at ?? '')
}

/** Unread tasks that have a panel on the canvas, newest review first. */
export function selectUnreadTasks(tasks: WorkfloTask[], panelTaskIds: ReadonlySet<string>): WorkfloTask[] {
  return tasks.filter((task) => panelTaskIds.has(task.id) && isReviewUnseen(task)).sort(byReviewEnteredDesc)
}

interface ItemRefs {
  thumb: HTMLDivElement | null
  label: HTMLDivElement | null
}

/**
 * Mission Control for unread work on the canvas (G U). Every task waiting for
 * review that has a panel on the canvas flies from its panel into a grid of
 * previews; unread tasks without a panel are left out. Arrow keys or the
 * mouse pick one; Enter or a click flies the canvas to it. Escape, a click on
 * the backdrop or G U again closes the overview.
 *
 * Motion is transform/opacity only (Web Animations, compositor-driven) and is
 * skipped under prefers-reduced-motion.
 */
export const UnreadOverview = memo(function UnreadOverview({ containerWidth, containerHeight, onFocusTask }: UnreadOverviewProps) {
  const open = useCanvasStore((s) => s.unreadOverviewOpen)
  const setOpen = useCanvasStore((s) => s.setUnreadOverviewOpen)
  const panels = useCanvasStore((s) => s.panels)
  const allTasks = useTaskStore((s) => s.tasks)
  const panelTaskIds = useMemo(
    () => new Set(panels.filter((p) => p.type === 'task' && p.refId).map((p) => p.refId!)),
    [panels]
  )
  const unread = useMemo(() => selectUnreadTasks(allTasks, panelTaskIds), [allTasks, panelTaskIds])

  // Stays true through the closing animation, after `open` went false.
  const [shown, setShown] = useState(open)
  const [activeIndex, setActiveIndex] = useState(0)
  const rootRef = useRef<HTMLDivElement>(null)
  const backdropRef = useRef<HTMLDivElement>(null)
  const chromeRef = useRef<HTMLDivElement>(null)
  const itemRefs = useRef(new Map<string, ItemRefs>())
  const animationsRef = useRef<Animation[]>([])
  const exitRef = useRef<{ viewport: Viewport | null; taskId: string } | null>(null)
  const wasOpenRef = useRef(false)

  const grid = useMemo(
    () => overviewGrid(unread.length, containerWidth, containerHeight),
    [unread.length, containerWidth, containerHeight]
  )

  const panelRectFor = useCallback((taskId: string, viewport: Viewport): Rect | null => {
    const panel = useCanvasStore.getState().panels.find((p) => p.type === 'task' && p.refId === taskId)
    return panel ? panelScreenRect(panel, viewport) : null
  }, [])

  const stopAnimations = () => {
    for (const animation of animationsRef.current) animation.cancel()
    animationsRef.current = []
  }

  const animate = (el: Element | null, keyframes: Keyframe[], options: KeyframeAnimationOptions = {}) => {
    if (!el || typeof (el as HTMLElement).animate !== 'function') return
    const animation = (el as HTMLElement).animate(keyframes, {
      duration: OVERVIEW_ANIMATION_MS,
      easing: OVERVIEW_EASING,
      fill: 'both',
      ...options,
    })
    animationsRef.current.push(animation)
  }

  // Open → fly in from the canvas; close → fly back (to where the canvas is
  // heading when a task was picked) and unmount when done.
  useLayoutEffect(() => {
    if (open === wasOpenRef.current) return
    wasOpenRef.current = open
    stopAnimations()
    const reduced = prefersReducedMotion()

    if (open) {
      setShown(true)
      setActiveIndex(0)
      exitRef.current = null
      rootRef.current?.focus({ preventScroll: true })
      if (reduced) return
      const viewport = getLiveViewport()
      animate(backdropRef.current, [{ opacity: 0 }, { opacity: 1 }])
      animate(chromeRef.current, [{ opacity: 0 }, { opacity: 1 }])
      unread.forEach((task, i) => {
        const cell = grid.cells[i]
        const refs = itemRefs.current.get(task.id)
        if (!cell || !refs) return
        const from = panelRectFor(task.id, viewport)
        animate(refs.thumb, from
          ? [{ transform: flipTransform(from, cell), opacity: 1 }, { transform: 'none', opacity: 1 }]
          : [{ transform: 'scale(0.92)', opacity: 0 }, { transform: 'none', opacity: 1 }])
        animate(refs.label, [{ opacity: 0 }, { opacity: 0, offset: 0.5 }, { opacity: 1 }])
      })
      return
    }

    const exit = exitRef.current
    exitRef.current = null
    const finish = () => setShown(false)
    if (reduced) {
      finish()
      return
    }
    const viewport = exit?.viewport ?? getLiveViewport()
    animate(backdropRef.current, [{ opacity: 1 }, { opacity: 0 }])
    animate(chromeRef.current, [{ opacity: 1 }, { opacity: 0 }], { duration: OVERVIEW_ANIMATION_MS / 2 })
    unread.forEach((task, i) => {
      const cell = grid.cells[i]
      const refs = itemRefs.current.get(task.id)
      if (!cell || !refs) return
      const picked = exit?.taskId === task.id
      const to = panelRectFor(task.id, viewport)
      animate(refs.label, [{ opacity: 1 }, { opacity: 0 }], { duration: OVERVIEW_ANIMATION_MS / 2 })
      if (!to) {
        animate(refs.thumb, [{ transform: 'none', opacity: 1 }, { transform: 'scale(0.92)', opacity: 0 }])
        return
      }
      // The picked preview lands on its panel, then hands over to it.
      animate(refs.thumb, picked
        ? [{ transform: 'none', opacity: 1 }, { transform: flipTransform(to, cell), opacity: 1, offset: 0.75 }, { transform: flipTransform(to, cell), opacity: 0 }]
        : [{ transform: 'none', opacity: 1 }, { transform: flipTransform(to, cell), opacity: 0 }])
    })
    const running = animationsRef.current
    if (running.length === 0) {
      finish()
      return
    }
    Promise.all(running.map((a) => a.finished)).then(finish, () => {
      // Cancelled because the overview opened again: keep it shown.
    })
    // `unread`/`grid` are read at the moment open flips; later changes must not replay the motion.
  }, [open])

  useEffect(() => () => stopAnimations(), [])

  // Keep the active item in range as tasks get read or come in.
  useEffect(() => {
    if (activeIndex >= unread.length && unread.length > 0) setActiveIndex(unread.length - 1)
  }, [unread.length, activeIndex])

  const close = useCallback(() => {
    exitRef.current = null
    setOpen(false)
  }, [setOpen])

  const pick = useCallback((taskId: string) => {
    if (!useCanvasStore.getState().unreadOverviewOpen) return
    const viewport = onFocusTask(taskId)
    exitRef.current = { viewport, taskId }
    setOpen(false)
  }, [onFocusTask, setOpen])

  // Keys while open. A window capture listener runs before the canvas and the
  // global shortcuts, so J/K, drawing keys and typing cannot reach what is
  // under the overview. Cmd/Ctrl combinations still pass (command palette, view
  // switching).
  const keyStateRef = useRef({ activeIndex, unread, cols: grid.cols, pick, close })
  keyStateRef.current = { activeIndex, unread, cols: grid.cols, pick, close }
  useEffect(() => {
    if (!open) return
    const chords = createChordTracker()
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey) return
      const state = keyStateRef.current
      e.stopImmediatePropagation()
      if (e.key === 'Escape') {
        e.preventDefault()
        state.close()
        return
      }
      const key = getShortcutKey(e)
      if (chords.isPending()) {
        const command = chords.complete(key)
        if (command?.type === 'unreadOverview') {
          e.preventDefault()
          state.close()
          return
        }
      }
      if (key === 'g' && !e.repeat) {
        e.preventDefault()
        chords.start('g')
        return
      }
      const count = state.unread.length
      const move = ARROW_MOVES[e.key] ?? (e.key === 'Tab' ? (e.shiftKey ? 'previous' : 'next') : undefined)
      if (move) {
        e.preventDefault()
        if (count > 0) setActiveIndex(moveOverviewIndex(state.activeIndex, move, state.cols, count))
        return
      }
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault()
        const task = state.unread[state.activeIndex]
        if (task && !e.repeat) state.pick(task.id)
        return
      }
      e.preventDefault()
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [open])

  if (!open && !shown) return null

  const activeTask = unread[activeIndex]
  const scale = grid.cells[0] ? grid.cells[0].width / DEFAULT_PANEL_WIDTH : 0

  return (
    <div
      ref={rootRef}
      role="dialog"
      aria-modal="true"
      aria-label="Unread tasks"
      tabIndex={-1}
      data-canvas-unread-overview={open ? 'open' : 'closing'}
      className="absolute inset-0 z-[60] outline-none"
      style={{ pointerEvents: open ? 'auto' : 'none' }}
    >
      <div
        ref={backdropRef}
        data-testid="unread-overview-backdrop"
        className="absolute inset-0 bg-background/85"
        onClick={close}
      />

      <div ref={chromeRef} className="pointer-events-none absolute inset-x-0 top-0 flex items-baseline justify-between gap-4 px-10 pt-6">
        <h2 className="text-lg font-semibold text-foreground">
          Unread
          <span className="ml-2 text-sm font-normal text-muted-foreground">{unread.length}</span>
        </h2>
        {unread.length > 0 && (
          <p className="text-xs text-muted-foreground">
            <Kbd>←</Kbd><Kbd>→</Kbd><Kbd>↑</Kbd><Kbd>↓</Kbd> move · <Kbd>Enter</Kbd> open · <Kbd>Esc</Kbd> close
          </p>
        )}
      </div>

      {unread.length === 0 ? (
        <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-2 text-center">
          <p className="text-base font-medium text-foreground">No unread tasks on the canvas</p>
          <p className="text-sm text-muted-foreground">No task on the canvas is waiting for your review.</p>
          <p className="mt-2 text-xs text-muted-foreground"><Kbd>Esc</Kbd> or <Kbd>G</Kbd><Kbd>U</Kbd> to close</p>
        </div>
      ) : (
        <div role="listbox" aria-label="Unread tasks" aria-activedescendant={activeTask ? `unread-overview-${activeTask.id}` : undefined}>
          {unread.map((task, i) => {
            const cell = grid.cells[i]
            if (!cell) return null
            const active = i === activeIndex
            return (
              <div
                key={task.id}
                id={`unread-overview-${task.id}`}
                role="option"
                aria-selected={active}
                aria-label={task.title}
                data-overview-task-id={task.id}
                className="absolute cursor-pointer"
                style={{ left: cell.x, top: cell.y, width: cell.width, height: cell.height }}
                onMouseEnter={() => setActiveIndex(i)}
                onClick={() => pick(task.id)}
              >
                <div
                  ref={(el) => setItemRef(itemRefs.current, task.id, 'thumb', el)}
                  className={`absolute inset-0 overflow-hidden rounded-xl border bg-[var(--canvas-panel)] shadow-card transition-[box-shadow,border-color] duration-150 ${active ? 'border-primary ring-2 ring-primary/70' : 'border-border'}`}
                  style={{ transformOrigin: '0 0' }}
                >
                  <div
                    className="relative"
                    style={{ width: DEFAULT_PANEL_WIDTH, height: DEFAULT_PANEL_HEIGHT, transform: `scale(${scale})`, transformOrigin: '0 0' }}
                  >
                    <TaskPanelPreview taskId={task.id} />
                  </div>
                </div>
                <div
                  ref={(el) => setItemRef(itemRefs.current, task.id, 'label', el)}
                  className="absolute inset-x-0 flex items-center justify-center gap-1.5 text-sm"
                  style={{ top: cell.height + 8 }}
                >
                  <span className="h-2 w-2 shrink-0 rounded-full bg-pink-400" aria-hidden="true" />
                  <span className={`truncate ${active ? 'text-foreground font-medium' : 'text-muted-foreground'}`}>{task.title}</span>
                </div>
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
})

function setItemRef(map: Map<string, ItemRefs>, id: string, part: keyof ItemRefs, el: HTMLDivElement | null): void {
  const refs = map.get(id) ?? { thumb: null, label: null }
  refs[part] = el
  if (!refs.thumb && !refs.label) map.delete(id)
  else map.set(id, refs)
}

function Kbd({ children }: { children: string }) {
  return (
    <kbd className="mx-0.5 inline-block min-w-5 rounded border border-border bg-muted px-1 py-px text-center text-[10px] text-muted-foreground">
      {children}
    </kbd>
  )
}
