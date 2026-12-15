import { afterEach, beforeEach, expect, test } from 'bun:test'
import { h, render } from 'preact'
import { act } from 'preact/test-utils'
import { Window } from 'happy-dom'
import type { FileNode } from '../../types.js'
import { useFileTree } from './useFileTree.js'

type Api = ReturnType<typeof useFileTree>

const file = (path: string): FileNode => ({ name: path.split('/').pop()!, type: 'file', path })
const folder = (path: string): FileNode => ({ name: path.split('/').pop()!, type: 'folder', path })

let disk: Record<string, FileNode[]>
let dom: Window
let container: HTMLElement
let api: Api
const realFetch = globalThis.fetch

function Harness() {
  api = useFileTree(false)
  return null
}

const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 0)) })

const childNames = (path: string): string[] => {
  const find = (nodes: FileNode[]): FileNode | undefined => {
    for (const n of nodes) {
      if (n.path === path) return n
      const hit = n.children && find(n.children)
      if (hit) return hit
    }
  }
  const list = path === '' ? api.tree : find(api.tree)?.children
  return (list ?? []).map((n) => n.name)
}

beforeEach(() => {
  disk = {
    '': [folder('a')],
    a: [folder('a/b')],
    'a/b': [file('a/b/one.md')],
  }
  globalThis.fetch = (async (input: string) => {
    const path = new URL(input, 'http://x').searchParams.get('path') ?? ''
    return new Response(JSON.stringify(disk[path] ?? []), { status: 200 })
  }) as typeof fetch
  dom = new Window()
  ;(globalThis as unknown as { window: Window }).window = dom
  ;(globalThis as unknown as { document: Document }).document = dom.document as unknown as Document
  ;(globalThis as unknown as { localStorage: Storage }).localStorage =
    dom.localStorage as unknown as Storage
  container = dom.document.createElement('div') as unknown as HTMLElement
  dom.document.body.appendChild(container)
})

afterEach(() => {
  act(() => render(null, container))
  dom.close()
  globalThis.fetch = realFetch
  delete (globalThis as Partial<typeof globalThis>).document
  delete (globalThis as Partial<typeof globalThis>).window
  delete (globalThis as Partial<typeof globalThis>).localStorage
})

test('tree-change in a child dir does not stop later changes in its ancestors from refreshing', async () => {
  await act(async () => { render(h(Harness, {}), container) })
  await flush()
  await act(async () => { await api.loadChildren('a') })
  await act(async () => { await api.loadChildren('a/b') })

  disk['a/b'] = [...disk['a/b'], file('a/b/two.md')]
  await act(async () => { await api.refresh('a/b') })
  expect(childNames('a/b')).toEqual(['one.md', 'two.md'])

  disk.a = [...disk.a, file('a/parent-new.md')]
  await act(async () => { await api.refresh('a') })
  expect(childNames('a')).toEqual(['b', 'parent-new.md'])

  disk[''] = [...disk[''], file('root-new.md')]
  await act(async () => { await api.refresh('') })
  expect(childNames('')).toEqual(['a', 'root-new.md'])
})

test('tree-change while the first load of that dir is in flight refetches it', async () => {
  await act(async () => { render(h(Harness, {}), container) })
  await flush()
  await act(async () => { await api.loadChildren('a') })

  let release!: () => void
  const gate = new Promise<void>((r) => { release = r })
  const baseFetch = globalThis.fetch
  globalThis.fetch = (async (input: string) => {
    const res = await baseFetch(input)
    if (input.includes('path=a%2Fb')) await gate
    return res
  }) as typeof fetch

  let firstLoad!: Promise<void>
  await act(async () => { firstLoad = api.loadChildren('a/b') as Promise<void> })
  disk['a/b'] = [...disk['a/b'], file('a/b/two.md')]
  let refreshDone!: Promise<void>
  await act(async () => { refreshDone = api.refresh('a/b') })
  globalThis.fetch = baseFetch
  release()
  await act(async () => { await firstLoad; await refreshDone })
  expect(childNames('a/b')).toEqual(['one.md', 'two.md'])
})

