import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  appendFileSync,
  existsSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'fs'
import { tmpdir } from 'os'
import { basename, join, resolve } from 'path'
import type { DiffGitStage, DiffItemStatus, DiffMultiFileEntry, DiffSidePayload } from '../shared/diff/types.js'
import { isLikelyReadOnlyPath } from './routes/diff.js'

interface SideReadResult {
  side: DiffSidePayload
  buffer: Buffer
  isBinary: boolean
}

function readSideBuffer(rawPath: string, labelFallback: string): SideReadResult {
  if (!rawPath || rawPath === '/dev/null') {
    return {
      side: {
        path: '/dev/null',
        label: labelFallback || '/dev/null',
        content: '',
        writable: false,
        exists: false,
      },
      buffer: Buffer.alloc(0),
      isBinary: false,
    }
  }

  let abs = resolve(rawPath)
  try {
    if (existsSync(abs)) {
      abs = realpathSync(abs)
    }
  } catch {
    // 保留 resolve 后的路径
  }

  const exists = existsSync(abs)
  let buffer = Buffer.alloc(0)
  let isBinary = false
  if (exists) {
    try {
      const st = statSync(abs)
      if (st.isFile()) {
        buffer = readFileSync(abs)
        isBinary = buffer.subarray(0, 8192).includes(0)
      }
    } catch {
      buffer = Buffer.alloc(0)
    }
  }

  return {
    side: {
      path: abs,
      label: labelFallback || basename(abs),
      content: isBinary ? '' : buffer.toString('utf-8'),
      writable: !isLikelyReadOnlyPath(abs, false),
      exists,
    },
    buffer,
    isBinary,
  }
}

export function readDiffFileEntry(
  leftRaw: string,
  rightRaw: string,
  options?: {
    id?: string
    label?: string
    labelLeft?: string
    labelRight?: string
    stage?: DiffGitStage
  },
): DiffMultiFileEntry {
  const displayLabel = options?.label || basename(rightRaw !== '/dev/null' ? rightRaw : leftRaw)
  const leftRes = readSideBuffer(leftRaw, options?.labelLeft || (leftRaw === '/dev/null' ? '（新文件）' : displayLabel))
  const rightRes = readSideBuffer(rightRaw, options?.labelRight || (rightRaw === '/dev/null' ? '（已删除）' : displayLabel))

  let status: DiffItemStatus = 'modified'
  if (leftRaw === '/dev/null' || !leftRes.side.exists) status = 'added'
  else if (rightRaw === '/dev/null' || !rightRes.side.exists) status = 'deleted'

  return {
    id: options?.id || `diff-${displayLabel}`,
    label: displayLabel,
    status,
    stage: options?.stage,
    left: leftRes.side,
    right: rightRes.side,
    isBinary: leftRes.isBinary || rightRes.isBinary,
  }
}

