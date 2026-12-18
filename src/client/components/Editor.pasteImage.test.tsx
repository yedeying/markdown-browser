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

function makePasteEvent(file: File | null): Event {
  const evt = new dom.Event('paste', { bubbles: true, cancelable: true }) as unknown as Event
  const clipboardData = file
    ? {
        items: [{ kind: 'file', type: file.type, getAsFile: () => file }],
        files: [file],
      }
    : { items: [], files: [] }
  Object.defineProperty(evt, 'clipboardData', { value: clipboardData })
  return evt
}

test('Markdown Editor intercepts pasted image, uploads via onPasteImage, and inserts relative asset syntax', async () => {
  const pastedFiles: File[] = []
  const changes: string[] = []

  await act(async () => {
    render(h(Editor, {
      value: '# Title\n',
      theme: 'light',
      language: 'markdown',
      onChange: (v) => changes.push(v),
      onPasteImage: async (file) => {
        pastedFiles.push(file)
        return './assets/0123456789abcdef.png'
      },
    }), container)
  })

  const cmContent = container.querySelector('.cm-content') as HTMLElement
  expect(cmContent).toBeTruthy()

  const png = new dom.File([new Uint8Array([1, 2, 3])], 'clip.png', { type: 'image/png' }) as unknown as File
  const pasteEvt = makePasteEvent(png)
  await act(async () => {
    cmContent.dispatchEvent(pasteEvt)
    await new Promise((r) => setTimeout(r, 10))
  })

  expect(pastedFiles).toHaveLength(1)
  expect(changes.at(-1)).toContain('![](./assets/0123456789abcdef.png)')
})

test('non-markdown or readOnly Editor ignores image paste handler', async () => {
  let called = 0
  const png = new dom.File([new Uint8Array([1, 2, 3])], 'clip.png', { type: 'image/png' }) as unknown as File

  // Plaintext mode
  await act(async () => {
    render(h(Editor, {
      value: 'const x = 1',
      theme: 'light',
      language: 'typescript',
      onPasteImage: async () => { called++; return './assets/x.png' },
    }), container)
  })
  await act(async () => {
    (container.querySelector('.cm-content') as HTMLElement).dispatchEvent(makePasteEvent(png))
    await new Promise((r) => setTimeout(r, 10))
  })
  expect(called).toBe(0)

  // readOnly markdown mode
  await act(async () => {
    render(h(Editor, {
      value: '# ReadOnly',
      theme: 'light',
      language: 'markdown',
      readOnly: true,
      onPasteImage: async () => { called++; return './assets/x.png' },
    }), container)
  })
  await act(async () => {
    (container.querySelector('.cm-content') as HTMLElement).dispatchEvent(makePasteEvent(png))
    await new Promise((r) => setTimeout(r, 10))
  })
  expect(called).toBe(0)
})
