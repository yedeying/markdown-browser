import { afterEach, beforeEach, expect, test } from 'bun:test'
import { h, render } from 'preact'
import { act } from 'preact/test-utils'
import { Window } from 'happy-dom'
import type { FileNode, SearchResult } from '../../types.js'
import { setPref } from '../utils/prefs.js'
import QuickOpenModal from './QuickOpenModal.js'

let dom: Window
let container: HTMLElement
const realFetch = globalThis.fetch

beforeEach(() => {
  dom = new Window()
  ;(globalThis as unknown as { window: Window }).window = dom
  ;(globalThis as unknown as { document: Document }).document = dom.document as unknown as Document
  ;(globalThis as unknown as { navigator: Navigator }).navigator = dom.navigator as unknown as Navigator
  ;(globalThis as unknown as { HTMLElement: typeof HTMLElement }).HTMLElement = dom.HTMLElement as unknown as typeof HTMLElement
  ;(globalThis as unknown as { localStorage: Storage }).localStorage = dom.localStorage as unknown as Storage
  ;(globalThis as unknown as { requestAnimationFrame: typeof requestAnimationFrame }).requestAnimationFrame =
    (cb) => setTimeout(() => cb(Date.now()), 0) as unknown as number
  ;(globalThis as unknown as { cancelAnimationFrame: typeof cancelAnimationFrame }).cancelAnimationFrame =
    (id) => clearTimeout(id)
  container = dom.document.createElement('div') as unknown as HTMLElement
  dom.document.body.appendChild(container)
})

afterEach(() => {
  act(() => render(null, container))
  dom.close()
  globalThis.fetch = realFetch
  delete (globalThis as Partial<typeof globalThis>).localStorage
  delete (globalThis as Partial<typeof globalThis>).HTMLElement
  delete (globalThis as Partial<typeof globalThis>).document
  delete (globalThis as Partial<typeof globalThis>).window
  delete (globalThis as Partial<typeof globalThis>).navigator
  delete (globalThis as Partial<typeof globalThis>).requestAnimationFrame
  delete (globalThis as Partial<typeof globalThis>).cancelAnimationFrame
})

test('QuickOpenModal scopes to anchor, displays relative paths, and supports ArrowDown + Enter', async () => {
  const urls: string[] = []
  const mockResults: SearchResult[] = [
    { filePath: 'Files/promo/README.md', fileName: 'README.md', matches: [] },
    { filePath: 'Files/promo/src/pages/nav.ts', fileName: 'nav.ts', matches: [] },
  ]
  globalThis.fetch = (async (input: string) => {
    urls.push(input)
    return new Response(JSON.stringify(mockResults), { status: 200 })
  }) as typeof fetch

  const selected: FileNode[] = []
  let closed = 0

  await act(async () => {
    render(h(QuickOpenModal, {
      open: true,
      onClose: () => { closed++ },
      onSelectFile: (n: FileNode) => selected.push(n),
      showHidden: false,
      relativePoint: 'Files/promo',
      dirName: 'root',
    }), container)
  })

  const scope = dom.document.querySelector('[data-testid="quick-open-scope"]') as HTMLElement
  expect(scope.textContent).toContain('promo')

  const input = dom.document.querySelector('[data-testid="quick-open-input"]') as HTMLInputElement
  await act(async () => {
    input.value = 'nav'
    input.dispatchEvent(new dom.Event('input', { bubbles: true }) as unknown as Event)
  })
  await act(async () => { await new Promise((r) => setTimeout(r, 200)) })

  expect(urls).toHaveLength(1)
  const parsed = new URL(urls[0], 'http://x')
  expect(parsed.searchParams.get('q')).toBe('nav')
  expect(parsed.searchParams.get('type')).toBe('name')
  expect(parsed.searchParams.get('baseDir')).toBe('Files/promo')

  const items = [...dom.document.querySelectorAll('[data-testid="quick-open-item"]')]
  expect(items).toHaveLength(2)
  // Stripped of anchor prefix: root file shows '.', nested file shows 'src/pages'
  expect(items[0].querySelector('.quick-open-relpath')?.textContent).toBe('.')
  expect(items[1].querySelector('.quick-open-relpath')?.textContent).toBe('src/pages')

  // ArrowDown moves selection to second item, Enter opens it and closes modal
  await act(async () => {
    input.dispatchEvent(new dom.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }) as unknown as Event)
  })
  expect(items[1].classList.contains('active')).toBe(true)

  await act(async () => {
    input.dispatchEvent(new dom.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }) as unknown as Event)
  })
  expect(selected.map((n) => n.path)).toEqual(['Files/promo/src/pages/nav.ts'])
  expect(closed).toBe(1)
})

