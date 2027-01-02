import { describe, it, expect, afterEach } from 'vitest'
import { render, cleanup } from '@testing-library/react'
import { PreviewMarkdown, parsePreviewMarkdown } from './preview-markdown'

describe('preview markdown', () => {
  afterEach(cleanup)

  it('splits paragraphs, lists, headings, quotes and code blocks, keeping line breaks', () => {
    const blocks = parsePreviewMarkdown([
      '## Result',
      'First line',
      'second line',
      '',
      '**Changes:**',
      '- one',
      '- two',
      '1. first',
      '2. second',
      '> quoted',
      '```ts',
      'const total = round(sum(lines), 2)',
      '  return total',
      '```',
      'Done.',
    ].join('\n'))
    expect(blocks).toEqual([
      { type: 'heading', text: 'Result' },
      { type: 'paragraph', lines: ['First line', 'second line'] },
      { type: 'paragraph', lines: ['**Changes:**'] },
      { type: 'list', ordered: false, items: ['one', 'two'] },
      { type: 'list', ordered: true, items: ['first', 'second'] },
      { type: 'quote', lines: ['quoted'] },
      { type: 'code', text: 'const total = round(sum(lines), 2)\n  return total' },
      { type: 'paragraph', lines: ['Done.'] },
    ])
  })

  it('keeps an unclosed code fence (a message still streaming) as code', () => {
    expect(parsePreviewMarkdown('```\nconst a = 1')).toEqual([{ type: 'code', text: 'const a = 1' }])
  })

  it('renders bold, inline code, links, lists and line breaks without raw Markdown marks', () => {
    const { container } = render(
      <PreviewMarkdown text={'**Changes:** moved `round()` to the end, see [the PR](https://x.test/1)\n- one\n- two\n\nline a\nline b'} />
    )
    expect(container.querySelector('strong')?.textContent).toBe('Changes:')
    expect(container.querySelector('code')?.textContent).toBe('round()')
    expect(container.querySelectorAll('li')).toHaveLength(2)
    expect(container.querySelectorAll('br')).toHaveLength(1)
    expect(container.textContent).not.toMatch(/\*\*|`|\]\(/)
    expect(container.textContent).toContain('the PR')
  })
})
