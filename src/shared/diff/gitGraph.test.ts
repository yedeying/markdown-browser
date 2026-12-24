import { expect, test } from 'bun:test'
import { buildGitGraphRows, type GitCommitSummary } from './gitGraph.js'

const c = (hash: string, parents: string[], subject = hash): GitCommitSummary => ({
  hash,
  shortHash: hash.slice(0, 7),
  parents,
  author: 'dev',
  timestamp: 1700000000,
  refs: [],
  subject,
})

test('buildGitGraphRows lays out linear history on lane 0', () => {
  const rows = buildGitGraphRows([
    c('aaa', ['bbb']),
    c('bbb', ['ccc']),
    c('ccc', []),
  ])
  expect(rows.map((r) => r.lane)).toEqual([0, 0, 0])
  expect(rows[0].hasTopConnection).toBe(false)
  expect(rows[0].hasBottomConnection).toBe(true)
  expect(rows[1].hasTopConnection).toBe(true)
  expect(rows[2].hasBottomConnection).toBe(false)
})

test('buildGitGraphRows lays out branch and merge commit across two lanes', () => {
  const rows = buildGitGraphRows([
    c('merge', ['main1', 'feat1']),
    c('feat1', ['base']),
    c('main1', ['base']),
    c('base', []),
  ])
  expect(rows[0].lane).toBe(0)
  expect(rows[0].outgoing.some((e) => e.fromLane === 0 && e.toLane === 1)).toBe(true)
  expect(rows[1].lane).toBe(1)
  expect(rows[2].lane).toBe(0)
  // main1 connects cleanly into base's lane (lane 1)
  expect(rows[2].outgoing.some((e) => e.fromLane === 0 && e.toLane === rows[3].lane)).toBe(true)

  // When first-parent comes before merged branch, main stays on lane 0 throughout
  const rowsFirstParent = buildGitGraphRows([
    c('merge', ['main1', 'feat1']),
    c('main1', ['base']),
    c('feat1', ['base']),
    c('base', []),
  ])
  expect(rowsFirstParent.map((r) => r.lane)).toEqual([0, 0, 1, 0])
  expect(rowsFirstParent[2].outgoing.some((e) => e.fromLane === 1 && e.toLane === 0)).toBe(true)
})

test('buildGitGraphRows handles missing/truncated parents cleanly (scoped log)', () => {
  const rows = buildGitGraphRows([
    c('c2', ['missing-parent']),
    c('c1', ['other-missing']),
  ])
  expect(rows).toHaveLength(2)
  expect(rows[0].lane).toBe(0)
  expect(rows[1].lane).toBe(1)
})
