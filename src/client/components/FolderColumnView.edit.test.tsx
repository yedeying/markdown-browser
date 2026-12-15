import { afterEach, beforeEach, expect, mock, test } from 'bun:test'
import { h, render } from 'preact'
import { act } from 'preact/test-utils'
import { Window } from 'happy-dom'
import { EditorView } from '@codemirror/view'
import type { FileNode } from '../../types.js'
import { getMdDraft } from '../utils/mdDraft.js'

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

const { default: FolderColumnView } = await import('./FolderColumnView.js')

let dom: Window
let container: HTMLElement
const realFetch = globalThis.fetch

const filesContent: Record<string, string> = {
  'docs/note.md': '# Heading\n\nbody text',
  'docs/app.ts': 'const a = 1\n',
}

const tree: FileNode[] = [
  {
    name: 'docs',
    type: 'folder',
    path: 'docs',
    children: [
      { name: 'note.md', type: 'file', path: 'docs/note.md' },
      { name: 'app.ts', type: 'file', path: 'docs/app.ts' },
      { name: 'pic.png', type: 'file', path: 'docs/pic.png' },
    ],
  },
]

const rootNode = tree[0]
const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 10)) })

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

  globalThis.fetch = (async (input: string) => {
    const rawPath = decodeURIComponent(new URL(input, 'http://localhost:8888').pathname.replace(/^\/api\/file\//, ''))
    return new Response(filesContent[rawPath] ?? '', { status: 200 })
  }) as typeof fetch

  container = dom.document.createElement('div') as unknown as HTMLElement
  dom.document.body.appendChild(container)
})

afterEach(() => {
  act(() => render(null, container))
  dom.close()
  globalThis.fetch = realFetch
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

test('column preview edit toggle for markdown switches between preview-only and text-only editor and autosaves draft', async () => {
  const saves: Array<{ path: string; text: string }> = []
  await act(async () => render(h(FolderColumnView, {
    rootNode,
    tree,
    onFileSelect: () => {},
    theme: 'light',
    onContextMenu: () => {},
    onLongPress: () => {},
    onSaveFile: async (path, text) => {
      saves.push({ path, text })
      filesContent[path] = text
      return true
    },
  }), container))

  const mdRow = container.querySelector('[data-path="docs/note.md"]') as HTMLElement
  await act(async () => { mdRow.click() })
  await flush()

  // Preview only initially; edit button placed directly to the left of expand button
  expect(container.querySelector('.col-preview-md')).toBeTruthy()
  expect(container.querySelector('[data-testid="col-preview-editor"]')).toBeNull()

  const editBtn = container.querySelector('[data-testid="col-preview-edit-toggle"]') as HTMLButtonElement
  const expandBtn = container.querySelector('[data-testid="col-preview-open-full"]') as HTMLButtonElement
  expect(editBtn).toBeTruthy()
  expect(expandBtn).toBeTruthy()
  expect(editBtn.nextElementSibling).toBe(expandBtn)
  expect(editBtn.classList.contains('active')).toBe(false)

  // Enter edit mode -> button highlighted, markdown preview replaced by text-only editor
  await act(async () => { editBtn.click() })
  expect(editBtn.classList.contains('active')).toBe(true)
  expect(editBtn.getAttribute('aria-pressed')).toBe('true')
  expect(container.querySelector('.col-preview-md')).toBeNull()
  expect(container.querySelector('[data-testid="col-preview-editor"]')).toBeTruthy()

  const cmEl = container.querySelector('[data-testid="col-preview-editor"] .cm-editor') as HTMLElement
  const cmView = EditorView.findFromDOM(cmEl)
  await act(async () => {
    cmView!.dispatch({
      changes: { from: 0, to: cmView!.state.doc.length, insert: '# Edited in column' },
    })
  })
  expect(saves).toHaveLength(0)
  expect(getMdDraft('docs/note.md')).toBe('# Edited in column')

  // Click again to cancel edit mode -> highlight cleared, restores preview
  await act(async () => { editBtn.click() })
  expect(editBtn.classList.contains('active')).toBe(false)
  expect(container.querySelector('.col-preview-md')).toBeTruthy()
  expect(container.querySelector('[data-testid="col-preview-editor"]')).toBeNull()

  // Re-enter edit mode -> restores draft and allows manual save
  await act(async () => { editBtn.click() })
  const saveBtn = container.querySelector('[data-testid="col-preview-save"]') as HTMLButtonElement
  expect(saveBtn).toBeTruthy()
  await act(async () => { saveBtn.click() })
  await flush()
  expect(saves).toEqual([{ path: 'docs/note.md', text: '# Edited in column' }])
  expect(getMdDraft('docs/note.md')).toBeNull()
})

test('column preview edit toggle works for plain code/text files and hides for non-text files', async () => {
  const saves: Array<{ path: string; text: string }> = []
  await act(async () => render(h(FolderColumnView, {
    rootNode,
    tree,
    onFileSelect: () => {},
    theme: 'light',
    onContextMenu: () => {},
    onLongPress: () => {},
    onSaveFile: async (path, text) => {
      saves.push({ path, text })
      return true
    },
  }), container))

  const tsRow = container.querySelector('[data-path="docs/app.ts"]') as HTMLElement
  await act(async () => { tsRow.click() })
  await flush()

  const editBtn = container.querySelector('[data-testid="col-preview-edit-toggle"]') as HTMLButtonElement
  expect(editBtn).toBeTruthy()
  await act(async () => { editBtn.click() })
  expect(editBtn.classList.contains('active')).toBe(true)

  const cmEl = container.querySelector('[data-testid="col-preview-editor"] .cm-editor') as HTMLElement
  const cmView = EditorView.findFromDOM(cmEl)
  await act(async () => {
    cmView!.dispatch({
      changes: { from: 0, to: cmView!.state.doc.length, insert: 'const a = 42\n' },
    })
  })

  const saveBtn = container.querySelector('[data-testid="col-preview-save"]') as HTMLButtonElement
  expect(saveBtn).toBeTruthy()
  await act(async () => { saveBtn.click() })
  await flush()
  expect(saves).toEqual([{ path: 'docs/app.ts', text: 'const a = 42\n' }])

  // Image file does not show edit toggle
  const imgRow = container.querySelector('[data-path="docs/pic.png"]') as HTMLElement
  await act(async () => { imgRow.click() })
  await flush()
  expect(container.querySelector('[data-testid="col-preview-edit-toggle"]')).toBeNull()
})
