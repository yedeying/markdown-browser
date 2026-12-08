import { afterEach, beforeEach, expect, mock, test } from 'bun:test'
import { h, render } from 'preact'
import { act } from 'preact/test-utils'
import { Window } from 'happy-dom'
import {
  computeSymmetricReadingWidth,
  getPref,
  READING_WIDTH_MAX,
  READING_WIDTH_MIN,
  setPref,
} from '../utils/prefs.js'
import { applyAppearancePrefs } from '../utils/appearance.js'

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

const { default: ContentArea } = await import('./ContentArea.js')

let dom: Window
let container: HTMLElement

beforeEach(() => {
  dom = new Window({ url: 'http://localhost:8888/' })
  ;(globalThis as unknown as { window: Window }).window = dom
  ;(globalThis as unknown as { document: Document }).document = dom.document as unknown as Document
  ;(globalThis as unknown as { navigator: Navigator }).navigator = dom.navigator as unknown as Navigator
  ;(globalThis as unknown as { localStorage: Storage }).localStorage = dom.localStorage as unknown as Storage
  ;(globalThis as unknown as { HTMLElement: typeof HTMLElement }).HTMLElement = dom.HTMLElement as unknown as typeof HTMLElement
  ;(globalThis as unknown as { requestAnimationFrame: typeof requestAnimationFrame }).requestAnimationFrame =
    dom.requestAnimationFrame.bind(dom) as unknown as typeof requestAnimationFrame
  ;(globalThis as unknown as { cancelAnimationFrame: typeof cancelAnimationFrame }).cancelAnimationFrame =
    dom.cancelAnimationFrame.bind(dom) as unknown as typeof cancelAnimationFrame
  container = dom.document.createElement('div') as unknown as HTMLElement
  dom.document.body.appendChild(container)
})

afterEach(() => {
  act(() => render(null, container))
  dom.close()
  delete (globalThis as Partial<typeof globalThis>).document
  delete (globalThis as Partial<typeof globalThis>).window
  delete (globalThis as Partial<typeof globalThis>).navigator
  delete (globalThis as Partial<typeof globalThis>).localStorage
  delete (globalThis as Partial<typeof globalThis>).HTMLElement
})

test('sidebarCollapsed preference persists via localStorage', () => {
  expect(getPref('sidebarCollapsed')).toBe(false)
  setPref('sidebarCollapsed', true)
  expect(getPref('sidebarCollapsed')).toBe(true)
  setPref('sidebarCollapsed', false)
  expect(getPref('sidebarCollapsed')).toBe(false)
})

test('desktop sidebar toggle button reflects collapsed state and invokes callback', () => {
  let toggled = 0
  act(() => render(h(ContentArea, {
    filePath: 'photos/a.jpg',
    content: null,
    contentReady: true,
    loading: false,
    error: null,
    theme: 'light',
    sidebarCollapsed: false,
    onToggleDesktopSidebar: () => { toggled++ },
  }), container))

  const btn = container.querySelector('[data-testid="toggle-sidebar"]') as HTMLButtonElement
  expect(btn).not.toBeNull()
  expect(btn.getAttribute('aria-expanded')).toBe('true')

  act(() => btn.dispatchEvent(new dom.MouseEvent('click', { bubbles: true })))
  expect(toggled).toBe(1)

  act(() => render(h(ContentArea, {
    filePath: 'photos/a.jpg',
    content: null,
    contentReady: true,
    loading: false,
    error: null,
    theme: 'light',
    sidebarCollapsed: true,
    onToggleDesktopSidebar: () => { toggled++ },
  }), container))
  expect((container.querySelector('[data-testid="toggle-sidebar"]') as HTMLButtonElement).getAttribute('aria-expanded')).toBe('false')
})

