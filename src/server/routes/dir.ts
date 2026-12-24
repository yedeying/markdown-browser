import { Hono } from 'hono'
import { stream } from 'hono/streaming'
import { readdirSync, statSync, readFileSync, writeFileSync, realpathSync, existsSync } from 'fs'
import { promises as fsp } from 'node:fs'
import { join, relative, basename, extname, dirname, resolve, sep } from 'path'
import { createHash } from 'node:crypto'
import type { FileNode, SearchResult, AuthConfig } from '../../types.js'
import { createDirWatcher } from '../watcher.js'
import { createAuthMiddleware, createAuthRoutes, sameOriginWriteGuard } from '../auth.js'
import { ShareStore, createShareApiRoutes, createSharePageRoutes } from '../share.js'
import { treeCache } from '../tree-cache.js'
import { directoryContainsReserved, hasReservedSegment, isReservedFilename } from '../reserved-files.js'
import {
  hasParentTraversalSegment,
  isInsideRealPath,
  PathForbiddenError,
  PathNotFoundError,
  resolveExistingInside,
  resolveWritableInside,
  safeDecodeURIComponent,
  safeGrepSearch,
} from '../path-safety.js'
import { decodeTextBuffer, MAX_TEXT_PREVIEW_BYTES } from '../decodeText.js'
import {
  collectGitCommitDetail,
  collectGitRepoDiff,
  collectGitRepoLog,
  commitGitRepoScope,
  inspectGitRepoStatus,
} from '../git-diff.js'
import { scoreFileMatch } from '../../shared/searchScore.js'
import {
  transformImage,
  pickOutputFormat,
  normalizeFmtParam,
  normalizeWidthParam,
  fmtForExt,
  isTranscodable,
  mustTranscodeForBrowser,
  shouldTransformAsset,
  transformMaxWidth,
  NON_TRANSCODABLE_IMAGE_EXTS,
} from '../image-transform.js'
import { createRangeFileResponse } from '../http-range.js'
import { extractVideoPoster } from '../video-poster.js'
import { nowMs, perfLog, perfLogTimed } from '../perfLog.js'
import {
  CHUNK_SIZE,
  MAX_FILE_SIZE,
  completeUploadSession,
  deleteUploadSession,
  initUploadSession,
  isUploadStagingPath,
  writeSingleUpload,
  writeUploadChunk,
} from '../upload-sessions.js'
import {
  contentDispositionAttachment,
  createZipDownloadStream,
  normalizeDownloadPath,
} from '../download-zip.js'
import { renderDirIndexHtml } from '../runtime-html.js'

/** 静态站点托管路由（GET /site/*）允许的 MIME 白名单 */
const SITE_MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.wasm': 'application/wasm',
}

const IGNORE_DIRS = new Set(['.git', 'node_modules', 'dist', 'build', '.DS_Store', '.vmd-upload', '.vmd-plugins'])

// 服务端托管文件（.vmd-config.json 等）决定启动根目录和分享令牌，
// 一旦能经通用文件接口改写，客户端就能改写服务端行为。
const RESERVED_ERROR = '服务端托管文件不可通过文件接口访问'

/** 任意一个路径命中服务端托管文件 */
function anyReserved(...paths: Array<string | undefined | null>): boolean {
  return paths.some(p => typeof p === 'string' && hasReservedSegment(p))
}

const IMAGE_EXTS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.svg', '.webp', '.ico', '.bmp',
  '.heic', '.heif',
])
const VIDEO_EXTS = new Set(['.mp4', '.webm', '.ogg', '.mov', '.avi'])
const BINARY_EXTS = new Set([...IMAGE_EXTS, ...VIDEO_EXTS, '.pdf'])

const isTranscodableImage = (ext: string) => isTranscodable(ext)

