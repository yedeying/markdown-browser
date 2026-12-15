import { afterEach, beforeEach, expect, mock, test } from 'bun:test'
import { h, render } from 'preact'
import { act } from 'preact/test-utils'
import { Window } from 'happy-dom'
import { EditorView } from '@codemirror/view'
import { getMdDraft, setMdDraft } from '../utils/mdDraft.js'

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
  delete (globalThis as Partial<typeof globalThis>).localStorage
  delete (globalThis as Partial<typeof globalThis>).navigator
  delete (globalThis as Partial<typeof globalThis>).document
  delete (globalThis as Partial<typeof globalThis>).window
  delete (globalThis as Partial<typeof globalThis>).requestAnimationFrame
  delete (globalThis as Partial<typeof globalThis>).cancelAnimationFrame
})

test('markdown supports preview, headerless split view, and pure edit mode', async () => {
  await act(async () => render(h(ContentArea, {
    filePath: 'docs/readme.md',
    content: '# Hello\n\nworld',
    contentReady: true,
    loading: false,
    error: null,
    theme: 'light',
    onSave: async () => true,
  }), container))

  const previewBtn = container.querySelector('[data-testid="md-mode-preview"]') as HTMLButtonElement
  const splitBtn = container.querySelector('[data-testid="md-mode-split"]') as HTMLButtonElement
  const editBtn = container.querySelector('[data-testid="md-mode-edit"]') as HTMLButtonElement
  expect(previewBtn).toBeTruthy()
  expect(splitBtn).toBeTruthy()
  expect(editBtn).toBeTruthy()
  expect(previewBtn.textContent).toBe('预览')
  expect(splitBtn.textContent).toBe('分栏')
  expect(editBtn.textContent).toBe('编辑')

  // Switch to split view -> no pane headers ("Markdown 源码" / "实时预览")
  await act(async () => { splitBtn.click() })
  expect(container.querySelector('.editor-view')).toBeTruthy()
  expect(container.querySelector('.pane-header')).toBeNull()
  expect(container.textContent).not.toContain('Markdown 源码')
  expect(container.textContent).not.toContain('实时预览')

  // Switch to pure edit mode -> renders .code-only-view without split preview
  await act(async () => { editBtn.click() })
  expect(container.querySelector('.code-only-view')).toBeTruthy()
  expect(container.querySelector('.editor-view')).toBeNull()
  expect(container.querySelector('.preview-pane')).toBeNull()
})

test('markdown autosaves draft to localStorage without overriding disk until manual save', async () => {
  const savedCalls: Array<{ path: string; text: string }> = []
  let diskContent = '# Original'

  const renderDoc = (content: string) => h(ContentArea, {
    filePath: 'docs/draft.md',
    content,
    contentReady: true,
    loading: false,
    error: null,
    theme: 'light',
    onSave: async (path: string, text: string) => {
      savedCalls.push({ path, text })
      diskContent = text
      return true
    },
  })

  await act(async () => render(renderDoc(diskContent), container))
  await act(async () => {
    (container.querySelector('[data-testid="md-mode-edit"]') as HTMLButtonElement).click()
  })

  const cmEl = container.querySelector('.cm-editor') as HTMLElement
  const cmView = EditorView.findFromDOM(cmEl)
  expect(cmView).toBeTruthy()

  // Edit content -> autosaves to localStorage without calling onSave
  await act(async () => {
    cmView!.dispatch({
      changes: { from: 0, to: cmView!.state.doc.length, insert: '# Local Draft' },
    })
  })
  expect(savedCalls).toHaveLength(0)
  expect(getMdDraft('docs/draft.md')).toBe('# Local Draft')
  expect(container.querySelector('[data-testid="file-save-btn"]')).toBeTruthy()

  // Unmount & reopen with unchanged disk content -> restores draft from localStorage
  await act(async () => render(null, container))
  await act(async () => render(renderDoc(diskContent), container))

  const saveBtn = container.querySelector('[data-testid="file-save-btn"]') as HTMLButtonElement
  expect(saveBtn).toBeTruthy()
  // Switching to preview also reflects restored draft without overwriting disk
  expect(container.querySelector('.markdown-body')?.textContent).toContain('Local Draft')
  expect(savedCalls).toHaveLength(0)

  // Manual save commits to disk & clears localStorage draft
  await act(async () => { saveBtn.click() })
  expect(savedCalls).toEqual([{ path: 'docs/draft.md', text: '# Local Draft' }])
  expect(getMdDraft('docs/draft.md')).toBeNull()

  // Re-render with updated disk content clears unsaved button
  await act(async () => render(renderDoc(diskContent), container))
  expect(container.querySelector('[data-testid="file-save-btn"]')).toBeNull()

  // Pre-seeded draft equal to disk is ignored/cleaned
  setMdDraft('docs/draft.md', diskContent)
  await act(async () => render(null, container))
  await act(async () => render(renderDoc(diskContent), container))
  expect(container.querySelector('[data-testid="file-save-btn"]')).toBeNull()
})
