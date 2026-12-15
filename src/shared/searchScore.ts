/**
 * IDE 式文件搜索匹配评分与高亮索引工具（服务端排序与客户端高亮共用）。
 */

function isWordBoundary(text: string, idx: number): boolean {
  if (idx <= 0) return true
  const prev = text[idx - 1]
  if (prev === '-' || prev === '_' || prev === '.' || prev === '/' || prev === ' ') return true
  const cur = text[idx]
  // camelCase 边界：前一个小写、当前大写
  return prev >= 'a' && prev <= 'z' && cur >= 'A' && cur <= 'Z'
}

/**
 * 在 target（小写）中做子序列（fuzzy）匹配；返回匹配分数（0 = 不匹配）。
 */
function scoreSubsequence(origTarget: string, lowerTarget: string, token: string): number {
  let ti = 0
  let score = 200
  let consecutive = 0
  let firstMatch = -1
  let prevFound = -1

  for (let qi = 0; qi < token.length; qi++) {
    const ch = token[qi]
    let found = -1
    while (ti < lowerTarget.length) {
      if (lowerTarget[ti] === ch) {
        found = ti
        ti++
        break
      }
      ti++
    }
    if (found === -1) return 0
    if (firstMatch === -1) firstMatch = found
    if (qi > 0 && found === prevFound + 1) {
      // 连续匹配奖励
      consecutive++
    } else if (qi > 0) {
      consecutive = 0
    }
    prevFound = found
    if (isWordBoundary(origTarget, found)) score += 16
    score += 4 + Math.min(consecutive * 8, 40)
  }

  // 尽量保持 < 400，确保永远排在精确/子串/路径子串之后
  const compactBonus = Math.max(0, 30 - (ti - firstMatch - token.length))
  return Math.min(399, score + compactBonus - lowerTarget.length * 0.05)
}

function scoreSingleToken(
  relPathFromBase: string,
  fileName: string,
  token: string,
): { score: number; matchedName: boolean } {
  const lowerName = fileName.toLowerCase()
  const lowerPath = relPathFromBase.toLowerCase()
  const dot = lowerName.lastIndexOf('.')
  const stem = dot > 0 ? lowerName.slice(0, dot) : lowerName

  if (lowerName === token) {
    return { score: 1000, matchedName: true }
  }
  if (stem === token) {
    return { score: 900, matchedName: true }
  }
  if (lowerName.startsWith(token)) {
    return { score: 800 - lowerName.length * 0.1, matchedName: true }
  }

  const nameIdx = lowerName.indexOf(token)
  if (nameIdx !== -1) {
    if (isWordBoundary(fileName, nameIdx)) {
      return { score: 700 - nameIdx - lowerName.length * 0.1, matchedName: true }
    }
    return { score: 600 - nameIdx - lowerName.length * 0.1, matchedName: true }
  }

  const pathIdx = lowerPath.indexOf(token)
  if (pathIdx !== -1) {
    const boundaryBonus = isWordBoundary(relPathFromBase, pathIdx) ? 20 : 0
    return { score: 450 + boundaryBonus - pathIdx * 0.2 - lowerPath.length * 0.05, matchedName: false }
  }

  const fuzzy = scoreSubsequence(fileName, lowerName, token)
  if (fuzzy > 0) {
    return { score: fuzzy, matchedName: true }
  }

  const pathFuzzy = scoreSubsequence(relPathFromBase, lowerPath, token)
  if (pathFuzzy > 0) {
    return { score: Math.max(1, Math.min(199, pathFuzzy * 0.5)), matchedName: false }
  }

  return { score: 0, matchedName: false }
}

/**
 * 计算文件与查询词的匹配度（0 表示不匹配，越大越匹配）。
 * 排序优先级：精确文件名 > 无扩展名精确匹配 > 前缀 > 词边界/驼峰边界 > 文件名子串 > 相对路径子串 > 文件名模糊子序列；
 * 同分时浅层路径优先。
 */
export function scoreFileMatch(relPathFromBase: string, fileName: string, rawQuery: string): number {
  const q = rawQuery.trim().toLowerCase()
  if (!q) return 0

  const depth = relPathFromBase ? relPathFromBase.split('/').length : 1
  const depthPenalty = depth * 0.5
  const tokens = q.split(/\s+/).filter(Boolean)

  if (tokens.length <= 1) {
    const { score } = scoreSingleToken(relPathFromBase, fileName, tokens[0] ?? q)
    return score > 0 ? Math.max(1, score - depthPenalty) : 0
  }

  let total = 0
  let nameHits = 0
  for (const tok of tokens) {
    const { score, matchedName } = scoreSingleToken(relPathFromBase, fileName, tok)
    if (score === 0) return 0
    total += score
    if (matchedName) nameHits++
  }

  const avg = total / tokens.length
  const bonus = nameHits * 25
  return Math.max(1, avg + bonus - depthPenalty)
}

function matchSingleTokenIndices(text: string, token: string): number[] {
  const lower = text.toLowerCase()
  const subIdx = lower.indexOf(token)
  if (subIdx !== -1) {
    const out: number[] = []
    for (let i = subIdx; i < subIdx + token.length; i++) out.push(i)
    return out
  }

  let ti = 0
  const seq: number[] = []
  for (let qi = 0; qi < token.length; qi++) {
    const ch = token[qi]
    while (ti < lower.length && lower[ti] !== ch) ti++
    if (ti >= lower.length) return []
    seq.push(ti)
    ti++
  }
  return seq
}

/**
 * 返回 text 中命中的字符下标集合（用于 <mark> 高亮）；优先高亮子串，其次高亮子序列。
 */
export function getMatchedCharIndices(text: string, query: string): Set<number> {
  const indices = new Set<number>()
  const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
  if (!text || tokens.length === 0) return indices

  for (const tok of tokens) {
    for (const idx of matchSingleTokenIndices(text, tok)) {
      indices.add(idx)
    }
  }

  return indices
}

/**
 * 结合相对目录与文件名分别计算高亮下标（支持跨路径子序列如 a/b/c 匹配 ac）。
 */
export function getSplitPathMatchedIndices(
  relPathFromBase: string,
  fileName: string,
  query: string,
): { nameIndices: Set<number>; dirIndices: Set<number> } {
  const nameIndices = new Set<number>()
  const dirIndices = new Set<number>()
  const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
  if (!fileName || tokens.length === 0) return { nameIndices, dirIndices }

  const lastSlash = relPathFromBase.lastIndexOf('/')
  const relDir = lastSlash === -1 ? '' : relPathFromBase.slice(0, lastSlash)
  const fileStart = lastSlash === -1 ? 0 : lastSlash + 1

  for (const tok of tokens) {
    const nameHits = matchSingleTokenIndices(fileName, tok)
    if (nameHits.length > 0) {
      for (const idx of nameHits) nameIndices.add(idx)
      continue
    }
    if (relDir) {
      const dirHits = matchSingleTokenIndices(relDir, tok)
      if (dirHits.length > 0) {
        for (const idx of dirHits) dirIndices.add(idx)
        continue
      }
      const fullHits = matchSingleTokenIndices(relPathFromBase, tok)
      for (const idx of fullHits) {
        if (idx < relDir.length) dirIndices.add(idx)
        else if (idx >= fileStart) nameIndices.add(idx - fileStart)
      }
    }
  }

  return { nameIndices, dirIndices }
}
