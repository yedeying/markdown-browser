import { expect, test } from 'bun:test'
import { getMatchedCharIndices, getSplitPathMatchedIndices, scoreFileMatch } from './searchScore.js'

test('scoreFileMatch ranks exact > stem > prefix > boundary > substring > path > fuzzy', () => {
  const exact = scoreFileMatch('a/nav.ts', 'nav.ts', 'nav.ts')
  const stem = scoreFileMatch('a/nav.ts', 'nav.ts', 'nav')
  const prefix = scoreFileMatch('a/navigate.ts', 'navigate.ts', 'nav')
  const boundary = scoreFileMatch('a/myNav.ts', 'myNav.ts', 'nav')
  const substring = scoreFileMatch('a/xnavx.ts', 'xnavx.ts', 'nav')
  const pathHit = scoreFileMatch('nav/index.ts', 'index.ts', 'nav')
  const fuzzy = scoreFileMatch('a/n_a_v.ts', 'n_a_v.ts', 'nav')

  expect(exact).toBeGreaterThan(stem)
  expect(stem).toBeGreaterThan(prefix)
  expect(prefix).toBeGreaterThan(boundary)
  expect(boundary).toBeGreaterThan(substring)
  expect(substring).toBeGreaterThan(pathHit)
  expect(pathHit).toBeGreaterThan(fuzzy)
  expect(fuzzy).toBeGreaterThan(0)
})

test('scoreFileMatch supports multi-token queries and returns 0 when a token misses', () => {
  expect(scoreFileMatch('pages/Mission/navigateByRedirectType.ts', 'navigateByRedirectType.ts', 'mission nav')).toBeGreaterThan(0)
  expect(scoreFileMatch('pages/Mission/navigateByRedirectType.ts', 'navigateByRedirectType.ts', 'mission zzz')).toBe(0)
})

test('getMatchedCharIndices highlights substring first and falls back to subsequence', () => {
  expect([...getMatchedCharIndices('navigateByRedirectType.ts', 'nav')]).toEqual([0, 1, 2])
  expect([...getMatchedCharIndices('navigateByRedirectType.ts', 'nbrt')]).toEqual([0, 8, 10, 17])
})

test('scoreFileMatch supports cross-path fuzzy subsequence queries like a/b/c matching ac', () => {
  const crossFuzzy = scoreFileMatch('a/b/c', 'c', 'ac')
  const fileFuzzy = scoreFileMatch('d/a_c.ts', 'a_c.ts', 'ac')
  expect(crossFuzzy).toBeGreaterThan(0)
  expect(fileFuzzy).toBeGreaterThan(crossFuzzy)
  expect(scoreFileMatch('a/b/d', 'd', 'ac')).toBe(0)
})

test('getSplitPathMatchedIndices highlights directory and file parts for cross-path fuzzy match', () => {
  const { nameIndices, dirIndices } = getSplitPathMatchedIndices('a/b/c', 'c', 'ac')
  expect([...dirIndices]).toEqual([0])
  expect([...nameIndices]).toEqual([0])
})
