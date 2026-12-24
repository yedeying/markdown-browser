import { afterEach, beforeEach, expect, test } from 'bun:test'
import { h, render } from 'preact'
import { act } from 'preact/test-utils'
import { Window } from 'happy-dom'
import FolderView from './FolderView.js'
import type { FileNode } from '../../types.js'

let dom: Window
let container: HTMLElement
let origFetch: typeof globalThis.fetch

beforeEach(() => {
  dom = new Window({ url: 'http://localhost:8888/' })
  ;(globalThis as unknown as { window: Window }).window = dom
  ;(globalThis as unknown as { document: Document }).document = dom.document as unknown as Document
  ;(globalThis as unknown as { navigator: Navigator }).navigator = dom.navigator as unknown as Navigator
  ;(globalThis as unknown as { localStorage: Storage }).localStorage = dom.localStorage as unknown as Storage
  ;(globalThis as unknown as { HTMLElement: typeof HTMLElement }).HTMLElement = dom.HTMLElement as unknown as typeof HTMLElement
  ;(globalThis as unknown as { Element: typeof Element }).Element = dom.Element as unknown as typeof Element
  ;(globalThis as unknown as { requestAnimationFrame: typeof requestAnimationFrame }).requestAnimationFrame =
    (cb) => setTimeout(() => cb(Date.now()), 0) as unknown as number
  ;(globalThis as unknown as { cancelAnimationFrame: typeof cancelAnimationFrame }).cancelAnimationFrame =
    (id) => clearTimeout(id)
  origFetch = globalThis.fetch
  container = dom.document.createElement('div') as unknown as HTMLElement
  dom.document.body.appendChild(container)
})

afterEach(() => {
  act(() => render(null, container))
  globalThis.fetch = origFetch
  dom.close()
  delete (globalThis as Partial<typeof globalThis>).Element
  delete (globalThis as Partial<typeof globalThis>).HTMLElement
  delete (globalThis as Partial<typeof globalThis>).document
  delete (globalThis as Partial<typeof globalThis>).window
  delete (globalThis as Partial<typeof globalThis>).navigator
  delete (globalThis as Partial<typeof globalThis>).localStorage
  delete (globalThis as Partial<typeof globalThis>).requestAnimationFrame
  delete (globalThis as Partial<typeof globalThis>).cancelAnimationFrame
})

async function flush() {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 20))
  })
}

const sampleFolder: FileNode = {
  name: 'docs',
  type: 'folder',
  path: 'repo/docs',
  children: [
    { name: 'guide.md', type: 'file', path: 'repo/docs/guide.md', size: '1.2K' },
  ],
}

test('FolderView hides Diff button for non-git folders', async () => {
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url.includes('/api/git/status')) {
      return new Response(JSON.stringify({ isGit: false }), { status: 200 })
    }
    return new Response(JSON.stringify({}), { status: 200 })
  }) as unknown as typeof fetch

  await act(async () => render(h(FolderView, {
    node: sampleFolder,
    tree: [sampleFolder],
    onSelect: () => {},
    currentFilePath: null,
    theme: 'dark',
  }), container))
  await flush()

  expect(container.querySelector('[data-testid="folder-git-diff-btn"]')).toBeNull()
})

test('FolderView hides both Diff and Commit buttons for clean git folders', async () => {
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url.includes('/api/git/status')) {
      return new Response(JSON.stringify({
        isGit: true,
        repoName: 'repo',
        scopePath: 'docs',
        branch: 'main',
        hasChanges: false,
      }), { status: 200 })
    }
    return new Response(JSON.stringify({}), { status: 200 })
  }) as unknown as typeof fetch

  await act(async () => render(h(FolderView, {
    node: sampleFolder,
    tree: [sampleFolder],
    onSelect: () => {},
    currentFilePath: null,
    theme: 'dark',
  }), container))
  await flush()

  expect(Boolean(container.querySelector('[data-testid="folder-git-diff-btn"]'))).toBe(false)
  expect(Boolean(container.querySelector('[data-testid="folder-git-commit-btn"]'))).toBe(false)
})