// 搜索约束
const GREP_TIMEOUT_MS = 8_000
const GREP_MAX_BYTES = 2 * 1024 * 1024  // 2MB
const GREP_MAX_FILES = 200

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`
  if (bytes < 1048576) return `${(bytes / 1024).toFixed(1)}K`
  if (bytes < 1073741824) return `${(bytes / 1048576).toFixed(1)}M`
  return `${(bytes / 1073741824).toFixed(1)}G`
}

/** 列举类请求是否要求包含点文件：仅 ?showHidden=1，其它一切取值都按“不显示”处理 */
export function wantsHidden(showHiddenParam: string | undefined): boolean {
  return showHiddenParam === '1'
}

/** 相对路径中是否存在点开头的分段（.private/plain-name.md 也算隐藏） */
export function hasHiddenSegment(relPath: string): boolean {
  return relPath.replace(/\\/g, '/').split('/').some(seg => seg !== '' && seg.startsWith('.'))
}

/**
 * 读取单层目录（不递归）
 * 返回的 FileNode.path 是相对于 base 的路径。
 * 点文件默认不出现在列举结果里（?showHidden=1 才列出）；
 * 这只影响“列什么”，不影响“能不能读”——直接读某个点路径始终允许。
 */
async function listDir(dir: string, base: string, showHidden: boolean): Promise<FileNode[]> {
  const t0 = nowMs()
  let entries
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true })
  } catch {
    return []
  }
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))

  const resolved: Array<{ kind: 'folder' | 'file'; node: FileNode } | null> = new Array(entries.length).fill(null)
  const statQueue: Array<{ idx: number; name: string; fullPath: string }> = []
  let skippedHidden = 0
  let skippedIgnore = 0
  let skippedStat = 0

  for (let idx = 0; idx < entries.length; idx++) {
    const entry = entries[idx]
    const name = entry.name
    // 服务端托管文件不属于用户内容，showHidden 也不该把它露出来
    if (isReservedFilename(name)) continue
    if (!showHidden && name.startsWith('.')) {
      skippedHidden++
      continue
    }
    const fullPath = join(dir, name)

    if (entry.isDirectory()) {
      if (IGNORE_DIRS.has(name)) {
        skippedIgnore++
        continue
      }
      resolved[idx] = {
        kind: 'folder',
        node: {
          name,
          type: 'folder',
          path: relative(base, fullPath),
        },
      }
    } else {
      statQueue.push({ idx, name, fullPath })
    }
  }

  const STAT_CONCURRENCY = 64
  for (let i = 0; i < statQueue.length; i += STAT_CONCURRENCY) {
    const batch = statQueue.slice(i, i + STAT_CONCURRENCY)
    await Promise.all(batch.map(async ({ idx, name, fullPath }) => {
      try {
        const stat = await fsp.stat(fullPath)
        if (stat.isDirectory()) {
          if (IGNORE_DIRS.has(name)) {
            skippedIgnore++
            return
          }
          resolved[idx] = {
            kind: 'folder',
            node: {
              name,
              type: 'folder',
              path: relative(base, fullPath),
            },
          }
        } else if (stat.isFile()) {
          // 白名单内外都列入树：未知扩展名文件仍需可见，才能按 4.2 的纯文本回落打开。
          resolved[idx] = {
            kind: 'file',
            node: {
              name,
              type: 'file',
              path: relative(base, fullPath),
              size: formatSize(stat.size),
            },
          }
        }
      } catch {
        skippedStat++
      }
    }))
  }

  const folders: FileNode[] = []
  const files: FileNode[] = []
  for (const item of resolved) {
    if (!item) continue
    if (item.kind === 'folder') folders.push(item.node)
    else files.push(item.node)
  }

  const result = [...folders, ...files]
  perfLogTimed('listDir', nowMs() - t0, {
    dir: relative(base, dir) || '(root)',
    entries: entries.length,
    out: result.length,
    folders: folders.length,
    files: files.length,
    skippedHidden,
    skippedIgnore,
    skippedStat,
  })
  return result
}

/**
 * 懒加载单层列表（带 mtimeMs 校验的 LRU 缓存）
 * 每次命中前做单次 O(1) stat(dir).mtimeMs，防止断线漏 watch 时返回脏缓存。
 */
async function listDirCached(scope: string, dir: string, base: string, relPath: string, showHidden: boolean): Promise<FileNode[]> {
  let dirMtimeMs: number | undefined
  try {
    dirMtimeMs = (await fsp.stat(dir)).mtimeMs
  } catch { /* ignore */ }

  const cached = treeCache.get(scope, relPath, dirMtimeMs)
  if (cached) {
    perfLog('listDir:cache-hit', { relPath: relPath || '(root)', nodes: cached.length })
    return cached
  }
  const nodes = await listDir(dir, base, showHidden)
  treeCache.set(scope, relPath, nodes, dirMtimeMs)
  return nodes
}

/**
 * 递归构建树（到指定深度）
 * depth = 0 相当于只返回当前目录一层（子节点不含 children）
 * depth = Infinity 表示全量
 */
async function buildTree(scope: string, dir: string, base: string, relPath = '', depth = Infinity, showHidden = false): Promise<FileNode[]> {
  const t0 = nowMs()
  const nodes = await listDirCached(scope, dir, base, relPath, showHidden)
  if (depth <= 0) {
    perfLogTimed('buildTree', nowMs() - t0, { relPath: relPath || '(root)', depth, nodes: nodes.length, leaf: true })
    return nodes
  }

  let childListCalls = 0
  const result: FileNode[] = []
  for (const node of nodes) {
    if (node.type === 'folder') {
      const childRel = node.path
      const childAbs = join(base, childRel)
      // 磁盘上是否还有子项（文件或子目录）。递归结果可能把空叶子剪掉，
      // 但不能因此把「只含空子目录」的父目录也丢掉。
      childListCalls++
      const children = await buildTree(scope, childAbs, base, childRel, depth - 1, showHidden)
      // 空文件夹也要出现在列表里，否则 mkdir 后「创建成功但看不见」
      result.push({ ...node, children })
    } else {
      result.push(node)
    }
  }
  perfLogTimed('buildTree', nowMs() - t0, {
    relPath: relPath || '(root)',
    depth,
    nodes: nodes.length,
    foldersListed: childListCalls,
    out: result.length,
  })
  return result
}

export interface DirRouterOptions {
  readonly?: boolean
  mountPrefix?: string
}

export function createDirRouter(
  basePath: string,
  distPath: string,
  authConfig: AuthConfig | null = null,
  opts: DirRouterOptions = {},
) {
  const app = new Hono()
  const watcher = createDirWatcher(basePath)
  const shareStore = new ShareStore(basePath)
  const isReadonly = !!opts.readonly
  const mountPrefix = opts.mountPrefix || ''
  const cacheScope = `dir:${basePath}`
  // 含点文件的列表单独缓存，避免 showHidden=1 的响应污染默认（不含点文件）的缓存
  const hiddenCacheScope = `${cacheScope}#hidden`
  const scopeFor = (showHidden: boolean) => (showHidden ? hiddenCacheScope : cacheScope)

  // watcher 事件触发时失效缓存
  watcher.onEvent((e) => {
    if (e.type === 'tree-change') {
      if (e.affectedPath !== undefined) {
        treeCache.invalidatePath(cacheScope, e.affectedPath)
        treeCache.invalidatePath(hiddenCacheScope, e.affectedPath)
      } else {
        treeCache.invalidateScope(cacheScope)
        treeCache.invalidateScope(hiddenCacheScope)
      }
    }
  })

  const normalizeRel = (p: string) => p.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
  const parentRel = (p: string) => {
    const n = normalizeRel(p)
    const i = n.lastIndexOf('/')
    return i === -1 ? '' : n.slice(0, i)
  }

  /**
   * 写盘成功后立刻失效缓存并推 SSE。
   * paths：被增删改的节点（会失效自身+祖先，并通知该节点的所有祖先目录）
   * dirs：子项集合变化的目录（直接通知该目录）
   * 不依赖 OS watcher，避免删改后列表仍命中旧缓存。
   *
   * 必须通知全部祖先：上传 `docs/a/b.txt` 时会 mkdir 中间目录，
   * 若只通知 `docs/a`，正在浏览 `docs` 的客户端不会刷新到新文件夹 `a`。
   */
  function afterTreeMutation(opts: { paths?: string[]; dirs?: string[] }) {
    const notifyDirs = new Set<string>()
    const addAncestors = (dir: string) => {
      let cur = dir
      while (true) {
        notifyDirs.add(cur)
        if (!cur) break
        const i = cur.lastIndexOf('/')
        cur = i === -1 ? '' : cur.slice(0, i)
      }
    }
    for (const raw of opts.paths ?? []) {
      if (typeof raw !== 'string') continue
      const n = normalizeRel(raw)
      treeCache.invalidatePath(cacheScope, n)
      treeCache.invalidatePath(hiddenCacheScope, n)
      addAncestors(parentRel(n))
    }
    for (const raw of opts.dirs ?? []) {
      if (typeof raw !== 'string') continue
      const n = normalizeRel(raw)
      treeCache.invalidatePath(cacheScope, n)
      treeCache.invalidatePath(hiddenCacheScope, n)
      addAncestors(n)
    }
    for (const d of notifyDirs) {
      watcher.notifyTreeChange(d)
    }
  }

  // CORS headers for all responses
  app.use('*', async (c, next) => {
    await next()
    c.header('Access-Control-Allow-Origin', '*')
    c.header('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS')
    c.header('Access-Control-Allow-Headers', 'Content-Type')
    c.header('Access-Control-Expose-Headers', 'X-Vmd-Search-Truncated')
  })

  app.options('*', (c) => c.body(null, 204))

  // 分享页面路由必须在认证中间件之前注册（无需登录即可访问）
  createSharePageRoutes(app, basePath, distPath, shareStore)

  // 认证路由 + 中间件（在业务路由之前）
  if (authConfig) {
    createAuthRoutes(app, authConfig)
    app.use('*', createAuthMiddleware(authConfig))
  }

  // 防跨站 CSRF 写操作
  app.use('/api/*', sameOriginWriteGuard)

  // 只读挂载点强制拦截一切写/删/上传接口
  if (isReadonly) {
    const rejectReadonly = (c: { json: (data: unknown, status?: number) => Response }) =>
      c.json({ ok: false, error: '当前挂载点为只读模式' }, 403)
    app.use('/api/save/*', async (c) => rejectReadonly(c))
    app.use('/api/fs/*', async (c) => rejectReadonly(c))
    app.post('/api/git/commit', async (c) => rejectReadonly(c))
  }

  // GET /api/files - 文件树
  // 兼容两种模式：
  //   1. 无参数 / depth 省略  → 兼容老客户端，返回最大深度 3 层
  //   2. ?path=<rel>&depth=0 → 懒加载单层
  // 点文件仅在 ?showHidden=1 时列出；显式指定 path 为点目录时照常返回其内容
  app.get('/api/files', async (c) => {
    const t0 = nowMs()
    const relPath = (c.req.query('path') || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
    const depthParam = c.req.query('depth')
    const hasLazyParams = c.req.query('path') !== undefined || depthParam !== undefined
    const showHidden = wantsHidden(c.req.query('showHidden'))

    if (relPath && hasReservedSegment(relPath)) {
      return c.json({ error: 'Not found' }, 404)
    }

    // 路径越界检查（含同前缀兄弟目录与符号链接校验）
    let targetDir: string
    try {
      targetDir = resolveExistingInside(basePath, relPath, { allowSelf: true })
    } catch (e) {
      if (e instanceof PathForbiddenError) return c.json({ error: 'Forbidden' }, 403)
      return c.json({ error: 'Not found' }, 404)
    }

    if (hasLazyParams) {
      const depth = depthParam ? Math.max(0, Math.min(10, parseInt(depthParam) || 0)) : 1
      // 按需 watch：客户端展开/列出的目录（含缓存命中）注册监听 + 祖先链
      watcher.ensureWatched(relPath)
      const tree = await buildTree(scopeFor(showHidden), targetDir, basePath, relPath, depth, showHidden)
      perfLogTimed('GET /api/files', nowMs() - t0, {
        path: relPath || '(root)',
        depth,
        lazy: true,
        nodes: tree.length,
        base: basePath,
      })
      return c.json(tree)
    }

    // 旧行为兼容：默认返回根目录（深度 3，避免超大树一次性返回）
    watcher.ensureWatched('')
    const tree = await buildTree(scopeFor(showHidden), basePath, basePath, '', 3, showHidden)
    perfLogTimed('GET /api/files', nowMs() - t0, {
      path: '(root)',
      depth: 3,
      lazy: false,
      nodes: tree.length,
      base: basePath,
    })
    return c.json(tree)
  })

  // GET /api/stat?path= — 判断路径是文件还是目录（深链用，避免把目录当文件读）
  app.get('/api/stat', (c) => {
    const relPath = (c.req.query('path') || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')

    if (!relPath) {
      return c.json({ type: 'folder', path: '', name: basename(basePath) })
    }
    if (hasReservedSegment(relPath)) {
      return c.json({ error: 'Not found' }, 404)
    }

    try {
      const realTarget = resolveExistingInside(basePath, relPath, { allowSelf: false })
      const st = statSync(realTarget)
      if (st.isDirectory()) {
        // 深链展开目录 → 注册按需 watch
        watcher.ensureWatched(relPath)
        return c.json({ type: 'folder', path: relPath, name: basename(relPath) })
      }
      if (st.isFile()) {
        // 深链打开文件 → 监听其所在目录（外部改动可推送 reload）
        watcher.ensureWatched(parentRel(relPath))
        return c.json({
          type: 'file',
          path: relPath,
          name: basename(relPath),
          size: formatSize(st.size),
        })
      }
      return c.json({ error: 'Not found' }, 404)
    } catch (e) {
      if (e instanceof PathForbiddenError) return c.json({ error: 'Forbidden' }, 403)
      return c.json({ error: 'Not found' }, 404)
    }
  })

  const resolveDirQuery = (rawPath: string): { ok: true; realTarget: string } | { ok: false; status: 400 | 403 | 404; error: string } => {
    const relPath = (rawPath || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
    if (relPath && hasReservedSegment(relPath)) {
      return { ok: false, status: 404, error: 'Not found' }
    }
    try {
      const realTarget = resolveExistingInside(basePath, relPath, { allowSelf: true })
      const st = statSync(realTarget)
      if (!st.isDirectory()) {
        return { ok: false, status: 400, error: 'Not a directory' }
      }
      return { ok: true, realTarget }
    } catch (e) {
      if (e instanceof PathForbiddenError) return { ok: false, status: 403, error: 'Forbidden' }
      return { ok: false, status: 404, error: 'Not found' }
    }
  }

  // GET /api/git/status?path= — 检查目录是否位于 Git 仓库内
  app.get('/api/git/status', (c) => {
    const resolved = resolveDirQuery(c.req.query('path') || '')
    if (!resolved.ok) return c.json({ error: resolved.error }, resolved.status)
    const st = inspectGitRepoStatus(resolved.realTarget)
    return c.json({
      isGit: st.isGit,
      repoName: st.repoName,
      scopePath: st.scopePath,
      branch: st.branch,
      hasChanges: Boolean(st.hasChanges),
    })
  })

  // POST /api/git/commit — 自动暂存并提交本目录及以下的所有修改与新增文件
  app.post('/api/git/commit', async (c) => {
    try {
      const body = await c.req.json() as { path?: string; message?: unknown }
      if (typeof body.message !== 'string' || !body.message.trim()) {
        return c.json({ ok: false, error: 'Commit message 不能为空' }, 400)
      }
      const resolved = resolveDirQuery(body.path || '')
      if (!resolved.ok) return c.json({ ok: false, error: resolved.error }, resolved.status)
      const result = commitGitRepoScope(resolved.realTarget, body.message)
      if (!result.ok) return c.json(result, 400)
      return c.json(result, 200)
    } catch (e) {
      return c.json({ ok: false, error: String(e) }, 500)
    }
  })

  // GET /api/git/diff?path= — 获取该目录及子层级的 Git diff（含 staged/unstaged/untracked）
  app.get('/api/git/diff', (c) => {
    const resolved = resolveDirQuery(c.req.query('path') || '')
    if (!resolved.ok) return c.json({ error: resolved.error }, resolved.status)
    const res = collectGitRepoDiff(resolved.realTarget, { scopeDir: resolved.realTarget })
    if (!res) {
      return c.json({ isGit: false, patchContent: '', patchSections: [] })
    }
    return c.json({
      isGit: true,
      repoName: res.repoName,
      scopePath: res.scopePath,
      patchContent: res.patchContent,
      patchSections: res.sections,
    })
  })

  // GET /api/git/log?path=&limit=&skip= — 获取该目录及子层级的 Git 提交历史
  app.get('/api/git/log', (c) => {
    const resolved = resolveDirQuery(c.req.query('path') || '')
    if (!resolved.ok) return c.json({ error: resolved.error }, resolved.status)
    const limit = parseInt(c.req.query('limit') || '60', 10)
    const skip = parseInt(c.req.query('skip') || '0', 10)
    const res = collectGitRepoLog(resolved.realTarget, {
      scopeDir: resolved.realTarget,
      limit: Number.isFinite(limit) ? limit : 60,
      skip: Number.isFinite(skip) ? skip : 0,
    })
    return c.json(res)
  })

  // GET /api/git/commit?path=&hash= — 获取单个 commit 详情与 diff
  app.get('/api/git/commit', (c) => {
    const hash = (c.req.query('hash') || '').trim()
    if (!/^[0-9a-f]{4,40}$/i.test(hash)) {
      return c.json({ error: 'Invalid commit hash' }, 400)
    }
    const resolved = resolveDirQuery(c.req.query('path') || '')
    if (!resolved.ok) return c.json({ error: resolved.error }, resolved.status)
    const detail = collectGitCommitDetail(resolved.realTarget, hash, { scopeDir: resolved.realTarget })
    if (!detail) return c.json({ error: 'Commit not found' }, 404)
    return c.json(detail)
  })

  // GET /api/file/:path - 读取文件内容
  app.get('/api/file/*', (c) => {
    const t0 = nowMs()
    const relPath = c.req.path.replace('/api/file/', '')
    const decoded = safeDecodeURIComponent(relPath)
    if (decoded === null) {
      return c.json({ error: 'Bad Request' }, 400)
    }

    // 挂载点路径和分享令牌本身就是敏感信息：当作不存在
    if (hasReservedSegment(decoded)) {
      return c.json({ error: 'File not found' }, 404)
    }

    try {
      const realFile = resolveExistingInside(basePath, decoded, { allowSelf: false })
      const st = statSync(realFile)
      if (st.isDirectory()) {
        perfLogTimed('GET /api/file', nowMs() - t0, {
          path: decoded,
          kind: 'directory',
          error: 'is-directory',
        })
        return c.json({ error: 'File not found', reason: 'is-directory' }, 404)
      }
      if (st.size > MAX_TEXT_PREVIEW_BYTES) {
        return c.json({ error: 'File too large for text preview' }, 413)
      }
      const buf = readFileSync(realFile)
      perfLogTimed('GET /api/file', nowMs() - t0, {
        path: decoded,
        kind: 'file',
        bytes: buf.length,
      })
      // 编辑器打开的文件 → 监听所在目录，外部改动实时推送 reload
      watcher.ensureWatched(parentRel(decoded))
      return c.text(decodeTextBuffer(buf))
    } catch (e) {
      if (e instanceof PathForbiddenError) {
        return c.json({ error: 'Forbidden' }, 403)
      }
      perfLogTimed('GET /api/file', nowMs() - t0, {
        path: decoded,
        error: String(e),
      })
      return c.json({ error: 'File not found' }, 404)
    }
  })

  // POST /api/save/:path - 保存文件
  app.post('/api/save/*', async (c) => {
    const relPath = c.req.path.replace('/api/save/', '')
    const decoded = safeDecodeURIComponent(relPath)
    if (decoded === null || !decoded) {
      return c.json({ error: 'Bad Request' }, 400)
    }

    if (hasReservedSegment(decoded)) {
      return c.json({ error: RESERVED_ERROR }, 403)
    }

    const ext = extname(decoded).toLowerCase()
    if (BINARY_EXTS.has(ext)) {
      return c.json({ error: 'Binary files cannot be saved' }, 400)
    }

    try {
      const safeFilePath = resolveWritableInside(basePath, decoded, { allowSelf: false })

      // 解析请求体（支持纯文本和 JSON）
      const contentType = c.req.header('Content-Type') || ''
      let content: string

      if (contentType.includes('application/json')) {
        const body = await c.req.json()
        content = typeof body.content === 'string' ? body.content : JSON.stringify(body)
      } else {
        // 纯文本请求体
        content = await c.req.text()
      }

      writeFileSync(safeFilePath, content, 'utf-8')
      afterTreeMutation({ paths: [decoded] })
      return c.json({ ok: true })
    } catch (e) {
      if (e instanceof PathForbiddenError) {
        return c.json({ error: 'Forbidden' }, 403)
      }
      return c.json({ error: 'Failed to save file' }, 500)
    }
  })

  /**
   * 异步广度优先（层序）文件名搜索（只读目录项，不对普通目录/文件额外 stat）。
   * 默认限制 maxDepth=4 层以保障大目录性能；若存在更深子目录则返回 truncatedByDepth=true。
   * 收集候选后按匹配度降序、浅层优先排序并截取 maxFiles。
   */
  async function searchFileNames(
    searchRoot: string,
    baseDir: string,
    query: string,
    opts: { showHidden: boolean; maxFiles: number; timeoutMs: number; maxDepth: number },
  ): Promise<{ results: SearchResult[]; truncatedByDepth: boolean }> {
    const candidates: Array<{ result: SearchResult; score: number; depth: number }> = []
    const candidateLimit = Math.max(opts.maxFiles * 5, 1000)
    let truncatedByDepth = false
    const deadline = nowMs() + opts.timeoutMs
    const realBase = realpathSync(basePath)
    const visited = new Set<string>()
    const queue: Array<{ abs: string; rel: string; depth: number }> = [{ abs: searchRoot, rel: baseDir, depth: 0 }]

    try {
      visited.add(realpathSync(searchRoot))
    } catch {
      return { results: [], truncatedByDepth }
    }

    const pushCandidate = (childRel: string, name: string, depth: number) => {
      const relFromRoot = baseDir && childRel.startsWith(baseDir + '/')
        ? childRel.slice(baseDir.length + 1)
        : childRel
      const score = scoreFileMatch(relFromRoot, name, query)
      if (score > 0) {
        candidates.push({
          result: { filePath: childRel, fileName: name, matches: [] },
          score,
          depth,
        })
      }
    }

    while (queue.length > 0 && candidates.length < candidateLimit && nowMs() < deadline) {
      const batch = queue.splice(0, 16)
      const groups = await Promise.all(
        batch.map(async (item) => {
          try {
            const entries = await fsp.readdir(item.abs, { withFileTypes: true })
            entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
            return { item, entries }
          } catch {
            return null
          }
        }),
      )

      for (const group of groups) {
        if (!group) continue
        const { item, entries } = group
        for (const entry of entries) {
          if (candidates.length >= candidateLimit || nowMs() >= deadline) break
          const name = entry.name
          if (isReservedFilename(name)) continue
          if (!opts.showHidden && name.startsWith('.')) continue

          const childRel = item.rel ? `${item.rel}/${name}` : name
          const childAbs = join(item.abs, name)

          if (entry.isDirectory()) {
            if (IGNORE_DIRS.has(name)) continue
            if (item.depth + 1 >= opts.maxDepth) {
              truncatedByDepth = true
              continue
            }
            try {
              const real = realpathSync(childAbs)
              if (visited.has(real)) continue
              visited.add(real)
              queue.push({ abs: childAbs, rel: childRel, depth: item.depth + 1 })
            } catch { /* ignore */ }
          } else if (entry.isFile()) {
            pushCandidate(childRel, name, item.depth + 1)
          } else if (entry.isSymbolicLink()) {
            try {
              const real = realpathSync(childAbs)
              if (!isInsideRealPath(real, realBase, false)) continue
              const st = await fsp.stat(real)
              if (st.isDirectory()) {
                if (IGNORE_DIRS.has(name) || visited.has(real)) continue
                if (item.depth + 1 >= opts.maxDepth) {
                  truncatedByDepth = true
                  continue
                }
                visited.add(real)
                queue.push({ abs: childAbs, rel: childRel, depth: item.depth + 1 })
              } else if (st.isFile()) {
                pushCandidate(childRel, name, item.depth + 1)
              }
            } catch { /* ignore */ }
          }
        }
      }
    }

    candidates.sort(
      (a, b) =>
        b.score - a.score ||
        a.depth - b.depth ||
        a.result.filePath.localeCompare(b.result.filePath),
    )

    return {
      results: candidates.slice(0, opts.maxFiles).map((c) => c.result),
      truncatedByDepth,
    }
  }

  // GET /api/search - 搜索（name / content，支持 baseDir 限定子目录范围）
  app.get('/api/search', async (c) => {
    const q = c.req.query('q') || ''
    const type = c.req.query('type') || 'name'
    const showHidden = wantsHidden(c.req.query('showHidden'))
    const baseDir = (c.req.query('baseDir') || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')

    if (!q.trim()) return c.json([])

    if (baseDir && hasReservedSegment(baseDir)) {
      return c.json({ error: 'Not found' }, 404)
    }

    let searchRoot: string
    try {
      searchRoot = resolveExistingInside(basePath, baseDir, { allowSelf: true })
      if (!statSync(searchRoot).isDirectory()) {
        return c.json({ error: 'Not found' }, 404)
      }
    } catch (e) {
      if (e instanceof PathForbiddenError) return c.json({ error: 'Forbidden' }, 403)
      return c.json({ error: 'Not found' }, 404)
    }

    if (type === 'name') {
      const deep = c.req.query('deep') === '1'
      const maxDepthParam = c.req.query('maxDepth')
      const maxDepth = deep
        ? Infinity
        : (maxDepthParam ? Math.max(1, Math.min(20, parseInt(maxDepthParam, 10) || 4)) : 4)
      const { results: matched, truncatedByDepth } = await searchFileNames(searchRoot, baseDir, q, {
        showHidden,
        maxFiles: GREP_MAX_FILES,
        timeoutMs: GREP_TIMEOUT_MS,
        maxDepth,
      })
      if (truncatedByDepth) {
        c.header('X-Vmd-Search-Truncated', 'depth')
      }
      return c.json(matched)
    }

    // 全文搜索：安全 grep（-F -e -- 防选项注入）+ 超时 + 结果上限
    try {
      const matched = await safeGrepSearch(searchRoot, q, {
        showHidden,
        timeoutMs: GREP_TIMEOUT_MS,
        maxBytes: GREP_MAX_BYTES,
        maxFiles: GREP_MAX_FILES,
      })
      if (!baseDir) return c.json(matched)
      return c.json(
        matched.map((m) => ({
          ...m,
          filePath: `${baseDir}/${m.filePath}`,
        })),
      )
    } catch {
      return c.json({ error: 'Search failed' }, 500)
    }
  })

  // GET /site/* —— 将含 index.html 的子目录作为静态站点托管，供文件夹「网页」视图 iframe 嵌入
  // 与 /api/asset 的区别：保留 HTML/CSS/JS 原样与完整 MIME，并支持目录索引
  app.get('/site/*', async (c) => {
    const rawRest = c.req.path.replace(/^\/site\/?/, '')
    let relPath: string
    try {
      relPath = decodeURIComponent(rawRest)
    } catch {
      return c.text('Bad Request', 400)
    }

    if (hasReservedSegment(relPath)) {
      return c.text('Not found', 404)
    }

    try {
      const realBase = realpathSync(basePath)
      let target = join(basePath, relPath)

      // 目录索引：/site/x/y 或 /site/x/y/ → x/y/index.html
      const withSlash = relPath === '' || relPath.endsWith('/')
      if (withSlash || (existsSync(target) && statSync(target).isDirectory())) {
        target = join(target, 'index.html')
      }

      if (!existsSync(target) || !statSync(target).isFile()) {
        return c.text('Not found', 404)
      }

      const realTarget = realpathSync(target)
      if (realTarget !== realBase && !realTarget.startsWith(realBase + sep)) {
        return c.text('Forbidden', 403)
      }

      const ext = extname(realTarget).toLowerCase()
      const type = SITE_MIME[ext]
      if (!type) {
        return c.text('Unsupported type', 415)
      }

      const stat = statSync(realTarget)
      c.header('Content-Type', type)
      c.header('X-Content-Type-Options', 'nosniff')
      // HTML 不缓存，其余静态资源短缓存
      c.header('Cache-Control', ext === '.html' || ext === '.htm'
        ? 'no-cache'
        : 'public, max-age=300')
      // 允许同源 iframe 嵌入
      c.header('X-Frame-Options', 'SAMEORIGIN')
      // 强制沙箱（不含 allow-same-origin）：切断与主站 Cookie / 管理 API 的同源信任，同时允许站点相对 JS/CSS 正常运行
      if (ext === '.html' || ext === '.htm' || ext === '.svg' || ext === '.xml') {
        c.header('Content-Security-Policy', 'sandbox allow-scripts allow-forms allow-popups allow-modals allow-downloads')
      }
      if (stat.size > 8 * 1024 * 1024) {
        return stream(c, async (s) => {
          const file = Bun.file(realTarget)
          const reader = file.stream().getReader()
          for (;;) {
            const { done, value } = await reader.read()
            if (done) break
            await s.write(value)
          }
        })
      }
      return c.body(readFileSync(realTarget))
    } catch {
      return c.text('Not found', 404)
    }
  })

  // GET /api/asset/* - 提供 markdown 所在目录的相对资源（图片、文件等）
  app.get('/api/asset/*', async (c) => {
    const relPath = c.req.path.replace('/api/asset/', '')
    const decoded = safeDecodeURIComponent(relPath)
    if (decoded === null) {
      return c.json({ error: 'Bad Request' }, 400)
    }

    if (hasReservedSegment(decoded)) {
      return c.json({ error: 'File not found' }, 404)
    }

    try {
      const filePath = resolveExistingInside(basePath, decoded, { allowSelf: false })
      const ext = extname(filePath).toLowerCase()

      // 视频封面：HEVC/MOV 浏览器常截黑帧，走 qlmanage/ffmpeg
      if (VIDEO_EXTS.has(ext) && c.req.query('poster') === '1') {
        const maxWidth = normalizeWidthParam(c.req.query('w')) || 400
        try {
          const poster = await extractVideoPoster(filePath, {
            maxWidth,
            signal: c.req.raw.signal,
          })
          if (!poster) {
            return c.json({ error: 'Video poster unavailable' }, 415)
          }
          c.header('Content-Type', poster.contentType)
          c.header('Cache-Control', 'public, max-age=86400')
          c.header('X-Vmd-Video-Poster', `${poster.width}x${poster.height}`)
          return c.body(new Uint8Array(poster.data.buffer as ArrayBuffer, poster.data.byteOffset, poster.data.byteLength))
        } catch (e) {
          if (e instanceof DOMException && e.name === 'AbortError') {
            return new Response(null, { status: 499, statusText: 'Client Closed Request' })
          }
          return c.json({ error: 'Video poster failed' }, 500)
        }
      }

      const mimeTypes: Record<string, string> = {
        '.png': 'image/png',
        '.jpg': 'image/jpeg',
        '.jpeg': 'image/jpeg',
        '.gif': 'image/gif',
        '.svg': 'image/svg+xml',
        '.webp': 'image/webp',
        '.heic': 'image/heic',
        '.heif': 'image/heif',
        '.pdf': 'application/pdf',
        '.zip': 'application/zip',
        '.mp4': 'video/mp4',
        '.webm': 'video/webm',
        '.ogg': 'video/ogg',
        '.mov': 'video/quicktime',
        '.avi': 'video/x-msvideo',
      }

      // 视频：按 Range 流式切片（支持 200 / 206 / 416），避免整文件 readFileSync 堵死点播
      if (VIDEO_EXTS.has(ext)) {
        const type = mimeTypes[ext] || 'application/octet-stream'
        return createRangeFileResponse(filePath, type, c.req.header('range'))
      }

      const content = readFileSync(filePath)

      // 仅当 URL 显式带 ?w= / ?fmt=，或浏览器无法直显（HEIC/HEIF）时才转码。
      // 其余无参数直通原图，避免相册打开时数百请求挤进 sharp 队列。
      if (isTranscodableImage(ext) && !NON_TRANSCODABLE_IMAGE_EXTS.has(ext)) {
        const explicitFmt = normalizeFmtParam(c.req.query('fmt'))
        const explicitW = normalizeWidthParam(c.req.query('w'))
        if (shouldTransformAsset(ext, explicitFmt, explicitW)) {
          const fmt = explicitFmt ?? fmtForExt(ext, pickOutputFormat(c.req.header('accept')))
          const maxWidth = transformMaxWidth(ext, explicitW)
          const stat = statSync(filePath)
          try {
            const result = await transformImage({
              data: content,
              ext,
              fmt,
              maxWidth,
              mtimeMs: stat.mtimeMs,
              signal: c.req.raw.signal,
            })
            if (!result.passthrough) {
              c.header('Content-Type', result.contentType)
              c.header('Cache-Control', 'public, max-age=86400, immutable')
              c.header('Vary', 'Accept')
              c.header('X-Vmd-Image-Transform', `${result.info.width}x${result.info.height} ${fmt}`)
              return c.body(new Uint8Array(result.data.buffer as ArrayBuffer, result.data.byteOffset, result.data.byteLength))
            }
            if (mustTranscodeForBrowser(ext)) {
              return c.json({ error: 'Unable to transcode image for display' }, 415)
            }
          } catch (e) {
            if (e instanceof DOMException && e.name === 'AbortError') {
              return new Response(null, { status: 499, statusText: 'Client Closed Request' })
            }
            if (mustTranscodeForBrowser(ext)) {
              return c.json({ error: 'Unable to transcode image for display' }, 415)
            }
            // 转码失败 → 落回原图
          }
        }
      }

      c.header('Content-Type', mimeTypes[ext] || 'application/octet-stream')
      c.header('Cache-Control', 'public, max-age=3600')
      c.header('X-Content-Type-Options', 'nosniff')
      if (ext === '.svg' || ext === '.html' || ext === '.htm' || ext === '.xml' || ext === '.xhtml' || ext === '.js' || ext === '.mjs') {
        c.header('Content-Security-Policy', "default-src 'none'; img-src 'self' data: blob:; style-src 'unsafe-inline'; sandbox")
      }

      return c.body(content)
    } catch (e) {
      if (e instanceof PathForbiddenError) {
        return c.json({ error: 'Forbidden' }, 403)
      }
      return c.json({ error: 'File not found' }, 404)
    }
  })

  // GET /api/download/* — 单文件下载（attachment）
  app.get('/api/download/*', (c) => {
    const decoded = safeDecodeURIComponent(c.req.path.replace('/api/download/', ''))
    if (decoded === null) {
      return c.json({ error: '非法路径' }, 400)
    }
    const relPath = normalizeDownloadPath(decoded)
    if (!relPath || hasParentTraversalSegment(relPath)) {
      return c.json({ error: '非法路径' }, 400)
    }
    if (hasReservedSegment(relPath) || isUploadStagingPath(relPath)) {
      return c.json({ error: 'File not found' }, 404)
    }
    try {
      const abs = resolveExistingInside(basePath, relPath, { allowSelf: false })
      const st = statSync(abs)
      if (!st.isFile()) {
        return c.json({ error: 'Not a file' }, 404)
      }
      const name = basename(abs)
      const ext = extname(abs).toLowerCase()
      const mimeTypes: Record<string, string> = {
        '.png': 'image/png',
        '.jpg': 'image/jpeg',
        '.jpeg': 'image/jpeg',
        '.gif': 'image/gif',
        '.svg': 'image/svg+xml',
        '.webp': 'image/webp',
        '.heic': 'image/heic',
        '.heif': 'image/heif',
        '.pdf': 'application/pdf',
        '.zip': 'application/zip',
        '.md': 'text/markdown; charset=utf-8',
        '.txt': 'text/plain; charset=utf-8',
        '.json': 'application/json',
      }
      return new Response(Bun.file(abs), {
        headers: {
          'Content-Type': mimeTypes[ext] || 'application/octet-stream',
          'Content-Disposition': contentDispositionAttachment(name),
          'Content-Length': String(st.size),
          'X-Content-Type-Options': 'nosniff',
        },
      })
    } catch (e) {
      if (e instanceof PathForbiddenError) {
        return c.json({ error: 'Forbidden' }, 403)
      }
      return c.json({ error: 'File not found' }, 404)
    }
  })

  // POST /api/download/zip — 多路径打包下载（文件夹递归）
  app.post('/api/download/zip', async (c) => {
    try {
      const body = await c.req.json() as { paths?: string[] }
      const paths = body.paths
      if (!Array.isArray(paths) || paths.length === 0) {
        return c.json({ ok: false, error: 'paths required' }, 400)
      }
      for (const p of paths) {
        const n = normalizeDownloadPath(String(p || ''))
        if (!n || hasParentTraversalSegment(n)) return c.json({ ok: false, error: '非法路径' }, 400)
        if (hasReservedSegment(n) || isUploadStagingPath(n)) {
          return c.json({ ok: false, error: RESERVED_ERROR }, 403)
        }
        resolveExistingInside(basePath, n, { allowSelf: false })
      }
      const { stream: zipStream, zipName } = createZipDownloadStream(basePath, paths.map(String))
      return new Response(zipStream, {
        headers: {
          'Content-Type': 'application/zip',
          'Content-Disposition': contentDispositionAttachment(zipName),
          'X-Content-Type-Options': 'nosniff',
        },
      })
    } catch (e: unknown) {
      if (e instanceof PathForbiddenError) {
        return c.json({ ok: false, error: 'Forbidden' }, 403)
      }
      if (e instanceof PathNotFoundError) {
        return c.json({ ok: false, error: '文件不存在' }, 404)
      }
      const err = e as { code?: string; message?: string }
      const status =
        err.code === 'BAD_REQUEST' || err.code === 'EMPTY' ? 400
        : err.code === 'NOT_FOUND' || err.code === 'BAD_PATH' ? 404
        : err.code === 'RESERVED' ? 403
        : err.code === 'TOO_MANY' || err.code === 'TOO_LARGE' ? 400
        : 400
      return c.json({ ok: false, error: err.message || '下载打包失败' }, status)
    }
  })

  // GET /api/watch - SSE 文件变更监听
  app.get('/api/watch', (c) => {
    const clientId = (c.req.query('clientId') || '').trim() || undefined
    c.header('Content-Type', 'text/event-stream')
    c.header('Cache-Control', 'no-cache')
    c.header('Connection', 'keep-alive')
    // 关闭 Nginx / Traefik 等反向代理响应缓冲，避免长连接中断触发 ERR_INCOMPLETE_CHUNKED_ENCODING
    c.header('X-Accel-Buffering', 'no')
    return stream(c, async (s) => {
      const writer = (data: string) => s.write(data)
      watcher.addClient(writer, clientId)
      // 初始连接确认（后续保活由 watcher 统一 25s 广播 ping，不再双重心跳交错写入）
      await s.write(`data: {"type":"ping"}\n\n`)
      // 等待客户端断开或 watcher 主动关闭（如 multi 重建挂载）
      await new Promise<void>((resolve) => {
        let done = false
        let unsubClose: (() => void) | undefined
        const finish = () => {
          if (done) return
          done = true
          unsubClose?.()
          watcher.removeClient(writer, clientId)
          resolve()
        }
        unsubClose = watcher.onClose?.(finish)
        s.onAbort(finish)
      })
    })
  })

  // POST /api/watch/sync — 客户端显式同步当前可视目录集合（服务端取所有活跃客户端并集）
  app.post('/api/watch/sync', async (c) => {
    try {
      const body = await c.req.json() as { clientId?: string; paths?: unknown }
      const clientId = typeof body.clientId === 'string' && body.clientId.trim()
        ? body.clientId.trim()
        : '__default__'
      const paths = Array.isArray(body.paths)
        ? body.paths.filter((p): p is string => typeof p === 'string')
        : []
      watcher.syncWatched(clientId, paths)
      return c.json({ ok: true, activeCount: watcher.activeCount() })
    } catch {
      return c.json({ ok: false, error: 'invalid body' }, 400)
    }
  })

  // POST /api/watch/release — 显式释放按需 watch（兼容保留）
  app.post('/api/watch/release', async (c) => {
    try {
      const { path } = await c.req.json() as { path?: string }
      watcher.releasePath(path ?? '')
      return c.json({ ok: true })
    } catch {
      return c.json({ ok: false, error: 'invalid body' }, 400)
    }
  })

  // POST /api/files/check-mtime — 轻量批量校验可视目录 mtimeMs（只做 stat，不做 readdir）
  app.post('/api/files/check-mtime', async (c) => {
    try {
      const body = await c.req.json() as { dirs?: Array<{ path?: string; mtimeMs?: number }> }
      const dirs = Array.isArray(body.dirs) ? body.dirs.slice(0, 64) : []
      const realBase = realpathSync(basePath)
      const changed: string[] = []
      const mtimes: Record<string, number> = {}

      for (const item of dirs) {
        if (!item || typeof item.path !== 'string') continue
        const norm = normalizeRel(item.path)
        const target = norm ? join(basePath, norm) : basePath
        try {
          const realTarget = realpathSync(target)
          if (realTarget !== realBase && !realTarget.startsWith(realBase + sep)) continue
          const st = statSync(realTarget)
          if (!st.isDirectory()) {
            changed.push(norm)
            continue
          }
          const mtimeMs = Math.floor(st.mtimeMs)
          mtimes[norm] = mtimeMs
          if (typeof item.mtimeMs === 'number' && item.mtimeMs !== mtimeMs) {
            changed.push(norm)
            treeCache.invalidatePath(cacheScope, norm)
            treeCache.invalidatePath(hiddenCacheScope, norm)
          }
        } catch {
          // 目录已删除/不可达：通知前端刷新父目录
          changed.push(norm)
          treeCache.invalidatePath(cacheScope, norm)
          treeCache.invalidatePath(hiddenCacheScope, norm)
        }
      }

      return c.json({ changed, mtimes })
    } catch {
      return c.json({ error: 'invalid body' }, 400)
    }
  })

  // 静态文件服务
  // 文件管理 API
  // ===========================================================

  /** 路径安全检查：确保 target 解析后的真实路径不超出 base 目录（含 symlink / 悬空软链防护） */
  function assertSafe(target: string, base: string, allowSelf = false): string {
    return resolveWritableInside(base, target, { allowSelf })
  }

  /** 对重名目标追加 _1 / _2 后缀，返回不冲突的路径 */
  async function uniqueDest(destAbs: string): Promise<string> {
    let candidate = destAbs
    let i = 1
    while (true) {
      try {
        await fsp.access(candidate)
        // 文件已存在：分离 ext，加后缀
        const ext = extname(destAbs)
        const base2 = destAbs.slice(0, destAbs.length - ext.length)
        candidate = `${base2}_${i}${ext}`
        i++
      } catch {
        return candidate
      }
    }
  }

  // DELETE /api/fs/delete — 删除文件/文件夹（支持批量）
  app.delete('/api/fs/delete', async (c) => {
    try {
      const { paths } = await c.req.json() as { paths: string[] }
      if (!Array.isArray(paths) || paths.length === 0) {
        return c.json({ ok: false, error: 'paths required' }, 400)
      }
      // 整批先校验再动手，避免拒绝之前已经删掉了前几个
      if (anyReserved(...paths)) {
        return c.json({ ok: false, error: RESERVED_ERROR }, 403)
      }
      const targets: string[] = []
      for (const p of paths) {
        if (typeof p !== 'string' || !p.trim()) {
          return c.json({ ok: false, error: 'Invalid path' }, 400)
        }
        const abs = assertSafe(p, basePath, false)
        if (directoryContainsReserved(abs)) {
          return c.json({ ok: false, error: RESERVED_ERROR }, 403)
        }
        targets.push(abs)
      }
      let deleted = 0
      for (const abs of targets) {
        await fsp.rm(abs, { recursive: true, force: true })
        deleted++
      }
      afterTreeMutation({ paths })
      return c.json({ ok: true, deleted })
    } catch (e: unknown) {
      if (e instanceof PathForbiddenError) {
        return c.json({ ok: false, error: 'Forbidden' }, 403)
      }
      return c.json({ ok: false, error: '删除失败' }, 400)
    }
  })

  // POST /api/fs/rename — 重命名
  app.post('/api/fs/rename', async (c) => {
    try {
      const { path: p, newName } = await c.req.json() as { path: string; newName: string }
      if (!p || !newName) return c.json({ ok: false, error: 'path and newName required' }, 400)
      // 改名两端都要挡：既不能把托管文件改走，也不能把普通文件改成托管文件名
      if (anyReserved(p, newName)) {
        return c.json({ ok: false, error: RESERVED_ERROR }, 403)
      }
      // 安全：newName 不允许路径分隔符、NUL、'.' 或 '..'
      if (newName === '.' || newName === '..' || /[/\\\0]/.test(newName)) {
        return c.json({ ok: false, error: 'Invalid name' }, 400)
      }
      const abs = assertSafe(p, basePath, false)
      if (directoryContainsReserved(abs)) {
        return c.json({ ok: false, error: RESERVED_ERROR }, 403)
      }
      const newAbs = join(dirname(abs), newName)
      // 确保 newAbs 也在 basePath 内（且不是根目录或指向外部的软链）
      const realBase = realpathSync(basePath)
      const safeNewAbs = assertSafe(relative(realBase, newAbs), basePath, false)
      await fsp.rename(abs, safeNewAbs)
      const newPath = relative(realBase, safeNewAbs).replace(/\\/g, '/')
      afterTreeMutation({ paths: [p, newPath] })
      return c.json({ ok: true, newPath })
    } catch (e: unknown) {
      if (e instanceof PathForbiddenError) {
        return c.json({ ok: false, error: 'Forbidden' }, 403)
      }
      return c.json({ ok: false, error: '重命名失败' }, 400)
    }
  })

  // POST /api/fs/move — 移动文件/文件夹到目标目录
  app.post('/api/fs/move', async (c) => {
    try {
      const { paths, dest } = await c.req.json() as { paths: string[]; dest: string }
      // dest 允许 ''（根目录）
      if (!Array.isArray(paths) || typeof dest !== 'string') {
        return c.json({ ok: false, error: 'paths and dest required' }, 400)
      }
      // 目标文件名沿用源文件名，挡住源路径即挡住了目标
      if (anyReserved(...paths, dest)) {
        return c.json({ ok: false, error: RESERVED_ERROR }, 403)
      }
      const destAbs = assertSafe(dest, basePath, true)
      const realBase = realpathSync(basePath)
      const pairs: Array<{ abs: string; targetAbs: string }> = []
      for (const p of paths) {
        if (typeof p !== 'string' || !p.trim()) {
          return c.json({ ok: false, error: 'Invalid path' }, 400)
        }
        const abs = assertSafe(p, basePath, false)
        if (directoryContainsReserved(abs)) {
          return c.json({ ok: false, error: RESERVED_ERROR }, 403)
        }
        const targetAbs = assertSafe(relative(realBase, join(destAbs, basename(abs))), basePath, false)
        pairs.push({ abs, targetAbs })
      }
      // 确保目标目录存在
      await fsp.mkdir(destAbs, { recursive: true })
      let moved = 0
      for (const { abs, targetAbs } of pairs) {
        try {
          await fsp.rename(abs, targetAbs)
        } catch (e: unknown) {
          // 跨设备（EXDEV）时 fallback 到 copy + delete
          const err = e as NodeJS.ErrnoException
          if (err.code === 'EXDEV') {
            await fsp.cp(abs, targetAbs, { recursive: true })
            await fsp.rm(abs, { recursive: true, force: true })
          } else {
            throw e
          }
        }
        moved++
      }
      afterTreeMutation({ paths, dirs: [dest] })
      return c.json({ ok: true, moved })
    } catch (e: unknown) {
      if (e instanceof PathForbiddenError) {
        return c.json({ ok: false, error: 'Forbidden' }, 403)
      }
      return c.json({ ok: false, error: '移动失败' }, 400)
    }
  })

  // POST /api/fs/copy — 复制文件/文件夹到目标目录
  app.post('/api/fs/copy', async (c) => {
    try {
      const { paths, dest } = await c.req.json() as { paths: string[]; dest: string }
      // dest 允许 ''（根目录）
      if (!Array.isArray(paths) || typeof dest !== 'string') {
        return c.json({ ok: false, error: 'paths and dest required' }, 400)
      }
      if (anyReserved(...paths, dest)) {
        return c.json({ ok: false, error: RESERVED_ERROR }, 403)
      }
      const destAbs = assertSafe(dest, basePath, true)
      const sources: string[] = []
      for (const p of paths) {
        if (typeof p !== 'string' || !p.trim()) {
          return c.json({ ok: false, error: 'Invalid path' }, 400)
        }
        const abs = assertSafe(p, basePath, false)
        if (directoryContainsReserved(abs)) {
          return c.json({ ok: false, error: RESERVED_ERROR }, 403)
        }
        sources.push(abs)
      }
      await fsp.mkdir(destAbs, { recursive: true })
      let copied = 0
      for (const abs of sources) {
        const raw = join(destAbs, basename(abs))
        const targetAbs = await uniqueDest(raw)
        await fsp.cp(abs, targetAbs, { recursive: true })
        copied++
      }
      afterTreeMutation({ dirs: [dest] })
      return c.json({ ok: true, copied })
    } catch (e: unknown) {
      if (e instanceof PathForbiddenError) {
        return c.json({ ok: false, error: 'Forbidden' }, 403)
      }
      return c.json({ ok: false, error: '复制失败' }, 400)
    }
  })

  // POST /api/fs/mkdir — 创建文件夹
  app.post('/api/fs/mkdir', async (c) => {
    try {
      const { path: p } = await c.req.json() as { path: string }
      if (!p) return c.json({ ok: false, error: 'path required' }, 400)
      if (anyReserved(p)) {
        return c.json({ ok: false, error: RESERVED_ERROR }, 403)
      }
      const abs = assertSafe(p, basePath, false)
      await fsp.mkdir(abs, { recursive: true })
      afterTreeMutation({ paths: [p] })
      return c.json({ ok: true })
    } catch (e: unknown) {
      if (e instanceof PathForbiddenError) {
        return c.json({ ok: false, error: 'Forbidden' }, 403)
      }
      return c.json({ ok: false, error: '创建文件夹失败' }, 400)
    }
  })

  // POST /api/fs/touch — 创建空文件（不覆盖已存在文件）
  app.post('/api/fs/touch', async (c) => {
    try {
      const { path: p } = await c.req.json() as { path: string }
      if (!p) return c.json({ ok: false, error: 'path required' }, 400)
      if (anyReserved(p)) {
        return c.json({ ok: false, error: RESERVED_ERROR }, 403)
      }
      const abs = assertSafe(p, basePath, false)
      // 确保父目录存在
      await fsp.mkdir(dirname(abs), { recursive: true })
      // flag:'ax' = exclusive create，文件已存在时报错
      await fsp.writeFile(abs, '', { flag: 'ax' })
      afterTreeMutation({ paths: [p] })
      return c.json({ ok: true })
    } catch (e: unknown) {
      if (e instanceof PathForbiddenError) {
        return c.json({ ok: false, error: 'Forbidden' }, 403)
      }
      const err = e as NodeJS.ErrnoException
      if (err.code === 'EEXIST') {
        return c.json({ ok: false, error: '文件已存在' }, 400)
      }
      return c.json({ ok: false, error: '创建文件失败' }, 400)
    }
  })

  function normalizeUploadPath(raw: string): string {
    return raw.replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '')
  }

  const PASTE_IMAGE_MIME_EXT: Record<string, string> = {
    'image/png': 'png',
    'image/jpeg': 'jpg',
    'image/jpg': 'jpg',
    'image/gif': 'gif',
    'image/webp': 'webp',
    'image/svg+xml': 'svg',
    'image/bmp': 'bmp',
    'image/avif': 'avif',
    'image/heic': 'heic',
    'image/heif': 'heif',
  }
  const PASTE_IMAGE_ALLOWED_EXTS = new Set(Object.values(PASTE_IMAGE_MIME_EXT))

  function resolvePasteImageExt(contentType: string, filename?: string): string | null {
    const mime = contentType.split(';')[0].trim().toLowerCase()
    if (PASTE_IMAGE_MIME_EXT[mime]) return PASTE_IMAGE_MIME_EXT[mime]
    if (filename && (!mime || mime === 'application/octet-stream' || mime.startsWith('image/'))) {
      let ext = extname(filename).slice(1).toLowerCase()
      if (ext === 'jpeg') ext = 'jpg'
      if (PASTE_IMAGE_ALLOWED_EXTS.has(ext)) return ext
    }
    if (mime.startsWith('image/')) return 'png'
    return null
  }

  // POST /api/fs/paste-image — Markdown 粘贴图片：按内容哈希存至同目录 assets/ 子目录
  app.post('/api/fs/paste-image', async (c) => {
    try {
      const rawSource = c.req.header('X-Vmd-Source-Path') || ''
      const decodedSource = safeDecodeURIComponent(rawSource)
      if (decodedSource === null) {
        return c.json({ ok: false, error: '非法路径', code: 'BAD_PATH' }, 400)
      }
      const sourcePath = normalizeUploadPath(decodedSource)
      if (!sourcePath || hasParentTraversalSegment(sourcePath)) {
        return c.json({ ok: false, error: '非法路径', code: 'BAD_PATH' }, 400)
      }
      if (anyReserved(sourcePath) || isUploadStagingPath(sourcePath)) {
        return c.json({ ok: false, error: RESERVED_ERROR, code: 'RESERVED' }, 403)
      }

      const rawName = c.req.header('X-Vmd-Filename') || ''
      const decodedName = rawName ? safeDecodeURIComponent(rawName) || undefined : undefined
      const ext = resolvePasteImageExt(c.req.header('Content-Type') || '', decodedName)
      if (!ext) {
        return c.json({ ok: false, error: '不支持的图片格式' }, 400)
      }

      const declaredLen = Number(c.req.header('content-length') || '')
      if (Number.isFinite(declaredLen) && declaredLen > MAX_FILE_SIZE) {
        return c.json({ ok: false, error: `文件过大（最大 ${MAX_FILE_SIZE} 字节）` }, 413)
      }
      const buf = new Uint8Array(await c.req.arrayBuffer())
      if (buf.byteLength === 0) {
        return c.json({ ok: false, error: '空图片文件' }, 400)
      }
      if (buf.byteLength > MAX_FILE_SIZE) {
        return c.json({ ok: false, error: `文件过大（最大 ${MAX_FILE_SIZE} 字节）` }, 413)
      }

      const hash = createHash('sha256').update(buf).digest('hex').slice(0, 16)
      const slashIdx = sourcePath.lastIndexOf('/')
      const parentDir = slashIdx === -1 ? '' : sourcePath.slice(0, slashIdx)
      const relAsset = parentDir ? `${parentDir}/assets/${hash}.${ext}` : `assets/${hash}.${ext}`
      assertSafe(relAsset, basePath, false)

      const writtenPath = writeSingleUpload(basePath, relAsset, buf, true)
      afterTreeMutation({ paths: [writtenPath] })
      return c.json({
        ok: true,
        path: writtenPath,
        relativePath: `./assets/${hash}.${ext}`,
        hash,
      })
    } catch (e: unknown) {
      if (e instanceof PathForbiddenError) {
        return c.json({ ok: false, error: 'Forbidden' }, 403)
      }
      const err = e as { code?: string; message?: string }
      if (err.code === 'RESERVED') {
        return c.json({ ok: false, error: RESERVED_ERROR, code: 'RESERVED' }, 403)
      }
      return c.json({ ok: false, error: err.message || '图片保存失败' }, 400)
    }
  })

  // POST /api/fs/upload — 小文件整包上传
  app.post('/api/fs/upload', async (c) => {
    try {
      const rawPath = c.req.header('X-Vmd-Upload-Path') || ''
      const decodedPath = safeDecodeURIComponent(rawPath)
      if (decodedPath === null) {
        return c.json({ ok: false, error: '非法路径', code: 'BAD_PATH' }, 400)
      }
      const p = normalizeUploadPath(decodedPath)
      if (!p || hasParentTraversalSegment(p)) return c.json({ ok: false, error: '非法路径', code: 'BAD_PATH' }, 400)
      if (anyReserved(p) || isUploadStagingPath(p)) {
        return c.json({ ok: false, error: RESERVED_ERROR, code: 'RESERVED' }, 403)
      }
      const overwrite = c.req.header('X-Vmd-Upload-Overwrite') === '1'
      assertSafe(p, basePath, false)
      const declaredLen = Number(c.req.header('content-length') || '')
      if (Number.isFinite(declaredLen) && declaredLen > MAX_FILE_SIZE) {
        return c.json({ ok: false, error: `文件过大（最大 ${MAX_FILE_SIZE} 字节）` }, 413)
      }
      const buf = new Uint8Array(await c.req.arrayBuffer())
      if (buf.byteLength > MAX_FILE_SIZE) {
        return c.json({ ok: false, error: `文件过大（最大 ${MAX_FILE_SIZE} 字节）` }, 413)
      }
      try {
        const path = writeSingleUpload(basePath, p, buf, overwrite)
        afterTreeMutation({ paths: [path] })
        return c.json({ ok: true, path })
      } catch (e: unknown) {
        const err = e as { code?: string; message?: string }
        if (err.code === 'EXISTS') {
          return c.json({ ok: false, error: '文件已存在', code: 'EXISTS' }, 409)
        }
        if (err.code === 'RESERVED') {
          return c.json({ ok: false, error: RESERVED_ERROR, code: 'RESERVED' }, 403)
        }
        throw e
      }
    } catch (e: unknown) {
      if (e instanceof PathForbiddenError) {
        return c.json({ ok: false, error: 'Forbidden' }, 403)
      }
      const err = e as { message?: string }
      return c.json({ ok: false, error: err.message || '上传失败' }, 400)
    }
  })

  // POST /api/fs/upload/init
  app.post('/api/fs/upload/init', async (c) => {
    try {
      const body = await c.req.json() as { path?: string; size?: number; overwrite?: boolean }
      const p = normalizeUploadPath(String(body.path || ''))
      const size = Number(body.size)
      if (!p || hasParentTraversalSegment(p) || !Number.isFinite(size) || size < 0) {
        return c.json({ ok: false, error: '非法参数' }, 400)
      }
      if (anyReserved(p) || isUploadStagingPath(p)) {
        return c.json({ ok: false, error: RESERVED_ERROR, code: 'RESERVED' }, 403)
      }
      const targetAbs = assertSafe(p, basePath, false)
      if (!body.overwrite && existsSync(targetAbs)) {
        return c.json({ ok: false, error: '文件已存在', code: 'EXISTS' }, 409)
      }
      const meta = initUploadSession(basePath, p, size, !!body.overwrite)
      return c.json({
        ok: true,
        uploadId: meta.uploadId,
        chunkSize: meta.chunkSize || CHUNK_SIZE,
        received: meta.received,
      })
    } catch (e: unknown) {
      if (e instanceof PathForbiddenError) {
        return c.json({ ok: false, error: 'Forbidden' }, 403)
      }
      const err = e as { message?: string }
      return c.json({ ok: false, error: err.message || '初始化上传失败' }, 400)
    }
  })

  // PUT /api/fs/upload/chunk
  app.put('/api/fs/upload/chunk', async (c) => {
    try {
      const uploadId = c.req.query('uploadId') || c.req.header('X-Vmd-Upload-Id') || ''
      const index = Number(c.req.query('index') ?? c.req.header('X-Vmd-Upload-Index'))
      if (!uploadId || !Number.isInteger(index)) {
        return c.json({ ok: false, error: '缺少 uploadId/index' }, 400)
      }
      const declaredLen = Number(c.req.header('content-length') || '')
      if (Number.isFinite(declaredLen) && declaredLen > CHUNK_SIZE) {
        return c.json({ ok: false, error: `分片过大（最大 ${CHUNK_SIZE} 字节）` }, 413)
      }
      const buf = new Uint8Array(await c.req.arrayBuffer())
      const meta = writeUploadChunk(basePath, uploadId, index, buf)
      return c.json({ ok: true, index, received: meta.received.length })
    } catch (e: unknown) {
      const err = e as { message?: string }
      return c.json({ ok: false, error: err.message || '写入分片失败' }, 400)
    }
  })

  // POST /api/fs/upload/complete
  app.post('/api/fs/upload/complete', async (c) => {
    try {
      const body = await c.req.json() as { uploadId?: string }
      if (!body.uploadId) return c.json({ ok: false, error: 'uploadId required' }, 400)
      try {
        const path = completeUploadSession(basePath, body.uploadId)
        afterTreeMutation({ paths: [path] })
        return c.json({ ok: true, path })
      } catch (e: unknown) {
        if (e instanceof PathForbiddenError) {
          return c.json({ ok: false, error: 'Forbidden' }, 403)
        }
        const err = e as { code?: string; message?: string }
        if (err.code === 'EXISTS') {
          return c.json({ ok: false, error: '文件已存在', code: 'EXISTS' }, 409)
        }
        if (err.code === 'RESERVED') {
          return c.json({ ok: false, error: RESERVED_ERROR, code: 'RESERVED' }, 403)
        }
        throw e
      }
    } catch (e: unknown) {
      const err = e as { message?: string }
      return c.json({ ok: false, error: err.message || '完成上传失败' }, 400)
    }
  })

  // DELETE /api/fs/upload/session
  app.delete('/api/fs/upload/session', async (c) => {
    try {
      const body = await c.req.json() as { uploadId?: string }
      if (!body.uploadId) return c.json({ ok: false, error: 'uploadId required' }, 400)
      deleteUploadSession(basePath, body.uploadId)
      return c.json({ ok: true })
    } catch (e: unknown) {
      const err = e as { message?: string }
      return c.json({ ok: false, error: err.message || '删除会话失败' }, 400)
    }
  })

  // 分享管理 API（页面路由已在认证中间件之前注册，勿重复注册）
  createShareApiRoutes(app, basePath, shareStore, authConfig, { mountPrefix })

  // 静态文件服务（index.html 按请求注入目录名，避免多实例共享 dist 时标题互串）
  // ===========================================================
  const dirDisplayName = basename(basePath)
  app.get('/*', (c) => {
    const path = c.req.path === '/' ? '/index.html' : c.req.path
    const ext = extname(path)
    const mimeTypes: Record<string, string> = {
      '.html': 'text/html',
      '.js': 'application/javascript',
      '.css': 'text/css',
      '.svg': 'image/svg+xml',
      '.png': 'image/png',
      '.ico': 'image/x-icon',
    }
    try {
      if (path === '/index.html' || ext === '.html') {
        const html = renderDirIndexHtml(distPath, { mode: 'dir', dirName: dirDisplayName })
        c.header('Content-Type', 'text/html; charset=utf-8')
        c.header('Cache-Control', 'no-store')
        return c.body(html)
      }
      const safeFile = resolveExistingInside(distPath, path.replace(/^\/+/, ''), { allowSelf: false })
      const content = readFileSync(safeFile)
      c.header('Content-Type', mimeTypes[ext] || 'application/octet-stream')
      return c.body(content)
    } catch {
      // SPA fallback
      try {
        const html = renderDirIndexHtml(distPath, { mode: 'dir', dirName: dirDisplayName })
        c.header('Content-Type', 'text/html; charset=utf-8')
        c.header('Cache-Control', 'no-store')
        return c.body(html)
      } catch {
        return c.text('Not found', 404)
      }
    }
  })

  return { app, watcher }
}
