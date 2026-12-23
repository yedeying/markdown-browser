import type { DiffBlock, DiffHunk, DiffLineRow, InlineSpan } from './types.js'

const MAX_MYERS_LINES = 20_000
const MAX_MYERS_D = 4_000
const MAX_WORD_DIFF_CHARS = 2_000
const MAX_WORD_TOKENS = 400

export function splitLines(text: string): string[] {
  if (text === '') return []
  return text.replace(/\r\n/g, '\n').split('\n')
}

export function joinLines(lines: string[]): string {
  return lines.join('\n')
}

type EditOp =
  | { type: 'equal'; leftIdx: number; rightIdx: number; text: string }
  | { type: 'remove'; leftIdx: number; text: string }
  | { type: 'add'; rightIdx: number; text: string }

function tokenizeForInlineDiff(line: string): string[] {
  const tokens: string[] = []
  const re = /(\s+|[A-Za-z0-9_$]+|[^\sA-Za-z0-9_$])/g
  let m: RegExpExecArray | null
  while ((m = re.exec(line)) !== null) {
    tokens.push(m[0])
  }
  return tokens
}

function coalesceSpans(spans: InlineSpan[]): InlineSpan[] {
  const out: InlineSpan[] = []
  for (const s of spans) {
    if (!s.text) continue
    const prev = out[out.length - 1]
    if (prev && prev.kind === s.kind) {
      prev.text += s.text
    } else {
      out.push({ text: s.text, kind: s.kind })
    }
  }
  return out
}

/**
 * 词级 / token 级行内差异（LCS），用于在修改行内精确高亮增删片段。
 */
export function computeWordDiff(
  left: string,
  right: string,
): { leftSpans: InlineSpan[]; rightSpans: InlineSpan[] } {
  if (left === right) {
    return {
      leftSpans: left ? [{ text: left, kind: 'equal' }] : [],
      rightSpans: right ? [{ text: right, kind: 'equal' }] : [],
    }
  }
  if (!left) {
    return { leftSpans: [], rightSpans: [{ text: right, kind: 'add' }] }
  }
  if (!right) {
    return { leftSpans: [{ text: left, kind: 'remove' }], rightSpans: [] }
  }
  if (left.length > MAX_WORD_DIFF_CHARS || right.length > MAX_WORD_DIFF_CHARS) {
    return {
      leftSpans: [{ text: left, kind: 'remove' }],
      rightSpans: [{ text: right, kind: 'add' }],
    }
  }

  const a = tokenizeForInlineDiff(left)
  const b = tokenizeForInlineDiff(right)

  // 前后缀快速裁剪
  let prefix = 0
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix++
  let aEnd = a.length
  let bEnd = b.length
  while (aEnd > prefix && bEnd > prefix && a[aEnd - 1] === b[bEnd - 1]) {
    aEnd--
    bEnd--
  }

  const midA = a.slice(prefix, aEnd)
  const midB = b.slice(prefix, bEnd)
  const prefixText = a.slice(0, prefix).join('')
  const suffixText = a.slice(aEnd).join('')

  if (midA.length === 0 || midB.length === 0 || midA.length * midB.length > MAX_WORD_TOKENS * MAX_WORD_TOKENS) {
    return {
      leftSpans: coalesceSpans([
        ...(prefixText ? [{ text: prefixText, kind: 'equal' as const }] : []),
        ...(midA.length ? [{ text: midA.join(''), kind: 'remove' as const }] : []),
        ...(suffixText ? [{ text: suffixText, kind: 'equal' as const }] : []),
      ]),
      rightSpans: coalesceSpans([
        ...(prefixText ? [{ text: prefixText, kind: 'equal' as const }] : []),
        ...(midB.length ? [{ text: midB.join(''), kind: 'add' as const }] : []),
        ...(suffixText ? [{ text: suffixText, kind: 'equal' as const }] : []),
      ]),
    }
  }

  const m = midA.length
  const n = midB.length
  const dp: Int32Array[] = Array.from({ length: m + 1 }, () => new Int32Array(n + 1))
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      if (midA[i] === midB[j]) dp[i][j] = dp[i + 1][j + 1] + 1
      else dp[i][j] = dp[i + 1][j] >= dp[i][j + 1] ? dp[i + 1][j] : dp[i][j + 1]
    }
  }

  const leftSpans: InlineSpan[] = []
  const rightSpans: InlineSpan[] = []
  if (prefixText) {
    leftSpans.push({ text: prefixText, kind: 'equal' })
    rightSpans.push({ text: prefixText, kind: 'equal' })
  }

  let i = 0
  let j = 0
  while (i < m && j < n) {
    if (midA[i] === midB[j]) {
      leftSpans.push({ text: midA[i], kind: 'equal' })
      rightSpans.push({ text: midB[j], kind: 'equal' })
      i++
      j++
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      leftSpans.push({ text: midA[i], kind: 'remove' })
      i++
    } else {
      rightSpans.push({ text: midB[j], kind: 'add' })
      j++
    }
  }
  while (i < m) leftSpans.push({ text: midA[i++], kind: 'remove' })
  while (j < n) rightSpans.push({ text: midB[j++], kind: 'add' })

  if (suffixText) {
    leftSpans.push({ text: suffixText, kind: 'equal' })
    rightSpans.push({ text: suffixText, kind: 'equal' })
  }

  return {
    leftSpans: coalesceSpans(leftSpans),
    rightSpans: coalesceSpans(rightSpans),
  }
}