test('FolderView shows highlighted Diff button for git folders and toggles diff view', async () => {
  const samplePatch = [
    'diff --git a/docs/guide.md b/docs/guide.md',
    '--- a/docs/guide.md',
    '+++ b/docs/guide.md',
    '@@ -1 +1 @@',
    '-old',
    '+new',
  ].join('\n')

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url.includes('/api/git/status')) {
      return new Response(JSON.stringify({
        isGit: true,
        repoName: 'repo',
        scopePath: 'docs',
        branch: 'main',
        hasChanges: true,
      }), { status: 200 })
    }
    if (url.includes('/api/git/diff')) {
      return new Response(JSON.stringify({
        isGit: true,
        repoName: 'repo',
        scopePath: 'docs',
        patchContent: samplePatch,
        patchSections: [{ stage: 'unstaged', content: samplePatch }],
      }), { status: 200 })
    }
    return new Response(JSON.stringify({}), { status: 200 })
  }) as unknown as typeof fetch

  await act(async () => render(h(FolderView, {
    node: sampleFolder,
    tree: [sampleFolder],
    onSelect: () => {},
    currentFilePath: null,
    theme: 'dark',
  }), container))
  await flush()

  const btn = container.querySelector('[data-testid="folder-git-diff-btn"]') as HTMLButtonElement | null
  expect(btn).toBeTruthy()
  expect(btn!.classList.contains('active')).toBe(false)
  expect(btn!.getAttribute('aria-pressed')).toBe('false')

  // Activate diff mode
  await act(async () => { btn!.click() })
  await flush()

  expect(btn!.classList.contains('active')).toBe(true)
  expect(btn!.getAttribute('aria-pressed')).toBe('true')
  expect(container.querySelector('[data-testid="folder-git-diff-view"]')).toBeTruthy()
  expect(container.querySelector('[data-testid="folder-git-diff-total"]')?.textContent).toBe('+1-1')

  // Toggle back to normal view
  await act(async () => { btn!.click() })
  await flush()

  expect(btn!.classList.contains('active')).toBe(false)
  expect(btn!.getAttribute('aria-pressed')).toBe('false')
  expect(container.querySelector('[data-testid="folder-git-diff-view"]')).toBeNull()
})

test('FolderView shows Commit button only when hasChanges=true and commits via modal', async () => {
  let hasChanges = true
  const commitCalls: Array<{ path: string; message: string }> = []

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    if (url.includes('/api/git/status')) {
      return new Response(JSON.stringify({
        isGit: true,
        repoName: 'repo',
        scopePath: 'docs',
        branch: 'main',
        hasChanges,
      }), { status: 200 })
    }
    if (url.includes('/api/git/commit')) {
      const body = JSON.parse(String(init?.body || '{}')) as { path: string; message: string }
      commitCalls.push(body)
      hasChanges = false
      return new Response(JSON.stringify({ ok: true, hash: 'abc1234', scopePath: 'docs' }), { status: 200 })
    }
    return new Response(JSON.stringify({}), { status: 200 })
  }) as unknown as typeof fetch

  await act(async () => render(h(FolderView, {
    node: sampleFolder,
    tree: [sampleFolder],
    onSelect: () => {},
    currentFilePath: null,
    theme: 'dark',
  }), container))
  await flush()

  const commitBtn = container.querySelector('[data-testid="folder-git-commit-btn"]') as HTMLButtonElement | null
  expect(commitBtn).toBeTruthy()

  // Open modal
  await act(async () => { commitBtn!.click() })
  await flush()

  const modal = container.querySelector('[data-testid="git-commit-modal"]')
  expect(modal).toBeTruthy()

  const textarea = container.querySelector('[data-testid="git-commit-input"]') as HTMLTextAreaElement
  await act(async () => {
    textarea.value = 'docs: update guide'
    textarea.dispatchEvent(new dom.Event('input', { bubbles: true }) as unknown as Event)
  })

  const submitBtn = container.querySelector('[data-testid="git-commit-submit"]') as HTMLButtonElement
  expect(submitBtn.disabled).toBe(false)

  await act(async () => { submitBtn.click() })
  await flush()

  expect(commitCalls).toEqual([{ path: 'repo/docs', message: 'docs: update guide' }])
  expect(container.querySelector('[data-testid="git-commit-modal"]')).toBeNull()
  // Allow optimistic update and follow-up /api/git/status refresh to settle
  await flush()
  expect(Boolean(container.querySelector('[data-testid="folder-git-commit-btn"]'))).toBe(false)
  expect(Boolean(container.querySelector('[data-testid="folder-git-diff-btn"]'))).toBe(false)
  expect(Boolean(container.querySelector('[data-testid="folder-git-diff-view"]'))).toBe(false)
})
