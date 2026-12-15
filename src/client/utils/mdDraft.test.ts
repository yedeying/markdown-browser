import { afterEach, beforeEach, expect, test } from 'bun:test'
import { Window } from 'happy-dom'
import { clearMdDraft, getMdDraft, getMdDraftKey, hasMdDraft, setMdDraft } from './mdDraft.js'

let dom: Window

beforeEach(() => {
  dom = new Window({ url: 'http://localhost:8888/' })
  ;(globalThis as unknown as { window: Window }).window = dom
  ;(globalThis as unknown as { localStorage: Storage }).localStorage = dom.localStorage as unknown as Storage
})

afterEach(() => {
  delete (globalThis as unknown as { __VMD_SHARE_TOKEN__?: string }).__VMD_SHARE_TOKEN__
  delete (globalThis as unknown as { __VMD_CURRENT_MOUNT__?: string }).__VMD_CURRENT_MOUNT__
  dom.close()
  delete (globalThis as Partial<typeof globalThis>).window
  delete (globalThis as Partial<typeof globalThis>).localStorage
})

test('stores, retrieves, checks, and clears markdown drafts in localStorage', () => {
  expect(hasMdDraft('notes/todo.md')).toBe(false)
  expect(getMdDraft('notes/todo.md')).toBeNull()

  setMdDraft('notes/todo.md', '# Draft Title')
  expect(hasMdDraft('notes/todo.md')).toBe(true)
  expect(getMdDraft('notes/todo.md')).toBe('# Draft Title')

  clearMdDraft('notes/todo.md')
  expect(hasMdDraft('notes/todo.md')).toBe(false)
  expect(getMdDraft('notes/todo.md')).toBeNull()
})

test('isolates markdown draft keys across mount and share scopes', () => {
  expect(getMdDraftKey('a.md')).toBe('vmd_md_draft:default:a.md')

  setMdDraft('a.md', 'default draft')
  ;(globalThis as unknown as { __VMD_CURRENT_MOUNT__?: string }).__VMD_CURRENT_MOUNT__ = 'work'
  expect(getMdDraftKey('a.md')).toBe('vmd_md_draft:work:a.md')
  expect(getMdDraft('a.md')).toBeNull()

  setMdDraft('a.md', 'work draft')
  ;(globalThis as unknown as { __VMD_SHARE_TOKEN__?: string }).__VMD_SHARE_TOKEN__ = 'tok123'
  expect(getMdDraftKey('a.md')).toBe('vmd_md_draft:/share/tok123:a.md')
  expect(getMdDraft('a.md')).toBeNull()
})