/**
 * Myers O(ND) 行级差分；超过安全阈值时退化为前后缀裁剪的整段替换，避免大文件卡死。
 */
function myersDiffLines(a: string[], b: string[]): EditOp[] {
  let prefix = 0
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix++
  let aEnd = a.length
  let bEnd = b.length
  while (aEnd > prefix && bEnd > prefix && a[aEnd - 1] === b[bEnd - 1]) {
    aEnd--
    bEnd--
  }

  const ops: EditOp[] = []
  for (let i = 0; i < prefix; i++) {
    ops.push({ type: 'equal', leftIdx: i, rightIdx: i, text: a[i] })
  }

  const midA = a.slice(prefix, aEnd)
  const midB = b.slice(prefix, bEnd)
  const n = midA.length
  const m = midB.length

  if (n === 0 || m === 0) {
    for (let i = 0; i < n; i++) ops.push({ type: 'remove', leftIdx: prefix + i, text: midA[i] })
    for (let j = 0; j < m; j++) ops.push({ type: 'add', rightIdx: prefix + j, text: midB[j] })
  } else if (n + m > MAX_MYERS_LINES) {
    for (let i = 0; i < n; i++) ops.push({ type: 'remove', leftIdx: prefix + i, text: midA[i] })
    for (let j = 0; j < m; j++) ops.push({ type: 'add', rightIdx: prefix + j, text: midB[j] })
  } else {
    const max = n + m
    const maxD = Math.min(max, MAX_MYERS_D)
    const offset = max
    const v = new Int32Array(2 * max + 1)
    const trace: Map<number, number>[] = []
    let solvedD = -1

    for (let d = 0; d <= maxD; d++) {
      // 保存上一步 (d - 1) 的所有可达 k 值（与 d 奇偶性相反），供回溯读取 prevX = trace[d].get(prevK)
      const snapshot = new Map<number, number>()
      if (d > 0) {
        const prevD = d - 1
        for (let k = -prevD; k <= prevD; k += 2) {
          snapshot.set(k, v[offset + k])
        }
      }
      trace.push(snapshot)

      for (let k = -d; k <= d; k += 2) {
        let x: number
        if (k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1])) {
          x = v[offset + k + 1]
        } else {
          x = v[offset + k - 1] + 1
        }
        let y = x - k
        while (x < n && y < m && midA[x] === midB[y]) {
          x++
          y++
        }
        v[offset + k] = x
        if (x >= n && y >= m) {
          solvedD = d
          break
        }
      }
      if (solvedD !== -1) break
    }

    if (solvedD === -1) {
      for (let i = 0; i < n; i++) ops.push({ type: 'remove', leftIdx: prefix + i, text: midA[i] })
      for (let j = 0; j < m; j++) ops.push({ type: 'add', rightIdx: prefix + j, text: midB[j] })
    } else {
      const midOps: EditOp[] = []
      let x = n
      let y = m
      for (let d = solvedD; d >= 0; d--) {
        const snap = trace[d]
        const k = x - y
        let prevK: number
        if (d === 0) {
          prevK = 0
        } else if (k === -d || (k !== d && (snap.get(k - 1) ?? 0) < (snap.get(k + 1) ?? 0))) {
          prevK = k + 1
        } else {
          prevK = k - 1
        }
        const prevX = d === 0 ? 0 : (snap.get(prevK) ?? 0)
        const prevY = d === 0 ? 0 : prevX - prevK

        while (x > prevX && y > prevY) {
          x--
          y--
          midOps.push({ type: 'equal', leftIdx: prefix + x, rightIdx: prefix + y, text: midA[x] })
        }
        if (d > 0) {
          if (x === prevX) {
            y--
            midOps.push({ type: 'add', rightIdx: prefix + y, text: midB[y] })
          } else {
            x--
            midOps.push({ type: 'remove', leftIdx: prefix + x, text: midA[x] })
          }
        }
      }
      midOps.reverse()
      for (const op of midOps) ops.push(op)
    }
  }

  for (let i = aEnd, j = bEnd; i < a.length && j < b.length; i++, j++) {
    ops.push({ type: 'equal', leftIdx: i, rightIdx: j, text: a[i] })
  }
  return ops
}

