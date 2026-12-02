import { Hono } from 'hono'
import { readFileSync, writeFileSync, existsSync, statSync, readdirSync, lstatSync, realpathSync } from 'fs'
import { join, relative, extname, basename, dirname } from 'path'
import type { ShareToken, AuthConfig } from '../types.js'
import { createAuthMiddleware } from './auth.js'
import { SHARES_FILENAME, hasReservedSegment, isReservedFilename } from './reserved-files.js'
import { isUploadStagingPath } from './upload-sessions.js'
import { decodeTextBuffer, MAX_TEXT_PREVIEW_BYTES } from './decodeText.js'
import { createRangeFileResponse } from './http-range.js'
import {
  contentDispositionAttachment,
  createZipDownloadStream,
  normalizeDownloadPath,
} from './download-zip.js'
import { stripVmdRuntimeScripts } from './runtime-html.js'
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
} from './image-transform.js'
import {
  hasParentTraversalSegment,
  isInsideRealPath,
  PathForbiddenError,
  resolveExistingInside,
  safeDecodeURIComponent,
  safeGrepSearch,
  safeInlineJson,
} from './path-safety.js'

const SHARES_FILE = SHARES_FILENAME

const SHARE_READONLY_ERROR = '分享链接为只读模式，不允许新建或修改文件'

/** 单文件 Markdown 分享时，仅允许同目录加载这些安全静态媒体资源，防止读取 .env / .json / 其他文档 */
const MARKDOWN_INLINE_MEDIA_EXTS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.ico', '.bmp', '.avif',
  '.heic', '.heif',
  '.mp4', '.webm', '.ogg', '.mov', '.avi',
  '.mp3', '.wav', '.m4a',
])

const EXECUTABLE_ASSET_EXTS = new Set(['.svg', '.html', '.htm', '.xhtml', '.xml', '.js', '.mjs'])

// ============================================================
// ShareStore
// ============================================================

export class ShareStore {
  private filePath: string
  private data: Record<string, Omit<ShareToken, 'token'>> = Object.create(null)

  constructor(basePath: string) {
    this.filePath = join(basePath, SHARES_FILE)
    this.load()
  }

  private load() {
    const clean: Record<string, Omit<ShareToken, 'token'>> = Object.create(null)
    try {
      if (existsSync(this.filePath)) {
        const parsed = JSON.parse(readFileSync(this.filePath, 'utf-8')) as Record<string, Omit<ShareToken, 'token'>>
        if (parsed && typeof parsed === 'object') {
          for (const [k, v] of Object.entries(parsed)) {
            if (v && typeof v === 'object') clean[k] = v
          }
        }
      }
    } catch {
      // ignore corrupted store
    }
    this.data = clean
  }

  private save() {
    writeFileSync(this.filePath, JSON.stringify(this.data, null, 2), 'utf-8')
  }

  createShare(path: string, type: 'file' | 'folder', expiresAt: number | null): string {
    const token = Array.from(crypto.getRandomValues(new Uint8Array(16)))
      .map(b => b.toString(16).padStart(2, '0'))
      .join('')
    this.data[token] = { path, type, expiresAt, createdAt: Date.now() }
    this.save()
    return token
  }

  resolveShare(token: string): ShareToken | null {
    if (!token || !Object.prototype.hasOwnProperty.call(this.data, token)) return null
    const entry = this.data[token]
    if (!entry) return null
    if (entry.expiresAt !== null && Date.now() > entry.expiresAt) {
      // 过期自动清理
      delete this.data[token]
      this.save()
      return null
    }
    return { token, ...entry }
  }

  deleteShare(token: string): boolean {
    if (!token || !Object.prototype.hasOwnProperty.call(this.data, token)) return false
    delete this.data[token]
    this.save()
    return true
  }

