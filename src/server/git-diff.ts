import { spawnSync } from 'node:child_process'
import { realpathSync, statSync } from 'fs'
import { basename, relative, resolve } from 'path'
import type { DiffPatchSection } from '../shared/diff/types.js'
import type { GitCommitDetail, GitCommitSummary } from '../shared/diff/gitGraph.js'

export interface GitRepoStatus {
  isGit: boolean
  repoRoot?: string
  repoName?: string
  scopePath?: string
  branch?: string
  hasChanges?: boolean
}

export type GitCommitResult =
  | { ok: true; hash: string; summary: string; scopePath: string }
  | { ok: false; error: string }

export interface GitRepoDiffOptions {
  staged?: boolean
  includeUntracked?: boolean
  /** 仅收集该目录及其子层级的变更（必须在仓库内） */
  scopeDir?: string
}

export interface GitRepoDiffResult {
  repoRoot: string
  repoName: string
  scopePath: string
  patchContent: string
  sections: DiffPatchSection[]
  untrackedFiles: string[]
}

function canonicalizeDir(dir: string): string {
  const abs = resolve(dir)
  try {
    return realpathSync(abs)
  } catch {
    return abs
  }
}

/**
 * 检查目标目录是否位于 Git 仓库内，并返回相对仓库根目录的 scopePath 与分支名。
 */
export function inspectGitRepoStatus(targetDir: string): GitRepoStatus {
  const realTarget = canonicalizeDir(targetDir)
  const rootProc = spawnSync('git', ['rev-parse', '--show-toplevel'], {
    cwd: realTarget,
    encoding: 'utf-8',
  })
  if (rootProc.status !== 0) return { isGit: false }
  const rawRoot = (rootProc.stdout || '').trim()
  if (!rawRoot) return { isGit: false }
  const realRoot = canonicalizeDir(rawRoot)

  const rel = relative(realRoot, realTarget).replace(/\\/g, '/')
  const scopePath = rel === '.' ? '' : rel
  if (scopePath === '..' || scopePath.startsWith('../')) {
    return { isGit: false }
  }

  let branch: string | undefined
  const branchProc = spawnSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
    cwd: realRoot,
    encoding: 'utf-8',
  })
  if (branchProc.status === 0) {
    const b = (branchProc.stdout || '').trim()
    if (b && b !== 'HEAD') branch = b
  }

  const pathspec = scopePath ? ['--', scopePath] : []
  const statusProc = spawnSync('git', ['status', '--porcelain', '--untracked-files=normal', ...pathspec], {
    cwd: realRoot,
    encoding: 'utf-8',
    maxBuffer: 8 * 1024 * 1024,
  })
  const hasChanges = statusProc.status === 0 && Boolean((statusProc.stdout || '').trim())

  return {
    isGit: true,
    repoRoot: realRoot,
    repoName: basename(realRoot),
    scopePath,
    branch,
    hasChanges,
  }
}

/**
 * 自动暂存并提交指定目录及其子层级的全部修改/删除/新增文件（不影响目录外变更）。
 */
export function commitGitRepoScope(targetDir: string, message: string): GitCommitResult {
  const trimmedMsg = (message || '').trim()
  if (!trimmedMsg) {
    return { ok: false, error: 'Commit message 不能为空' }
  }

  const st = inspectGitRepoStatus(targetDir)
  if (!st.isGit || !st.repoRoot) {
    return { ok: false, error: '当前目录不是 Git 仓库' }
  }
  if (!st.hasChanges) {
    return { ok: false, error: '当前目录以下暂无可提交的变更' }
  }

  const repoRoot = st.repoRoot
  const scopePath = st.scopePath || ''
  const pathspec = scopePath ? ['--', scopePath] : []

  const addProc = spawnSync('git', ['add', '-A', ...pathspec], {
    cwd: repoRoot,
    encoding: 'utf-8',
  })
  if (addProc.status !== 0) {
    return { ok: false, error: (addProc.stderr || addProc.stdout || 'git add 失败').trim() }
  }

  const hasHead = spawnSync('git', ['rev-parse', '--verify', 'HEAD'], {
    cwd: repoRoot,
    encoding: 'utf-8',
  }).status === 0

  const commitArgs = scopePath
    ? (hasHead
        ? ['commit', '--only', '-m', trimmedMsg, '--', scopePath]
        : ['commit', '-m', trimmedMsg, '--', scopePath])
    : ['commit', '-m', trimmedMsg]

  const commitProc = spawnSync('git', commitArgs, {
    cwd: repoRoot,
    encoding: 'utf-8',
  })
  if (commitProc.status !== 0) {
    return { ok: false, error: (commitProc.stderr || commitProc.stdout || 'git commit 失败').trim() }
  }

  const hashProc = spawnSync('git', ['rev-parse', '--short', 'HEAD'], {
    cwd: repoRoot,
    encoding: 'utf-8',
  })
  const hash = (hashProc.stdout || '').trim()
  const summary = (commitProc.stdout || '').split('\n')[0]?.trim() || ''

  return { ok: true, hash, summary, scopePath }
}

