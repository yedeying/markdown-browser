import { spawnSync } from 'node:child_process'
import { statSync } from 'fs'
import { basename, resolve } from 'path'
import type { DiffPatchSection } from '../shared/diff/types.js'

export interface GitRepoDiffOptions {
  staged?: boolean
  includeUntracked?: boolean
}

export interface GitRepoDiffResult {
  repoRoot: string
  repoName: string
  patchContent: string
  sections: DiffPatchSection[]
  untrackedFiles: string[]
}

/**
 * 收集 Git 仓库的 unified diff，区分 staged / unstaged / untracked 分段。
 * 若目标目录不是 Git 仓库，返回 null。
 */
export function collectGitRepoDiff(
  targetDir: string,
  options?: GitRepoDiffOptions,
): GitRepoDiffResult | null {
  const rootProc = spawnSync('git', ['rev-parse', '--show-toplevel'], {
    cwd: targetDir,
    encoding: 'utf-8',
  })
  if (rootProc.status !== 0) return null
  const repoRoot = (rootProc.stdout || '').trim()
  if (!repoRoot) return null

  const stagedOnly = Boolean(options?.staged)
  const includeUntracked = !stagedOnly && options?.includeUntracked !== false

  const sections: DiffPatchSection[] = []

  // 始终收集已暂存变更（staged），使其在混合态下也能独立展示
  const stagedProc = spawnSync('git', ['diff', '--cached'], {
    cwd: repoRoot,
    encoding: 'utf-8',
    maxBuffer: 64 * 1024 * 1024,
  })
  if (stagedProc.status === 0 && stagedProc.stdout) {
    const content = stagedProc.stdout.replace(/\n+$/, '')
    if (content) sections.push({ stage: 'staged', content })
  }

  const untrackedFiles: string[] = []
  if (!stagedOnly) {
    const unstagedProc = spawnSync('git', ['diff'], {
      cwd: repoRoot,
      encoding: 'utf-8',
      maxBuffer: 64 * 1024 * 1024,
    })
    if (unstagedProc.status === 0 && unstagedProc.stdout) {
      const content = unstagedProc.stdout.replace(/\n+$/, '')
      if (content) sections.push({ stage: 'unstaged', content })
    }

    if (includeUntracked) {
      const untrackedChunks: string[] = []
      const lsProc = spawnSync('git', ['ls-files', '--others', '--exclude-standard', '-z'], {
        cwd: repoRoot,
        encoding: 'utf-8',
        maxBuffer: 16 * 1024 * 1024,
      })
      if (lsProc.status === 0 && lsProc.stdout) {
        const files = lsProc.stdout.split('\0').filter(Boolean)
        for (const relPath of files) {
          const abs = resolve(repoRoot, relPath)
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
            cwd: repoRoot,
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
    repoRoot,
    repoName: basename(repoRoot),
    patchContent: combined ? combined + '\n' : '',
    sections,
    untrackedFiles,
  }
}