test('checkAndRefreshDirs records baseline mtime then only refetches changed directories', async () => {
  let mtimes: Record<string, number> = { '': 1000, a: 2000 }
  let filesRequests: string[] = []
  const baseFetch = globalThis.fetch
  globalThis.fetch = (async (input: string, init?: RequestInit) => {
    if (input.includes('/api/files/check-mtime')) {
      const body = JSON.parse(String(init?.body || '{}')) as { dirs: Array<{ path: string; mtimeMs?: number }> }
      const changed: string[] = []
      for (const d of body.dirs) {
        if (typeof d.mtimeMs === 'number' && d.mtimeMs !== mtimes[d.path]) {
          changed.push(d.path)
        }
      }
      return new Response(JSON.stringify({ changed, mtimes }), { status: 200 })
    }
    const p = new URL(input, 'http://x').searchParams.get('path') ?? ''
    filesRequests.push(p)
    return baseFetch(input, init)
  }) as typeof fetch

  await act(async () => { render(h(Harness, {}), container) })
  await flush()
  await act(async () => { await api.loadChildren('a') })
  filesRequests = []

  // 首次校验：仅记录基线 mtime，不触发多余 /api/files
  await act(async () => {
    const changed = await api.checkAndRefreshDirs(['', 'a'])
    expect(changed).toEqual([])
  })
  expect(filesRequests).toEqual([])

  // 仅目录 a 发生变更：只重拉 a，不重拉根
  disk.a = [...disk.a, file('a/fresh.md')]
  mtimes = { '': 1000, a: 3000 }
  await act(async () => {
    const changed = await api.checkAndRefreshDirs(['', 'a'])
    expect(changed).toEqual(['a'])
  })
  expect(filesRequests).toEqual(['a'])
  expect(childNames('a')).toEqual(['b', 'fresh.md'])
})

test('ensurePathLoaded fetches all missing ancestor levels in parallel and merges top-down', async () => {
  const started: string[] = []
  const resolvers: Record<string, () => void> = {}
  const baseFetch = globalThis.fetch
  globalThis.fetch = (async (input: string, init?: RequestInit) => {
    const p = new URL(input, 'http://x').searchParams.get('path') ?? ''
    if (p === 'a' || p === 'a/b') {
      started.push(p)
      await new Promise<void>((r) => { resolvers[p] = r })
    }
    return baseFetch(input, init)
  }) as typeof fetch

  await act(async () => { render(h(Harness, {}), container) })
  await flush()

  let done!: Promise<void>
  await act(async () => { done = api.ensurePathLoaded('a/b/one.md', false) })
  await flush()

  // Both ancestor levels should be in flight concurrently
  expect(started.sort()).toEqual(['a', 'a/b'])

  // Resolve child before parent to prove top-down merge still attaches a/b under a
  resolvers['a/b']()
  await flush()
  resolvers.a()
  await act(async () => { await done })

  expect(childNames('a')).toEqual(['b'])
  expect(childNames('a/b')).toEqual(['one.md'])
})

test('fetchLevel requests depth=0 instead of depth=1', async () => {
  const urls: string[] = []
  const baseFetch = globalThis.fetch
  globalThis.fetch = (async (input: string, init?: RequestInit) => {
    urls.push(input)
    return baseFetch(input, init)
  }) as typeof fetch

  await act(async () => { render(h(Harness, {}), container) })
  await flush()
  await act(async () => { await api.loadChildren('a') })

  expect(urls.length).toBeGreaterThanOrEqual(2)
  for (const u of urls) {
    const parsed = new URL(u, 'http://x')
    expect(parsed.searchParams.get('depth')).toBe('0')
  }
})

test('ensurePathLoaded reuses prefetched folder children without duplicate request', async () => {
  const requestedPaths: string[] = []
  const baseFetch = globalThis.fetch
  globalThis.fetch = (async (input: string, init?: RequestInit) => {
    requestedPaths.push(new URL(input, 'http://x').searchParams.get('path') ?? '')
    return baseFetch(input, init)
  }) as typeof fetch

  await act(async () => { render(h(Harness, {}), container) })
  await flush()
  requestedPaths.length = 0

  let prefetchedChildren: FileNode[] | null = null
  await act(async () => {
    prefetchedChildren = await api.fetchDirChildren('a/b')
  })
  expect(prefetchedChildren).toEqual([file('a/b/one.md')])
  expect(requestedPaths).toEqual(['a/b'])

  requestedPaths.length = 0
  await act(async () => {
    await api.ensurePathLoaded('a/b', true, new Map([['a/b', prefetchedChildren!]]))
  })

  expect(requestedPaths).toEqual(['a'])
  expect(childNames('a')).toEqual(['b'])
  expect(childNames('a/b')).toEqual(['one.md'])
})

