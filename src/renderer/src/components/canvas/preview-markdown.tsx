import { Fragment, type ReactNode } from 'react'

/**
 * A small Markdown subset for canvas task previews: paragraphs with their line
 * breaks, bullet and numbered lists, headings, quotes, fenced code blocks and
 * inline bold / code / links. The full `Markdown` component (react-markdown,
 * syntax highlighting, Mermaid) is far too heavy for dozens of previews; this
 * renders a few plain elements styled like it (size "sm").
 */

export type PreviewBlock =
  | { type: 'paragraph'; lines: string[] }
  | { type: 'heading'; text: string }
  | { type: 'quote'; lines: string[] }
  | { type: 'list'; ordered: boolean; items: string[] }
  | { type: 'code'; text: string }

const FENCE = /^\s*(```|~~~)/
const BULLET = /^\s*[-*+]\s+(.*)$/
const NUMBERED = /^\s*\d+[.)]\s+(.*)$/
const HEADING = /^\s*#{1,6}\s+(.*)$/
const QUOTE = /^\s*>\s?(.*)$/

export function parsePreviewMarkdown(text: string): PreviewBlock[] {
  const lines = text.replace(/\r\n?/g, '\n').split('\n')
  const blocks: PreviewBlock[] = []
  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    if (!line.trim()) {
      i++
      continue
    }
    const fence = line.match(FENCE)
    if (fence) {
      const code: string[] = []
      i++
      while (i < lines.length && !lines[i].trimStart().startsWith(fence[1])) code.push(lines[i++])
      i++ // closing fence (or end of text while streaming)
      blocks.push({ type: 'code', text: code.join('\n') })
      continue
    }
    const heading = line.match(HEADING)
    if (heading) {
      blocks.push({ type: 'heading', text: heading[1] })
      i++
      continue
    }
    if (BULLET.test(line) || NUMBERED.test(line)) {
      const ordered = !BULLET.test(line)
      const pattern = ordered ? NUMBERED : BULLET
      const items: string[] = []
      while (i < lines.length && pattern.test(lines[i])) items.push(lines[i++].match(pattern)![1])
      blocks.push({ type: 'list', ordered, items })
      continue
    }
    if (QUOTE.test(line)) {
      const quoted: string[] = []
      while (i < lines.length && lines[i].trim() && QUOTE.test(lines[i])) quoted.push(lines[i++].match(QUOTE)![1])
      blocks.push({ type: 'quote', lines: quoted })
      continue
    }
    const paragraph: string[] = []
    while (
      i < lines.length && lines[i].trim() &&
      !FENCE.test(lines[i]) && !HEADING.test(lines[i]) && !BULLET.test(lines[i]) && !NUMBERED.test(lines[i]) && !QUOTE.test(lines[i])
    ) paragraph.push(lines[i++])
    blocks.push({ type: 'paragraph', lines: paragraph })
  }
  return blocks
}

const INLINE = /(\*\*[^*\n]+\*\*|__[^_\n]+__|`[^`\n]+`|\[[^\]\n]+\]\([^)\s]+\))/g

/** Bold, inline code and links; everything else stays as typed text. */
export function renderPreviewInline(text: string): ReactNode[] {
  const out: ReactNode[] = []
  let last = 0
  let key = 0
  for (const match of text.matchAll(INLINE)) {
    const token = match[0]
    const at = match.index ?? 0
    if (at > last) out.push(text.slice(last, at))
    if (token.startsWith('`')) {
      out.push(<code key={key++} className="bg-muted rounded font-mono text-foreground px-1.5 py-0.5 text-xs">{token.slice(1, -1)}</code>)
    } else if (token.startsWith('[')) {
      out.push(<span key={key++} className="text-primary">{token.slice(1, token.indexOf(']'))}</span>)
    } else {
      out.push(<strong key={key++} className="font-semibold text-foreground">{token.slice(2, -2)}</strong>)
    }
    last = at + token.length
  }
  if (last < text.length) out.push(text.slice(last))
  return out
}

function Lines({ lines }: { lines: string[] }) {
  return (
    <>
      {lines.map((line, i) => (
        <Fragment key={i}>
          {i > 0 && <br />}
          {renderPreviewInline(line)}
        </Fragment>
      ))}
    </>
  )
}

export function PreviewMarkdown({ text }: { text: string }) {
  const blocks = parsePreviewMarkdown(text)
  return (
    <div className="min-w-0 text-sm flex flex-col gap-2 break-words">
      {blocks.map((block, i) => {
        switch (block.type) {
          case 'heading':
            return <p key={i} className="font-semibold text-foreground">{renderPreviewInline(block.text)}</p>
          case 'quote':
            return <blockquote key={i} className="border-l-2 border-border italic text-foreground/80 pl-3"><Lines lines={block.lines} /></blockquote>
          case 'list': {
            const List = block.ordered ? 'ol' : 'ul'
            return (
              <List key={i} className={`${block.ordered ? 'list-decimal' : 'list-disc'} list-outside pl-4 space-y-1`}>
                {block.items.map((item, j) => <li key={j} className="ml-1">{renderPreviewInline(item)}</li>)}
              </List>
            )
          }
          case 'code':
            return <pre key={i} className="bg-muted rounded p-3 text-xs font-mono text-foreground whitespace-pre overflow-hidden">{block.text}</pre>
          default:
            return <p key={i}><Lines lines={block.lines} /></p>
        }
      })}
    </div>
  )
}
