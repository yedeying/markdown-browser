/**
 * 统一路径安全校验、内联脚本转义与安全 grep 搜索工具。
 *
 * 所有文件读写/删除/下载/分享/静态回退入口必须通过此模块校验真实路径边界，
 * 杜绝：
 * - 同前缀兄弟目录越界（startsWith(realBase) 缺少 sep）
 * - 符号链接逃逸（含悬空符号链接写到根目录外）
 * - 根目录自删（allowSelf = false）
 * - 畸形百分号编码触发 500
 * - 内联 <script> JSON 被 </script> 闭合注入 XSS
 * - grep 参数注入（`-` 开头查询词被解析为选项）
 */
import { lstatSync, realpathSync } from 'fs'
import { dirname, join, relative, resolve, sep, basename } from 'path'
import { hasReservedSegment } from './reserved-files.js'

export class PathForbiddenError extends Error {
  readonly code = 'FORBIDDEN'
  constructor(message = 'Path out of bounds') {
    super(message)
    this.name = 'PathForbiddenError'
  }
}

export class PathNotFoundError extends Error {
  readonly code = 'NOT_FOUND'
  constructor(message = 'Not found') {
    super(message)
    this.name = 'PathNotFoundError'
  }
}

/** 严格判断 realTarget 是否位于 realBase 之内（正确处理根目录 '/'） */
export function isInsideRealPath(targetReal: string, baseReal: string, allowSelf = false): boolean {
  if (targetReal === baseReal) return allowSelf
  const prefix = baseReal.endsWith(sep) ? baseReal : baseReal + sep
  return targetReal.startsWith(prefix)
}

/** 安全解码 URL 路径片段；畸形编码或含 NUL 字节返回 null */
export function safeDecodeURIComponent(raw: string): string | null {
  try {
    const decoded = decodeURIComponent(raw)
    if (decoded.includes('\0')) return null
    return decoded
  } catch {
    return null
  }
}

/** 仅按路径段检查是否包含 '..'，避免误杀合法文件名（如 a..b.md） */
export function hasParentTraversalSegment(relPath: string): boolean {
  if (relPath.includes('\0')) return true
  return relPath.replace(/\\/g, '/').split('/').some(seg => seg === '..')
}

/**
 * 校验已存在路径（文件或目录），返回其 realpath。
 * - 不存在抛 PathNotFoundError
 * - 越界（含符号链接指向外部、兄弟目录前缀）抛 PathForbiddenError
 */
export function resolveExistingInside(
  basePath: string,
  relPath: string,
  opts: { allowSelf?: boolean } = {},
): string {
  if (typeof relPath !== 'string' || relPath.includes('\0')) {
    throw new PathForbiddenError('Invalid path')
  }
  const allowSelf = opts.allowSelf ?? false
  const realBase = realpathSync(basePath)
  const candidate = relPath ? resolve(realBase, relPath) : realBase
  if (!isInsideRealPath(candidate, realBase, allowSelf)) {
    throw new PathForbiddenError()
  }
  let realTarget: string
  try {
    realTarget = realpathSync(candidate)
  } catch (e) {
    const err = e as NodeJS.ErrnoException
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR') {
      throw new PathNotFoundError()
    }
    throw e
  }
  if (!isInsideRealPath(realTarget, realBase, allowSelf)) {
    throw new PathForbiddenError()
  }
  return realTarget
}

/**
 * 校验待写入/创建/删除/重命名的路径，返回安全的绝对路径。
 * - 拦截词法穿越与兄弟目录前缀
 * - 若目标本身存在（包含悬空 symlink）：通过 lstat 检测，symlink 必须可解析且仍在 realBase 内
 * - 若目标不存在：向上定位最近已存在的祖先目录，确保其 realpath 在 realBase 内，
 *   且中间任何已存在路径段均不能越界
 */
export function resolveWritableInside(
  basePath: string,
  relPath: string,
  opts: { allowSelf?: boolean } = {},
): string {
  if (typeof relPath !== 'string' || relPath.includes('\0')) {
    throw new PathForbiddenError('Invalid path')
  }
  const allowSelf = opts.allowSelf ?? false
  const realBase = realpathSync(basePath)
  const candidate = relPath ? resolve(realBase, relPath) : realBase
  if (!isInsideRealPath(candidate, realBase, allowSelf)) {
    throw new PathForbiddenError()
  }

  // 检查目标自身是否已存在（lstat 不跟随 symlink，能捕获悬空 symlink）
  let targetLstat: ReturnType<typeof lstatSync> | null = null
  try {
    targetLstat = lstatSync(candidate)
  } catch (e) {
    const err = e as NodeJS.ErrnoException
    if (err.code !== 'ENOENT' && err.code !== 'ENOTDIR') throw e
  }

  if (targetLstat) {
    let realTarget: string
    try {
      realTarget = realpathSync(candidate)
    } catch {
      // 悬空 symlink（指向不存在的外部或内部路径）：一律拒绝写入/覆盖
      throw new PathForbiddenError('Dangling symlink is not allowed')
    }
    if (!isInsideRealPath(realTarget, realBase, allowSelf)) {
      throw new PathForbiddenError()
    }
    return candidate
  }

  // 目标不存在：沿父链向上找到最近存在的祖先并校验其 realpath
  const tailSegments: string[] = []
  let cur = candidate
  while (true) {
    let st: ReturnType<typeof lstatSync> | null = null
    try {
      st = lstatSync(cur)
    } catch (e) {
      const err = e as NodeJS.ErrnoException
      if (err.code !== 'ENOENT' && err.code !== 'ENOTDIR') throw e
    }
    if (st) {
      let realAncestor: string
      try {
        realAncestor = realpathSync(cur)
      } catch {
        throw new PathForbiddenError('Invalid ancestor symlink')
      }
      if (!isInsideRealPath(realAncestor, realBase, true)) {
        throw new PathForbiddenError()
      }
      const finalPath = tailSegments.length > 0
        ? join(realAncestor, ...tailSegments.reverse())
        : realAncestor
      if (!isInsideRealPath(finalPath, realBase, allowSelf)) {
        throw new PathForbiddenError()
      }
      return finalPath
    }
    const parent = dirname(cur)
    if (parent === cur) {
      throw new PathForbiddenError()
    }
    tailSegments.push(basename(cur))
    cur = parent
  }
}

