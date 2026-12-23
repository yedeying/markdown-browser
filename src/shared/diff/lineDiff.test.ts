import { expect, test } from 'bun:test'
import { computeLineDiff, computeWordDiff } from './lineDiff.js'

test('computeLineDiff handles identical, add, remove, and modify with word spans', () => {
  const same = computeLineDiff('a\nb\nc', 'a\nb\nc')
  expect(same.hunks).toHaveLength(0)
  expect(same.stats).toEqual({ added: 0, removed: 0, hunks: 0 })

  const changed = computeLineDiff(
    'const foo = 1\nconst bar = 2\nconst baz = 3',
    'const foo = 1\nconst bar = 200\nconst baz = 3\nconst qux = 4',
  )
  expect(changed.stats.added).toBe(2)
  expect(changed.stats.removed).toBe(1)
  expect(changed.hunks).toHaveLength(2)

  const modRow = changed.hunks[0].rows[0]
  expect(modRow.kind).toBe('modify')
  expect(modRow.leftSpans?.some((s) => s.kind === 'remove' && s.text === '2')).toBe(true)
  expect(modRow.rightSpans?.some((s) => s.kind === 'add' && s.text === '200')).toBe(true)
})

test('computeLineDiff folds long unchanged stretches keeping 3-line context around hunks', () => {
  const lines = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`)
  const right = [...lines]
  right[14] = 'line 15 changed'
  const res = computeLineDiff(lines.join('\n'), right.join('\n'), { contextLines: 3 })
  expect(res.hunks).toHaveLength(1)
  const collapsed = res.blocks.filter((b) => b.type === 'context' && b.collapsed)
  expect(collapsed.length).toBeGreaterThanOrEqual(2)
})

test('computeWordDiff highlights token changes cleanly', () => {
  const { leftSpans, rightSpans } = computeWordDiff('hello old world', 'hello new world')
  expect(leftSpans).toEqual([
    { text: 'hello ', kind: 'equal' },
    { text: 'old', kind: 'remove' },
    { text: ' world', kind: 'equal' },
  ])
  expect(rightSpans).toEqual([
    { text: 'hello ', kind: 'equal' },
    { text: 'new', kind: 'add' },
    { text: ' world', kind: 'equal' },
  ])
})
