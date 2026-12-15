import { afterEach, beforeEach, expect, test } from 'bun:test'
import { h, render } from 'preact'
import { useState } from 'preact/hooks'
import { act } from 'preact/test-utils'
import { Window } from 'happy-dom'
import type { FileNode, SearchResult } from '../../types.js'
import Sidebar from './Sidebar.js'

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

const sampleTree: FileNode[] = [
  folder('outer', [file('outer/readme.md')]),
  folder('work', [
    folder('work/sub', [file('work/sub/deep.ts')]),
    file('work/index.ts'),
  ]),
]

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

function menuLabels(): string[] {
  return [...dom.document.querySelectorAll('.ctx-menu .ctx-item span')].map((el) => el.textContent || '')
}

function clickMenuItem(label: string) {
  const item = [...dom.document.querySelectorAll('.ctx-menu .ctx-item')].find(
    (el) => el.querySelector('span')?.textContent === label,
  ) as HTMLElement | undefined
  expect(item).toBeDefined()
  act(() => {
    item!.click()
  })
}

test('right-clicking folder sets single-level anchor and clear button restores full tree', () => {
  function Harness() {
    const [relativePoint, setRelativePoint] = useState<string | null>(null)
    return h(Sidebar, {
      tree: sampleTree,
      currentPath: null,
      onSelect: () => {},
      query: '',
      onQueryChange: () => {},
      searchType: 'name',
      onTypeChange: () => {},
      searchResults: null,
      searchLoading: false,
      dirName: 'root',
      showHidden: false,
      onToggleShowHidden: () => {},
      relativePoint,
      onSetRelativePoint: (p: string) => setRelativePoint(p),
      onClearRelativePoint: () => setRelativePoint(null),
    })
  }

  act(() => render(h(Harness, {}), container))

  const workRow = container.querySelector('[data-testid="tree-node-work"]') as HTMLElement
  expect(workRow).toBeTruthy()

  // Right-click folder -> shows "设为锚点" + column-view actions
  act(() => {
    workRow.dispatchEvent(new dom.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 20, clientY: 20 }) as unknown as Event)
  })
  expect(menuLabels()).toEqual([
    '打开文件夹',
    '设为锚点',
    '下载',
    '新建文件夹',
    '新建文件',
    '重命名',
    '复制',
    '剪切',
    '粘贴',
    '分享',
    '删除',
  ])

  // Click "设为锚点" -> switches base to work, hides outer
  clickMenuItem('设为锚点')
  expect(container.querySelector('[data-testid="tree-node-outer"]')).toBeNull()
  expect(container.querySelector('[data-testid="tree-node-work-index.ts"]')).toBeTruthy()
  const clearBtn = container.querySelector('[data-testid="sidebar-clear-anchor"]') as HTMLElement
  expect(clearBtn).toBeTruthy()
  expect(container.querySelector('.sidebar-root-row')?.textContent).toContain('work')

  // Setting anchor on nested folder replaces existing anchor (single-level)
  const subRow = container.querySelector('[data-testid="tree-node-work-sub"]') as HTMLElement
  act(() => {
    subRow.dispatchEvent(new dom.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 20, clientY: 20 }) as unknown as Event)
  })
  clickMenuItem('设为锚点')
  expect(container.querySelector('.sidebar-root-row')?.textContent).toContain('sub')
  expect(container.querySelector('[data-testid="tree-node-work-index.ts"]')).toBeNull()
  expect(container.querySelector('[data-testid="tree-node-work-sub-deep.ts"]')).toBeTruthy()

  // Clicking clear button restores root tree
  act(() => {
    (container.querySelector('[data-testid="sidebar-clear-anchor"]') as HTMLElement).click()
  })
  expect(container.querySelector('[data-testid="sidebar-clear-anchor"]')).toBeNull()
  expect(container.querySelector('[data-testid="tree-node-outer"]')).toBeTruthy()
  expect(container.querySelector('[data-testid="tree-node-work"]')).toBeTruthy()
})