export function pairHunkRows(
  removes: Array<{ no: number; text: string }>,
  adds: Array<{ no: number; text: string }>,
): DiffLineRow[] {
  const rows: DiffLineRow[] = []
  const paired = Math.min(removes.length, adds.length)
  for (let i = 0; i < paired; i++) {
    const r = removes[i]
    const ad = adds[i]
    const { leftSpans, rightSpans } = computeWordDiff(r.text, ad.text)
    rows.push({
      kind: 'modify',
      leftNo: r.no,
      rightNo: ad.no,
      leftText: r.text,
      rightText: ad.text,
      leftSpans,
      rightSpans,
    })
  }
  for (let i = paired; i < removes.length; i++) {
    rows.push({
      kind: 'remove',
      leftNo: removes[i].no,
      rightNo: null,
      leftText: removes[i].text,
      rightText: '',
    })
  }
  for (let i = paired; i < adds.length; i++) {
    rows.push({
      kind: 'add',
      leftNo: null,
      rightNo: adds[i].no,
      leftText: '',
      rightText: adds[i].text,
    })
  }
  return rows
}

/**
 * 把连续的 equal 行切分成带折叠态的 DiffBlock（每个 hunk 前后保留 contextLines 行）。
 */
export function buildContextBlocks(
  equalRows: DiffLineRow[],
  opts: { idPrefix: string; hasPrevHunk: boolean; hasNextHunk: boolean; contextLines: number },
): DiffBlock[] {
  const { idPrefix, hasPrevHunk, hasNextHunk, contextLines } = opts
  if (equalRows.length === 0) return []

  const lead = hasPrevHunk ? contextLines : 0
  const trail = hasNextHunk ? contextLines : 0
  const minFold = 3

  if (!hasPrevHunk && !hasNextHunk) {
    return [{ type: 'context', id: `${idPrefix}-all`, lines: equalRows, collapsed: false }]
  }
  if (equalRows.length <= lead + trail + minFold) {
    return [{ type: 'context', id: `${idPrefix}-vis`, lines: equalRows, collapsed: false }]
  }

  const out: DiffBlock[] = []
  if (lead > 0) {
    out.push({ type: 'context', id: `${idPrefix}-lead`, lines: equalRows.slice(0, lead), collapsed: false })
  }
  const midEnd = trail > 0 ? equalRows.length - trail : equalRows.length
  const mid = equalRows.slice(lead, midEnd)
  if (mid.length > 0) {
    out.push({ type: 'context', id: `${idPrefix}-mid`, lines: mid, collapsed: true })
  }
  if (trail > 0) {
    out.push({ type: 'context', id: `${idPrefix}-trail`, lines: equalRows.slice(midEnd), collapsed: false })
  }
  return out
}

