import { afterEach, beforeEach, expect, test } from 'bun:test'
import { h, render } from 'preact'
import { act } from 'preact/test-utils'
import { Window } from 'happy-dom'
import DiffWorkspace from './DiffWorkspace.js'
import { diffPlugin } from '../../plugins/builtin/diff.js'
import { parseUnifiedDiff } from '../../../shared/diff/unifiedPatch.js'

let dom: Window
let container: HTMLElement

beforeEach(() => {
  dom = new Window({ url: 'http://localhost:8888/' })
  ;(globalThis as unknown as { window: Window }).window = dom
  ;(globalThis as unknown as { document: Document }).document = dom.document as unknown as Document
  ;(globalThis as unknown as { navigator: Navigator }).navigator = dom.navigator as unknown as Navigator
  ;(globalThis as unknown as { HTMLElement: typeof HTMLElement }).HTMLElement = dom.HTMLElement as unknown as typeof HTMLElement
  ;(globalThis as unknown as { Element: typeof Element }).Element = dom.Element as unknown as typeof Element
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
  delete (globalThis as Partial<typeof globalThis>).Element
  delete (globalThis as Partial<typeof globalThis>).HTMLElement
  delete (globalThis as Partial<typeof globalThis>).document
  delete (globalThis as Partial<typeof globalThis>).window
  delete (globalThis as Partial<typeof globalThis>).navigator
  delete (globalThis as Partial<typeof globalThis>).requestAnimationFrame
  delete (globalThis as Partial<typeof globalThis>).cancelAnimationFrame
})

test('2-way DiffWorkspace supports split/unified toggle, Cmd+ArrowRight merge, Undo, and Save', async () => {
  const saved: Array<{ side: string; content: string }> = []
  await act(async () => render(h(DiffWorkspace, {
    kind: 'file-2way',
    leftLabel: 'a.ts',
    rightLabel: 'b.ts',
    leftContent: 'line1\noldVal\nline3',
    rightContent: 'line1\nnewVal\nline3',
    leftWritable: true,
    rightWritable: true,
    theme: 'dark',
    onSave: async (side, content) => {
      saved.push({ side, content })
      return true
    },
  }), container))

  expect(container.querySelector('[data-testid="diff-view-split"]')).toBeTruthy()
  expect(container.querySelector('[data-testid="diff-hunk-counter"]')?.textContent).toBe('1 / 1')

  // Toggle unified
  await act(async () => {
    (container.querySelector('[data-testid="diff-mode-unified"]') as HTMLButtonElement).click()
  })
  expect(container.querySelector('[data-testid="diff-view-unified"]')).toBeTruthy()

  // Cmd+ArrowRight merges left -> right
  await act(async () => {
    dom.dispatchEvent(new dom.KeyboardEvent('keydown', {
      key: 'ArrowRight',
      metaKey: true,
      bubbles: true,
      cancelable: true,
    }) as unknown as Event)
  })
  expect(container.querySelector('[data-testid="diff-no-changes"]')).toBeTruthy()

  // Cmd+S saves right side
  await act(async () => {
    dom.dispatchEvent(new dom.KeyboardEvent('keydown', {
      key: 's',
      metaKey: true,
      bubbles: true,
      cancelable: true,
    }) as unknown as Event)
  })
  expect(saved).toEqual([{ side: 'right', content: 'line1\noldVal\nline3' }])

  // Cmd+Z undoes merge back to 1 hunk
  await act(async () => {
    dom.dispatchEvent(new dom.KeyboardEvent('keydown', {
      key: 'z',
      metaKey: true,
      bubbles: true,
      cancelable: true,
    }) as unknown as Event)
  })
  expect(container.querySelector('[data-testid="diff-hunk-counter"]')?.textContent).toBe('1 / 1')
})

