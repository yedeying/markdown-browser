import { expect, test } from 'bun:test'
import { hasConflictMarkers, parseConflictFile, serializeConflictResolution } from './conflictParser.js'

test('parses and resolves standard 2-way conflict markers', () => {
  const text = [
    'line 1',
    '<<<<<<< HEAD',
    'ours line',
    '=======',
    'theirs line',
    '>>>>>>> feature-branch',
    'line 2',
  ].join('\n')

  expect(hasConflictMarkers(text)).toBe(true)
  expect(hasConflictMarkers('normal text\nno conflicts')).toBe(false)

  const { segments, hunks } = parseConflictFile(text)
  expect(hunks).toHaveLength(1)
  expect(hunks[0].leftLabel).toBe('HEAD')
  expect(hunks[0].rightLabel).toBe('feature-branch')
  expect(hunks[0].leftLines).toEqual(['ours line'])
  expect(hunks[0].rightLines).toEqual(['theirs line'])

  expect(serializeConflictResolution(segments, { [hunks[0].id]: ['ours line'] })).toBe(
    'line 1\nours line\nline 2',
  )
  expect(serializeConflictResolution(segments, { [hunks[0].id]: ['ours line', 'theirs line'] })).toBe(
    'line 1\nours line\ntheirs line\nline 2',
  )
  // Unresolved preserves markers
  expect(serializeConflictResolution(segments, {})).toBe(text)
})

test('parses diff3 conflict markers with ||||||| base section', () => {
  const text = [
    '<<<<<<< HEAD',
    'left',
    '||||||| merged common ancestors',
    'base',
    '=======',
    'right',
    '>>>>>>> branch',
  ].join('\n')

  const { hunks } = parseConflictFile(text)
  expect(hunks).toHaveLength(1)
  expect(hunks[0].baseLines).toEqual(['base'])
  expect(hunks[0].baseLabel).toBe('merged common ancestors')
})
