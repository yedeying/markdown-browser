import { afterEach, beforeEach, expect, test } from 'bun:test'
import { h, render } from 'preact'
import { act } from 'preact/test-utils'
import { Window } from 'happy-dom'
import { PluginRegistry } from './registry.js'
import { SafePluginSlot } from '../components/ui/ErrorBoundary.js'
import { findNodeByPath } from '../utils/treeNode.js'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { MountManager } from '../../server/mount-manager.js'

let dom: Window
let container: HTMLElement

beforeEach(() => {
  dom = new Window({ url: 'http://localhost:8888/' })
  ;(globalThis as unknown as { window: Window }).window = dom
  ;(globalThis as unknown as { document: Document }).document = dom.document as unknown as Document
  ;(globalThis as unknown as { HTMLElement: typeof HTMLElement }).HTMLElement = dom.HTMLElement as unknown as typeof HTMLElement
  container = dom.document.createElement('div') as unknown as HTMLElement
  dom.document.body.appendChild(container)
})

afterEach(() => {
  act(() => render(null, container))
  dom.close()
  delete (globalThis as Partial<typeof globalThis>).document
  delete (globalThis as Partial<typeof globalThis>).window
  delete (globalThis as Partial<typeof globalThis>).HTMLElement
})

test('PluginRegistry isolates crashing matchPath, blocks builtin override, and respects requiresContent=false', () => {
  const reg = new PluginRegistry()

  reg.register({
    id: 'builtin.image',
    name: 'Image',
    priority: 40,
    target: 'file',
    requiresContent: false,
    matchPath: ({ ext }) => ext === '.png',
  })

  // 外部插件尝试劫持 builtin.image → 应被拒绝
  reg.register(
    {
      id: 'builtin.image',
      name: 'Hijack',
      priority: 999,
      target: 'file',
      matchPath: () => true,
    },
    { external: true },
  )
  expect(reg.getById('builtin.image')?.name).toBe('Image')

  // 高优先级损坏插件（matchPath 抛错 + NaN 优先级）不得阻断解析
  reg.register(
    {
      id: 'ext.crashy',
      name: 'Crashy',
      priority: Number.NaN,
      target: 'file',
      matchPath: () => {
        throw new Error('boom')
      },
    },
    { external: true },
  )

  // 高优先级宽泛 sniffAndParse 插件不得迫使底层二进制媒体插件拉取文本
  reg.register(
    {
      id: 'ext.sniffer',
      name: 'Sniffer',
      priority: 100,
      target: 'file',
      matchPath: () => true,
      sniffAndParse: () => null,
    },
    { external: true },
  )

  expect(reg.requiresContentForPath('pic.png')).toBe(false)
  expect(reg.matchFileByPath('pic.png')?.id).toBe('ext.sniffer')
  expect(reg.resolveFile('pic.png', null)?.plugin.id).toBe('builtin.image')
})

test('SafePluginSlot isolates plugin render crashes and recovers on resetKey change', () => {
  const origError = console.error
  console.error = () => {}
  try {
    act(() =>
      render(
        h(SafePluginSlot, {
          resetKey: 'bad-file',
          label: 'BrokenPlugin',
          render: () => {
            throw new Error('plugin render crash')
          },
        }),
        container,
      ),
    )

    const fallback = container.querySelector('[data-testid="error-boundary-fallback"]')
    expect(fallback).not.toBeNull()
    expect(fallback!.textContent).toContain('BrokenPlugin 渲染失败')
    expect(fallback!.textContent).toContain('plugin render crash')

    // 切换 resetKey 后应自动恢复渲染
    act(() =>
      render(
        h(SafePluginSlot, {
          resetKey: 'good-file',
          label: 'GoodPlugin',
          render: () => h('div', { 'data-testid': 'recovered' }, 'ok'),
        }),
        container,
      ),
    )
    expect(container.querySelector('[data-testid="error-boundary-fallback"]')).toBeNull()
    expect(container.querySelector('[data-testid="recovered"]')?.textContent).toBe('ok')
  } finally {
    console.error = origError
  }
})

test('shared findNodeByPath finds nested nodes and MountManager.add respects ignored alias', () => {
  const found = findNodeByPath(
    [{ name: 'a', type: 'folder', path: 'a', children: [{ name: 'b.md', type: 'file', path: 'a/b.md' }] }],
    'a/b.md',
  )
  expect(found?.name).toBe('b.md')

  const ws = mkdtempSync(join(tmpdir(), 'vmd-mm-p2-'))
  try {
    mkdirSync(join(ws, 'real-dir'), { recursive: true })
    // 写入一条指向不存在目录的 ignoredMount，alias 为 ghost
    writeFileSync(
      join(ws, '.vmd-config.json'),
      JSON.stringify({
        mounts: [{ alias: 'ghost', name: 'Ghost', path: join(ws, 'missing-dir') }],
      }),
    )
    const mm = new MountManager(ws)
    expect(mm.isAliasTaken('ghost')).toBe(true)
    const res = mm.add({ alias: 'ghost', name: 'New', path: join(ws, 'real-dir') })
    expect(res.ok).toBe(false)
  } finally {
    rmSync(ws, { recursive: true, force: true })
  }
})
