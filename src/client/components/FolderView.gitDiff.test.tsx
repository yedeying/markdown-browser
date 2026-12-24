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
  // History button remains visible inside a Git repo even when clean
  const historyBtn = container.querySelector('[data-testid="folder-git-history-btn"]') as HTMLButtonElement | null
  expect(historyBtn).toBeTruthy()
  expect(historyBtn!.textContent?.trim()).toBe('')
  expect(historyBtn!.getAttribute('data-tooltip')).toBe('提交历史 (Graph)')
})

test('FolderView toolbar buttons from upload to history are icon-only and History opens graph + commit detail', async () => {
  const samplePatch = [
    'diff --git a/docs/guide.md b/docs/guide.md',
    '--- a/docs/guide.md',
    '+++ b/docs/guide.md',
    '@@ -1 +1 @@',
    '-v1',
    '+v2',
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
    if (url.includes('/api/git/log')) {
      return new Response(JSON.stringify({
        isGit: true,
        commits: [
          {
            hash: 'abcdef1234567890',
            shortHash: 'abcdef1',
            parents: ['1111111234567890'],
            author: 'Alice',
            timestamp: Math.floor(Date.now() / 1000) - 120,
            refs: ['HEAD -> main'],
            subject: 'docs: update guide',
          },
          {
            hash: '1111111234567890',
            shortHash: '1111111',
            parents: [],
            author: 'Bob',
            timestamp: Math.floor(Date.now() / 1000) - 3600,
            refs: [],
            subject: 'chore: init',
          },
        ],
        hasMore: false,
      }), { status: 200 })
    }
    if (url.includes('/api/git/commit')) {
      return new Response(JSON.stringify({
        hash: 'abcdef1234567890',
        shortHash: 'abcdef1',
        parents: ['1111111234567890'],
        author: 'Alice',
        email: 'alice@example.com',
        timestamp: Math.floor(Date.now() / 1000) - 120,
        refs: ['HEAD -> main'],
        subject: 'docs: update guide',
        body: 'Detailed description',
        scopePath: 'docs',
        patchContent: samplePatch,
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

  // All right toolbar buttons from upload to history are icon-only with data-tooltip
  const testIds = [
    'upload-btn',
    'folder-mkdir-btn',
    'folder-touch-btn',
    'folder-git-diff-btn',
    'folder-git-commit-btn',
    'folder-git-history-btn',
  ]
  for (const id of testIds) {
    const el = container.querySelector(`[data-testid="${id}"]`) as HTMLButtonElement | null
    expect(el).toBeTruthy()
    expect(el!.textContent?.trim()).toBe('')
    expect(Boolean(el!.getAttribute('data-tooltip'))).toBe(true)
  }

  // Open Git Graph commit history
  const histBtn = container.querySelector('[data-testid="folder-git-history-btn"]') as HTMLButtonElement
  await act(async () => { histBtn.click() })
  await flush()

  expect(histBtn.classList.contains('active')).toBe(true)
  expect(container.querySelector('[data-testid="git-history-list"]')).toBeTruthy()
  const rows = container.querySelectorAll('[data-testid="git-history-row"]')
  expect(rows).toHaveLength(2)

  // Click first commit to open View Commit detail
  await act(async () => { (rows[0] as HTMLButtonElement).click() })
  await flush()

  expect(container.querySelector('[data-testid="git-commit-detail"]')).toBeTruthy()
  expect(container.querySelector('[data-testid="git-commit-detail-total"]')?.textContent).toBe('+1-1')
  expect(container.querySelector('[data-testid="diff-workspace"]')).toBeTruthy()

  // Return back to commit graph list
  const backBtn = container.querySelector('[data-testid="git-history-back"]') as HTMLButtonElement
  await act(async () => { backBtn.click() })
  await flush()
  expect(container.querySelector('[data-testid="git-history-list"]')).toBeTruthy()
})

test('exiting History or Diff in column view preserves drilled subdirectory path instead of rolling back', async () => {
  const nestedRoot: FileNode = {
    name: 'repo',
    type: 'folder',
    path: 'repo',
    children: [
      {
        name: 'docs',
        type: 'folder',
        path: 'repo/docs',
        children: [
          { name: 'guide.md', type: 'file', path: 'repo/docs/guide.md', size: '1.2K' },
        ],
      },
    ],
  }

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url.includes('/api/git/status')) {
      return new Response(JSON.stringify({
        isGit: true,
        repoName: 'repo',
        scopePath: url.includes('docs') ? 'docs' : '',
        branch: 'main',
        hasChanges: true,
      }), { status: 200 })
    }
    if (url.includes('/api/git/log')) {
      return new Response(JSON.stringify({ isGit: true, commits: [], hasMore: false }), { status: 200 })
    }
    return new Response(JSON.stringify({}), { status: 200 })
  }) as unknown as typeof fetch

  await act(async () => render(h(FolderView, {
    node: nestedRoot,
    tree: [nestedRoot],
    onSelect: () => {},
    currentFilePath: null,
    theme: 'dark',
  }), container))
  await flush()

  // Switch to column view
  const colBtn = container.querySelector('[data-testid="view-btn-column"]') as HTMLButtonElement
  await act(async () => { colBtn.click() })
  await flush()

  // Drill into repo/docs in column view
  const docsRow = container.querySelector('[data-path="repo/docs"]') as HTMLElement | null
  expect(docsRow).toBeTruthy()
  await act(async () => { docsRow!.click() })
  await flush()

  expect(container.querySelector('.folder-breadcrumb')?.textContent).toContain('docs')
  expect(container.querySelectorAll('[data-testid="folder-column"]')).toHaveLength(2)

  // Enter History
  const histBtn = container.querySelector('[data-testid="folder-git-history-btn"]') as HTMLButtonElement
  await act(async () => { histBtn.click() })
  await flush()
  expect(container.querySelector('[data-testid="git-history-list"]')).toBeTruthy()

  // Exit History → column stack and breadcrumb MUST stay at repo/docs
  await act(async () => { histBtn.click() })
  await flush()
  expect(container.querySelector('[data-testid="git-history-list"]')).toBeNull()
  expect(container.querySelector('.folder-breadcrumb')?.textContent).toContain('docs')
  expect(container.querySelectorAll('[data-testid="folder-column"]')).toHaveLength(2)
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
