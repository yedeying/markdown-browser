import { computeLineDiff, joinLines, splitLines } from './lineDiff.js'
import type {
  DiffHunk,
  HistoryStack,
  MergeDirection,
  ThreeWayHunk,
  ThreeWaySegment,
  ThreeWayStatus,
} from './types.js'

function linesEqual(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
}

/**
 * 2-way 块级合并：将 hunk 的左（或右）侧内容拷贝覆盖到对侧对应区间。
 */
export function applyTwoWayHunk(
  leftText: string,
  rightText: string,
  hunk: DiffHunk,
  direction: MergeDirection,
): { leftText: string; rightText: string } {
  const leftLines = splitLines(leftText)
  const rightLines = splitLines(rightText)

  if (direction === 'left-to-right') {
    const replacement = leftLines.slice(hunk.leftStart, hunk.leftStart + hunk.leftCount)
    const nextRight = [...rightLines]
    nextRight.splice(hunk.rightStart, hunk.rightCount, ...replacement)
    return { leftText, rightText: joinLines(nextRight) }
  }

  const replacement = rightLines.slice(hunk.rightStart, hunk.rightStart + hunk.rightCount)
  const nextLeft = [...leftLines]
  nextLeft.splice(hunk.leftStart, hunk.leftCount, ...replacement)
  return { leftText: joinLines(nextLeft), rightText }
}

interface BaseChange {
  start: number
  end: number // exclusive in base
  replacement: string[]
}

function hunksToBaseChanges(baseLines: string[], targetText: string): BaseChange[] {
  const targetLines = splitLines(targetText)
  const { hunks } = computeLineDiff(joinLines(baseLines), targetText, { contextLines: 0 })
  return hunks.map((h) => ({
    start: h.leftStart,
    end: h.leftStart + h.leftCount,
    replacement: targetLines.slice(h.rightStart, h.rightStart + h.rightCount),
  }))
}

/**
 * 3-way 合并：以 BASE 为基准分别对比 LOCAL 与 REMOTE，自动合并互不重叠的改动，
 * 将重叠且内容不一致的区域标记为 conflict hunk。
 */
