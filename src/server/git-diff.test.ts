import { afterEach, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  collectGitCommitDetail,
  collectGitRepoDiff,
  collectGitRepoLog,
  commitGitRepoScope,
  inspectGitRepoStatus,
} from './git-diff.js'
import { createDirRouter } from './routes/dir.js'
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

test('inspectGitRepoStatus and scopeDir limit diff strictly to subdirectory and /api/git/* routes work', async () => {
  const outer = mkdtempSync(join(tmpdir(), 'vmd-gitscope-'))
  tempDirs.push(outer)
  const repo = join(outer, 'my-repo')
  const sub = join(repo, 'sub')
  const distDir = join(outer, 'dist')
  mkdirSync(sub, { recursive: true })
  mkdirSync(distDir, { recursive: true })

  git(repo, 'init', '-b', 'feat/diff-btn')
  git(repo, 'config', 'user.email', 'test@example.com')
  git(repo, 'config', 'user.name', 'Test User')
  writeFileSync(join(repo, 'root.txt'), 'root-v1\n', 'utf-8')
  writeFileSync(join(sub, 'child.ts'), 'export const x = 1\n', 'utf-8')
  git(repo, 'add', '.')
  git(repo, 'commit', '-m', 'init')

  // Changes both at root and under sub/
  writeFileSync(join(repo, 'root.txt'), 'root-v2\n', 'utf-8')
  writeFileSync(join(sub, 'child.ts'), 'export const x = 2\n', 'utf-8')
  writeFileSync(join(sub, 'new-child.md'), '# new\n', 'utf-8')

  expect(inspectGitRepoStatus(outer).isGit).toBe(false)
  const rootSt = inspectGitRepoStatus(repo)
  expect(rootSt.isGit).toBe(true)
  expect(rootSt.scopePath).toBe('')
  expect(rootSt.branch).toBe('feat/diff-btn')

  const subSt = inspectGitRepoStatus(sub)
  expect(subSt.isGit).toBe(true)
  expect(subSt.scopePath).toBe('sub')

  const scoped = collectGitRepoDiff(sub, { scopeDir: sub })
  expect(scoped).not.toBeNull()
  expect(scoped!.scopePath).toBe('sub')
  const scopedFiles = parseUnifiedDiff(scoped!.patchContent).map((f) => f.displayPath).sort()
  expect(scopedFiles).toEqual(['sub/child.ts', 'sub/new-child.md'])

  const router = createDirRouter(outer, distDir, null)
  try {
    const statusNoGit = await router.app.request('/api/git/status?path=')
    expect(statusNoGit.status).toBe(200)
    expect((await statusNoGit.json() as { isGit: boolean }).isGit).toBe(false)

    const statusSub = await router.app.request('/api/git/status?path=my-repo/sub')
    expect(statusSub.status).toBe(200)
    const statusBody = await statusSub.json() as { isGit: boolean; scopePath: string; branch: string; repoRoot?: string }
    expect(statusBody.isGit).toBe(true)
    expect(statusBody.scopePath).toBe('sub')
    expect(statusBody.branch).toBe('feat/diff-btn')
    expect(statusBody.repoRoot).toBeUndefined()

    const diffSub = await router.app.request('/api/git/diff?path=my-repo/sub')
    expect(diffSub.status).toBe(200)
    const diffBody = await diffSub.json() as { isGit: boolean; scopePath: string; patchContent: string; patchSections: Array<{ stage?: string }> }
    expect(diffBody.isGit).toBe(true)
    expect(diffBody.scopePath).toBe('sub')
    expect(parseUnifiedDiff(diffBody.patchContent).map((f) => f.displayPath).sort()).toEqual(['sub/child.ts', 'sub/new-child.md'])
    expect(diffBody.patchSections.map((s) => s.stage)).toEqual(['unstaged', 'untracked'])

    const blocked = await router.app.request('/api/git/status?path=../outside')
    expect(blocked.status).toBe(403)

    // Pre-stage root.txt (outside sub/) to ensure scoped commit leaves it untouched
    git(repo, 'add', 'root.txt')
    expect(inspectGitRepoStatus(sub).hasChanges).toBe(true)

    // Empty message rejected
    const emptyMsg = await router.app.request('/api/git/commit', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: 'my-repo/sub', message: '   ' }),
    })
    expect(emptyMsg.status).toBe(400)

    // Traversal rejected
    const badPath = await router.app.request('/api/git/commit', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: '../outside', message: 'nope' }),
    })
    expect(badPath.status).toBe(403)

    // Scoped commit via API commits ONLY sub/child.ts and sub/new-child.md
    const commitRes = await router.app.request('/api/git/commit', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: 'my-repo/sub', message: 'feat: scoped commit' }),
    })
    expect(commitRes.status).toBe(200)
    const commitBody = await commitRes.json() as { ok: boolean; hash: string; scopePath: string }
    expect(commitBody.ok).toBe(true)
    expect(commitBody.hash.length).toBeGreaterThanOrEqual(4)
    expect(commitBody.scopePath).toBe('sub')

    const committedFiles = git(repo, 'show', '--name-only', '--pretty=', 'HEAD')
      .trim()
      .split('\n')
      .filter(Boolean)
      .sort()
    expect(committedFiles).toEqual(['sub/child.ts', 'sub/new-child.md'])

    // sub/ is now clean while root.txt remains dirty/staged
    expect(inspectGitRepoStatus(sub).hasChanges).toBe(false)
    expect(inspectGitRepoStatus(repo).hasChanges).toBe(true)

    // Direct call on clean dir fails gracefully
    expect(commitGitRepoScope(sub, 'nothing').ok).toBe(false)

    // Git log & commit detail (including scoped filter & invalid hash rejection)
    const logRes = await router.app.request('/api/git/log?path=my-repo/sub&limit=10')
    expect(logRes.status).toBe(200)
    const logBody = await logRes.json() as { isGit: boolean; scopePath: string; commits: Array<{ hash: string; subject: string }>; hasMore: boolean }
    expect(logBody.isGit).toBe(true)
    expect(logBody.scopePath).toBe('sub')
    expect(logBody.commits[0].subject).toBe('feat: scoped commit')
    expect(logBody.hasMore).toBe(false)

    const badHash = await router.app.request('/api/git/commit?path=my-repo/sub&hash=not-a-hash!')
    expect(badHash.status).toBe(400)

    const detailRes = await router.app.request(`/api/git/commit?path=my-repo/sub&hash=${logBody.commits[0].hash}`)
    expect(detailRes.status).toBe(200)
    const detailBody = await detailRes.json() as { subject: string; patchContent: string; scopePath: string }
    expect(detailBody.subject).toBe('feat: scoped commit')
    expect(detailBody.scopePath).toBe('sub')
    expect(parseUnifiedDiff(detailBody.patchContent).map((f) => f.displayPath).sort()).toEqual([
      'sub/child.ts',
      'sub/new-child.md',
    ])

    // Direct helper check
    expect(collectGitRepoLog(repo, { limit: 1 }).commits).toHaveLength(1)
    expect(collectGitCommitDetail(repo, 'invalid!')).toBeNull()
  } finally {
    router.watcher.close()
  }

  // Readonly mount blocks POST /api/git/commit with 403
  const roRouter = createDirRouter(outer, distDir, null, { readonly: true })
  try {
    const roRes = await roRouter.app.request('/api/git/commit', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: 'my-repo', message: 'blocked' }),
    })
    expect(roRes.status).toBe(403)
  } finally {
    roRouter.watcher.close()
  }
})
