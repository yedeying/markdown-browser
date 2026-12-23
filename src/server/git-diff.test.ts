import { afterEach, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { collectGitRepoDiff } from './git-diff.js'
import { parseUnifiedDiff } from '../shared/diff/unifiedPatch.js'

const tempDirs: string[] = []

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

function git(cwd: string, ...args: string[]) {
  const proc = spawnSync('git', args, { cwd, encoding: 'utf-8' })
  if (proc.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${proc.stderr || proc.stdout}`)
  }
  return proc.stdout
}

test('collectGitRepoDiff returns null for non-git directory', () => {
  const dir = mkdtempSync(join(tmpdir(), 'vmd-nogit-'))
  tempDirs.push(dir)
  expect(collectGitRepoDiff(dir)).toBeNull()
})

test('collectGitRepoDiff includes modified tracked files, untracked files, and empty new files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'vmd-gitdiff-'))
  tempDirs.push(dir)

  git(dir, 'init')
  git(dir, 'config', 'user.email', 'test@example.com')
  git(dir, 'config', 'user.name', 'Test User')

  writeFileSync(join(dir, 'tracked.txt'), 'line1\nline2\n', 'utf-8')
  git(dir, 'add', 'tracked.txt')
  git(dir, 'commit', '-m', 'init')

  // Modify tracked file
  writeFileSync(join(dir, 'tracked.txt'), 'line1\nline2-updated\n', 'utf-8')
  // Untracked non-empty file
  writeFileSync(join(dir, 'new-file.ts'), 'export const a = 1\nexport const b = 2\n', 'utf-8')
  // Untracked empty file
  writeFileSync(join(dir, 'empty.txt'), '', 'utf-8')

  const result = collectGitRepoDiff(dir)
  expect(result).not.toBeNull()
  expect(result!.untrackedFiles.sort()).toEqual(['empty.txt', 'new-file.ts'])

  const files = parseUnifiedDiff(result!.patchContent)
  expect(files).toHaveLength(3)

  const byPath = new Map(files.map((f) => [f.displayPath, f]))
  expect(byPath.get('tracked.txt')?.status).toBe('modified')
  expect(byPath.get('new-file.ts')?.status).toBe('added')
  expect(byPath.get('new-file.ts')?.oldPath).toBe('/dev/null')
  expect(byPath.get('new-file.ts')?.addedLines).toBe(2)

  expect(byPath.get('empty.txt')?.status).toBe('added')
  expect(byPath.get('empty.txt')?.oldPath).toBe('/dev/null')
  expect(byPath.get('empty.txt')?.addedLines).toBe(0)

  // includeUntracked: false excludes untracked files
  const trackedOnly = collectGitRepoDiff(dir, { includeUntracked: false })
  expect(trackedOnly).not.toBeNull()
  expect(trackedOnly!.untrackedFiles).toEqual([])
  const trackedFiles = parseUnifiedDiff(trackedOnly!.patchContent)
  expect(trackedFiles).toHaveLength(1)
  expect(trackedFiles[0].displayPath).toBe('tracked.txt')

  // Stage a modified file and a new file alongside unstaged & untracked changes
  writeFileSync(join(dir, 'staged-mod.txt'), 'v1\n', 'utf-8')
  git(dir, 'add', 'staged-mod.txt')
  git(dir, 'commit', '-m', 'add staged-mod')
  writeFileSync(join(dir, 'staged-mod.txt'), 'v2\n', 'utf-8')
  git(dir, 'add', 'staged-mod.txt')
  writeFileSync(join(dir, 'staged-new.txt'), 'hello staged\n', 'utf-8')
  git(dir, 'add', 'staged-new.txt')

  const mixed = collectGitRepoDiff(dir)
  expect(mixed).not.toBeNull()
  expect(mixed!.sections.map((s) => s.stage)).toEqual(['staged', 'unstaged', 'untracked'])

  const stagedOnly = collectGitRepoDiff(dir, { staged: true })
  expect(stagedOnly).not.toBeNull()
  expect(stagedOnly!.sections.map((s) => s.stage)).toEqual(['staged'])
  const stagedFiles = parseUnifiedDiff(stagedOnly!.sections[0].content)
  expect(stagedFiles.map((f) => [f.displayPath, f.status]).sort()).toEqual([
    ['staged-mod.txt', 'modified'],
    ['staged-new.txt', 'added'],
  ])
})
