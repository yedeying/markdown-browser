import { Hono } from 'hono'
import { stream } from 'hono/streaming'
import { readFileSync, writeFileSync, realpathSync, statSync } from 'fs'
import { join, extname, basename, dirname } from 'path'
import { createWatcher } from '../watcher.js'
import type { AuthConfig } from '../../types.js'
import { createAuthMiddleware, createAuthRoutes, sameOriginWriteGuard } from '../auth.js'
import { hasReservedSegment } from '../reserved-files.js'
import { decodeTextBuffer, MAX_TEXT_PREVIEW_BYTES } from '../decodeText.js'
import { createRangeFileResponse } from '../http-range.js'
import { renderDirIndexHtml } from '../runtime-html.js'
import {
  PathForbiddenError,
  PathNotFoundError,
  resolveExistingInside,
  safeDecodeURIComponent,
} from '../path-safety.js'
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

const isTranscodableImage = (ext: string) => isTranscodable(ext)

export function createSingleRouter(filePath: string, distPath: string, authConfig: AuthConfig | null = null) {
  const app = new Hono()
  const watcher = createWatcher(filePath)

  // CORS
  app.use('*', async (c, next) => {
    await next()
    c.header('Access-Control-Allow-Origin', '*')
    c.header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
    c.header('Access-Control-Allow-Headers', 'Content-Type')
  })

  app.options('*', (c) => c.body(null, 204))

  // 认证路由 + 中间件（在业务路由之前）
  if (authConfig) {
    createAuthRoutes(app, authConfig)
    app.use('*', createAuthMiddleware(authConfig))
  }

  app.use('/api/*', sameOriginWriteGuard)

  // GET /api/content - 读取文件内容
  app.get('/api/content', (c) => {
    try {
      const stat = statSync(filePath)
      if (stat.size > MAX_TEXT_PREVIEW_BYTES) {
        return c.json({ error: 'File too large for text preview' }, 413)
      }
      const buf = readFileSync(filePath)
      const content = decodeTextBuffer(buf)
      c.header('X-File-Name', encodeURIComponent(basename(filePath)))
      c.header('X-File-Mtime', String(stat.mtimeMs))
      return c.text(content)
    } catch {
      return c.json({ error: 'File not found' }, 404)
    }
  })

  // POST /api/save - 保存文件
  app.post('/api/save', async (c) => {
    const ext = extname(filePath).toLowerCase()
    const BINARY_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.svg', '.webp', '.ico', '.bmp', '.mp4', '.webm', '.ogg', '.mov', '.avi', '.pdf'])
    if (BINARY_EXTS.has(ext)) {
      return c.json({ error: 'Binary files cannot be saved' }, 400)
    }
    try {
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
      
      writeFileSync(filePath, content, 'utf-8')
      return c.json({ ok: true })
    } catch (e) {
      return c.json({ error: String(e) }, 500)
    }
  })

  // GET /api/asset/* - 提供文件所在目录的相对资源
  app.get('/api/asset/*', async (c) => {
    const relPath = c.req.path.replace('/api/asset/', '')
    const decoded = safeDecodeURIComponent(relPath)
    if (decoded === null) {
      return c.json({ error: 'Bad Request' }, 400)
    }
    const fileDir = dirname(filePath)

    // 单文件模式不读启动配置，但相邻的托管文件仍会泄漏挂载点路径和分享令牌
    if (hasReservedSegment(decoded)) {
      return c.json({ error: 'Not found' }, 404)
    }

    try {
      let realAsset: string
      try {
        realAsset = resolveExistingInside(fileDir, decoded, { allowSelf: false })
      } catch (e) {
        if (e instanceof PathForbiddenError) return c.json({ error: 'Forbidden' }, 403)
        if (e instanceof PathNotFoundError) return c.json({ error: 'Not found' }, 404)
        throw e
      }
      const ext = extname(realAsset).toLowerCase()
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
        '.mp4': 'video/mp4',
        '.webm': 'video/webm',
        '.ogg': 'video/ogg',
        '.mov': 'video/quicktime',
        '.avi': 'video/x-msvideo',
      }

      if (ext === '.mp4' || ext === '.webm' || ext === '.ogg' || ext === '.mov' || ext === '.avi') {
        return createRangeFileResponse(realAsset, mimeTypes[ext] || 'application/octet-stream', c.req.header('range'))
      }

      const content = readFileSync(realAsset)

      // 仅当 URL 显式带 ?w= / ?fmt=，或浏览器无法直显（HEIC/HEIF）时才转码
      if (isTranscodableImage(ext) && !NON_TRANSCODABLE_IMAGE_EXTS.has(ext)) {
        const explicitFmt = normalizeFmtParam(c.req.query('fmt'))
        const explicitW = normalizeWidthParam(c.req.query('w'))
        if (shouldTransformAsset(ext, explicitFmt, explicitW)) {
          const fmt = explicitFmt ?? fmtForExt(ext, pickOutputFormat(c.req.header('accept')))
          const maxWidth = transformMaxWidth(ext, explicitW)
          const stat = statSync(realAsset)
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

      c.header('Content-Type', mimeTypes[ext] || 'application/octet-stream')
      c.header('Cache-Control', 'public, max-age=3600')
      c.header('X-Content-Type-Options', 'nosniff')
      if (ext === '.svg' || ext === '.html' || ext === '.htm' || ext === '.xml' || ext === '.xhtml' || ext === '.js' || ext === '.mjs') {
        c.header('Content-Security-Policy', "default-src 'none'; img-src 'self' data: blob:; style-src 'unsafe-inline'; sandbox")
      }
      return c.body(content)
    } catch {
      return c.json({ error: 'Failed to read asset' }, 500)
    }
  })

  // GET /api/watch - SSE 文件变更监听
  app.get('/api/watch', (c) => {
    c.header('Content-Type', 'text/event-stream')
    c.header('Cache-Control', 'no-cache')
    c.header('Connection', 'keep-alive')
    c.header('X-Accel-Buffering', 'no')
    return stream(c, async (s) => {
      const writer = (data: string) => s.write(data)
      watcher.addClient(writer)
      await s.write(`data: {"type":"ping"}\n\n`)
      await new Promise<void>((resolve) => {
        let done = false
        let unsubClose: (() => void) | undefined
        const finish = () => {
          if (done) return
          done = true
          unsubClose?.()
          watcher.removeClient(writer)
          resolve()
        }
        unsubClose = watcher.onClose?.(finish)
        s.onAbort(finish)
      })
    })
  })

  // 静态文件服务（SPA fallback；index 按请求注入，避免共享 dist 标题互串）
  const singleDisplayName = basename(filePath)
  app.get('/*', (c) => {
    const path = c.req.path === '/' ? '/index.html' : c.req.path
    const staticFile = join(distPath, path)
    const ext = extname(staticFile)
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
        const html = renderDirIndexHtml(distPath, { mode: 'single', dirName: singleDisplayName })
        c.header('Content-Type', 'text/html; charset=utf-8')
        c.header('Cache-Control', 'no-store')
        return c.body(html)
      }
      const safeStatic = resolveExistingInside(distPath, path.replace(/^\/+/, ''), { allowSelf: false })
      const content = readFileSync(safeStatic)
      c.header('Content-Type', mimeTypes[ext] || 'application/octet-stream')
      return c.body(content)
    } catch {
      try {
        const html = renderDirIndexHtml(distPath, { mode: 'single', dirName: singleDisplayName })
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