export interface LineDiffResult {
  hunks: DiffHunk[]
  blocks: DiffBlock[]
  stats: { added: number; removed: number; hunks: number }
}

export function computeLineDiff(
  leftText: string,
  rightText: string,
  opts?: { contextLines?: number },
): LineDiffResult {
  const contextLines = opts?.contextLines ?? 3
  const leftLines = splitLines(leftText)
  const rightLines = splitLines(rightText)
  const ops = myersDiffLines(leftLines, rightLines)

  type RawGroup =
    | { type: 'equal'; lines: DiffLineRow[] }
    | {
        type: 'change'
        leftStart: number
        rightStart: number
        removes: Array<{ no: number; text: string }>
        adds: Array<{ no: number; text: string }>
      }

  const groups: RawGroup[] = []
  let leftCursor = 0
  let rightCursor = 0
  let added = 0
  let removed = 0

  for (const op of ops) {
    if (op.type === 'equal') {
      const row: DiffLineRow = {
        kind: 'equal',
        leftNo: op.leftIdx + 1,
        rightNo: op.rightIdx + 1,
        leftText: op.text,
        rightText: op.text,
      }
      const prev = groups[groups.length - 1]
      if (prev && prev.type === 'equal') prev.lines.push(row)
      else groups.push({ type: 'equal', lines: [row] })
      leftCursor = op.leftIdx + 1
      rightCursor = op.rightIdx + 1
    } else if (op.type === 'remove') {
      removed++
      const prev = groups[groups.length - 1]
      if (prev && prev.type === 'change') {
        prev.removes.push({ no: op.leftIdx + 1, text: op.text })
      } else {
        groups.push({
          type: 'change',
          leftStart: op.leftIdx,
          rightStart: rightCursor,
          removes: [{ no: op.leftIdx + 1, text: op.text }],
          adds: [],
        })
      }
      leftCursor = op.leftIdx + 1
    } else {
      added++
      const prev = groups[groups.length - 1]
      if (prev && prev.type === 'change') {
        prev.adds.push({ no: op.rightIdx + 1, text: op.text })
      } else {
        groups.push({
          type: 'change',
          leftStart: leftCursor,
          rightStart: op.rightIdx,
          removes: [],
          adds: [{ no: op.rightIdx + 1, text: op.text }],
        })
      }
      rightCursor = op.rightIdx + 1
    }
  }

  const hunks: DiffHunk[] = []
  const blocks: DiffBlock[] = []
  let hunkIdx = 0

  for (let gi = 0; gi < groups.length; gi++) {
    const g = groups[gi]
    if (g.type === 'equal') {
      const hasPrevHunk = gi > 0
      const hasNextHunk = gi < groups.length - 1
      blocks.push(
        ...buildContextBlocks(g.lines, {
          idPrefix: `ctx-${gi}`,
          hasPrevHunk,
          hasNextHunk,
          contextLines,
        }),
      )
    } else {
      const kind: DiffHunk['kind'] =
        g.removes.length > 0 && g.adds.length > 0
          ? 'modify'
          : g.adds.length > 0
            ? 'add'
            : 'remove'
      const hunk: DiffHunk = {
        id: `hunk-${hunkIdx++}`,
        kind,
        leftStart: g.leftStart,
        leftCount: g.removes.length,
        rightStart: g.rightStart,
        rightCount: g.adds.length,
        rows: pairHunkRows(g.removes, g.adds),
      }
      hunks.push(hunk)
      blocks.push({ type: 'hunk', hunk })
    }
  }

  return {
    hunks,
    blocks,
    stats: { added, removed, hunks: hunks.length },
  }
}
