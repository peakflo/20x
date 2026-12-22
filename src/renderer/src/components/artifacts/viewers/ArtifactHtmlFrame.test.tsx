import { afterEach, describe, expect, it, vi } from 'vitest'
import { runInNewContext } from 'node:vm'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { HTML_RENDER_ALLOWED_CDNS, HTML_RENDER_DEFAULT_THEME, HTML_RENDER_SIZE_MESSAGE_TYPE, HTML_RENDER_THEME_MESSAGE_TYPE } from '@shared/html-render'
import { ArtifactHtmlFrame, hardenArtifactHtml } from './ArtifactHtmlFrame'

afterEach(cleanup)

async function readFile(): Promise<null> {
  return null
}

describe('hardenArtifactHtml CSP', () => {
  it('allows scripts/styles only from the CDN allowlist and keeps connect-src blocked', () => {
    const srcDoc = hardenArtifactHtml('<p>hi</p>')
    for (const cdn of HTML_RENDER_ALLOWED_CDNS) {
      expect(srcDoc).toContain(cdn)
    }
    expect(srcDoc).toContain("connect-src 'none'")
    expect(srcDoc).toContain("frame-src 'none'")
    expect(srcDoc).toContain("form-action 'none'")
    expect(srcDoc).toContain('img-src data: blob:')
  })

  it('stays neutral (prefers-color-scheme) when no theme is given', () => {
    const srcDoc = hardenArtifactHtml('<p>hi</p>')
    expect(srcDoc).toContain(':root{color-scheme:light dark;}')
  })

  it('bakes in the given theme as the initial #20x-theme style', () => {
    const srcDoc = hardenArtifactHtml('<p>hi</p>', HTML_RENDER_DEFAULT_THEME.dark)
    expect(srcDoc).toContain(`--background:${HTML_RENDER_DEFAULT_THEME.dark.background}`)
    expect(srcDoc).toContain('color-scheme:dark;')
  })

  it('uses the chat background variable for inline pages only', () => {
    expect(hardenArtifactHtml('<p>hi</p>', HTML_RENDER_DEFAULT_THEME.dark, true)).toContain('<style>html{background:var(--background)}</style>')
    expect(hardenArtifactHtml('<p>hi</p>', HTML_RENDER_DEFAULT_THEME.dark)).not.toContain('<style>html{background:var(--background)}</style>')
  })

  it('still puts the CSP before any artifact text', () => {
    const srcDoc = hardenArtifactHtml('<html data-x="<head>"><body><p>decoy</p></body></html>')
    expect(srcDoc.startsWith('<!doctype html><meta http-equiv="Content-Security-Policy"')).toBe(true)
    expect(srcDoc.indexOf('data-x=')).toBeGreaterThan(srcDoc.indexOf('Content-Security-Policy'))
  })

  it('includes a resize bootstrap and a theme-update listener', () => {
    const srcDoc = hardenArtifactHtml('<p>hi</p>')
    expect(srcDoc).toContain('ResizeObserver')
    expect(srcDoc).toContain(HTML_RENDER_SIZE_MESSAGE_TYPE)
    expect(srcDoc).toContain(HTML_RENDER_THEME_MESSAGE_TYPE)
  })

  it('does not keep growing an inline frame when content follows viewport height', () => {
    const srcDoc = hardenArtifactHtml('<p>hi</p>')
    const bootstrap = [...srcDoc.matchAll(/<script>([\s\S]*?)<\/script>/g)]
      .map((match) => match[1])
      .find((script) => script.includes(HTML_RENDER_SIZE_MESSAGE_TYPE))
    expect(bootstrap).toBeDefined()

    const root = {
      clientHeight: 800,
      clientWidth: 500,
      scrollHeight: 816,
      getBoundingClientRect: () => ({ height: root.clientHeight })
    }
    const messages: Array<{ height: number }> = []
    const listeners: Record<string, () => void> = {}
    let resize: () => void = () => undefined
    class ResizeObserverStub {
      constructor(callback: () => void) { resize = callback }
      observe() { /* The test starts the first measurement with DOMContentLoaded. */ }
    }
    runInNewContext(bootstrap!, {
      document: { documentElement: root, addEventListener: (name: string, listener: () => void) => { listeners[name] = listener } },
      window: { parent: { postMessage: (message: { height: number }) => messages.push(message) }, addEventListener: () => undefined, ResizeObserver: ResizeObserverStub },
      ResizeObserver: ResizeObserverStub,
      requestAnimationFrame: () => undefined
    })

    listeners.DOMContentLoaded()
    expect(messages.map((message) => message.height)).toEqual([816])

    root.clientHeight = 816
    root.scrollHeight = 816 // The root can resize before the body catches up.
    resize()
    root.scrollHeight = 832 // 100vh body plus 16px of spacing
    resize()
    expect(messages.map((message) => message.height)).toEqual([816])

    root.scrollHeight = 900 // Real new content must still grow the frame.
    resize()
    expect(messages.map((message) => message.height)).toEqual([816, 900])
  })
})

