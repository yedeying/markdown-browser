import { splitLines } from './lineDiff.js'
import type { ConflictHunk, ConflictSegment } from './types.js'

const CONFLICT_START_RE = /^<{7}(?:\s+(.*))?$/
const CONFLICT_BASE_RE = /^\|{7}(?:\s+(.*))?$/
const CONFLICT_SEP_RE = /^={7}$/
const CONFLICT_END_RE = /^>{7}(?:\s+(.*))?$/

/**
 * 快速检测文本是否包含完整 Git 合并冲突标记（<<<<<<< ... ======= ... >>>>>>>）。
 */
export function hasConflictMarkers(text: string): boolean {
  if (!text.includes('<<<<<<<') || !text.includes('=======') || !text.includes('>>>>>>>')) {
    return false
  }
  return parseConflictFile(text).hunks.length > 0
}

/**
 * 解析包含标准 2-way 或 diff3（含 |||||||）合并冲突标记的文件内容。
 */
export function parseConflictFile(text: string): {
  segments: ConflictSegment[]
  hunks: ConflictHunk[]
} {
  const lines = splitLines(text)
  const segments: ConflictSegment[] = []
  const hunks: ConflictHunk[] = []
  let plainBuffer: string[] = []
  let seq = 0

  const flushPlain = () => {
    if (plainBuffer.length > 0) {
      segments.push({ type: 'text', lines: plainBuffer })
      plainBuffer = []
    }
  }

  let i = 0
  while (i < lines.length) {
    const startMatch = CONFLICT_START_RE.exec(lines[i])
    if (!startMatch) {
      plainBuffer.push(lines[i])
      i++
      continue
    }

    const startLine = i
    const leftLabel = (startMatch[1] || '当前 (LOCAL)').trim()
    let baseLabel: string | undefined
    let rightLabel = '传入 (REMOTE)'
    const leftLines: string[] = []
    const baseLines: string[] = []
    const rightLines: string[] = []

    let phase: 'left' | 'base' | 'right' = 'left'
    let foundSep = false
    let foundEnd = false
    let j = i + 1

    while (j < lines.length) {
      const cur = lines[j]
      if (phase === 'left' && CONFLICT_BASE_RE.test(cur)) {
        const bm = CONFLICT_BASE_RE.exec(cur)!
        baseLabel = (bm[1] || 'BASE').trim()
        phase = 'base'
        j++
        continue
      }
      if ((phase === 'left' || phase === 'base') && CONFLICT_SEP_RE.test(cur)) {
        foundSep = true
        phase = 'right'
        j++
        continue
      }
      if (phase === 'right' && CONFLICT_END_RE.test(cur)) {
        const em = CONFLICT_END_RE.exec(cur)!
        rightLabel = (em[1] || '传入 (REMOTE)').trim()
        foundEnd = true
        break
      }
      if (phase === 'left') leftLines.push(cur)
      else if (phase === 'base') baseLines.push(cur)
      else rightLines.push(cur)
      j++
    }

    if (!foundSep || !foundEnd) {
      plainBuffer.push(lines[i])
      i++
      continue
    }

    flushPlain()
    const hunk: ConflictHunk = {
      id: `conflict-${seq++}`,
      leftLabel,
      rightLabel,
      baseLabel,
      leftLines,
      rightLines,
      baseLines: baseLabel !== undefined ? baseLines : undefined,
      startLine,
      endLine: j,
    }
    hunks.push(hunk)
    segments.push({ type: 'conflict', hunk })
    i = j + 1
  }

  flushPlain()
  return { segments, hunks }
}

/**
 * 将冲突解决结果重新序列化为文本（未解决的冲突保留原始标记）。
 */
export function serializeConflictResolution(
  segments: ConflictSegment[],
  resolutions: Record<string, string[]>,
): string {
  const out: string[] = []
  for (const seg of segments) {
    if (seg.type === 'text') {
      out.push(...seg.lines)
    } else {
      const chosen = resolutions[seg.hunk.id]
      if (chosen !== undefined) {
        out.push(...chosen)
      } else {
        out.push(`<<<<<<< ${seg.hunk.leftLabel}`)
        out.push(...seg.hunk.leftLines)
        if (seg.hunk.baseLines !== undefined) {
          out.push(`||||||| ${seg.hunk.baseLabel ?? 'BASE'}`)
          out.push(...seg.hunk.baseLines)
        }
        out.push('=======')
        out.push(...seg.hunk.rightLines)
        out.push(`>>>>>>> ${seg.hunk.rightLabel}`)
      }
    }
  }
  return out.join('\n')
}