test('3-way DiffWorkspace tracks unresolved conflict count and resolves via button', async () => {
  const saved: string[] = []
  await act(async () => render(h(DiffWorkspace, {
    kind: 'file-3way',
    baseContent: 'a\nb\nc',
    leftContent: 'a\nb-local\nc',
    rightContent: 'a\nb-remote\nc',
    outputContent: 'a\n<<<<<<< LOCAL\nb-local\n=======\nb-remote\n>>>>>>> REMOTE\nc',
    leftLabel: 'LOCAL',
    rightLabel: 'REMOTE',
    outputLabel: 'MERGED',
    theme: 'light',
    onSave: async (_side, content) => {
      saved.push(content)
      return true
    },
  }), container))

  expect(container.querySelector('[data-testid="diff-unresolved-count"]')?.textContent).toContain('剩余 1 处冲突')

  await act(async () => {
    (container.querySelector('[data-testid="3way-local-3way-0"]') as HTMLButtonElement).click()
  })
  expect(container.querySelector('[data-testid="diff-unresolved-count"]')?.textContent).toContain('冲突已全部解决')

  await act(async () => {
    (container.querySelector('[data-testid="diff-save"]') as HTMLButtonElement).click()
  })
  expect(saved).toEqual(['a\nb-local\nc'])
})

test('patch mode renders multi-file list and switches between files', async () => {
  const patch = [
    'diff --git a/one.ts b/one.ts',
    '--- a/one.ts',
    '+++ b/one.ts',
    '@@ -1 +1 @@',
    '-a',
    '+b',
    'diff --git a/two.ts b/two.ts',
    '--- a/two.ts',
    '+++ b/two.ts',
    '@@ -1 +1 @@',
    '-c',
    '+d',
  ].join('\n')

  await act(async () => render(h(DiffWorkspace, {
    kind: 'patch',
    patchContent: patch,
    theme: 'dark',
  }), container))

  const fileItems = container.querySelectorAll('.diff-file-item')
  expect(fileItems).toHaveLength(2)
  expect(container.querySelector('.diff-col-label')?.textContent).toBe('one.ts')

  await act(async () => { (fileItems[1] as HTMLButtonElement).click() })
  expect(container.querySelector('.diff-col-label')?.textContent).toBe('two.ts')

  // Cmd+ArrowDown wraps to first file
  await act(async () => {
    dom.dispatchEvent(new dom.KeyboardEvent('keydown', {
      key: 'ArrowDown',
      metaKey: true,
      bubbles: true,
      cancelable: true,
    }) as unknown as Event)
  })
  expect(container.querySelector('.diff-col-label')?.textContent).toBe('one.ts')

  // Cmd+ArrowUp wraps back to last file
  await act(async () => {
    dom.dispatchEvent(new dom.KeyboardEvent('keydown', {
      key: 'ArrowUp',
      metaKey: true,
      bubbles: true,
      cancelable: true,
    }) as unknown as Event)
  })
  expect(container.querySelector('.diff-col-label')?.textContent).toBe('two.ts')
})

test('patch mode renders empty new file state clearly', async () => {
  const patch = [
    'diff --git a/empty.txt b/empty.txt',
    'new file mode 100644',
    '--- /dev/null',
    '+++ b/empty.txt',
  ].join('\n')

  await act(async () => render(h(DiffWorkspace, {
    kind: 'patch',
    patchContent: patch,
    theme: 'dark',
  }), container))

  expect(container.querySelector('[data-testid="diff-empty-new-file"]')?.textContent).toContain('新增空文件')
  expect(container.querySelector('[data-testid="diff-file-list"]')).toBeTruthy()
  expect(container.querySelector('.diff-file-list-header')?.textContent).toBe('变更文件（1）')
  expect(container.querySelectorAll('.diff-file-item')).toHaveLength(1)
})

test('patchSections shows green badges for staged M/A and red badges for unstaged/untracked changes', async () => {
  await act(async () => render(h(DiffWorkspace, {
    kind: 'patch',
    patchSections: [
      {
        stage: 'staged',
        content: [
          'diff --git a/staged-mod.ts b/staged-mod.ts',
          '--- a/staged-mod.ts',
          '+++ b/staged-mod.ts',
          '@@ -1 +1 @@',
          '-old',
          '+new',
          'diff --git a/staged-new.ts b/staged-new.ts',
          'new file mode 100644',
          '--- /dev/null',
          '+++ b/staged-new.ts',
          '@@ -0,0 +1 @@',
          '+added',
        ].join('\n'),
      },
      {
        stage: 'unstaged',
        content: [
          'diff --git a/unstaged-mod.ts b/unstaged-mod.ts',
          '--- a/unstaged-mod.ts',
          '+++ b/unstaged-mod.ts',
          '@@ -1 +1 @@',
          '-a',
          '+b',
        ].join('\n'),
      },
      {
        stage: 'untracked',
        content: [
          'diff --git a/untracked-new.md b/untracked-new.md',
          'new file mode 100644',
          '--- /dev/null',
          '+++ b/untracked-new.md',
          '@@ -0,0 +1 @@',
          '+# title',
        ].join('\n'),
      },
    ],
    theme: 'dark',
  }), container))

  const groups = Array.from(container.querySelectorAll('.diff-file-group-label')).map((el) => el.textContent)
  expect(groups).toEqual(['已暂存（2）', '未暂存（2）'])

  const items = Array.from(container.querySelectorAll('.diff-file-item'))
  expect(items).toHaveLength(4)

  const badge = (i: number) => items[i].querySelector('.diff-status-badge')!
  expect(badge(0).textContent).toBe('M')
  expect(badge(0).classList.contains('is-staged')).toBe(true)
  expect(badge(1).textContent).toBe('A')
  expect(badge(1).classList.contains('is-staged')).toBe(true)

  expect(badge(2).textContent).toBe('M')
  expect(badge(2).classList.contains('is-unstaged')).toBe(true)
  expect(badge(3).textContent).toBe('A')
  expect(badge(3).classList.contains('is-unstaged')).toBe(true)
})