  listShares(): ShareToken[] {
    const now = Date.now()
    const result: ShareToken[] = []
    const expired: string[] = []
    for (const [token, entry] of Object.entries(this.data)) {
      if (entry.expiresAt !== null && now > entry.expiresAt) {
        expired.push(token)
      } else {
        result.push({ token, ...entry })
      }
    }
    if (expired.length > 0) {
      for (const t of expired) delete this.data[t]
      this.save()
    }
    return result.sort((a, b) => b.createdAt - a.createdAt)
  }
}

// ============================================================
// 工具函数
// ============================================================

const STATIC_MIME: Record<string, string> = {
  '.html': 'text/html',
  '.js': 'application/javascript',
  '.css': 'text/css',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
}

const ASSET_MIME: Record<string, string> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif': 'image/gif', '.svg': 'image/svg+xml', '.webp': 'image/webp',
  '.avif': 'image/avif', '.bmp': 'image/bmp',
  '.heic': 'image/heic', '.heif': 'image/heif',
  '.ico': 'image/x-icon', '.pdf': 'application/pdf',
  '.mp4': 'video/mp4', '.webm': 'video/webm', '.ogg': 'video/ogg',
  '.mov': 'video/quicktime', '.avi': 'video/x-msvideo',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.m4a': 'audio/mp4',
  '.css': 'text/css',
}