const COMMIT_HASH_RE = /^[0-9a-f]{4,40}$/i

export interface GitRepoLogResult {
  isGit: boolean
  repoName?: string
  scopePath?: string
  branch?: string
  commits: GitCommitSummary[]
  hasMore: boolean
}

/**
 * 获取当前目录及子层级的 Git 提交历史（拓扑序，适合 Graph 渲染）。
 */
export function collectGitRepoLog(
  targetDir: string,
  options?: { scopeDir?: string; limit?: number; skip?: number },
): GitRepoLogResult {
  const st = inspectGitRepoStatus(targetDir)
  if (!st.isGit || !st.repoRoot) {
    return { isGit: false, commits: [], hasMore: false }
  }

  let scopePath = st.scopePath || ''
  if (options?.scopeDir) {
    const rel = relative(st.repoRoot, canonicalizeDir(options.scopeDir)).replace(/\\/g, '/')
    scopePath = rel === '.' ? '' : rel
    if (scopePath === '..' || scopePath.startsWith('../')) {
      return { isGit: false, commits: [], hasMore: false }
    }
  }

  const limit = Math.min(200, Math.max(1, Math.floor(options?.limit ?? 60)))
  const skip = Math.max(0, Math.floor(options?.skip ?? 0))
  const pathspec = scopePath ? ['--', scopePath] : []
  const format = '%H%x1f%h%x1f%P%x1f%an%x1f%at%x1f%D%x1f%s'

  const proc = spawnSync(
    'git',
    ['log', '--topo-order', '--decorate=short', `--format=${format}`, '-n', String(limit + 1), `--skip=${skip}`, ...pathspec],
    {
      cwd: st.repoRoot,
      encoding: 'utf-8',
      maxBuffer: 16 * 1024 * 1024,
    },
  )

  if (proc.status !== 0 || !proc.stdout) {
    return {
      isGit: true,
      repoName: st.repoName,
      scopePath,
      branch: st.branch,
      commits: [],
      hasMore: false,
    }
  }

  const lines = proc.stdout.split('\n').filter((l) => l.length > 0)
  const parsed: GitCommitSummary[] = []
  for (const line of lines) {
    const parts = line.split('\x1f')
    if (parts.length < 7) continue
    const [hash, shortHash, parentsRaw, author, tsRaw, refsRaw, ...subjectParts] = parts
    parsed.push({
      hash,
      shortHash,
      parents: parentsRaw ? parentsRaw.split(' ').filter(Boolean) : [],
      author,
      timestamp: Number(tsRaw) || 0,
      refs: refsRaw ? refsRaw.split(',').map((r) => r.trim()).filter(Boolean) : [],
      subject: subjectParts.join('\x1f'),
    })
  }

  const hasMore = parsed.length > limit
  return {
    isGit: true,
    repoName: st.repoName,
    scopePath,
    branch: st.branch,
    commits: hasMore ? parsed.slice(0, limit) : parsed,
    hasMore,
  }
}

/**
 * 获取单个 commit 的元信息与限定目录范围内的 unified diff。
 */
export function collectGitCommitDetail(
  targetDir: string,
  hash: string,
  options?: { scopeDir?: string },
): GitCommitDetail | null {
  const cleanHash = (hash || '').trim()
  if (!COMMIT_HASH_RE.test(cleanHash)) return null

  const st = inspectGitRepoStatus(targetDir)
  if (!st.isGit || !st.repoRoot) return null

  let scopePath = st.scopePath || ''
  if (options?.scopeDir) {
    const rel = relative(st.repoRoot, canonicalizeDir(options.scopeDir)).replace(/\\/g, '/')
    scopePath = rel === '.' ? '' : rel
    if (scopePath === '..' || scopePath.startsWith('../')) return null
  }
  const pathspec = scopePath ? ['--', scopePath] : []

  const metaFmt = '%H%x1f%h%x1f%P%x1f%an%x1f%ae%x1f%at%x1f%D%x1f%s%x1f%b'
  const metaProc = spawnSync('git', ['show', '--no-patch', `--format=${metaFmt}`, cleanHash], {
    cwd: st.repoRoot,
    encoding: 'utf-8',
    maxBuffer: 4 * 1024 * 1024,
  })
  if (metaProc.status !== 0 || !metaProc.stdout) return null

  const parts = metaProc.stdout.replace(/\n+$/, '').split('\x1f')
  if (parts.length < 8) return null
  const [fullHash, shortHash, parentsRaw, author, email, tsRaw, refsRaw, subject, ...bodyParts] = parts

  const diffProc = spawnSync(
    'git',
    ['diff-tree', '--no-commit-id', '--root', '-r', '-p', '--first-parent', '-M', cleanHash, ...pathspec],
    {
      cwd: st.repoRoot,
      encoding: 'utf-8',
      maxBuffer: 32 * 1024 * 1024,
    },
  )

  return {
    hash: fullHash,
    shortHash,
    parents: parentsRaw ? parentsRaw.split(' ').filter(Boolean) : [],
    author,
    email,
    timestamp: Number(tsRaw) || 0,
    refs: refsRaw ? refsRaw.split(',').map((r) => r.trim()).filter(Boolean) : [],
    subject: subject || '',
    body: bodyParts.join('\x1f'),
    scopePath,
    patchContent: diffProc.status === 0 && diffProc.stdout ? diffProc.stdout : '',
  }
}