test('early loadChildren before parent exists does not drop children or block ensurePathLoaded', async () => {
  await act(async () => { render(h(Harness, {}), container) })
  await flush()

  // 在父目录 'a' 尚未加载前提前调用 loadChildren('a/b')
  await act(async () => { await api.loadChildren('a/b') })
  expect(childNames('a')).toEqual([])

  // 后续深链加载仍应成功补齐 'a' 与 'a/b' 的子节点
  await act(async () => { await api.ensurePathLoaded('a/b/one.md', true) })
  expect(childNames('a')).toEqual(['b'])
  expect(childNames('a/b')).toEqual(['one.md'])
})

test('ensurePathLoaded right after refresh starts still loads ancestor and target dirs', async () => {
  let releaseRoot!: () => void
  const rootGate = new Promise<void>((r) => { releaseRoot = r })
  const baseFetch = globalThis.fetch

  await act(async () => { render(h(Harness, {}), container) })
  await flush()

  // Start a new full refresh whose root response is held back
  let gateActive = true
  globalThis.fetch = (async (input: string, init?: RequestInit) => {
    const p = new URL(input, 'http://x').searchParams.get('path') ?? ''
    if (p === '' && gateActive) {
      gateActive = false
      await rootGate
    }
    return baseFetch(input, init)
  }) as typeof fetch

  let refreshPromise!: Promise<void>
  let ensurePromise!: Promise<void>
  await act(async () => {
    refreshPromise = api.refresh()
    ensurePromise = api.ensurePathLoaded('a/b', true)
  })

  releaseRoot()
  await act(async () => {
    await Promise.all([refreshPromise, ensurePromise])
  })

  expect(childNames('a')).toEqual(['b'])
  expect(childNames('a/b')).toEqual(['one.md'])
})

test('fetchDirChildren on shared ancestor does not invalidate concurrent ensurePathLoaded for anchor', async () => {
  await act(async () => { render(h(Harness, {}), container) })
  await flush()

  let releaseA!: () => void
  const gateA = new Promise<void>((r) => { releaseA = r })
  const baseFetch = globalThis.fetch
  let firstA = true
  globalThis.fetch = (async (input: string, init?: RequestInit) => {
    const p = new URL(input, 'http://x').searchParams.get('path') ?? ''
    if (p === 'a' && firstA) {
      firstA = false
      await gateA
    }
    return baseFetch(input, init)
  }) as typeof fetch

  let ensurePromise!: Promise<void>
  let outsideFetchPromise!: Promise<FileNode[] | null>
  await act(async () => {
    ensurePromise = api.ensurePathLoaded('a/b', true)
    outsideFetchPromise = api.fetchDirChildren('a')
  })

  releaseA()
  let outsideChildren: FileNode[] | null = null
  await act(async () => {
    const [, children] = await Promise.all([ensurePromise, outsideFetchPromise])
    outsideChildren = children
  })

  expect(outsideChildren).toEqual([folder('a/b')])
  expect(childNames('a')).toEqual(['b'])
  expect(childNames('a/b')).toEqual(['one.md'])
})

test('ensurePathLoaded refetches ancestor if inflight promise resolves to null and does not falsely mark loaded', async () => {
  await act(async () => { render(h(Harness, {}), container) })
  await flush()

  let releaseFailedA!: () => void
  const failedGate = new Promise<void>((r) => { releaseFailedA = r })
  const baseFetch = globalThis.fetch
  let failFirstA = true
  globalThis.fetch = (async (input: string, init?: RequestInit) => {
    const p = new URL(input, 'http://x').searchParams.get('path') ?? ''
    if (p === 'a' && failFirstA) {
      failFirstA = false
      await failedGate
      return new Response('err', { status: 500 })
    }
    return baseFetch(input, init)
  }) as typeof fetch

  let prefetchPromise!: Promise<FileNode[] | null>
  let ensurePromise!: Promise<void>
  await act(async () => {
    prefetchPromise = api.fetchDirChildren('a')
    ensurePromise = api.ensurePathLoaded('a/b', true)
  })

  releaseFailedA()
  await act(async () => {
    const [prefetched] = await Promise.all([prefetchPromise, ensurePromise])
    expect(prefetched).toBeNull()
  })

  // Retry succeeds and both ancestor and anchor children are attached
  expect(childNames('a')).toEqual(['b'])
  expect(childNames('a/b')).toEqual(['one.md'])
})