test('right-clicking file omits anchor option and search results render flat even when tree is collapsed', () => {
  const collapsedTree: FileNode[] = [folder('work')] // children not loaded/expanded
  const results: SearchResult[] = [
    { filePath: 'work/sub/deep.ts', fileName: 'deep.ts', matches: [{ lineNumber: 12, lineContent: 'const x = 1' }] },
  ]
  const selected: FileNode[] = []

  // First test file context menu
  act(() => render(h(Sidebar, {
    tree: sampleTree,
    currentPath: null,
    onSelect: (n: FileNode) => selected.push(n),
    query: '',
    onQueryChange: () => {},
    searchType: 'name',
    onTypeChange: () => {},
    searchResults: null,
    searchLoading: false,
    dirName: 'root',
    showHidden: false,
    onToggleShowHidden: () => {},
    relativePoint: 'work',
  }), container))

  const fileRow = container.querySelector('[data-testid="tree-node-work-index.ts"]') as HTMLElement
  act(() => {
    fileRow.dispatchEvent(new dom.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 10, clientY: 10 }) as unknown as Event)
  })
  const labels = menuLabels()
  expect(labels).not.toContain('设为锚点')
  expect(labels).toEqual(['打开文件', '下载', '重命名', '复制', '剪切', '粘贴', '分享', '删除'])

  // Close menu and render with active search query on collapsed tree
  act(() => render(h(Sidebar, {
    tree: collapsedTree,
    currentPath: null,
    onSelect: (n: FileNode) => selected.push(n),
    query: 'deep',
    onQueryChange: () => {},
    searchType: 'content',
    onTypeChange: () => {},
    searchResults: results,
    searchLoading: false,
    dirName: 'root',
    showHidden: false,
    onToggleShowHidden: () => {},
    relativePoint: 'work',
  }), container))

  const list = container.querySelector('[data-testid="search-results-list"]')
  expect(list).toBeTruthy()
  const items = [...container.querySelectorAll('[data-testid="search-result-item"]')]
  expect(items).toHaveLength(1)
  expect(items[0].textContent).toContain('deep.ts')
  expect(items[0].textContent).toContain('sub')
  expect(items[0].textContent).toContain('L12: const x = 1')

  act(() => {
    (items[0] as HTMLElement).click()
  })
  expect(selected).toHaveLength(1)
  expect(selected[0].path).toBe('work/sub/deep.ts')
})

test('shows outside-anchor banner when currentPath is outside relativePoint and clears anchor on click', () => {
  let cleared = 0
  act(() => render(h(Sidebar, {
    tree: sampleTree,
    currentPath: 'outer/readme.md',
    onSelect: () => {},
    query: '',
    onQueryChange: () => {},
    searchType: 'name',
    onTypeChange: () => {},
    searchResults: null,
    searchLoading: false,
    dirName: 'root',
    showHidden: false,
    onToggleShowHidden: () => {},
    relativePoint: 'work',
    onClearRelativePoint: () => { cleared++ },
  }), container))

  const banner = container.querySelector('[data-testid="sidebar-outside-anchor"]') as HTMLElement
  expect(banner).toBeTruthy()
  expect(banner.textContent).toContain('当前位置在锚点外')

  const clearAction = banner.querySelector('.sidebar-outside-anchor-btn') as HTMLElement
  act(() => {
    clearAction.click()
  })
  expect(cleared).toBe(1)

  // Inside anchor: no outside-anchor banner
  act(() => render(h(Sidebar, {
    tree: sampleTree,
    currentPath: 'work/index.ts',
    onSelect: () => {},
    query: '',
    onQueryChange: () => {},
    searchType: 'name',
    onTypeChange: () => {},
    searchResults: null,
    searchLoading: false,
    dirName: 'root',
    showHidden: false,
    onToggleShowHidden: () => {},
    relativePoint: 'work',
  }), container))
  expect(container.querySelector('[data-testid="sidebar-outside-anchor"]')).toBeNull()
})

