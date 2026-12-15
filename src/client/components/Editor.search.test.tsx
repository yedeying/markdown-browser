import { afterEach, beforeEach, expect, test } from 'bun:test'
import { h, render } from 'preact'
import { act } from 'preact/test-utils'
import { Window } from 'happy-dom'
import Editor from './Editor.js'

let dom: Window
let container: HTMLElement

beforeEach(() => {
  dom = new Window()
  ;(globalThis as unknown as { window: Window }).window = dom
  ;(globalThis as unknown as { document: Document }).document = dom.document as unknown as Document
  ;(globalThis as unknown as { navigator: Navigator }).navigator = dom.navigator as unknown as Navigator
  ;(globalThis as unknown as { HTMLElement: typeof HTMLElement }).HTMLElement = dom.HTMLElement as unknown as typeof HTMLElement
  ;(globalThis as unknown as { Node: typeof Node }).Node = dom.Node as unknown as typeof Node
  ;(globalThis as unknown as { MutationObserver: typeof MutationObserver }).MutationObserver =
    dom.MutationObserver as unknown as typeof MutationObserver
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
  delete (globalThis as Partial<typeof globalThis>).MutationObserver
  delete (globalThis as Partial<typeof globalThis>).Node
  delete (globalThis as Partial<typeof globalThis>).HTMLElement
  delete (globalThis as Partial<typeof globalThis>).document
  delete (globalThis as Partial<typeof globalThis>).window
  delete (globalThis as Partial<typeof globalThis>).navigator
  delete (globalThis as Partial<typeof globalThis>).requestAnimationFrame
  delete (globalThis as Partial<typeof globalThis>).cancelAnimationFrame
})

test('Cmd/Ctrl+F opens Find Bar and searches entire document including off-screen bottom lines', async () => {
  const filler = Array.from({ length: 300 }, (_, i) => `line ${i}: filler content`).join('\n')
  const doc = `NeedleTop NeedleBoth\n${filler}\nBottom NeedleBoth needleboth`

  await act(async () => {
    render(h(Editor, { value: doc, theme: 'light', language: 'plaintext', readOnly: true }), container)
  })

  // Hijack Cmd/Ctrl+F
  await act(async () => {
    dom.dispatchEvent(new dom.KeyboardEvent('keydown', {
      key: 'f',
      metaKey: true,
      bubbles: true,
      cancelable: true,
    }) as unknown as Event)
  })

  const bar = container.querySelector('[data-testid="editor-find-bar"]')
  expect(bar).toBeTruthy()

  const input = container.querySelector('[data-testid="editor-find-input"]') as HTMLInputElement
  expect(input).toBeTruthy()

  // Search case-insensitively across all 300+ lines
  await act(async () => {
    input.value = 'NeedleBoth'
    input.dispatchEvent(new dom.Event('input', { bubbles: true }) as unknown as Event)
  })

  const countEl = container.querySelector('[data-testid="editor-find-count"]') as HTMLElement
  expect(countEl.textContent).toBe('1 / 3')

  // Next / Prev navigation wraps across all matches
  const nextBtn = container.querySelector('[data-testid="editor-find-next"]') as HTMLButtonElement
  const prevBtn = container.querySelector('[data-testid="editor-find-prev"]') as HTMLButtonElement
  await act(async () => { nextBtn.click() })
  expect(countEl.textContent).toBe('2 / 3')
  await act(async () => { nextBtn.click() })
  expect(countEl.textContent).toBe('3 / 3')
  await act(async () => { prevBtn.click() })
  expect(countEl.textContent).toBe('2 / 3')

  // Toggle case-sensitive
  const caseBtn = container.querySelector('[data-testid="editor-find-case"]') as HTMLButtonElement
  await act(async () => { caseBtn.click() })
  expect(countEl.textContent).toBe('1 / 2')

  // Escape closes Find Bar
  await act(async () => {
    input.dispatchEvent(new dom.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }) as unknown as Event)
  })
  expect(container.querySelector('[data-testid="editor-find-bar"]')).toBeNull()
})
