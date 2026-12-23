import { spawnSync } from 'node:child_process'
import { statSync } from 'fs'
import { basename, resolve } from 'path'

export interface GitRepoDiffOptions {
  staged?: boolean
  includeUntracked?: boolean
}

export interface GitRepoDiffResult {
  repoRoot: string
  repoName: string
  patchContent: string
  untrackedFiles: string[]
}

/**
 * 收集 Git 仓库的 unified diff（默认包含未跟踪的新文件）。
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

  const staged = Boolean(options?.staged)
  const includeUntracked = !staged && options?.includeUntracked !== false

  const chunks: string[] = []
  const diffArgs = staged ? ['diff', '--cached'] : ['diff']
  const diffProc = spawnSync('git', diffArgs, {
    cwd: repoRoot,
    encoding: 'utf-8',
    maxBuffer: 64 * 1024 * 1024,
  })
  if (diffProc.status === 0 && diffProc.stdout) {
    chunks.push(diffProc.stdout.replace(/\n+$/, ''))
  }

  const untrackedFiles: string[] = []
  if (includeUntracked) {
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
          chunks.push(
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
          chunks.push(noIndexProc.stdout.replace(/\n+$/, ''))
        }
      }
    }
  }

  const patchContent = chunks.filter(Boolean).join('\n')
  return {
    repoRoot,
    repoName: basename(repoRoot),
    patchContent: patchContent ? patchContent + '\n' : '',
    untrackedFiles,
  }
}
