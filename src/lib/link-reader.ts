import { safeHttpUrl, sourceHost } from './citation-markers.ts'
import { fetchViaReader } from './source-content.ts'

/**
 * Reads the links in a message so the model gets the pages themselves: first
 * straight from the browser (works for sites that allow it, such as arXiv),
 * then through the r.jina.ai reader. The result is a file the chat's
 * Documents can index, so long pages are searched, not pasted whole.
 */

/** At most this many links per message; each is a request and an index run. */
export const MAX_LINKS = 3
/** Pages bigger than this are skipped rather than held in memory. */
const MAX_BYTES = 15 * 1024 * 1024
const FETCH_TIMEOUT_MS = 20_000

/** The http(s) links in `text`, without the punctuation that ends a sentence. Each appears once. */
export function urlsIn(text: string): string[] {
  const found: string[] = []
  for (const match of text.matchAll(/https?:\/\/[^\s<>"'`]+/gi)) {
    const url = safeHttpUrl(match[0].replace(/[)\].,;:!?*_]+$/, ''))
    if (url && !found.includes(url)) found.push(url)
  }
  return found.slice(0, MAX_LINKS)
}

export type LinkPage = { file: File; title: string; url: string; via: 'browser' | 'reader' }

const SKIP = 'script,style,noscript,template,svg,nav,header,footer,aside,form,button,iframe,.ltx_page_navbar,.ltx_page_footer'
const BLOCKS = new Set(['P', 'DIV', 'SECTION', 'ARTICLE', 'MAIN', 'UL', 'OL', 'TABLE', 'FIGURE', 'FIGCAPTION', 'BLOCKQUOTE', 'DL', 'DD', 'DT', 'TR', 'BR', 'HR'])

/** The page's visible text as Markdown (headings, lists, code, tables). `parse` is injectable for tests. */
export function htmlToMarkdown(html: string, parse: (html: string) => Document = (source) => new DOMParser().parseFromString(source, 'text/html')): { title: string; markdown: string } {
  const doc = parse(html)
  const title = (doc.querySelector('h1')?.textContent || doc.title || '').replace(/\s+/g, ' ').trim()
  doc.querySelectorAll(SKIP).forEach((node) => node.remove())
  const root = doc.querySelector('article, main, [role="main"], .ltx_document') ?? doc.body
  const out: string[] = []
  const walk = (node: Node) => {
    if (node.nodeType === 3) {
      out.push((node.textContent ?? '').replace(/\s+/g, ' '))
      return
    }
    if (node.nodeType !== 1) return
    const el = node as Element
    const tag = el.tagName
    if (el.localName === 'math') {
      // MathML carries its source; the visible glyphs read badly as text.
      out.push(el.getAttribute('alttext') || el.textContent || '')
      return
    }
    if (tag === 'PRE') {
      out.push(`\n\n\`\`\`\n${(el.textContent ?? '').replace(/\n+$/, '')}\n\`\`\`\n\n`)
      return
    }
    if (/^H[1-6]$/.test(tag)) {
      out.push(`\n\n${'#'.repeat(Number(tag[1]))} ${(el.textContent ?? '').replace(/\s+/g, ' ').trim()}\n\n`)
      return
    }
    if (tag === 'LI') out.push('\n- ')
    else if (tag === 'TD' || tag === 'TH') out.push(' | ')
    else if (BLOCKS.has(tag)) out.push('\n\n')
    for (const child of el.childNodes) walk(child)
    if (BLOCKS.has(tag)) out.push('\n\n')
  }
  walk(root)
  const markdown = out.join('').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').replace(/[ \t]{2,}/g, ' ').trim()
  return { title, markdown }
}