test('multi-2way DiffWorkspace switches files with Cmd+ArrowDown, merges, and saves with fileId', async () => {
  const saved: Array<{ side: string; content: string; fileId?: string }> = []
  await act(async () => render(h(DiffWorkspace, {
    kind: 'multi-2way',
    multiFiles: [
      {
        id: 'm1',
        label: 'first.ts',
        status: 'modified',
        stage: 'unstaged',
        left: { path: '/l/first.ts', label: 'first.ts', content: 'const a = 1\n', writable: false, exists: true },
        right: { path: '/r/first.ts', label: 'first.ts', content: 'const a = 2\n', writable: true, exists: true },
      },
      {
        id: 'm2',
        label: 'second.ts',
        status: 'modified',
        stage: 'unstaged',
        left: { path: '/l/second.ts', label: 'second.ts', content: 'const b = 1\n', writable: false, exists: true },
        right: { path: '/r/second.ts', label: 'second.ts', content: 'const b = 2\n', writable: true, exists: true },
      },
    ],
    theme: 'dark',
    onSave: async (side, content, fileId) => {
      saved.push({ side, content, fileId })
      return true
    },
  }), container))

  const items = container.querySelectorAll('.diff-file-item')
  expect(items).toHaveLength(2)
  expect(container.querySelector('.diff-col-label')?.textContent).toBe('first.ts')

  // Merge first.ts left -> right
  await act(async () => {
    dom.dispatchEvent(new dom.KeyboardEvent('keydown', {
      key: 'ArrowRight',
      metaKey: true,
      bubbles: true,
      cancelable: true,
    }) as unknown as Event)
  })
  // Switch to second.ts via Cmd+ArrowDown
  await act(async () => {
    dom.dispatchEvent(new dom.KeyboardEvent('keydown', {
      key: 'ArrowDown',
      metaKey: true,
      bubbles: true,
      cancelable: true,
    }) as unknown as Event)
  })
  expect(container.querySelector('.diff-col-label')?.textContent).toBe('second.ts')

  // Save persists first.ts edit with fileId 'm1'
  await act(async () => {
    (container.querySelector('[data-testid="diff-save"]') as HTMLButtonElement).click()
  })
  expect(saved).toEqual([{ side: 'right', content: 'const a = 1\n', fileId: 'm1' }])
})

test('diffPlugin.renderColumnPreview renders full highlighted DiffWorkspace instead of truncated plain pre', async () => {
  const sample = [
    'diff --git a/src/demo.ts b/src/demo.ts',
    '--- a/src/demo.ts',
    '+++ b/src/demo.ts',
    '@@ -1,2 +1,2 @@',
    ' const keep = true',
    '-const v = 1',
    '+const v = 2',
  ].join('\n')
  const parsed = parseUnifiedDiff(sample)
  await act(async () => {
    render(diffPlugin.renderColumnPreview!({
      node: { name: 'demo.diff', type: 'file', path: 'demo.diff' },
      content: sample,
      parsed,
      theme: 'dark',
      onOpenFile: () => {},
    }) as ReturnType<typeof h>, container)
  })

  expect(container.querySelector('[data-testid="col-preview-diff"]')).toBeTruthy()
  expect(container.querySelector('[data-testid="diff-workspace"]')).toBeTruthy()
  expect(container.querySelector('pre.col-preview-text')).toBeNull()
})
