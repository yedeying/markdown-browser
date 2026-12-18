/** 前端文件管理 API 封装 */

import type { FileNode } from '../../types.js'
import { getShowHidden } from './prefs.js'

type FsResult<T = Record<string, unknown>> =
  | ({ ok: true } & T)
  | { ok: false; error: string }

// 通过 unknown 中转以兼容 App.tsx 里的 declare global interface Window 声明
type VmdWindow = Window & {
  __VMD_MODE__?: 'dir' | 'single' | 'multi'
  __VMD_SHARE_TOKEN__?: string
  __VMD_CURRENT_MOUNT__?: string
}

function w(): VmdWindow {
  return globalThis as unknown as VmdWindow
}

/** 分享模式下的 API 前缀，例如 /share/abc123 */
export function getSharePrefix(): string {
  const token = w().__VMD_SHARE_TOKEN__
  return token ? `/share/${token}` : ''
}

/** 多挂载模式下的路径前缀，例如 /m/work */
export function getMountPrefix(): string {
  const win = w()
  if (win.__VMD_MODE__ === 'multi' && win.__VMD_CURRENT_MOUNT__) {
    return `/m/${win.__VMD_CURRENT_MOUNT__}`
  }
  return ''
}

/**
 * 综合前缀：
 * - 分享模式优先（分享链接不属于任何挂载点）
 * - 多挂载模式使用 /m/<alias>
 * - 单文件/单目录模式无前缀
 *
 * 注：管理 API（/api/admin/*, /api/mounts）不走挂载前缀
 */
export function getApiPrefix(url: string): string {
  const share = getSharePrefix()
  if (share) return share
  if (
    url.startsWith('/api/admin/') ||
    url === '/api/admin/status' ||
    url === '/api/mounts'
  ) return ''
  return getMountPrefix()
}

/**
 * 给列举类 API（/api/files、/api/search）附加 showHidden=1。
 * 点路径的直接读取不需要这个标记——服务端只用它决定「列什么」。
 */
export function withHidden(url: string, showHidden: boolean = getShowHidden()): string {
  if (!showHidden) return url
  return `${url}${url.includes('?') ? '&' : '?'}showHidden=1`
}

/** fetch 封装：遇到 401 自动跳转登录页；自动加前缀 */
export async function apiFetch(url: string, init?: RequestInit): Promise<Response> {
  const prefix = getApiPrefix(url)
  const fullUrl = prefix && url.startsWith('/api/') ? prefix + url : url
  const res = await fetch(fullUrl, init)
  if (res.status === 401) {
    const code = res.headers.get('x-auth-code')
    // 管理员 401 不跳转，让前端表单处理
    if (code === 'ADMIN_AUTH_REQUIRED' || url.startsWith('/api/admin/')) {
      return res
    }
    window.location.href = `/login?returnTo=${encodeURIComponent(window.location.href)}`
    return new Promise(() => {})
  }
  return res
}

/** 生成静态资源 URL（img src / video src 等，不经过 fetch 封装） */
export function assetUrl(
  path: string,
  opts?: { w?: number; fmt?: string; poster?: boolean },
): string {
  const share = getSharePrefix()
  let url = share
    ? `${share}/api/asset/${encodeURI(path)}`
    : `${getMountPrefix()}/api/asset/${encodeURI(path)}`

  const params = new URLSearchParams()
  if (opts?.w && opts.w > 0) params.set('w', String(Math.round(opts.w)))
  if (opts?.fmt) params.set('fmt', opts.fmt)
  if (opts?.poster) params.set('poster', '1')
  const q = params.toString()
  if (!q) return url
  return url.includes('?') ? `${url}&${q}` : `${url}?${q}`
}

/** 生成文件夹静态站点 URL（兼容分享 /share/<token> 与多挂载 /m/<alias> 前缀，按段编码目录与入口文件名） */
export function siteUrl(dir: string, entry = 'index.html'): string {
  const encodeSegs = (p: string) =>
    p.replace(/\\/g, '/').split('/').filter(Boolean).map(encodeURIComponent).join('/')
  const parts = [encodeSegs(dir), encodeSegs(entry)].filter(Boolean).join('/')
  const prefix = getSharePrefix() || getMountPrefix()
  return `${prefix}/site/${parts}`
}