describe('ArtifactHtmlFrame page theme', () => {
  it('starts with the app theme and lets the reader select Light without reloading the frame', async ({ onTestFinished }) => {
    document.documentElement.classList.add('dark')
    onTestFinished(() => document.documentElement.classList.remove('dark'))
    render(<ArtifactHtmlFrame html="<style>body{background:white;color:var(--foreground)}</style><p>Report</p>" title="Report" taskId="task-1" path="index.html" files={[]} readFile={readFile} />)
    await waitFor(() => expect(screen.getByTitle('Report').getAttribute('srcdoc')).toContain('<p>Report</p>'))
    const frame = screen.getByTitle('Report') as HTMLIFrameElement
    const selector = screen.getByRole('combobox', { name: 'Page theme' })
    expect(selector).toHaveValue('app')
    expect(frame.getAttribute('srcdoc')).toContain(`--foreground:${HTML_RENDER_DEFAULT_THEME.dark.foreground}`)
    const postMessage = vi.spyOn(frame.contentWindow!, 'postMessage')

    fireEvent.change(selector, { target: { value: 'light' } })

    expect(screen.getByTitle('Report')).toBe(frame)
    expect(postMessage).toHaveBeenCalledWith({ type: HTML_RENDER_THEME_MESSAGE_TYPE, theme: HTML_RENDER_DEFAULT_THEME.light }, '*')
    postMessage.mockClear()
    fireEvent.load(frame)
    expect(postMessage).toHaveBeenCalledWith({ type: HTML_RENDER_THEME_MESSAGE_TYPE, theme: HTML_RENDER_DEFAULT_THEME.light }, '*')
  })
})

describe('ArtifactHtmlFrame auto-height (fill=false)', () => {
  it('sizes the iframe from the height prop and has no hard-coded white background', async () => {
    render(
      <ArtifactHtmlFrame
        html="<p>chart</p>"
        title="Chart"
        taskId="task-1"
        path="index.html"
        files={[]}
        readFile={readFile}
        fill={false}
        height={240}
      />
    )
    await waitFor(() => expect(screen.getByTitle('Chart').getAttribute('srcdoc')).toContain('<p>chart</p>'))
    const frame = screen.getByTitle('Chart') as HTMLIFrameElement
    expect(frame.className).not.toContain('bg-white')
    expect(frame.className).not.toContain('h-full')
    expect(frame.getAttribute('srcdoc')).toContain('<style>html{background:var(--background)}</style>')
    expect(frame.style.height).toBe('240px')
  })

  it('ignores empty frame measurements and clamps the loaded content height', async () => {
    const onContentHeight = vi.fn()
    render(
      <ArtifactHtmlFrame
        html="<p>chart</p>"
        title="Chart"
        taskId="task-1"
        path="index.html"
        files={[]}
        readFile={readFile}
        fill={false}
        height={240}
        onContentHeight={onContentHeight}
      />
    )
    // Query fresh after waiting: `srcDoc` becoming available replaces the
    // iframe element (it is keyed by `srcDoc`), so a reference captured
    // before that swap would point at the stale, now-detached node.
    await waitFor(() => expect(screen.getByTitle('Chart').getAttribute('srcdoc')).toContain('<p>chart</p>'))
    const frame = screen.getByTitle('Chart') as HTMLIFrameElement

    const reportHeight = (height: number) => act(() => {
      const event = new Event('message')
      Object.defineProperty(event, 'origin', { value: 'null' })
      Object.defineProperty(event, 'source', { value: frame.contentWindow })
      Object.defineProperty(event, 'data', { value: { type: HTML_RENDER_SIZE_MESSAGE_TYPE, height } })
      window.dispatchEvent(event)
    })

    reportHeight(0)
    expect(onContentHeight).not.toHaveBeenCalled()
    reportHeight(5000)
    expect(onContentHeight).toHaveBeenCalledWith(2000) // clamped to HTML_RENDER_MAX_HEIGHT
  })

  it('fills its container when fill defaults to true', async () => {
    render(<ArtifactHtmlFrame html="<p>x</p>" title="Full" taskId="task-1" path="index.html" files={[]} readFile={readFile} />)
    await waitFor(() => expect(screen.getByTitle('Full').getAttribute('srcdoc')).toContain('<p>x</p>'))
    const frame = screen.getByTitle('Full') as HTMLIFrameElement
    expect(frame.parentElement?.className).toContain('h-full')
    expect(frame.className).toContain('flex-1')
    expect(frame.style.backgroundColor).toBe(HTML_RENDER_DEFAULT_THEME.light.background)
  })
})
