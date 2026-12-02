import { afterEach, beforeEach, expect, test } from 'bun:test'
import { h, render } from 'preact'
import { act } from 'preact/test-utils'
import { Window } from 'happy-dom'
import TableOfContents from './TableOfContents.js'
import { siteUrl } from '../utils/fsApi.js'
import { uploadManager, type ConflictDecision } from '../utils/uploadManager.js'

let dom: Window
let container: HTMLElement

beforeEach(() => {
  dom = new Window({ url: 'http://localhost:8888/' })
  ;(globalThis as unknown as { window: Window }).window = dom
  ;(globalThis as unknown as { document: Document }).document = dom.document as unknown as Document
  ;(globalThis as unknown as { HTMLElement: typeof HTMLElement }).HTMLElement = dom.HTMLElement as unknown as typeof HTMLElement
  ;(globalThis as unknown as { MutationObserver: typeof MutationObserver }).MutationObserver = dom.MutationObserver as unknown as typeof MutationObserver
  container = dom.document.createElement('div') as unknown as HTMLElement
  dom.document.body.appendChild(container)
})

afterEach(() => {
  act(() => render(null, container))
  uploadManager.setConflictHandler(null)
  dom.close()
  delete (globalThis as Partial<typeof globalThis>).document
  delete (globalThis as Partial<typeof globalThis>).window
  delete (globalThis as Partial<typeof globalThis>).HTMLElement
  delete (globalThis as Partial<typeof globalThis>).MutationObserver
})

test('TableOfContents does not infinite-loop render and reads headings once', async () => {
  const scrollHost = dom.document.createElement('div')
  scrollHost.className = 'content-body'
  const mdBody = dom.document.createElement('div')
  mdBody.className = 'markdown-body'
  mdBody.innerHTML = '<h1 id="intro">Intro</h1><h2 id="details">Details</h2>'
  scrollHost.appendChild(mdBody)
  dom.document.body.appendChild(scrollHost)

  let renderCount = 0
  const Wrapper = () => {
    renderCount++
    return h(TableOfContents, {
      contentRef: { current: mdBody as unknown as HTMLElement },
      filePath: 'doc.md',
    })
  }

  act(() => render(h(Wrapper, null), container))
  await new Promise((r) => setTimeout(r, 30))

  const links = container.querySelectorAll('.toc-list a')
  expect(links.length).toBe(2)
  expect(links[0].textContent).toBe('Intro')
  expect(links[1].textContent).toBe('Details')
  // 若无依赖 useEffect 死循环，renderCount 会飙升；修复后应稳定在极小值
  expect(renderCount).toBeLessThanOrEqual(4)
})

test('siteUrl honors share prefix when viewing a shared folder', () => {
  ;(globalThis as unknown as { __VMD_SHARE_TOKEN__?: string }).__VMD_SHARE_TOKEN__ = 'abc123'
  expect(siteUrl('demo', 'index.html')).toBe('/share/abc123/site/demo/index.html')
  delete (globalThis as unknown as { __VMD_SHARE_TOKEN__?: string }).__VMD_SHARE_TOKEN__
})

test('uploadManager serializes concurrent conflict prompts without overwriting resolvers', async () => {
  let concurrent = 0
  let maxConcurrent = 0
  const order: string[] = []

  uploadManager.setConflictHandler(async ({ fileName }): Promise<ConflictDecision> => {
    concurrent++
    maxConcurrent = Math.max(maxConcurrent, concurrent)
    order.push(`start:${fileName}`)
    await new Promise((r) => setTimeout(r, 20))
    order.push(`end:${fileName}`)
    concurrent--
    return { action: 'skip' }
  })

  // 通过原型私有方法并发触发两次冲突解决，验证串行锁保证不重入、不死锁
  const mgr = uploadManager as unknown as {
    resolveConflict: (path: string) => Promise<ConflictDecision>
  }
  const [d1, d2] = await Promise.all([
    mgr.resolveConflict('a.txt'),
    mgr.resolveConflict('b.txt'),
  ])

  expect(d1.action).toBe('skip')
  expect(d2.action).toBe('skip')
  expect(maxConcurrent).toBe(1)
  expect(order).toEqual(['start:a.txt', 'end:a.txt', 'start:b.txt', 'end:b.txt'])
})
