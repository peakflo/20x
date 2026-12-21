import { describe, expect, it } from 'vitest'
import { sanitizeHtml } from './sanitize-html'

describe('sanitizeHtml', () => {
  it('keeps basic formatting', () => {
    expect(sanitizeHtml('<h2>New</h2><ul><li><strong>Fast</strong> build</li></ul>')).toBe('<h2>New</h2><ul><li><strong>Fast</strong> build</li></ul>')
  })
  it('drops scripts, handlers, iframes and images', () => {
    const out = sanitizeHtml('<img src=x onerror="alert(1)"><script>alert(1)</script><iframe></iframe><p onclick="x()">hi</p><svg onload="x()"></svg>')
    expect(out).toBe('<p>hi</p>')
  })
  it('only keeps http(s)/mailto links', () => {
    expect(sanitizeHtml('<a href="javascript:alert(1)">x</a>')).toBe('<a>x</a>')
    expect(sanitizeHtml('<a href="https://github.com/peakflo/20x" onclick="x()" style="x">ok</a>')).toBe('<a href="https://github.com/peakflo/20x" rel="noopener noreferrer">ok</a>')
  })
  it('unwraps unknown tags but keeps their text', () => {
    expect(sanitizeHtml('<custom-el>text</custom-el>')).toBe('text')
  })
  it('does not turn escaped markup into elements', () => {
    expect(sanitizeHtml('&lt;script&gt;alert(1)&lt;/script&gt;')).toBe('&lt;script&gt;alert(1)&lt;/script&gt;')
  })
})