function walkRelativeFiles(rootDir: string, relPrefix = '', out: string[] = []): string[] {
  const absDir = relPrefix ? join(rootDir, relPrefix) : rootDir
  let entries
  try {
    entries = readdirSync(absDir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const ent of entries) {
    if (ent.name === '.git') continue
    const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name
    const abs = join(rootDir, rel)
    let st
    try {
      st = statSync(abs)
    } catch {
      // 跳过损坏的符号链接
      continue
    }
    if (st.isDirectory()) {
      walkRelativeFiles(rootDir, rel, out)
    } else if (st.isFile()) {
      out.push(rel)
    }
  }
  return out
}

/**
 * 对比两个目录（支持 `git difftool -d` / 符号链接），返回存在差异的文件列表。
 */
export function collectDirPairEntries(leftDir: string, rightDir: string): DiffMultiFileEntry[] {
  const leftAbs = resolve(leftDir)
  const rightAbs = resolve(rightDir)
  const allPaths = new Set<string>([
    ...walkRelativeFiles(leftAbs),
    ...walkRelativeFiles(rightAbs),
  ])
  const sorted = Array.from(allPaths).sort()
  const results: DiffMultiFileEntry[] = []

  for (let i = 0; i < sorted.length; i++) {
    const rel = sorted[i]
    const lPath = join(leftAbs, rel)
    const rPath = join(rightAbs, rel)
    const lExists = existsSync(lPath)
    const rExists = existsSync(rPath)

    if (lExists && rExists) {
      try {
        const lBuf = readFileSync(lPath)
        const rBuf = readFileSync(rPath)
        if (Buffer.compare(lBuf, rBuf) === 0) continue
      } catch {
        // 继续尝试按 entry 构造
      }
    }

    results.push(
      readDiffFileEntry(lExists ? lPath : '/dev/null', rExists ? rPath : '/dev/null', {
        id: `dir-${i}-${rel}`,
        label: rel,
        labelLeft: lExists ? rel : '（新文件）',
        labelRight: rExists ? rel : '（已删除）',
        stage: 'unstaged',
      }),
    )
  }

  return results
}

/**
 * 查找父级 git / git-difftool--helper 进程 PID，用作 `--partial-changeset` 批次聚合键。
 */
export function findGitParentGroupKey(cwd: string, startPid: number = process.ppid): string {
  let pid = startPid
  for (let hop = 0; hop < 8 && pid > 1; hop++) {
    const proc = spawnSync('ps', ['-o', 'ppid=,comm=', '-p', String(pid)], {
      encoding: 'utf-8',
    })
    if (proc.status !== 0 || !proc.stdout) break
    const trimmed = proc.stdout.trim()
    if (!trimmed) break
    const match = trimmed.match(/^(\d+)\s+(.+)$/)
    if (!match) break
    const nextPpid = Number(match[1])
    const commBase = basename(match[2].trim())
    if (commBase === 'git' || commBase === 'git-difftool--helper') {
      return `git-pid-${pid}`
    }
    pid = nextPpid
  }
  const digest = createHash('sha1').update(resolve(cwd)).digest('hex').slice(0, 12)
  return `cwd-${digest}`
}

/**
 * Kaleidoscope 风格 `--partial-changeset` 批处理：
 * git difftool 逐文件调用时按 GIT_DIFF_PATH_COUNTER / TOTAL 暂存，到最后一个文件时一次性返回全部文件。
 */
export function collectPartialChangesetEntry(params: {
  leftPath: string
  rightPath: string
  relativePath?: string
  counter: number
  total: number
  groupKey: string
  stagingDir?: string
}): { ready: boolean; entries: DiffMultiFileEntry[]; stagingFile: string } {
  const { leftPath, rightPath, relativePath, counter, total, groupKey, stagingDir } = params
  const label = relativePath || basename(rightPath !== '/dev/null' ? rightPath : leftPath)
  const entry = readDiffFileEntry(leftPath, rightPath, {
    id: `cs-${counter}-${label}`,
    label,
    labelLeft: leftPath === '/dev/null' ? '（新文件）' : label,
    labelRight: rightPath === '/dev/null' ? '（已删除）' : label,
    stage: 'unstaged',
  })
  const stagingFile = join(stagingDir || tmpdir(), `vmd-difftool-${groupKey}.jsonl`)

  if (total <= 1) {
    return { ready: true, entries: [entry], stagingFile }
  }

  const line = JSON.stringify(entry) + '\n'
  if (counter <= 1) {
    writeFileSync(stagingFile, line, 'utf-8')
    return { ready: false, entries: [], stagingFile }
  }

  appendFileSync(stagingFile, line, 'utf-8')
  if (counter < total) {
    return { ready: false, entries: [], stagingFile }
  }

  const entries: DiffMultiFileEntry[] = []
  try {
    const raw = readFileSync(stagingFile, 'utf-8')
    for (const row of raw.split('\n')) {
      const trimmed = row.trim()
      if (!trimmed) continue
      entries.push(JSON.parse(trimmed) as DiffMultiFileEntry)
    }
  } finally {
    try { rmSync(stagingFile, { force: true }) } catch { /* ignore */ }
  }
  return { ready: true, entries, stagingFile }
}
