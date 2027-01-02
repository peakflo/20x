import { describe, it, expect } from 'vitest'
import { readFileSync } from 'fs'
import { join } from 'path'

/** The at-rule headers (`@layer components`, `@media …`) that enclose `index`. */
function enclosingBlocks(css: string, index: number): string[] {
  const stack: string[] = []
  let start = 0
  for (let i = 0; i < index; i++) {
    const c = css[i]
    if (c === '{') {
      stack.push(css.slice(start, i).trim())
      start = i + 1
    } else if (c === '}') {
      stack.pop()
      start = i + 1
    } else if (c === ';') {
      start = i + 1
    }
  }
  return stack.filter((header) => header.startsWith('@'))
}

// The canvas shows a task's live view by writing data-canvas-content-state;
// these rules do the hiding. Inside an @layer they lose to Tailwind utilities
// (the preview's `flex` beat `display: none`), so the preview stayed drawn on
// top of every live task view.
describe('canvas content mode rules', () => {
  const css = readFileSync(join(__dirname, 'globals.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, (c) => ' '.repeat(c.length))

  for (const selector of [
    '[data-canvas-content-state="live"] > [data-canvas-full-view] ~ [data-canvas-preview]',
    '[data-canvas-content-state="warm"] > [data-canvas-full-view]',
  ]) {
    it(`keeps ${selector} outside every @layer`, () => {
      const at = css.indexOf(selector)
      expect(at).toBeGreaterThan(-1)
      expect(enclosingBlocks(css, at).filter((h) => h.startsWith('@layer'))).toEqual([])
    })
  }
})