test('back-to-top button binds after file loads, appears on scroll > 300, and scrolls back to top', () => {
  // First render in loading state (contentBodyRef is null on initial mount!)
  act(() => render(h(ContentArea, {
    filePath: 'docs/long.jsonl',
    content: null,
    contentReady: false,
    loading: true,
    error: null,
    theme: 'light',
  }), container))

  expect(container.querySelector('[data-testid="back-to-top"]')).toBeNull()

  // Now file finishes loading -> .content-body mounts and scroll listener must bind!
  const longJsonl = Array.from({ length: 40 }, (_, i) => JSON.stringify({ id: i + 1, text: 'Long line' })).join('\n')
  act(() => render(h(ContentArea, {
    filePath: 'docs/long.jsonl',
    content: longJsonl,
    contentReady: true,
    loading: false,
    error: null,
    theme: 'light',
  }), container))

  const body = container.querySelector('.content-body') as HTMLElement
  expect(body).not.toBeNull()
  expect(container.querySelector('[data-testid="back-to-top"]')).toBeNull()

  let scrolledToTop = false
  body.scrollTo = ((opts?: ScrollToOptions | number) => {
    const top = typeof opts === 'number' ? opts : (opts?.top ?? 0)
    body.scrollTop = top
    if (top === 0) scrolledToTop = true
  }) as typeof body.scrollTo

  // Simulate scrolling past 300px
  body.scrollTop = 640
  act(() => body.dispatchEvent(new dom.Event('scroll')))

  const backTopBtn = container.querySelector('[data-testid="back-to-top"]') as HTMLButtonElement
  expect(backTopBtn).not.toBeNull()

  // Clicking back-to-top scrolls container smoothly back to 0
  act(() => backTopBtn.dispatchEvent(new dom.MouseEvent('click', { bubbles: true })))
  expect(scrolledToTop).toBe(true)
  expect(body.scrollTop).toBe(0)
})

test('tocCollapsed pref and symmetric reading width math + appearance override', () => {
  expect(getPref('tocCollapsed')).toBe(false)
  setPref('tocCollapsed', true)
  expect(getPref('tocCollapsed')).toBe(true)

  // Symmetric drag: dragging right handle outward by +50 expands centered column by +100
  expect(computeSymmetricReadingWidth(900, 50, 'right', 1400)).toBe(1000)
  // Dragging left handle outward by -50 expands centered column by +100
  expect(computeSymmetricReadingWidth(900, -50, 'left', 1400)).toBe(1000)
  // Dragging right handle inward by -40 shrinks centered column by -80
  expect(computeSymmetricReadingWidth(900, -40, 'right', 1400)).toBe(820)
  // Clamps to min and available max
  expect(computeSymmetricReadingWidth(600, -500, 'right', 1400)).toBe(READING_WIDTH_MIN)
  expect(computeSymmetricReadingWidth(900, 500, 'right', 1200)).toBe(1200)
  expect(computeSymmetricReadingWidth(900, 1000, 'right', 2400)).toBe(READING_WIDTH_MAX)

  // Custom reading width overrides preset in CSS variable, null falls back to preset
  setPref('readingWidth', 900)
  setPref('readingWidthCustom', 1020)
  const fakeRoot = dom.document.documentElement as unknown as HTMLElement
  applyAppearancePrefs(fakeRoot, false)
  expect(fakeRoot.style.getPropertyValue('--reading-width')).toBe('1020px')

  setPref('readingWidthCustom', null)
  applyAppearancePrefs(fakeRoot, false)
  expect(fakeRoot.style.getPropertyValue('--reading-width')).toBe('900px')
})

test('markdown preview stays mounted and preserves live scrollTop on silent file reload', async () => {
  const initialMd = '# Title\n\n' + Array.from({ length: 30 }, (_, i) => `Paragraph ${i + 1}`).join('\n\n')
  const updatedMd = initialMd + '\n\nAppended live update'

  let currentContent = initialMd
  const rerender = () => {
    act(() => render(h(ContentArea, {
      filePath: 'docs/live.md',
      content: currentContent,
      contentReady: true,
      loading: false,
      error: null,
      theme: 'light',
      onSilentReload: async () => {
        currentContent = updatedMd
        rerender()
        return true
      },
    }), container))
  }

  rerender()

  const body = container.querySelector('.content-body') as HTMLElement
  const previewBefore = container.querySelector('[data-testid="markdown-preview"]') as HTMLElement
  expect(body).not.toBeNull()
  expect(previewBefore).not.toBeNull()

  // Simulate user scrolling without waiting for the 200ms sessionStorage debounce
  body.scrollTop = 780
  act(() => body.dispatchEvent(new dom.Event('scroll')))

  // Trigger SSE silent reload; simulate layout clamping scrollTop to 0 during update
  await act(async () => {
    dom.window.dispatchEvent(new dom.CustomEvent('vmd:file-reload', { detail: { path: 'docs/live.md' } }))
    await Promise.resolve()
  })

  const previewAfter = container.querySelector('[data-testid="markdown-preview"]') as HTMLElement
  // SafePluginSlot must keep the same MarkdownPreview DOM node mounted across updates
  expect(previewAfter).toBe(previewBefore)
  expect(previewAfter.textContent).toContain('Appended live update')
  expect(body.scrollTop).toBe(780)
})
