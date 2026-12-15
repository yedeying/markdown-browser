import { afterEach, beforeEach, expect, test } from 'bun:test'
import { h, render } from 'preact'
import { act } from 'preact/test-utils'
import { Window } from 'happy-dom'
import { getPref } from '../utils/prefs.js'
import SettingsDialog from './SettingsDialog.js'

let dom: Window
let container: HTMLElement
const realFetch = globalThis.fetch

beforeEach(() => {
  dom = new Window({ url: 'http://localhost:8888/' })
  ;(globalThis as unknown as { window: Window }).window = dom
  ;(globalThis as unknown as { document: Document }).document = dom.document as unknown as Document
  ;(globalThis as unknown as { navigator: Navigator }).navigator = dom.navigator as unknown as Navigator
  ;(globalThis as unknown as { localStorage: Storage }).localStorage = dom.localStorage as unknown as Storage
  ;(globalThis as unknown as { HTMLElement: typeof HTMLElement }).HTMLElement = dom.HTMLElement as unknown as typeof HTMLElement
  ;(globalThis as unknown as { Node: typeof Node }).Node = dom.Node as unknown as typeof Node
  ;(globalThis as unknown as { requestAnimationFrame: typeof requestAnimationFrame }).requestAnimationFrame =
    (cb) => setTimeout(() => cb(Date.now()), 0) as unknown as number
  ;(globalThis as unknown as { cancelAnimationFrame: typeof cancelAnimationFrame }).cancelAnimationFrame =
    (id) => clearTimeout(id)

  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ ok: false }), { status: 401 })) as unknown as typeof fetch

  container = dom.document.createElement('div') as unknown as HTMLElement
  dom.document.body.appendChild(container)
})

afterEach(() => {
  act(() => render(null, container))
  dom.close()
  globalThis.fetch = realFetch
  delete (globalThis as Partial<typeof globalThis>).Node
  delete (globalThis as Partial<typeof globalThis>).HTMLElement
  delete (globalThis as Partial<typeof globalThis>).localStorage
  delete (globalThis as Partial<typeof globalThis>).navigator
  delete (globalThis as Partial<typeof globalThis>).document
  delete (globalThis as Partial<typeof globalThis>).window
  delete (globalThis as Partial<typeof globalThis>).requestAnimationFrame
  delete (globalThis as Partial<typeof globalThis>).cancelAnimationFrame
})

test('SettingsDialog uses CustomSelect instead of native <select> and Escape closes only the dropdown', async () => {
  let closed = 0
  await act(async () => render(h(SettingsDialog, {
    onClose: () => { closed++ },
    mountConfigurable: false,
  }), container))

  const dialog = container.querySelector('.settings-dialog') as HTMLElement
  expect(dialog).toBeTruthy()
  expect(dialog.querySelectorAll('select')).toHaveLength(0)

  const folderTrigger = dialog.querySelector('[data-testid="settings-folder-view"]') as HTMLButtonElement
  expect(folderTrigger).toBeTruthy()
  expect(folderTrigger.getAttribute('aria-expanded')).toBe('false')

  // Open dropdown -> renders portal menu on document.body
  await act(async () => { folderTrigger.click() })
  const menu = dom.document.body.querySelector('[data-testid="settings-folder-view-menu"]') as HTMLElement
  expect(menu).toBeTruthy()
  expect(folderTrigger.getAttribute('aria-expanded')).toBe('true')

  // Escape closes only the dropdown, NOT SettingsDialog
  await act(async () => {
    dom.dispatchEvent(new dom.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }) as unknown as Event)
  })
  expect(dom.document.body.querySelector('[data-testid="settings-folder-view-menu"]')).toBeNull()
  expect(closed).toBe(0)

  // Reopen & select "瀑布流" (masonry)
  await act(async () => { folderTrigger.click() })
  const masonryOpt = dom.document.body.querySelector('[data-testid="settings-folder-view-menu"] [data-value="masonry"]') as HTMLButtonElement
  expect(masonryOpt).toBeTruthy()
  await act(async () => { masonryOpt.click() })

  expect(getPref('folderView')).toBe('masonry')
  expect(folderTrigger.getAttribute('data-value')).toBe('masonry')
  expect(dom.document.body.querySelector('[data-testid="settings-folder-view-menu"]')).toBeNull()
})