export function computeThreeWayMerge(
  baseText: string,
  localText: string,
  remoteText: string,
): { segments: ThreeWaySegment[]; hunks: ThreeWayHunk[] } {
  const baseLines = splitLines(baseText)
  const localChanges = hunksToBaseChanges(baseLines, localText)
  const remoteChanges = hunksToBaseChanges(baseLines, remoteText)

  const segments: ThreeWaySegment[] = []
  const hunks: ThreeWayHunk[] = []
  let baseCursor = 0
  let li = 0
  let ri = 0
  let seq = 0

  const pushEqual = (from: number, to: number) => {
    if (to <= from) return
    segments.push({ type: 'equal', lines: baseLines.slice(from, to), baseStart: from })
  }

  const applyChangesInRange = (changes: BaseChange[], rangeStart: number, rangeEnd: number): string[] => {
    const out: string[] = []
    let cursor = rangeStart
    for (const c of changes) {
      if (c.start > cursor) out.push(...baseLines.slice(cursor, c.start))
      out.push(...c.replacement)
      cursor = c.end
    }
    if (rangeEnd > cursor) out.push(...baseLines.slice(cursor, rangeEnd))
    return out
  }

  while (li < localChanges.length || ri < remoteChanges.length) {
    const lNext = localChanges[li]
    const rNext = remoteChanges[ri]

    if (lNext && (!rNext || lNext.end < rNext.start || (lNext.start === lNext.end && rNext.start > lNext.end))) {
      pushEqual(baseCursor, lNext.start)
      const hunk: ThreeWayHunk = {
        id: `3way-${seq++}`,
        baseStart: lNext.start,
        baseCount: lNext.end - lNext.start,
        baseLines: baseLines.slice(lNext.start, lNext.end),
        localLines: lNext.replacement,
        remoteLines: baseLines.slice(lNext.start, lNext.end),
        resolvedLines: [...lNext.replacement],
        status: 'local',
        isConflict: false,
      }
      hunks.push(hunk)
      segments.push({ type: 'hunk', hunk })
      baseCursor = lNext.end
      li++
      continue
    }

    if (rNext && (!lNext || rNext.end < lNext.start || (rNext.start === rNext.end && lNext.start > rNext.end))) {
      pushEqual(baseCursor, rNext.start)
      const hunk: ThreeWayHunk = {
        id: `3way-${seq++}`,
        baseStart: rNext.start,
        baseCount: rNext.end - rNext.start,
        baseLines: baseLines.slice(rNext.start, rNext.end),
        localLines: baseLines.slice(rNext.start, rNext.end),
        remoteLines: rNext.replacement,
        resolvedLines: [...rNext.replacement],
        status: 'remote',
        isConflict: false,
      }
      hunks.push(hunk)
      segments.push({ type: 'hunk', hunk })
      baseCursor = rNext.end
      ri++
      continue
    }

    // 存在区间重叠：合并成一个冲突簇，直到不再重叠
    let clusterStart = Math.min(lNext.start, rNext.start)
    let clusterEnd = Math.max(lNext.end, rNext.end)
    const lCluster: BaseChange[] = [lNext]
    const rCluster: BaseChange[] = [rNext]
    li++
    ri++

    let expanded = true
    while (expanded) {
      expanded = false
      while (li < localChanges.length && localChanges[li].start <= clusterEnd) {
        lCluster.push(localChanges[li])
        clusterEnd = Math.max(clusterEnd, localChanges[li].end)
        li++
        expanded = true
      }
      while (ri < remoteChanges.length && remoteChanges[ri].start <= clusterEnd) {
        rCluster.push(remoteChanges[ri])
        clusterEnd = Math.max(clusterEnd, remoteChanges[ri].end)
        ri++
        expanded = true
      }
    }

    pushEqual(baseCursor, clusterStart)
    const baseSlice = baseLines.slice(clusterStart, clusterEnd)
    const localSlice = applyChangesInRange(lCluster, clusterStart, clusterEnd)
    const remoteSlice = applyChangesInRange(rCluster, clusterStart, clusterEnd)
    const sameChange = linesEqual(localSlice, remoteSlice)

    const hunk: ThreeWayHunk = {
      id: `3way-${seq++}`,
      baseStart: clusterStart,
      baseCount: clusterEnd - clusterStart,
      baseLines: baseSlice,
      localLines: localSlice,
      remoteLines: remoteSlice,
      resolvedLines: sameChange ? [...localSlice] : [],
      status: sameChange ? 'both' : 'unresolved',
      isConflict: !sameChange,
    }
    hunks.push(hunk)
    segments.push({ type: 'hunk', hunk })
    baseCursor = clusterEnd
  }

  pushEqual(baseCursor, baseLines.length)
  return { segments, hunks }
}

export function serializeThreeWayMerge(
  segments: ThreeWaySegment[],
  resolvedById: Record<string, { lines: string[]; status: ThreeWayStatus }>,
): string {
  const out: string[] = []
  for (const seg of segments) {
    if (seg.type === 'equal') {
      out.push(...seg.lines)
    } else {
      const entry = resolvedById[seg.hunk.id]
      if (entry && entry.status !== 'unresolved') {
        out.push(...entry.lines)
      } else if (!seg.hunk.isConflict) {
        out.push(...seg.hunk.resolvedLines)
      } else {
        out.push('<<<<<<< LOCAL')
        out.push(...seg.hunk.localLines)
        out.push('=======')
        out.push(...seg.hunk.remoteLines)
        out.push('>>>>>>> REMOTE')
      }
    }
  }
  return out.join('\n')
}

export function createHistory<T>(initial: T): HistoryStack<T> {
  return { past: [], present: initial, future: [] }
}

export function pushHistory<T>(stack: HistoryStack<T>, next: T, maxSize = 100): HistoryStack<T> {
  const past = [...stack.past, stack.present]
  if (past.length > maxSize) past.splice(0, past.length - maxSize)
  return { past, present: next, future: [] }
}

export function undoHistory<T>(stack: HistoryStack<T>): HistoryStack<T> {
  if (stack.past.length === 0) return stack
  const prev = stack.past[stack.past.length - 1]
  return {
    past: stack.past.slice(0, -1),
    present: prev,
    future: [stack.present, ...stack.future],
  }
}

export function redoHistory<T>(stack: HistoryStack<T>): HistoryStack<T> {
  if (stack.future.length === 0) return stack
  const next = stack.future[0]
  return {
    past: [...stack.past, stack.present],
    present: next,
    future: stack.future.slice(1),
  }
}