function isHeicPath(path: string): boolean {
  const base = path.split('/').pop() || path
  const i = base.lastIndexOf('.')
  if (i < 0) return false
  const ext = base.slice(i).toLowerCase()
  return ext === '.heic' || ext === '.heif'
}

/** 浏览器可显示的 asset URL；HEIC/HEIF 只换格式、不缩放 */
export function displayAssetUrl(
  path: string,
  opts?: { w?: number; fmt?: string },
): string {
  if (isHeicPath(path)) {
    return assetUrl(path, { fmt: opts?.fmt ?? 'webp' })
  }
  return assetUrl(path, opts)
}

/** 瀑布流缩略图：原图质量直出；thumb 带 w/fmt。一律走 img src，不 fetch blob */
export function masonryAssetUrl(
  path: string,
  quality: 'original' | 'thumb',
  thumbWidth: number,
): string {
  if (quality === 'original' || isHeicPath(path)) return displayAssetUrl(path)
  return displayAssetUrl(path, { w: thumbWidth, fmt: 'webp' })
}

/** 拉取资源为 Blob（可 Abort）；瀑布流缩略图用，退出视图时取消 in-flight */
export async function fetchAssetBlob(
  path: string,
  opts?: { w?: number; fmt?: string; signal?: AbortSignal },
): Promise<Blob> {
  const res = await apiFetch(assetUrl(path, { w: opts?.w, fmt: opts?.fmt }), {
    signal: opts?.signal,
  })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return res.blob()
}

/** 生成下载 URL */
export function downloadUrl(path: string): string {
  const share = getSharePrefix()
  if (share) return `${share}/api/download/${encodeURI(path)}`
  const mount = getMountPrefix()
  return `${mount}/api/download/${encodeURI(path)}`
}

/** 生成 SSE watch URL */
export function watchUrl(clientId?: string): string {
  const prefix = getMountPrefix()
  return clientId
    ? `${prefix}/api/watch?clientId=${encodeURIComponent(clientId)}`
    : `${prefix}/api/watch`
}

/** 显式同步当前客户端可视目录集合到服务端 watcher */
export async function syncWatchedDirs(clientId: string, paths: string[]): Promise<void> {
  if (getSharePrefix()) return
  try {
    await apiFetch('/api/watch/sync', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clientId, paths }),
    })
  } catch { /* ignore network errors */ }
}

/** 轻量批量校验可视目录 mtimeMs（服务端仅 stat 不 readdir） */
export async function checkDirsMtime(
  dirs: Array<{ path: string; mtimeMs?: number }>,
): Promise<{ changed: string[]; mtimes: Record<string, number> } | null> {
  if (getSharePrefix() || dirs.length === 0) return null
  try {
    const res = await apiFetch('/api/files/check-mtime', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dirs }),
    })
    if (!res.ok) return null
    return await res.json() as { changed: string[]; mtimes: Record<string, number> }
  } catch {
    return null
  }
}

export type PathStat =
  | { type: 'folder'; path: string; name: string }
  | { type: 'file'; path: string; name: string; size?: string }

/** 拉取指定路径下 depth 层文件树（不写入侧栏 tree） */
export async function fetchFilesTree(
  path: string,
  depth: number,
  opts?: { showHidden?: boolean; signal?: AbortSignal },
): Promise<FileNode[]> {
  const q = path
    ? `/api/files?path=${encodeURIComponent(path)}&depth=${depth}`
    : `/api/files?path=&depth=${depth}`
  const res = await apiFetch(withHidden(q, opts?.showHidden ?? getShowHidden()), {
    signal: opts?.signal,
  })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return await res.json() as FileNode[]
}

/** 判断路径是文件还是目录（深链恢复用） */
export async function fetchPathStat(path: string): Promise<PathStat | null> {
  const q = `/api/stat?path=${encodeURIComponent(path)}`
  const res = await apiFetch(q)
  if (!res.ok) return null
  return await res.json() as PathStat
}

async function post<T = Record<string, unknown>>(url: string, body: unknown): Promise<FsResult<T>> {
  try {
    const res = await apiFetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
    return await res.json() as FsResult<T>
  } catch (e) {
    return { ok: false, error: String(e) }
  }
}