/**
 * 收集 Git 仓库的 unified diff，区分 staged / unstaged / untracked 分段。
 * 可通过 scopeDir 将变更范围限制在某子目录及其下级。
 * 若目标目录不是 Git 仓库（或 scopeDir 越出仓库），返回 null。
 */
export function collectGitRepoDiff(
  targetDir: string,
  options?: GitRepoDiffOptions,
): GitRepoDiffResult | null {
  const realTarget = canonicalizeDir(targetDir)
  const rootProc = spawnSync('git', ['rev-parse', '--show-toplevel'], {
    cwd: realTarget,
    encoding: 'utf-8',
  })
  if (rootProc.status !== 0) return null
  const rawRoot = (rootProc.stdout || '').trim()
  if (!rawRoot) return null
  const realRoot = canonicalizeDir(rawRoot)

  let scopePath = ''
  if (options?.scopeDir) {
    const rel = relative(realRoot, canonicalizeDir(options.scopeDir)).replace(/\\/g, '/')
    scopePath = rel === '.' ? '' : rel
    if (scopePath === '..' || scopePath.startsWith('../')) {
      return null
    }
  }
  const pathspec = scopePath ? ['--', scopePath] : []

  const stagedOnly = Boolean(options?.staged)
  const includeUntracked = !stagedOnly && options?.includeUntracked !== false

  const sections: DiffPatchSection[] = []

  // 始终收集已暂存变更（staged），使其在混合态下也能独立展示
  const stagedProc = spawnSync('git', ['diff', '--cached', ...pathspec], {
    cwd: realRoot,
    encoding: 'utf-8',
    maxBuffer: 64 * 1024 * 1024,
  })
  if (stagedProc.status === 0 && stagedProc.stdout) {
    const content = stagedProc.stdout.replace(/\n+$/, '')
    if (content) sections.push({ stage: 'staged', content })
  }

  const untrackedFiles: string[] = []
  if (!stagedOnly) {
    const unstagedProc = spawnSync('git', ['diff', ...pathspec], {
      cwd: realRoot,
      encoding: 'utf-8',
      maxBuffer: 64 * 1024 * 1024,
    })
    if (unstagedProc.status === 0 && unstagedProc.stdout) {
      const content = unstagedProc.stdout.replace(/\n+$/, '')
      if (content) sections.push({ stage: 'unstaged', content })
    }

    if (includeUntracked) {
      const untrackedChunks: string[] = []
      const lsProc = spawnSync('git', ['ls-files', '--others', '--exclude-standard', '-z', ...pathspec], {
        cwd: realRoot,
        encoding: 'utf-8',
        maxBuffer: 16 * 1024 * 1024,
      })
      if (lsProc.status === 0 && lsProc.stdout) {
        const files = lsProc.stdout.split('\0').filter(Boolean)
        for (const relPath of files) {
          const abs = resolve(realRoot, relPath)
          let st
          try {
            st = statSync(abs)
          } catch {
            continue
          }
          if (!st.isFile()) continue
          untrackedFiles.push(relPath)

          if (st.size === 0) {
            untrackedChunks.push(
              [
                `diff --git a/${relPath} b/${relPath}`,
                'new file mode 100644',
                '--- /dev/null',
                `+++ b/${relPath}`,
              ].join('\n'),
            )
            continue
          }

          const noIndexProc = spawnSync('git', ['diff', '--no-index', '--', '/dev/null', relPath], {
            cwd: realRoot,
            encoding: 'utf-8',
            maxBuffer: 32 * 1024 * 1024,
          })
          // git diff --no-index exits with 1 when differences are found
          if ((noIndexProc.status === 0 || noIndexProc.status === 1) && noIndexProc.stdout) {
            const out = noIndexProc.stdout.replace(/\n+$/, '')
            if (out) untrackedChunks.push(out)
          }
        }
      }
      if (untrackedChunks.length > 0) {
        sections.push({ stage: 'untracked', content: untrackedChunks.join('\n') })
      }
    }
  }

  const combined = sections.map((s) => s.content).filter(Boolean).join('\n')
  return {
    repoRoot: realRoot,
    repoName: basename(realRoot),
    scopePath,
    patchContent: combined ? combined + '\n' : '',
    sections,
    untrackedFiles,
  }
}