test('QuickOpenModal prompts opt-in deep search on X-Vmd-Search-Truncated without auto-triggering', async () => {
  const urls: string[] = []
  globalThis.fetch = (async (input: string) => {
    urls.push(input)
    const isDeep = new URL(input, 'http://x').searchParams.get('deep') === '1'
    if (!isDeep) {
      return new Response(JSON.stringify([]), {
        status: 200,
        headers: { 'X-Vmd-Search-Truncated': 'depth' },
      })
    }
    return new Response(JSON.stringify([
      { filePath: 'd1/d2/d3/d4/d5/deep.ts', fileName: 'deep.ts', matches: [] },
    ]), { status: 200 })
  }) as typeof fetch

  await act(async () => {
    render(h(QuickOpenModal, {
      open: true,
      onClose: () => {},
      onSelectFile: () => {},
      showHidden: false,
      relativePoint: null,
      dirName: 'root',
    }), container)
  })

  const input = dom.document.querySelector('[data-testid="quick-open-input"]') as HTMLInputElement
  await act(async () => {
    input.value = 'deep'
    input.dispatchEvent(new dom.Event('input', { bubbles: true }) as unknown as Event)
  })
  await act(async () => { await new Promise((r) => setTimeout(r, 200)) })

  // Should NOT have auto-triggered deep search
  expect(urls).toHaveLength(1)
  expect(urls[0]).not.toContain('deep=1')

  const deepBtn = dom.document.querySelector('[data-testid="quick-open-deep-btn"]') as HTMLButtonElement
  expect(deepBtn).toBeTruthy()

  await act(async () => {
    deepBtn.click()
  })
  await act(async () => { await new Promise((r) => setTimeout(r, 200)) })

  expect(urls).toHaveLength(2)
  expect(urls[1]).toContain('deep=1')
  const items = [...dom.document.querySelectorAll('[data-testid="quick-open-item"]')]
  expect(items).toHaveLength(1)
  expect(items[0].getAttribute('data-path')).toBe('d1/d2/d3/d4/d5/deep.ts')
})

test('QuickOpenModal uses configured searchMaxDepth in query and UI prompt', async () => {
  setPref('searchMaxDepth', 6)
  const urls: string[] = []
  globalThis.fetch = (async (input: string) => {
    urls.push(input)
    return new Response(JSON.stringify([]), {
      status: 200,
      headers: { 'X-Vmd-Search-Truncated': 'depth' },
    })
  }) as typeof fetch

  await act(async () => {
    render(h(QuickOpenModal, {
      open: true,
      onClose: () => {},
      onSelectFile: () => {},
      showHidden: false,
      relativePoint: null,
      dirName: 'root',
    }), container)
  })

  expect(dom.document.querySelector('[data-testid="quick-open-list"]')?.textContent).toContain('默认搜索前 6 层')

  const input = dom.document.querySelector('[data-testid="quick-open-input"]') as HTMLInputElement
  await act(async () => {
    input.value = 'missing'
    input.dispatchEvent(new dom.Event('input', { bubbles: true }) as unknown as Event)
  })
  await act(async () => { await new Promise((r) => setTimeout(r, 200)) })

  const parsed = new URL(urls[0], 'http://x')
  expect(parsed.searchParams.get('maxDepth')).toBe('6')
  expect(dom.document.querySelector('[data-testid="quick-open-list"]')?.textContent).toContain('前 6 层未找到匹配文件')
})

test('QuickOpenModal suppresses browser autofill and highlights cross-path fuzzy matches', async () => {
  globalThis.fetch = (async () =>
    new Response(JSON.stringify([
      { filePath: 'a/b/c', fileName: 'c', matches: [] },
    ]), { status: 200 })) as typeof fetch

  await act(async () => {
    render(h(QuickOpenModal, {
      open: true,
      onClose: () => {},
      onSelectFile: () => {},
      showHidden: false,
      relativePoint: null,
      dirName: 'root',
    }), container)
  })

  const input = dom.document.querySelector('[data-testid="quick-open-input"]') as HTMLInputElement
  expect(input.getAttribute('autocomplete')).toBe('off')
  expect(input.getAttribute('aria-autocomplete')).toBe('none')

  await act(async () => {
    input.value = 'ac'
    input.dispatchEvent(new dom.Event('input', { bubbles: true }) as unknown as Event)
  })
  await act(async () => { await new Promise((r) => setTimeout(r, 200)) })

  const item = dom.document.querySelector('[data-testid="quick-open-item"]') as HTMLElement
  expect(item).toBeTruthy()
  expect(item.querySelector('.quick-open-name mark')?.textContent).toBe('c')
  expect(item.querySelector('.quick-open-relpath mark')?.textContent).toBe('a')
})