async function del<T = Record<string, unknown>>(url: string, body: unknown): Promise<FsResult<T>> {
  try {
    const res = await apiFetch(url, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
    return await res.json() as FsResult<T>
  } catch (e) {
    return { ok: false, error: String(e) }
  }
}

export const fsApi = {
  /** 删除文件或文件夹（支持批量） */
  delete: (paths: string[]) =>
    del<{ deleted: number }>('/api/fs/delete', { paths }),

  /** 重命名（newName 为新的文件名，不含路径） */
  rename: (path: string, newName: string) =>
    post<{ newPath: string }>('/api/fs/rename', { path, newName }),

  /** 移动到目标目录 */
  move: (paths: string[], dest: string) =>
    post<{ moved: number }>('/api/fs/move', { paths, dest }),

  /** 复制到目标目录（重名自动追加后缀） */
  copy: (paths: string[], dest: string) =>
    post<{ copied: number }>('/api/fs/copy', { paths, dest }),

  /** 创建文件夹 */
  mkdir: (path: string) =>
    post('/api/fs/mkdir', { path }),

  /** 创建空文件 */
  touch: (path: string) =>
    post('/api/fs/touch', { path }),

  /** 创建分享链接 */
  createShare: (path: string, type: 'file' | 'folder', ttl: number | null) =>
    post<{ token: string; url: string }>('/api/share', { path, type, ttl }),

  /** 删除分享 */
  deleteShare: (token: string) =>
    del('/api/share/' + token, {}),

  /** 小文件整包上传 */
  upload: async (
    path: string,
    body: ArrayBuffer | Uint8Array | Blob,
    opts?: { overwrite?: boolean; signal?: AbortSignal },
  ): Promise<FsResult<{ path: string }> & { code?: string }> => {
    try {
      const res = await apiFetch('/api/fs/upload', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/octet-stream',
          'X-Vmd-Upload-Path': encodeURIComponent(path),
          ...(opts?.overwrite ? { 'X-Vmd-Upload-Overwrite': '1' } : {}),
        },
        body: body as BodyInit,
        signal: opts?.signal,
      })
      return await res.json() as FsResult<{ path: string }> & { code?: string }
    } catch (e) {
      return { ok: false, error: String(e) }
    }
  },

  /** 分片上传：初始化 / 续传 */
  uploadInit: async (
    path: string,
    size: number,
    overwrite = false,
  ): Promise<FsResult<{ uploadId: string; chunkSize: number; received: number[] }> & { code?: string }> => {
    try {
      const res = await apiFetch('/api/fs/upload/init', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path, size, overwrite }),
      })
      return await res.json() as FsResult<{ uploadId: string; chunkSize: number; received: number[] }> & { code?: string }
    } catch (e) {
      return { ok: false, error: String(e) }
    }
  },

  uploadChunk: async (
    uploadId: string,
    index: number,
    body: ArrayBuffer | Uint8Array | Blob,
    signal?: AbortSignal,
  ): Promise<FsResult<{ index: number; received: number }>> => {
    try {
      const res = await apiFetch(
        `/api/fs/upload/chunk?uploadId=${encodeURIComponent(uploadId)}&index=${index}`,
        { method: 'PUT', body: body as BodyInit, signal },
      )
      return await res.json() as FsResult<{ index: number; received: number }>
    } catch (e) {
      return { ok: false, error: String(e) }
    }
  },

  uploadComplete: (uploadId: string) =>
    post<{ path: string }>('/api/fs/upload/complete', { uploadId }),

  uploadCancelSession: (uploadId: string) =>
    del('/api/fs/upload/session', { uploadId }),

  /** Markdown 编辑粘贴图片：按内容哈希存至同级 assets/ 目录 */
  pasteImage: async (
    sourcePath: string,
    file: File | Blob,
  ): Promise<FsResult<{ path: string; relativePath: string; hash: string }>> => {
    try {
      const headers: Record<string, string> = {
        'Content-Type': file.type || 'image/png',
        'X-Vmd-Source-Path': encodeURIComponent(sourcePath),
      }
      if (file instanceof File && file.name) {
        headers['X-Vmd-Filename'] = encodeURIComponent(file.name)
      }
      const res = await apiFetch('/api/fs/paste-image', {
        method: 'POST',
        headers,
        body: file,
      })
      return await res.json() as FsResult<{ path: string; relativePath: string; hash: string }>
    } catch (e) {
      return { ok: false, error: String(e) }
    }
  },
}
