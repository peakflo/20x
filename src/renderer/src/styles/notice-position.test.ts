import { readdirSync, readFileSync } from 'fs'
import { join } from 'path'
import { describe, expect, it } from 'vitest'

const root = join(__dirname, '..')
const read = (path: string) => readFileSync(join(root, path), 'utf8')

describe('top notices', () => {
  it('derives the notice offset from the height the top bar uses', () => {
    expect(read('styles/globals.css')).toMatch(/--app-notice-top: calc\(var\(--app-top-bar-height\) \+ [^)]+\)/)
    expect(read('components/layout/AppLayout.tsx')).toMatch(/drag-region h-\(--app-top-bar-height\)/)
  })

  it('places both top notices with the shared offset', () => {
    const css = read('styles/globals.css')
    expect(css).toMatch(/\.app-approval-notice \{ top: var\(--app-notice-top\)/)
    expect(css).toMatch(/\.app-corner-notice \{ top: max\(var\(--app-notice-top\)/)
    expect(read('components/agents/AgentApprovalBanner.tsx')).toContain('app-approval-notice')
    expect(read('components/layout/HarnessUpdateNotice.tsx')).toContain('app-corner-notice')
  })

  it('has no fixed element pinned to the window top with its own offset', () => {
    // Centred dialogs use top-1/2 or top-[n%]; full-window overlays use inset-0.
    const offenders = readdirSync(join(root, 'components'), { recursive: true, encoding: 'utf8' })
      .filter((file) => file.endsWith('.tsx') && !file.endsWith('.test.tsx'))
      .filter((file) => read(join('components', file)).split('\n')
        .some((line) => /\bfixed\b/.test(line) && /(?<=[\s"'`])top-(\d+(\.\d+)?|px|\[[\d.]+(px|rem)\])(?=[\s"'`])/.test(line)))
    expect(offenders).toEqual([])
  })
})
