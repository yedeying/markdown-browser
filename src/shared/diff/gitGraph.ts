export interface GitCommitSummary {
  hash: string
  shortHash: string
  parents: string[]
  author: string
  timestamp: number
  refs: string[]
  subject: string
}

export interface GitCommitDetail extends GitCommitSummary {
  email: string
  body: string
  scopePath: string
  patchContent: string
}

export interface GitGraphEdge {
  fromLane: number
  toLane: number
  colorIdx: number
}

export interface GitGraphRow {
  commit: GitCommitSummary
  lane: number
  colorIdx: number
  maxLane: number
  /** 上半行连入本行各泳道的边（fromLane = 行顶，toLane = 本行节点或直通泳道） */
  incoming: GitGraphEdge[]
  /** 下半行从本行连出到下一行各泳道的边（fromLane = 本行节点或直通泳道，toLane = 行底） */
  outgoing: GitGraphEdge[]
  /** 是否在顶部断开（无任何上游泳道期望该 commit，如分支顶端或 scoped 截断） */
  hasTopConnection: boolean
  /** 是否在底部断开（root commit 或 scoped 截断） */
  hasBottomConnection: boolean
}

const PALETTE_SIZE = 6

/**
 * 纯 TS 轻量 Git Commit Graph 泳道布局算法（零外部依赖）。
 * 正确处理线性提交、分叉、合并、多父节点与子目录 scoped 截断历史。
 */
export function buildGitGraphRows(commits: GitCommitSummary[]): GitGraphRow[] {
  const active: Array<{ expectedHash: string; colorIdx: number } | null> = []
  let nextColor = 0

  const allocColor = () => {
    const c = nextColor % PALETTE_SIZE
    nextColor++
    return c
  }

  const findEmptyLane = (): number => {
    const idx = active.findIndex((s) => s === null)
    if (idx !== -1) return idx
    active.push(null)
    return active.length - 1
  }

  const trimTrailingNulls = () => {
    while (active.length > 0 && active[active.length - 1] === null) {
      active.pop()
    }
  }

  const rows: GitGraphRow[] = []

  for (const commit of commits) {
    const incoming: GitGraphEdge[] = []
    const outgoing: GitGraphEdge[] = []
    const preMax = active.length - 1

    // 找出所有正在等待当前 commit 的泳道
    const matchingLanes: number[] = []
    for (let i = 0; i < active.length; i++) {
      if (active[i]?.expectedHash === commit.hash) {
        matchingLanes.push(i)
      }
    }

    let lane: number
    let colorIdx: number
    const hasTopConnection = matchingLanes.length > 0

    if (matchingLanes.length > 0) {
      lane = matchingLanes[0]
      colorIdx = active[lane]!.colorIdx
      for (const m of matchingLanes) {
        incoming.push({ fromLane: m, toLane: lane, colorIdx: active[m]!.colorIdx })
        if (m !== lane) {
          active[m] = null
        }
      }
    } else {
      lane = findEmptyLane()
      colorIdx = allocColor()
    }

    // 其余未匹配的泳道在上半行直通
    for (let i = 0; i < active.length; i++) {
      if (active[i] && i !== lane && active[i]!.expectedHash !== commit.hash) {
        incoming.push({ fromLane: i, toLane: i, colorIdx: active[i]!.colorIdx })
      }
    }

    // 先释放当前泳道，以便分配父节点
    active[lane] = null

    const parents = commit.parents.filter(Boolean)
    const hasBottomConnection = parents.length > 0

    if (parents.length > 0) {
      // 第一父节点优先延续当前泳道；若其他泳道已在等待它，则合入该泳道
      const p0 = parents[0]
      const existingP0 = active.findIndex((s) => s?.expectedHash === p0)
      if (existingP0 !== -1) {
        outgoing.push({ fromLane: lane, toLane: existingP0, colorIdx })
      } else {
        active[lane] = { expectedHash: p0, colorIdx }
        outgoing.push({ fromLane: lane, toLane: lane, colorIdx })
      }

      // 其余父节点（merge commit 的右侧分支）
      for (let pi = 1; pi < parents.length; pi++) {
        const p = parents[pi]
        const existing = active.findIndex((s) => s?.expectedHash === p)
        if (existing !== -1) {
          outgoing.push({ fromLane: lane, toLane: existing, colorIdx: active[existing]!.colorIdx })
        } else {
          const pLane = findEmptyLane()
          const pColor = allocColor()
          active[pLane] = { expectedHash: p, colorIdx: pColor }
          outgoing.push({ fromLane: lane, toLane: pLane, colorIdx: pColor })
        }
      }
    }

    // 其余活跃泳道在下半行直通（跳过刚刚通过 lane 合入的直通重复）
    const p0Target = parents.length > 0 ? active.findIndex((s) => s?.expectedHash === parents[0]) : -1
    const parentLanes = new Set<number>()
    for (const p of parents) {
      const idx = active.findIndex((s) => s?.expectedHash === p)
      if (idx !== -1) parentLanes.add(idx)
    }

    for (let i = 0; i < active.length; i++) {
      if (!active[i] || i === lane) continue
      // 只要本来就是活跃直通泳道（非本行新建的父节点泳道），都需要画竖线直通
      if (i <= preMax) {
        const wasMatching = matchingLanes.includes(i)
        if (!wasMatching && (i !== p0Target || !parentLanes.has(i))) {
          outgoing.push({ fromLane: i, toLane: i, colorIdx: active[i]!.colorIdx })
        } else if (!wasMatching && i === p0Target) {
          // 既有直通线，也有来自当前 commit 的合入线
          outgoing.push({ fromLane: i, toLane: i, colorIdx: active[i]!.colorIdx })
        }
      }
    }

    trimTrailingNulls()

    let maxLane = lane
    for (const e of incoming) maxLane = Math.max(maxLane, e.fromLane, e.toLane)
    for (const e of outgoing) maxLane = Math.max(maxLane, e.fromLane, e.toLane)

    rows.push({
      commit,
      lane,
      colorIdx,
      maxLane,
      incoming,
      outgoing,
      hasTopConnection,
      hasBottomConnection,
    })
  }

  return rows
}
