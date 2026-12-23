import { expect, test } from 'bun:test'
import { computeLineDiff } from './lineDiff.js'
import {
  applyTwoWayHunk,
  computeThreeWayMerge,
  createHistory,
  pushHistory,
  redoHistory,
  serializeThreeWayMerge,
  undoHistory,
} from './mergeEngine.js'

test('applyTwoWayHunk copies hunk left-to-right and right-to-left accurately', () => {
  const left = 'a\nold\nc'
  const right = 'a\nnew\nc'
  const { hunks } = computeLineDiff(left, right)
  expect(hunks).toHaveLength(1)

  expect(applyTwoWayHunk(left, right, hunks[0], 'left-to-right')).toEqual({
    leftText: 'a\nold\nc',
    rightText: 'a\nold\nc',
  })
  expect(applyTwoWayHunk(left, right, hunks[0], 'right-to-left')).toEqual({
    leftText: 'a\nnew\nc',
    rightText: 'a\nnew\nc',
  })
})

test('computeThreeWayMerge auto-merges non-overlapping edits and flags overlapping conflicts', () => {
  const base = '1\n2\n3\n4\n5\n6'
  const local = '1-local\n2\n3\n4-local\n5\n6'
  const remote = '1\n2\n3\n4-remote\n5\n6-remote'

  const { segments, hunks } = computeThreeWayMerge(base, local, remote)
  expect(hunks).toHaveLength(3)
  expect(hunks[0].isConflict).toBe(false)
  expect(hunks[0].status).toBe('local')
  expect(hunks[1].isConflict).toBe(true)
  expect(hunks[1].status).toBe('unresolved')
  expect(hunks[2].isConflict).toBe(false)
  expect(hunks[2].status).toBe('remote')

  const merged = serializeThreeWayMerge(segments, {
    [hunks[1].id]: { lines: ['4-local', '4-remote'], status: 'both' },
  })
  expect(merged).toBe('1-local\n2\n3\n4-local\n4-remote\n5\n6-remote')
})

test('HistoryStack supports push, undo, redo, and truncates future branch on push', () => {
  let s = createHistory('v0')
  s = pushHistory(s, 'v1')
  s = pushHistory(s, 'v2')
  expect(s.present).toBe('v2')

  s = undoHistory(s)
  expect(s.present).toBe('v1')
  s = redoHistory(s)
  expect(s.present).toBe('v2')

  s = undoHistory(s)
  s = pushHistory(s, 'v3')
  expect(s.present).toBe('v3')
  expect(s.future).toEqual([])
})