interface ShareTreeNode {
  name: string
  type: 'file' | 'folder'
  path: string
  size?: string
  children?: ShareTreeNode[]
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`
  if (bytes < 1048576) return `${(bytes / 1024).toFixed(1)}K`
  return `${(bytes / 1048576).toFixed(1)}M`
}

function buildTree(dir: string, base: string, realBase?: string, visited?: Set<string>): ShareTreeNode[] {
  const IGNORE = new Set(['.git', 'node_modules', 'dist', '.DS_Store', '.vmd-upload', '.vmd-plugins'])
  const rootReal = realBase ?? realpathSync(base)
  const seen = visited ?? new Set<string>()
  let dirReal: string
  try {
    dirReal = realpathSync(dir)
    if (!isInsideRealPath(dirReal, rootReal, true)) return []
    const dst = statSync(dirReal)
    const dirKey = `${dst.dev}:${dst.ino}`
    if (seen.has(dirKey)) return []
    seen.add(dirKey)
  } catch {
    return []
  }

  let entries: string[]
  try { entries = readdirSync(dirReal).sort() } catch { return [] }
  const folders: ShareTreeNode[] = []
  const files: ShareTreeNode[] = []
  for (const name of entries) {
    if (name.startsWith('.') || IGNORE.has(name) || isReservedFilename(name)) continue
    const full = join(dirReal, name)
    let lst
    try { lst = lstatSync(full) } catch { continue }
    let realFull = full
    let stat = lst
    if (lst.isSymbolicLink()) {
      try {
        realFull = realpathSync(full)
        if (!isInsideRealPath(realFull, rootReal, false)) continue
        stat = statSync(realFull)
      } catch {
        continue
      }
    }
    if (stat.isDirectory()) {
      let diskHasChild = false
      try {
        for (const n of readdirSync(realFull)) {
          if (n.startsWith('.') || IGNORE.has(n) || isReservedFilename(n)) continue
          diskHasChild = true
          break
        }
      } catch { /* ignore */ }
      const children = buildTree(realFull, base, rootReal, seen)
      // 与 dir.ts 一致：磁盘上有子项的目录必须保留，即使空叶子被剪掉
      if (children.length > 0 || diskHasChild) {
        folders.push({ name, type: 'folder', path: relative(rootReal, full).replace(/\\/g, '/'), children })
      }
    } else if (stat.isFile()) {
      files.push({ name, type: 'file', path: relative(rootReal, full).replace(/\\/g, '/'), size: formatSize(stat.size) })
    }
  }
  return [...folders, ...files]
}

function isReservedRequestPath(relPath: string): boolean {
  const decoded = safeDecodeURIComponent(relPath)
  if (decoded === null) return true
  return hasReservedSegment(decoded) || isUploadStagingPath(decoded)
}

function renderShareHtml(distPath: string, token: string, share: ShareToken): string {
  let html = readFileSync(join(distPath, 'index.html'), 'utf-8')
  html = stripVmdRuntimeScripts(html)
  const inject =
    `<script>` +
    `window.__VMD_SHARE_TOKEN__=${safeInlineJson(token)};` +
    `window.__VMD_SHARE_TYPE__=${safeInlineJson(share.type)};` +
    `window.__VMD_SHARE_PATH__=${safeInlineJson(share.path)};` +
    `</script>`
  return html.replace('</head>', inject + '</head>')
}

// ============================================================
// 管理 API（需认证）
// POST /api/share          创建分享
// DELETE /api/share/:token 删除分享
// GET /api/share/list      列出分享
// ============================================================

export function createShareApiRoutes(
  app: Hono,
  basePath: string,
  store: ShareStore,
  authConfig: AuthConfig | null,
  opts: { mountPrefix?: string } = {},
) {
  const mountPrefix = opts.mountPrefix || ''

  // 无密码模式：管理接口直接放行；有密码：复用认证中间件
  if (authConfig) {
    app.use('/api/share/*', createAuthMiddleware(authConfig))
    app.use('/api/share', createAuthMiddleware(authConfig))
  }

  // POST /api/share — 创建分享
  app.post('/api/share', async (c) => {
    try {
      const body = await c.req.json() as {
        path?: unknown
        type?: unknown
        ttl?: unknown
      }
      const rawPath = typeof body.path === 'string' ? body.path.trim() : ''
      const type = body.type
      if (!rawPath || (type !== 'file' && type !== 'folder')) {
        return c.json({ ok: false, error: 'path and valid type (file|folder) required' }, 400)
      }
      if (hasParentTraversalSegment(rawPath) || hasReservedSegment(rawPath) || isUploadStagingPath(rawPath)) {
        return c.json({ ok: false, error: 'Invalid share path' }, 403)
      }

      const normalizedPath = rawPath === '.' ? '.' : rawPath.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
      let targetReal: string
      try {
        targetReal = resolveExistingInside(basePath, normalizedPath === '.' ? '' : normalizedPath, {
          allowSelf: type === 'folder',
        })
      } catch (e) {
        if (e instanceof PathForbiddenError) {
          return c.json({ ok: false, error: 'Forbidden' }, 403)
        }
        return c.json({ ok: false, error: 'Target path not found' }, 404)
      }

      const st = statSync(targetReal)
      if (type === 'file' && !st.isFile()) {
        return c.json({ ok: false, error: 'Target is not a file' }, 400)
      }
      if (type === 'folder' && !st.isDirectory()) {
        return c.json({ ok: false, error: 'Target is not a folder' }, 400)
      }

      const ttlNum = body.ttl === null || body.ttl === undefined ? null : Number(body.ttl)
      if (ttlNum !== null && (!Number.isFinite(ttlNum) || ttlNum <= 0)) {
        return c.json({ ok: false, error: 'Invalid ttl' }, 400)
      }

      const expiresAt = ttlNum ? Date.now() + ttlNum * 1000 : null
      const token = store.createShare(normalizedPath, type, expiresAt)

      // 优先从请求 URL 提取 origin，不盲信外部伪造头
      let origin = ''
      try {
        origin = new URL(c.req.url).origin
      } catch { /* ignore */ }
      if (!origin || origin === 'null') {
        const host = c.req.header('host')
        const proto = c.req.header('x-forwarded-proto')?.split(',')[0].trim() || 'http'
        origin = host ? `${proto}://${host}` : ''
      }
      return c.json({ ok: true, token, url: `${origin}${mountPrefix}/share/${token}` })
    } catch {
      return c.json({ ok: false, error: 'Failed to create share' }, 500)
    }
  })

  // DELETE /api/share/:token — 删除分享
  app.delete('/api/share/:token', (c) => {
    const token = c.req.param('token')
    const ok = store.deleteShare(token)
    return c.json({ ok })
  })

  // GET /api/share/list — 列出所有分享
  app.get('/api/share/list', (c) => {
    return c.json(store.listShares())
  })
}