test('adds ctx-target class while context menu is open and removes it on close', () => {
  act(() => render(h(Sidebar, {
    tree: sampleTree,
    currentPath: null,
    onSelect: () => {},
    query: '',
    onQueryChange: () => {},
    searchType: 'name',
    onTypeChange: () => {},
    searchResults: null,
    searchLoading: false,
    dirName: 'root',
    showHidden: false,
    onToggleShowHidden: () => {},
  }), container))

  const workRow = container.querySelector('[data-testid="tree-node-work"]') as HTMLElement
  expect(workRow.classList.contains('ctx-target')).toBe(false)

  act(() => {
    workRow.dispatchEvent(new dom.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 20, clientY: 20 }) as unknown as Event)
  })
  expect(workRow.classList.contains('ctx-target')).toBe(true)

  const overlay = dom.document.querySelector('.ctx-overlay') as HTMLElement
  expect(overlay).toBeTruthy()
  act(() => {
    overlay.dispatchEvent(new dom.MouseEvent('click', { bubbles: true, button: 0 }) as unknown as Event)
  })
  expect(workRow.classList.contains('ctx-target')).toBe(false)
})

test('pins anchor/root row inside .sidebar-tree-pin outside scrollable .file-list and prompts opt-in deep search', () => {
  let deepTriggered = 0
  act(() => render(h(Sidebar, {
    tree: sampleTree,
    currentPath: null,
    onSelect: () => {},
    query: 'missing-deep',
    onQueryChange: () => {},
    searchType: 'name',
    onTypeChange: () => {},
    searchResults: [],
    searchLoading: false,
    searchTruncatedByDepth: true,
    searchDeepMode: false,
    onDeepSearch: () => { deepTriggered++ },
    dirName: 'root',
    showHidden: false,
    onToggleShowHidden: () => {},
    relativePoint: 'work',
  }), container))

  const pin = container.querySelector('.sidebar-tree-pin')
  const fileList = container.querySelector('.file-list')
  const rootRow = container.querySelector('.sidebar-root-row')
  expect(pin).toBeTruthy()
  expect(fileList).toBeTruthy()
  expect(rootRow).toBeTruthy()
  expect(pin!.contains(rootRow!)).toBe(true)
  expect(fileList!.contains(rootRow!)).toBe(false)

  const deepBtn = container.querySelector('[data-testid="search-deep-btn"]') as HTMLElement
  expect(deepBtn).toBeTruthy()
  expect(deepBtn.textContent).toContain('深搜全部目录')
  expect(deepTriggered).toBe(0)

  act(() => {
    deepBtn.click()
  })
  expect(deepTriggered).toBe(1)
})

test('shows outside-anchor banner immediately for root or outside URL even while tree is loading', () => {
  for (const currentPath of ['', 'outer/readme.md']) {
    act(() => render(h(Sidebar, {
      tree: [],
      currentPath,
      onSelect: () => {},
      query: '',
      onQueryChange: () => {},
      searchType: 'name',
      onTypeChange: () => {},
      searchResults: null,
      searchLoading: false,
      dirName: 'root',
      treeLoading: true,
      showHidden: false,
      onToggleShowHidden: () => {},
      relativePoint: 'work',
    }), container))

    const banner = container.querySelector('[data-testid="sidebar-outside-anchor"]')
    expect(banner).toBeTruthy()
    expect(banner?.textContent).toContain('当前位置在锚点外')
  }
})

test('sidebar search input disables browser autofill', () => {
  act(() => render(h(Sidebar, {
    tree: sampleTree,
    currentPath: null,
    onSelect: () => {},
    query: '',
    onQueryChange: () => {},
    searchType: 'name',
    onTypeChange: () => {},
    searchResults: null,
    searchLoading: false,
    dirName: 'root',
    showHidden: false,
    onToggleShowHidden: () => {},
  }), container))

  const searchInput = container.querySelector('[data-testid="search-input"]') as HTMLInputElement
  expect(searchInput.getAttribute('autocomplete')).toBe('off')
  expect(searchInput.getAttribute('aria-autocomplete')).toBe('none')
})