/**
 * 安全序列化可嵌入 HTML <script> 标签的 JSON 字符串。
 * 转义 <, >, &, U+2028, U+2029，杜绝 </script> 闭合注入。
 */
export function safeInlineJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029')
}

export interface GrepFileMatch {
  filePath: string
  fileName: string
  matches: { lineNumber: number; lineContent: string }[]
}

const DEFAULT_GREP_INCLUDES = [
  '*.md', '*.markdown', '*.txt', '*.jsonl',
  '*.js', '*.mjs', '*.cjs', '*.jsx', '*.ts', '*.tsx',
  '*.py', '*.json', '*.yaml', '*.yml', '*.toml',
  '*.sh', '*.css', '*.html', '*.go', '*.rs',
]

function hasHiddenSegment(relPath: string): boolean {
  return relPath.replace(/\\/g, '/').split('/').some(seg => seg.startsWith('.'))
}

/**
 * 安全的全文 grep 搜索：
 * - 使用 `-F -e <query> -- <root>` 彻底防止参数注入与 ReDoS
 * - 超时强杀 + 最大输出字节截断 + 过滤保留文件与隐藏目录
 */
export async function safeGrepSearch(
  searchRoot: string,
  query: string,
  opts: {
    showHidden?: boolean
    timeoutMs?: number
    maxBytes?: number
    maxFiles?: number
  } = {},
): Promise<GrepFileMatch[]> {
  const timeoutMs = opts.timeoutMs ?? 10_000
  const maxBytes = opts.maxBytes ?? 2 * 1024 * 1024
  const maxFiles = opts.maxFiles ?? 200
  const showHidden = opts.showHidden ?? false

  const realRoot = realpathSync(searchRoot)
  const args = [
    'grep', '-r', '-i', '-n', '-F',
    '--exclude-dir=.git',
    '--exclude-dir=node_modules',
    '--exclude-dir=dist',
    '--exclude-dir=.vmd-upload',
    '--exclude-dir=.vmd-plugins',
    ...DEFAULT_GREP_INCLUDES.map(ext => `--include=${ext}`),
    '-e', query,
    '--',
    realRoot,
  ]

  const proc = Bun.spawn(args, { stdout: 'pipe', stderr: 'ignore' })
  const killTimer = setTimeout(() => {
    try { proc.kill() } catch { /* ignore */ }
  }, timeoutMs)

  const chunks: Uint8Array[] = []
  let total = 0
  try {
    const reader = proc.stdout.getReader()
    while (total < maxBytes) {
      const { value, done } = await reader.read()
      if (done) break
      chunks.push(value)
      total += value.length
    }
    try { reader.releaseLock() } catch { /* ignore */ }
  } finally {
    try { proc.kill() } catch { /* ignore */ }
    clearTimeout(killTimer)
    await proc.exited.catch(() => {})
  }

  const buf = new Uint8Array(total)
  let offset = 0
  for (const ch of chunks) {
    buf.set(ch, offset)
    offset += ch.length
  }
  const output = new TextDecoder().decode(buf)

  const fileMatches = new Map<string, GrepFileMatch>()
  for (const line of output.split('\n')) {
    if (!line.trim()) continue
    if (fileMatches.size >= maxFiles) break
    const match = line.match(/^(.+?):(\d+):(.*)$/)
    if (!match) continue
    const [, matchedFile, lineNumStr, lineContent] = match
    const relPath = relative(realRoot, matchedFile).replace(/\\/g, '/')
    if (!relPath || hasParentTraversalSegment(relPath)) continue
    if (hasReservedSegment(relPath)) continue
    if (!showHidden && hasHiddenSegment(relPath)) continue

    if (!fileMatches.has(relPath)) {
      if (fileMatches.size >= maxFiles) break
      fileMatches.set(relPath, {
        filePath: relPath,
        fileName: basename(matchedFile),
        matches: [],
      })
    }
    const entry = fileMatches.get(relPath)!
    if (entry.matches.length < 3) {
      entry.matches.push({
        lineNumber: parseInt(lineNumStr, 10),
        lineContent: lineContent.trim().slice(0, 120),
      })
    }
  }

  return [...fileMatches.values()]
}