// ============================================================
// 分享页面路由（无需认证，严格只读）
// GET /share/:token                分享页面（注入 token 的 index.html）
// GET /share/:token/api/files      文件夹树（仅分享文件夹内）
// GET /share/:token/api/file/*     文件内容（只读）
// GET /share/:token/api/asset/*    资源文件（只读）
// GET /share/:token/api/download/* 下载
// ============================================================

export function createSharePageRoutes(
  app: Hono,
  basePath: string,
  distPath: string,
  store: ShareStore,
) {
  function getShare(token: string): ShareToken | null {
    return store.resolveShare(token)
  }

  function resolveShareDir(share: ShareToken): string {
    const rel = share.path === '.' ? '' : share.path
    return resolveExistingInside(basePath, rel, { allowSelf: true })
  }

  function resolveShareFile(share: ShareToken): string {
    return resolveExistingInside(basePath, share.path, { allowSelf: false })
  }

  // GET /share/:token → 返回注入了 token 的 index.html
  app.get('/share/:token', (c) => {
    const token = c.req.param('token')
    const share = getShare(token)
    if (!share) {
      return c.html(renderExpiredPage(), 410)
    }
    try {
      const html = renderShareHtml(distPath, token, share)
      c.header('Cache-Control', 'no-store')
      return c.html(html)
    } catch {
      return c.text('Not found', 404)
    }
  })

  // SPA 子路由（前端路由）先验证 token，再决定返回静态资源或 SPA HTML
  app.get('/share/:token/*', async (c, next) => {
    const path = c.req.path
    if (path.includes('/api/')) return next()

    const token = c.req.param('token')
    const share = getShare(token)
    if (!share) return c.html(renderExpiredPage(), 410)

    const suffix = path.replace(/^\/share\/[^/]+/, '')
    if (suffix && suffix !== '/') {
      try {
        const safeStatic = resolveExistingInside(distPath, suffix.replace(/^\/+/, ''), { allowSelf: false })
        const ext = extname(safeStatic).toLowerCase()
        if (ext && ext !== '.html') {
          const content = readFileSync(safeStatic)
          c.header('Content-Type', STATIC_MIME[ext] || 'application/octet-stream')
          c.header('X-Content-Type-Options', 'nosniff')
          return c.body(content)
        }
      } catch { /* fallthrough */ }
    }

    try {
      const html = renderShareHtml(distPath, token, share)
      c.header('Cache-Control', 'no-store')
      return c.html(html)
    } catch {
      return c.text('Not found', 404)
    }
  })

  // GET /share/:token/api/search — 搜索（仅文件夹分享）
  app.get('/share/:token/api/search', async (c) => {
    const share = getShare(c.req.param('token'))
    if (!share) return c.json({ error: 'Share expired or not found' }, 410)
    if (share.type !== 'folder') return c.json({ error: 'Not a folder share' }, 400)

    const q = c.req.query('q') || ''
    const type = c.req.query('type') || 'name'
    if (!q.trim()) return c.json([])

    let shareDirReal: string
    try {
      shareDirReal = resolveShareDir(share)
    } catch {
      return c.json({ error: 'Share directory unavailable' }, 404)
    }

    if (type === 'name') {
      const results: { filePath: string; fileName: string; matches: never[] }[] = []
      function searchTree(nodes: ShareTreeNode[]) {
        for (const node of nodes) {
          if (results.length >= 200) return
          if (node.type === 'file' && node.name.toLowerCase().includes(q.toLowerCase())) {
            results.push({ filePath: node.path, fileName: node.name, matches: [] })
          } else if (node.type === 'folder' && node.children) {
            searchTree(node.children)
          }
        }
      }
      searchTree(buildTree(shareDirReal, shareDirReal))
      return c.json(results)
    }

    // 全文搜索：复用带 -F -e -- 防注入 + 超时 + 字节上限的安全 grep
    try {
      const matched = await safeGrepSearch(shareDirReal, q, {
        showHidden: false,
        timeoutMs: 8_000,
        maxBytes: 2 * 1024 * 1024,
        maxFiles: 200,
      })
      return c.json(matched)
    } catch {
      return c.json({ error: 'Search failed' }, 500)
    }
  })

  // GET /share/:token/api/files — 文件夹树
  app.get('/share/:token/api/files', (c) => {
    const share = getShare(c.req.param('token'))
    if (!share) return c.json({ error: 'Share expired or not found' }, 410)
    if (share.type !== 'folder') return c.json({ error: 'Not a folder share' }, 400)
    try {
      const shareDirReal = resolveShareDir(share)
      const tree = buildTree(shareDirReal, shareDirReal)
      return c.json(tree)
    } catch {
      return c.json({ error: 'Share directory unavailable' }, 404)
    }
  })

  // GET /share/:token/api/file/* — 读取文件内容（只读）
  app.get('/share/:token/api/file/*', (c) => {
    const share = getShare(c.req.param('token'))
    if (!share) return c.json({ error: 'Share expired or not found' }, 410)

    const rawRel = c.req.path.replace(/^\/share\/[^/]+\/api\/file\//, '')
    const decoded = safeDecodeURIComponent(rawRel)
    if (decoded === null) return c.json({ error: 'Bad Request' }, 400)
    if (isReservedRequestPath(rawRel)) {
      return c.json({ error: 'File not found' }, 404)
    }

    try {
      let targetReal: string
      if (share.type === 'folder') {
        const shareDirReal = resolveShareDir(share)
        targetReal = resolveExistingInside(shareDirReal, decoded, { allowSelf: false })
      } else {
        const shareFileReal = resolveShareFile(share)
        targetReal = resolveExistingInside(basePath, decoded, { allowSelf: false })
        if (targetReal !== shareFileReal) {
          return c.json({ error: 'Forbidden' }, 403)
        }
      }
      const st = statSync(targetReal)
      if (!st.isFile()) return c.json({ error: 'File not found' }, 404)
      if (st.size > MAX_TEXT_PREVIEW_BYTES) {
        return c.json({ error: 'File too large for text preview' }, 413)
      }
      const content = decodeTextBuffer(readFileSync(targetReal))
      c.header('X-File-Name', encodeURIComponent(basename(targetReal)))
      return c.text(content)
    } catch (e) {
      if (e instanceof PathForbiddenError) return c.json({ error: 'Forbidden' }, 403)
      return c.json({ error: 'File not found' }, 404)
    }
  })

  // GET /share/:token/api/asset/* — 资源文件（严格限定边界）
  app.get('/share/:token/api/asset/*', async (c) => {
    const share = getShare(c.req.param('token'))
    if (!share) return c.json({ error: 'Share expired or not found' }, 410)

    const rawRel = c.req.path.replace(/^\/share\/[^/]+\/api\/asset\//, '')
    const decoded = safeDecodeURIComponent(rawRel)
    if (decoded === null) return c.json({ error: 'Bad Request' }, 400)
    if (isReservedRequestPath(rawRel)) {
      return c.json({ error: 'File not found' }, 404)
    }

    try {
      const realBase = realpathSync(basePath)
      let targetReal: string

      if (share.type === 'folder') {
        const shareDirReal = resolveShareDir(share)
        targetReal = resolveExistingInside(shareDirReal, decoded, { allowSelf: false })
      } else {
        const shareFileReal = resolveShareFile(share)
        const shareExt = extname(shareFileReal).toLowerCase()
        const shareDir = dirname(shareFileReal)

        // 先尝试按 basePath 解析（前端用 sharePath 直接请求图片/PDF/视频时）
        let candidateReal: string | null = null
        try {
          const direct = resolveExistingInside(basePath, decoded, { allowSelf: false })
          if (direct === shareFileReal) candidateReal = direct
        } catch { /* fall through */ }

        if (candidateReal) {
          targetReal = candidateReal
        } else if (shareExt === '.md' || shareExt === '.markdown') {
          // 单文件 Markdown 分享允许加载其所在目录下的相对图片/媒体资源，但严禁读取其他文档或敏感文件
          const relTarget = resolveExistingInside(shareDir, decoded, { allowSelf: false })
          if (!isInsideRealPath(relTarget, realBase, false)) {
            return c.json({ error: 'Forbidden' }, 403)
          }
          const targetExt = extname(relTarget).toLowerCase()
          if (!MARKDOWN_INLINE_MEDIA_EXTS.has(targetExt)) {
            return c.json({ error: 'Forbidden' }, 403)
          }
          targetReal = relTarget
        } else {
          return c.json({ error: 'Forbidden' }, 403)
        }
      }

      const stat = statSync(targetReal)
      if (!stat.isFile()) return c.json({ error: 'File not found' }, 404)

      const ext = extname(targetReal).toLowerCase()
      if (ext === '.mp4' || ext === '.webm' || ext === '.ogg' || ext === '.mov' || ext === '.avi') {
        return createRangeFileResponse(targetReal, ASSET_MIME[ext] || 'application/octet-stream', c.req.header('range'))
      }

      const content = readFileSync(targetReal)

      if (isTranscodable(ext) && !NON_TRANSCODABLE_IMAGE_EXTS.has(ext)) {
        const explicitFmt = normalizeFmtParam(c.req.query('fmt'))
        const explicitW = normalizeWidthParam(c.req.query('w'))
        if (shouldTransformAsset(ext, explicitFmt, explicitW)) {
          const fmt = explicitFmt ?? fmtForExt(ext, pickOutputFormat(c.req.header('accept')))
          const maxWidth = transformMaxWidth(ext, explicitW)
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
              c.header('X-Content-Type-Options', 'nosniff')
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

      c.header('Content-Type', ASSET_MIME[ext] || 'application/octet-stream')
      c.header('Cache-Control', 'public, max-age=3600')
      c.header('X-Content-Type-Options', 'nosniff')
      if (EXECUTABLE_ASSET_EXTS.has(ext)) {
        c.header('Content-Security-Policy', "default-src 'none'; img-src 'self' data: blob:; style-src 'unsafe-inline'; sandbox")
      }
      return c.body(content)
    } catch (e) {
      if (e instanceof PathForbiddenError) return c.json({ error: 'Forbidden' }, 403)
      return c.json({ error: 'File not found' }, 404)
    }
  })

  // GET /share/:token/api/download/* — 下载文件（Content-Disposition: attachment）
  app.get('/share/:token/api/download/*', (c) => {
    const share = getShare(c.req.param('token'))
    if (!share) return c.json({ error: 'Share expired or not found' }, 410)

    const rawRel = c.req.path.replace(/^\/share\/[^/]+\/api\/download\//, '')
    const decoded = safeDecodeURIComponent(rawRel)
    if (decoded === null) return c.json({ error: 'Bad Request' }, 400)
    if (isReservedRequestPath(rawRel)) {
      return c.json({ error: 'File not found' }, 404)
    }

    try {
      let targetReal: string
      if (share.type === 'folder') {
        const shareDirReal = resolveShareDir(share)
        targetReal = resolveExistingInside(shareDirReal, decoded, { allowSelf: false })
      } else {
        const shareFileReal = resolveShareFile(share)
        targetReal = resolveExistingInside(basePath, decoded, { allowSelf: false })
        if (targetReal !== shareFileReal) {
          return c.json({ error: 'Forbidden' }, 403)
        }
      }
      const st = statSync(targetReal)
      if (!st.isFile()) return c.json({ error: 'File not found' }, 404)
      const name = basename(targetReal)
      return new Response(Bun.file(targetReal), {
        headers: {
          'Content-Type': ASSET_MIME[extname(targetReal).toLowerCase()] || 'application/octet-stream',
          'Content-Disposition': contentDispositionAttachment(name),
          'Content-Length': String(st.size),
          'X-Content-Type-Options': 'nosniff',
        },
      })
    } catch (e) {
      if (e instanceof PathForbiddenError) return c.json({ error: 'Forbidden' }, 403)
      return c.json({ error: 'File not found' }, 404)
    }
  })

  // POST /share/:token/api/download/zip — 多路径打包（仅文件夹分享）
  app.post('/share/:token/api/download/zip', async (c) => {
    const share = getShare(c.req.param('token'))
    if (!share) return c.json({ error: 'Share expired or not found' }, 410)
    if (share.type !== 'folder') return c.json({ ok: false, error: 'Not a folder share' }, 403)
    try {
      const body = await c.req.json() as { paths?: string[] }
      const paths = body.paths
      if (!Array.isArray(paths) || paths.length === 0) {
        return c.json({ ok: false, error: 'paths required' }, 400)
      }
      const shareDirReal = resolveShareDir(share)
      for (const p of paths) {
        const n = normalizeDownloadPath(String(p || ''))
        if (!n || hasParentTraversalSegment(n)) {
          return c.json({ ok: false, error: '非法路径' }, 400)
        }
        if (hasReservedSegment(n) || isUploadStagingPath(n)) {
          return c.json({ ok: false, error: '非法路径' }, 403)
        }
        resolveExistingInside(shareDirReal, n, { allowSelf: false })
      }
      const { stream: zipStream, zipName } = createZipDownloadStream(shareDirReal, paths.map(String))
      return new Response(zipStream, {
        headers: {
          'Content-Type': 'application/zip',
          'Content-Disposition': contentDispositionAttachment(zipName),
          'X-Content-Type-Options': 'nosniff',
        },
      })
    } catch (e: unknown) {
      if (e instanceof PathForbiddenError) return c.json({ ok: false, error: 'Forbidden' }, 403)
      return c.json({ ok: false, error: '打包下载失败' }, 400)
    }
  })

  // POST /share/:token/api/touch & /save/* — 分享链接严格只读，拒绝一切匿名写入
  app.post('/share/:token/api/touch', (c) => {
    const share = getShare(c.req.param('token'))
    if (!share) return c.json({ error: 'Share expired or not found' }, 410)
    return c.json({ ok: false, error: SHARE_READONLY_ERROR }, 403)
  })

  app.post('/share/:token/api/save/*', (c) => {
    const share = getShare(c.req.param('token'))
    if (!share) return c.json({ error: 'Share expired or not found' }, 410)
    return c.json({ ok: false, error: SHARE_READONLY_ERROR }, 403)
  })
}

// ============================================================
// 过期页面 HTML
// ============================================================

function renderExpiredPage(): string {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>分享链接已过期 · Markdown Browser</title>
  <style>
    :root { --bg: #fff; --text: #24292f; --muted: #57606a; --border: #d0d7de; }
    @media (prefers-color-scheme: dark) {
      :root { --bg: #0d1117; --text: #c9d1d9; --muted: #8b949e; --border: #30363d; }
    }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif;
      background: var(--bg); color: var(--text);
      min-height: 100vh; display: flex; align-items: center; justify-content: center; padding: 20px;
    }
    .box { text-align: center; max-width: 360px; }
    .icon { font-size: 48px; margin-bottom: 16px; }
    h1 { font-size: 18px; font-weight: 600; margin-bottom: 8px; }
    p { font-size: 14px; color: var(--muted); line-height: 1.6; }
  </style>
</head>
<body>
  <div class="box">
    <div class="icon">⏰</div>
    <h1>分享链接已过期或不存在</h1>
    <p>此链接可能已超过有效期或已被文件所有者取消分享。<br>请联系文件所有者重新生成分享链接。</p>
  </div>
</body>
</html>`
}
