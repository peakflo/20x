/**
 * Allowlist HTML sanitizer for untrusted, display-only rich text such as GitHub
 * release notes. The main window has a powerful preload bridge, so any script
 * that runs in the renderer is effectively code execution on the user's machine.
 *
 * Parsing happens in an inert DOMParser document (no script execution, no image
 * loads). Elements outside the allowlist are unwrapped (their text is kept) or,
 * for dangerous containers, dropped with their contents. Every attribute is
 * removed except a vetted `href` on links.
 */
const ALLOWED_TAGS = new Set([
  'p', 'br', 'hr', 'ul', 'ol', 'li', 'strong', 'b', 'em', 'i', 'u', 's', 'del', 'code', 'pre',
  'blockquote', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'a', 'span', 'div', 'table', 'thead', 'tbody',
  'tr', 'th', 'td', 'sup', 'sub'
])
const DROP_WITH_CONTENT = new Set([
  'script', 'style', 'iframe', 'frame', 'frameset', 'object', 'embed', 'applet', 'link', 'meta',
  'base', 'form', 'input', 'button', 'textarea', 'select', 'svg', 'math', 'template', 'noscript',
  'img', 'video', 'audio', 'source', 'canvas'
])

function safeHref(value: string): string | null {
  try {
    const url = new URL(value.trim())
    return url.protocol === 'https:' || url.protocol === 'http:' || url.protocol === 'mailto:' ? url.href : null
  } catch {
    return null
  }
}

function clean(node: Node, out: Document): Node | null {
  if (node.nodeType === Node.TEXT_NODE) return out.createTextNode(node.textContent ?? '')
  if (node.nodeType !== Node.ELEMENT_NODE) return null

  const el = node as Element
  const tag = el.tagName.toLowerCase()
  if (DROP_WITH_CONTENT.has(tag)) return null

  const children = Array.from(el.childNodes)
  if (!ALLOWED_TAGS.has(tag)) {
    const fragment = out.createDocumentFragment()
    for (const child of children) {
      const cleaned = clean(child, out)
      if (cleaned) fragment.appendChild(cleaned)
    }
    return fragment
  }

  const copy = out.createElement(tag)
  if (tag === 'a') {
    const href = safeHref(el.getAttribute('href') ?? '')
    if (href) {
      copy.setAttribute('href', href)
      copy.setAttribute('rel', 'noopener noreferrer')
    }
  }
  for (const child of children) {
    const cleaned = clean(child, out)
    if (cleaned) copy.appendChild(cleaned)
  }
  return copy
}

export function sanitizeHtml(html: string): string {
  const parsed = new DOMParser().parseFromString(html, 'text/html')
  const out = document.implementation.createHTMLDocument('')
  const container = out.createElement('div')
  for (const child of Array.from(parsed.body.childNodes)) {
    const cleaned = clean(child, out)
    if (cleaned) container.appendChild(cleaned)
  }
  return container.innerHTML
}
