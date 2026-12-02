import { afterEach, beforeEach, expect, mock, test } from 'bun:test'
import { h, render } from 'preact'
import { act } from 'preact/test-utils'
import { Window } from 'happy-dom'
import { parseMarkdownPreview } from './parseMarkdownPreview.ts'

mock.module('mermaid', () => ({
  default: {
    initialize: () => {},
    run: async () => {},
  },
}))
mock.module('katex/dist/katex.min.css', () => ({}))
mock.module('katex/dist/contrib/auto-render', () => ({
  default: () => {},
}))

const { default: MarkdownPreview } = await import('../components/MarkdownPreview.js')
const { default: SitePreview } = await import('../components/SitePreview.js')

test('parseMarkdownPreview strips raw HTML XSS vectors, inline onclick, and dangerous protocols', () => {
  const malicious = [
    '<script>alert("xss")</script>',
    '<img src="x" onerror="alert(1)" />',
    '<svg onload="alert(2)"></svg>',
    '<iframe src="https://evil.example"></iframe>',
    '[click](javascript:alert(3))',
    '[inject](<a\'});alert(4);//.md>)',
    '![bad](javascript:alert(5))',
    '```mermaid',
    'graph TD; A["<img src=x onerror=alert(6)>"] --> B',
    '```',
  ].join('\n\n')

  const html = parseMarkdownPreview(malicious, 'notes/index.md')
  expect(html).not.toMatch(/<script/i)
  expect(html).not.toMatch(/<iframe/i)
  expect(html).not.toMatch(/<svg/i)
  expect(html).not.toMatch(/\sonerror\s*=/i)
  expect(html).not.toMatch(/\sonload\s*=/i)
  expect(html).not.toMatch(/\sonclick\s*=/i)
  expect(html).not.toMatch(/javascript:/i)
  // Mermaid 块内尖括号应已转义
  expect(html).toContain('&lt;img')
  // .md 链接改为 data-md-nav，不再拼内联 JS
  expect(html).toContain('data-md-nav=')
})

let dom: Window
let container: HTMLElement

beforeEach(() => {
  dom = new Window({ url: 'http://localhost:8888/' })
  ;(globalThis as unknown as { window: Window }).window = dom
  ;(globalThis as unknown as { document: Document }).document = dom.document as unknown as Document
  ;(globalThis as unknown as { navigator: Navigator }).navigator = dom.navigator as unknown as Navigator
  ;(globalThis as unknown as { HTMLElement: typeof HTMLElement }).HTMLElement = dom.HTMLElement as unknown as typeof HTMLElement
  ;(globalThis as unknown as { CustomEvent: typeof CustomEvent }).CustomEvent = dom.CustomEvent as unknown as typeof CustomEvent
  container = dom.document.createElement('div') as unknown as HTMLElement
  dom.document.body.appendChild(container)
})

afterEach(() => {
  act(() => render(null, container))
  dom.close()
  delete (globalThis as Partial<typeof globalThis>).document
  delete (globalThis as Partial<typeof globalThis>).window
  delete (globalThis as Partial<typeof globalThis>).navigator
  delete (globalThis as Partial<typeof globalThis>).HTMLElement
  delete (globalThis as Partial<typeof globalThis>).CustomEvent
})

test('MarkdownPreview sanitizes DOM with DOMPurify and delegates .md link navigation safely', () => {
  const md = [
    '<img src=x onerror="window.__PWNED__=1">',
    '',
    '[Next Note](./sub/next.md)',
  ].join('\n')

  act(() => render(h(MarkdownPreview, { markdown: md, filePath: 'docs/guide.md' }), container))

  const preview = container.querySelector('[data-testid="markdown-preview"]') as HTMLElement
  expect(preview.innerHTML).not.toMatch(/onerror/i)
  expect(preview.innerHTML).not.toMatch(/onclick/i)

  const link = preview.querySelector('a[data-md-nav]') as HTMLAnchorElement | null
  expect(link).not.toBeNull()
  expect(link!.getAttribute('data-md-nav')).toBe('docs/sub/next.md')

  let navigatedPath: string | null = null
  dom.addEventListener('navigate-file', (e: Event) => {
    navigatedPath = (e as CustomEvent<{ path: string }>).detail?.path ?? null
  })
  act(() => link!.dispatchEvent(new dom.MouseEvent('click', { bubbles: true })))
  expect(navigatedPath).toBe('docs/sub/next.md')
})

test('SitePreview iframe sandbox drops allow-same-origin to prevent same-origin escape', () => {
  act(() => render(h(SitePreview, { dir: 'site-demo' }), container))
  const frame = container.querySelector('[data-testid="site-preview-frame"]')
  expect(frame).not.toBeNull()
  const sandbox = frame!.getAttribute('sandbox') || ''
  expect(sandbox).toContain('allow-scripts')
  expect(sandbox).not.toContain('allow-same-origin')
})
