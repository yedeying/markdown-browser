import { afterEach, beforeEach, expect, test } from 'bun:test'
import { h, render } from 'preact'
import { act } from 'preact/test-utils'
import { Window } from 'happy-dom'
import DiffWorkspace from './DiffWorkspace.js'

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
})
