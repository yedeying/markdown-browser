import { pairHunkRows } from './lineDiff.js'
import type { DiffBlock, DiffFilePatch, DiffHunk, DiffItemStatus, DiffLineRow } from './types.js'

const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?: ?(.*))?$/

function stripDiffPrefix(rawPath: string): string {
  const cleaned = rawPath.trim().replace(/^"(.*)"$/, '$1')
  if (cleaned === '/dev/null') return '/dev/null'
  if (cleaned.startsWith('a/') || cleaned.startsWith('b/')) {
    return cleaned.slice(2)
  }
  return cleaned
}

function finalizePatchFile(
  rawLines: string[],
  index: number,
  meta: {
    oldPath: string
    newPath: string
    status: DiffItemStatus
    isBinary: boolean
    header?: string
  },
): DiffFilePatch {
  const hunks: DiffHunk[] = []
  const blocks: DiffBlock[] = []
  let addedLines = 0
  let removedLines = 0
  let hunkSeq = 0

  let i = 0
  while (i < rawLines.length) {
    const line = rawLines[i]
    const m = HUNK_HEADER_RE.exec(line)
    if (!m) {
      i++
      continue
    }
    const leftStart = Math.max(0, Number(m[1]) - 1)
    const rightStart = Math.max(0, Number(m[3]) - 1)
    let leftNo = Number(m[1])
    let rightNo = Number(m[3])
    const hunkRows: DiffLineRow[] = []
    let pendingRemoves: Array<{ no: number; text: string }> = []
    let pendingAdds: Array<{ no: number; text: string }> = []
    let hunkRemoves = 0
    let hunkAdds = 0

    const flushChanges = () => {
      if (pendingRemoves.length === 0 && pendingAdds.length === 0) return
      hunkRows.push(...pairHunkRows(pendingRemoves, pendingAdds))
      pendingRemoves = []
      pendingAdds = []
    }

    i++
    while (i < rawLines.length) {
      const cur = rawLines[i]
      if (HUNK_HEADER_RE.test(cur)) break
      if (cur.startsWith(' ')) {
        flushChanges()
        const text = cur.slice(1)
        hunkRows.push({
          kind: 'equal',
          leftNo: leftNo++,
          rightNo: rightNo++,
          leftText: text,
          rightText: text,
        })
      } else if (cur.startsWith('-')) {
        pendingRemoves.push({ no: leftNo++, text: cur.slice(1) })
        removedLines++
        hunkRemoves++
      } else if (cur.startsWith('+')) {
        pendingAdds.push({ no: rightNo++, text: cur.slice(1) })
        addedLines++
        hunkAdds++
      } else if (cur.startsWith('\\')) {
        // "\ No newline at end of file" — ignore metadata line
      } else {
        break
      }
      i++
    }
    flushChanges()

    const kind: DiffHunk['kind'] =
      hunkRemoves > 0 && hunkAdds > 0 ? 'modify' : hunkAdds > 0 ? 'add' : 'remove'
    const hunk: DiffHunk = {
      id: `patch-${index}-hunk-${hunkSeq++}`,
      kind,
      leftStart,
      leftCount: hunkRemoves,
      rightStart,
      rightCount: hunkAdds,
      rows: hunkRows,
    }
    hunks.push(hunk)
    blocks.push({ type: 'hunk', hunk })
  }

  const displayPath =
    meta.newPath && meta.newPath !== '/dev/null'
      ? meta.newPath
      : meta.oldPath && meta.oldPath !== '/dev/null'
        ? meta.oldPath
        : `file-${index + 1}`

  return {
    id: `patch-file-${index}-${displayPath}`,
    oldPath: meta.oldPath,
    newPath: meta.newPath,
    displayPath,
    status: meta.status,
    isBinary: meta.isBinary,
    addedLines,
    removedLines,
    hunks,
    blocks,
    header: meta.header,
  }
}

/**
 * 解析标准 unified diff / git diff / git format-patch 文本（支持多文件）。
 */
export function parseUnifiedDiff(raw: string): DiffFilePatch[] {
  const text = raw.replace(/\r\n/g, '\n')
  if (!text.trim()) return []
  const lines = text.split('\n')
  const files: DiffFilePatch[] = []

  let i = 0
  while (i < lines.length) {
    const line = lines[i]

    // Git-style multi-file header
    if (line.startsWith('diff --git ')) {
      const sectionStart = line
      const parts = line.slice('diff --git '.length).match(/^(?:"([^"]+)"|(\S+))\s+(?:"([^"]+)"|(\S+))$/)
      let oldPath = parts ? stripDiffPrefix(parts[1] ?? parts[2]) : ''
      let newPath = parts ? stripDiffPrefix(parts[3] ?? parts[4]) : ''
      let status: DiffItemStatus = 'modified'
      let isBinary = false
      const bodyLines: string[] = []
      i++

      while (i < lines.length && !lines[i].startsWith('diff --git ')) {
        const cur = lines[i]
        if (cur.startsWith('new file mode ')) {
          status = 'added'
          oldPath = '/dev/null'
        } else if (cur.startsWith('deleted file mode ')) {
          status = 'deleted'
          newPath = '/dev/null'
        } else if (cur.startsWith('rename from ')) {
          status = 'renamed'
          oldPath = cur.slice('rename from '.length).trim()
        } else if (cur.startsWith('rename to ')) {
          status = 'renamed'
          newPath = cur.slice('rename to '.length).trim()
        } else if (cur.startsWith('Binary files ') || cur === 'GIT binary patch') {
          isBinary = true
        } else if (cur.startsWith('--- ')) {
          const p = stripDiffPrefix(cur.slice(4).split('\t')[0])
          if (p === '/dev/null') {
            status = 'added'
            oldPath = '/dev/null'
          } else {
            oldPath = p
          }
        } else if (cur.startsWith('+++ ')) {
          const p = stripDiffPrefix(cur.slice(4).split('\t')[0])
          if (p === '/dev/null') {
            status = 'deleted'
            newPath = '/dev/null'
          } else {
            newPath = p
          }
        } else {
          bodyLines.push(cur)
        }
        i++
      }

      files.push(finalizePatchFile(bodyLines, files.length, {
        oldPath,
        newPath,
        status,
        isBinary,
        header: sectionStart,
      }))
      continue
    }

    // Plain `diff -u` header (--- / +++)
    if (line.startsWith('--- ') && i + 1 < lines.length && lines[i + 1].startsWith('+++ ')) {
      const oldPath = stripDiffPrefix(line.slice(4).split('\t')[0])
      const newPath = stripDiffPrefix(lines[i + 1].slice(4).split('\t')[0])
      let status: DiffItemStatus = 'modified'
      if (oldPath === '/dev/null') status = 'added'
      else if (newPath === '/dev/null') status = 'deleted'
      i += 2
      const bodyLines: string[] = []
      while (
        i < lines.length &&
        !lines[i].startsWith('diff --git ') &&
        !(lines[i].startsWith('--- ') && i + 1 < lines.length && lines[i + 1].startsWith('+++ '))
      ) {
        bodyLines.push(lines[i])
        i++
      }
      files.push(finalizePatchFile(bodyLines, files.length, {
        oldPath,
        newPath,
        status,
        isBinary: false,
      }))
      continue
    }

    i++
  }

  return files
}
