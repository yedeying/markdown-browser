import { spawnSync } from 'node:child_process'
import { realpathSync, statSync } from 'fs'
import { basename, relative, resolve } from 'path'
import type { DiffPatchSection } from '../shared/diff/types.js'

export interface GitRepoStatus {
  isGit: boolean
  repoRoot?: string
  repoName?: string
  scopePath?: string
  branch?: string
}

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

  return {
    isGit: true,
    repoRoot: realRoot,
    repoName: basename(realRoot),
    scopePath,
    branch,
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