function fileName(title: string, url: string, extension: string): string {
  const host = sourceHost(url) ?? 'web'
  const base = (title || new URL(url).pathname.split('/').filter(Boolean).pop() || host).replace(/[\\/:*?"<>|]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80)
  return `${base} (${host})${extension}`
}

function timeoutSignal(signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(FETCH_TIMEOUT_MS)
  return signal ? AbortSignal.any([signal, timeout]) : timeout
}

/** Straight from the page's own server. Fails (CORS, network, status) when the site does not allow it. */
async function fetchDirect(url: string, signal?: AbortSignal): Promise<LinkPage> {
  // No custom headers: that keeps this a CORS "simple request".
  const response = await fetch(url, { signal: timeoutSignal(signal) })
  if (!response.ok) throw new Error(`The site answered ${response.status}.`)
  const length = Number(response.headers.get('content-length') ?? 0)
  if (length > MAX_BYTES) throw new Error('The page is too large.')
  const type = (response.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase()
  if (type === 'application/pdf') {
    const blob = await response.blob()
    if (blob.size > MAX_BYTES) throw new Error('The PDF is too large.')
    const title = fileName('', url, '').replace(/\.pdf( \(|$)/i, '$1')
    return { file: new File([blob], fileName(title, url, '.pdf'), { type: 'application/pdf' }), title, url, via: 'browser' }
  }
  const body = await response.text()
  if (type === 'text/html' || type === 'application/xhtml+xml') {
    const { title, markdown } = htmlToMarkdown(body)
    if (!markdown) throw new Error('The page has no readable text.')
    return { file: new File([markdown], fileName(title, url, '.md'), { type: 'text/markdown' }), title, url, via: 'browser' }
  }
  if (type.startsWith('text/') || type === 'application/json') {
    return { file: new File([body], fileName('', url, type === 'text/markdown' ? '.md' : '.txt'), { type: type === 'text/markdown' ? type : 'text/plain' }), title: '', url, via: 'browser' }
  }
  throw new Error(`Cannot read ${type || 'this kind of page'}.`)
}

async function fetchReader(url: string, signal?: AbortSignal): Promise<LinkPage> {
  const markdown = await fetchViaReader(url, timeoutSignal(signal))
  if (!markdown.trim()) throw new Error('The reader found no text.')
  const heading = /^#\s+(.+)$/m.exec(markdown)?.[1]?.trim() ?? ''
  return { file: new File([markdown], fileName(heading, url, '.md'), { type: 'text/markdown' }), title: heading, url, via: 'reader' }
}

/** The page behind `url`, or throws with a reason fit to show the person. */
export async function readLink(url: string, signal?: AbortSignal): Promise<LinkPage> {
  try {
    return await fetchDirect(url, signal)
  } catch (error) {
    if (signal?.aborted) throw error
  }
  try {
    return await fetchReader(url, signal)
  } catch (error) {
    if (signal?.aborted) throw error
    throw new Error(`Could not read ${sourceHost(url) ?? url}. Attach the PDF or paste the text instead.`)
  }
}

/**
 * Links in the latest user message that could not be turned into a document
 * (the page blocks browsers and the reader failed, or it was never tried).
 * Claude can fetch those itself with its web-fetch tool. Derived from the
 * message, so regenerating a reply asks for the same thing.
 */
export function unreadLinksIn(messages: ReadonlyArray<{ role?: unknown } & Record<string, unknown>>, textOf: (message: unknown) => string): string[] {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!
    if (message.role !== 'user') continue
    return urlsIn(textOf(message)).filter((url) => !rememberedDocument(url))
  }
  return []
}

const MAP_KEY = 'treechat:link-documents:v1'

/** Links already turned into documents, so asking about one twice reads it once. */
export function rememberedDocument(url: string): string | undefined {
  try {
    return (JSON.parse(localStorage.getItem(MAP_KEY) ?? '{}') as Record<string, string>)[url]
  } catch {
    return undefined
  }
}

export function rememberDocument(url: string, documentId: string) {
  try {
    const map = JSON.parse(localStorage.getItem(MAP_KEY) ?? '{}') as Record<string, string>
    // Keep the map small: it only needs the recent links.
    const entries = Object.entries({ ...map, [url]: documentId }).slice(-100)
    localStorage.setItem(MAP_KEY, JSON.stringify(Object.fromEntries(entries)))
  } catch {
    // Without it a link is just read again.
  }
}
