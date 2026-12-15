import { afterEach, beforeEach, expect, test } from 'bun:test'
import { h, render } from 'preact'
import { act } from 'preact/test-utils'
import { Window } from 'happy-dom'
import type { FileNode } from '../../types.js'
import FolderColumnView from './FolderColumnView.js'
import FolderListView from './FolderListView.js'
import FolderGridView from './FolderGridView.js'
import FolderMasonryView from './FolderMasonryView.js'
import FileTree from './FileTree.js'
import type { SelectionProps } from './FolderView.js'

let dom: Window
let container: HTMLElement

const file = (path: string): FileNode => ({
  name: path.split('/').pop()!,
  type: 'file',
  path,
  size: '1K',
})

const folder = (path: string, children?: FileNode[]): FileNode => ({
  name: path.split('/').pop()!,
  type: 'folder',
  path,
  children,
})

const noopSelection: SelectionProps = {
  selectedPaths: new Set(),
  selectionMode: false,
  onToggleSelect: () => {},
  onEnterSelectionMode: () => {},
  onClearSelection: () => {},
  onContextMenu: () => {},
  onLongPress: () => {},
}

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
  delete (globalThis as Partial<typeof globalThis>).localStorage
  delete (globalThis as Partial<typeof globalThis>).HTMLElement
  delete (globalThis as Partial<typeof globalThis>).document
  delete (globalThis as Partial<typeof globalThis>).window
  delete (globalThis as Partial<typeof globalThis>).navigator
  delete (globalThis as Partial<typeof globalThis>).requestAnimationFrame
  delete (globalThis as Partial<typeof globalThis>).cancelAnimationFrame
})

function dblClick(el: Element | null) {
  expect(el).toBeTruthy()
  act(() => {
    el!.dispatchEvent(new dom.MouseEvent('dblclick', { bubbles: true, cancelable: true }) as unknown as Event)
  })
}

test('FolderColumnView opens full file view on double-click of file, ignoring folders', () => {
  const f = file('docs/readme.md')
  const d = folder('docs/sub', [])
  const root = folder('docs', [d, f])
  const openedFull: FileNode[] = []

  act(() => render(h(FolderColumnView, {
    rootNode: root,
    tree: [root],
    onFileSelect: () => {},
    onOpenFull: (n: FileNode) => openedFull.push(n),
    theme: 'light',
    onContextMenu: () => {},
    onLongPress: () => {},
  }), container))

  dblClick(container.querySelector('.folder-column-row[data-path="docs/sub"]'))
  expect(openedFull).toHaveLength(0)

  dblClick(container.querySelector('.folder-column-row[data-path="docs/readme.md"]'))
  expect(openedFull.map((n) => n.path)).toEqual(['docs/readme.md'])
})

test('FolderListView and FolderGridView invoke onOpenFile on file double-click only', () => {
  const f = file('docs/note.md')
  const d = folder('docs/sub', [])
  const opened: FileNode[] = []

  act(() => render(h(FolderListView, {
    nodes: [d, f],
    currentPath: null,
    onSelect: () => {},
    onOpenFile: (n: FileNode) => opened.push(n),
    selectionProps: noopSelection,
    sortField: 'name',
    sortOrder: 'asc',
    onSortChange: () => {},
  }), container))

  dblClick(container.querySelector('.folder-list-row[data-path="docs/sub"]'))
  dblClick(container.querySelector('.folder-list-row[data-path="docs/note.md"]'))
  expect(opened.map((n) => n.path)).toEqual(['docs/note.md'])

  opened.length = 0
  act(() => render(h(FolderGridView, {
    nodes: [d, f],
    cardSize: 'm',
    currentPath: null,
    onSelect: () => {},
    onOpenFile: (n: FileNode) => opened.push(n),
    selectionProps: noopSelection,
  }), container))

  dblClick(container.querySelector('.folder-card[data-path="docs/sub"]'))
  dblClick(container.querySelector('.folder-card[data-path="docs/note.md"]'))
  expect(opened.map((n) => n.path)).toEqual(['docs/note.md'])
})

test('FolderMasonryView and FileTree invoke onOpenFile on file double-click', async () => {
  const OrigImage = (globalThis as { Image?: typeof Image }).Image
  const OrigRO = (globalThis as { ResizeObserver?: typeof ResizeObserver }).ResizeObserver
  class FakeImage {
    onload: ((ev?: Event) => void) | null = null
    onerror: ((ev?: Event) => void) | null = null
    naturalWidth = 16
    naturalHeight = 9
    set src(_v: string) {
      queueMicrotask(() => this.onload?.())
    }
  }
  class FakeRO {
    cb: ResizeObserverCallback
    constructor(cb: ResizeObserverCallback) { this.cb = cb }
    observe(target: Element) {
      Object.defineProperty(target, 'clientWidth', { configurable: true, get: () => 900 })
      this.cb([], this as unknown as ResizeObserver)
    }
    disconnect() {}
    unobserve() {}
  }
  ;(globalThis as unknown as { Image: typeof FakeImage }).Image = FakeImage
  ;(globalThis as unknown as { ResizeObserver: typeof FakeRO }).ResizeObserver = FakeRO

  try {
    const f = file('docs/photo.png')
    const d = folder('docs/album', [])
    const opened: FileNode[] = []

    await act(async () => render(h(FolderMasonryView, {
      nodes: [d, f],
      currentPath: null,
      onSelect: () => {},
      onOpenFile: (n: FileNode) => opened.push(n),
      selectionProps: noopSelection,
      coverLoader: async () => 1,
    }), container))
    await act(async () => { await new Promise((r) => setTimeout(r, 20)) })

    const imgTile = container.querySelector('.masonry-tile[data-path="docs/photo.png"]:not(.is-skeleton)')
    expect(imgTile).toBeTruthy()
    dblClick(imgTile)
    expect(opened.map((n) => n.path)).toEqual(['docs/photo.png'])

    opened.length = 0
    const treeFile = file('docs/guide.md')
    act(() => render(h(FileTree, {
      nodes: [treeFile],
      currentPath: null,
      onSelect: () => {},
      onOpenFile: (n: FileNode) => opened.push(n),
    }), container))

    dblClick(container.querySelector('[data-testid="tree-node-docs-guide.md"]'))
    expect(opened.map((n) => n.path)).toEqual(['docs/guide.md'])
  } finally {
    if (OrigImage) (globalThis as unknown as { Image: typeof Image }).Image = OrigImage
    else delete (globalThis as Partial<typeof globalThis>).Image
    if (OrigRO) (globalThis as unknown as { ResizeObserver: typeof ResizeObserver }).ResizeObserver = OrigRO
    else delete (globalThis as Partial<typeof globalThis>).ResizeObserver
  }
})
