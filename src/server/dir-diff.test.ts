import { afterEach, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { collectDirPairEntries, collectPartialChangesetEntry } from './dir-diff.js'

const tempDirs: string[] = []

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

test('collectDirPairEntries returns modified, added, and deleted files while skipping identical ones', () => {
  const base = mkdtempSync(join(tmpdir(), 'vmd-dirdiff-'))
  tempDirs.push(base)
  const left = join(base, 'left')
  const right = join(base, 'right')
  mkdirSync(join(left, 'sub'), { recursive: true })
  mkdirSync(join(right, 'sub'), { recursive: true })

  writeFileSync(join(left, 'same.txt'), 'identical\n')
  writeFileSync(join(right, 'same.txt'), 'identical\n')

  writeFileSync(join(left, 'mod.ts'), 'const a = 1\n')
  writeFileSync(join(right, 'mod.ts'), 'const a = 2\n')

  writeFileSync(join(right, 'sub', 'added.md'), '# hello\n')
  writeFileSync(join(left, 'removed.txt'), 'bye\n')

  const entries = collectDirPairEntries(left, right)
  expect(entries.map((e) => [e.label, e.status])).toEqual([
    ['mod.ts', 'modified'],
    ['removed.txt', 'deleted'],
    ['sub/added.md', 'added'],
  ])
})

test('collectPartialChangesetEntry batches 1/3, 2/3, 3/3 and cleans up staging file', () => {
  const base = mkdtempSync(join(tmpdir(), 'vmd-cs-'))
  tempDirs.push(base)

  const f1l = join(base, 'a-l.ts')
  const f1r = join(base, 'a-r.ts')
  const f2l = join(base, 'b-l.ts')
  const f2r = join(base, 'b-r.ts')
  const f3r = join(base, 'c-r.md')
  writeFileSync(f1l, '1\n')
  writeFileSync(f1r, '2\n')
  writeFileSync(f2l, 'x\n')
  writeFileSync(f2r, 'y\n')
  writeFileSync(f3r, '# new\n')

  const r1 = collectPartialChangesetEntry({
    leftPath: f1l, rightPath: f1r, relativePath: 'a.ts',
    counter: 1, total: 3, groupKey: 'test-batch', stagingDir: base,
  })
  expect(r1.ready).toBe(false)
  expect(existsSync(r1.stagingFile)).toBe(true)

  const r2 = collectPartialChangesetEntry({
    leftPath: f2l, rightPath: f2r, relativePath: 'b.ts',
    counter: 2, total: 3, groupKey: 'test-batch', stagingDir: base,
  })
  expect(r2.ready).toBe(false)

  const r3 = collectPartialChangesetEntry({
    leftPath: '/dev/null', rightPath: f3r, relativePath: 'c.md',
    counter: 3, total: 3, groupKey: 'test-batch', stagingDir: base,
  })
  expect(r3.ready).toBe(true)
  expect(existsSync(r3.stagingFile)).toBe(false)
  expect(r3.entries.map((e) => [e.label, e.status])).toEqual([
    ['a.ts', 'modified'],
    ['b.ts', 'modified'],
    ['c.md', 'added'],
  ])
})
