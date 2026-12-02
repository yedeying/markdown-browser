/**
 * Collect files for multi-download zip and pack with fflate.
 */
import { lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'fs'
import { basename, dirname, extname, join } from 'path'
import { Zip, ZipDeflate, ZipPassThrough, zipSync } from 'fflate'
import { hasReservedSegment, isReservedFilename } from './reserved-files.js'
import {
  hasParentTraversalSegment,
  isInsideRealPath,
  PathForbiddenError,
  PathNotFoundError,
  resolveExistingInside,
} from './path-safety.js'

export const MAX_ZIP_ENTRIES = 5000
export const MAX_ZIP_BYTES = 2 * 1024 * 1024 * 1024

const IGNORE_DIRS = new Set(['.git', 'node_modules', 'dist', 'build', '.DS_Store', '.vmd-upload', '.vmd-plugins'])

export interface ZipFileEntry {
  /** Path inside the zip (posix) */
  name: string
  data: Uint8Array
}

function toPosix(p: string): string {
  return p.replace(/\\/g, '/')
}

export function normalizeDownloadPath(raw: string): string {
  return toPosix(raw).replace(/^\/+/, '').replace(/\/+$/, '')
}

/** RFC 5987 Content-Disposition for attachment */
export function contentDispositionAttachment(filename: string): string {
  const safe = filename.replace(/["\\\r\n]/g, '_')
  const encoded = encodeURIComponent(filename)
  return `attachment; filename="${safe}"; filename*=UTF-8''${encoded}`
}

/** Longest common directory prefix of the selected roots' parent dirs */
export function commonParentDir(paths: string[]): string {
  const dirs = paths.map(p => {
    const n = normalizeDownloadPath(p)
    if (!n) return ''
    const d = dirname(n)
    return d === '.' ? '' : toPosix(d)
  })
  if (dirs.length === 0) return ''
  if (dirs.every(d => d === dirs[0])) return dirs[0]
  const parts = dirs.map(d => (d ? d.split('/') : []))
  const f0 = parts[0]
  let j = 0
  while (j < f0.length && parts.every(p => p[j] === f0[j])) j++
  return f0.slice(0, j).join('/')
}

export function zipEntryName(fileRel: string, sharedParent: string): string {
  const file = normalizeDownloadPath(fileRel)
  if (sharedParent) {
    const prefix = sharedParent + '/'
    if (file.startsWith(prefix)) return file.slice(prefix.length)
    if (file === sharedParent) return basename(file)
  }
  return file
}

function shouldSkipName(name: string): boolean {
  return IGNORE_DIRS.has(name) || isReservedFilename(name)
}

/** Walk one root (file or directory) into flat file list */
export function walkDownloadRoot(
  basePath: string,
  rootRel: string,
): { abs: string; rel: string; size: number }[] {
  const root = normalizeDownloadPath(rootRel)
  if (!root || hasParentTraversalSegment(root)) {
    throw Object.assign(new Error('非法路径'), { code: 'BAD_PATH' as const })
  }
  if (hasReservedSegment(root) || root.split('/').some(seg => IGNORE_DIRS.has(seg))) {
    throw Object.assign(new Error('不可下载'), { code: 'RESERVED' as const })
  }

  const realBase = realpathSync(basePath)
  let realRoot: string
  try {
    realRoot = resolveExistingInside(basePath, root, { allowSelf: false })
  } catch (e) {
    if (e instanceof PathNotFoundError) {
      throw Object.assign(new Error(`不存在: ${root}`), { code: 'NOT_FOUND' as const })
    }
    if (e instanceof PathForbiddenError) {
      throw Object.assign(new Error('非法路径'), { code: 'BAD_PATH' as const })
    }
    throw e
  }

  const st = statSync(realRoot)
  const out: { abs: string; rel: string; size: number }[] = []

  if (st.isFile()) {
    if (isReservedFilename(basename(realRoot))) {
      throw Object.assign(new Error('不可下载'), { code: 'RESERVED' as const })
    }
    out.push({ abs: realRoot, rel: root, size: st.size })
    return out
  }

  if (!st.isDirectory()) return out

  const visitedDirs = new Set<string>([`${st.dev}:${st.ino}`])

  const walk = (dirReal: string, dirRel: string) => {
    let names: string[]
    try {
      names = readdirSync(dirReal)
    } catch {
      return
    }
    for (const name of names) {
      if (shouldSkipName(name)) continue
      const childPath = join(dirReal, name)
      const childRel = dirRel ? `${dirRel}/${name}` : name
      if (hasReservedSegment(childRel)) continue

      let lst: ReturnType<typeof lstatSync>
      try {
        lst = lstatSync(childPath)
      } catch {
        continue
      }

      // 若是 symlink，必须解析 realpath 并确保仍在 realBase 内，且不可造成循环
      let childReal = childPath
      let cst = lst
      if (lst.isSymbolicLink()) {
        try {
          childReal = realpathSync(childPath)
          if (!isInsideRealPath(childReal, realBase, false)) continue
          cst = statSync(childReal)
        } catch {
          continue
        }
      }

      if (cst.isDirectory()) {
        const key = `${cst.dev}:${cst.ino}`
        if (visitedDirs.has(key)) continue
        visitedDirs.add(key)
        walk(childReal, childRel)
      } else if (cst.isFile()) {
        out.push({ abs: childReal, rel: toPosix(childRel), size: cst.size })
      }
    }
  }
  walk(realRoot, root)
  return out
}

export function collectZipFiles(
  basePath: string,
  paths: string[],
): { files: ZipFileEntry[]; zipName: string } {
  if (!Array.isArray(paths) || paths.length === 0) {
    throw Object.assign(new Error('paths required'), { code: 'BAD_REQUEST' as const })
  }
  const roots = [...new Set(paths.map(normalizeDownloadPath).filter(Boolean))]
  if (roots.length === 0) {
    throw Object.assign(new Error('paths required'), { code: 'BAD_REQUEST' as const })
  }

  const sharedParent = commonParentDir(roots)
  const files: ZipFileEntry[] = []
  let totalBytes = 0
  const seen = new Set<string>()

  for (const root of roots) {
    const walked = walkDownloadRoot(basePath, root)
    for (const item of walked) {
      const name = zipEntryName(item.rel, sharedParent)
      if (!name || seen.has(name)) continue
      if (files.length + 1 > MAX_ZIP_ENTRIES) {
        throw Object.assign(new Error(`文件过多（最多 ${MAX_ZIP_ENTRIES} 个）`), { code: 'TOO_MANY' as const })
      }
      // 先按 stat.size 校验体积上限，避免先读爆内存再报错
      if (totalBytes + item.size > MAX_ZIP_BYTES) {
        throw Object.assign(new Error('体积过大（超过 2GB）'), { code: 'TOO_LARGE' as const })
      }
      const buf = readFileSync(item.abs)
      const data = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
      totalBytes += data.byteLength
      if (totalBytes > MAX_ZIP_BYTES) {
        throw Object.assign(new Error('体积过大（超过 2GB）'), { code: 'TOO_LARGE' as const })
      }
      seen.add(name)
      files.push({ name, data })
    }
  }

  if (files.length === 0) {
    throw Object.assign(new Error('没有可下载的文件'), { code: 'EMPTY' as const })
  }

  let zipName = 'download.zip'
  if (roots.length === 1) {
    zipName = `${basename(roots[0])}.zip`
  }

  return { files, zipName }
}

export function buildZipBuffer(files: ZipFileEntry[]): Uint8Array {
  const record: Record<string, Uint8Array> = {}
  for (const f of files) {
    record[f.name] = f.data
  }
  return zipSync(record, { level: 6 })
}

/** 已经高度压缩的媒体/归档格式走 STORE（零压缩直存），省 CPU 且不膨胀 */
const ALREADY_COMPRESSED_EXTS = new Set([
  '.jpg', '.jpeg', '.png', '.webp', '.gif', '.avif', '.heic', '.heif',
  '.mp4', '.mov', '.webm', '.mkv', '.avi', '.mp3', '.m4a', '.ogg',
  '.zip', '.gz', '.bz2', '.xz', '.7z', '.rar', '.zst', '.pdf', '.woff2',
])

export interface ZipPlanItem {
  name: string
  abs: string
  size: number
}

/**
 * 仅遍历元数据规划 ZIP 清单（零文件读盘），校验条目数与总字节上限。
 */
export function planZipDownload(
  basePath: string,
  paths: string[],
): { items: ZipPlanItem[]; zipName: string } {
  if (!Array.isArray(paths) || paths.length === 0) {
    throw Object.assign(new Error('paths required'), { code: 'BAD_REQUEST' as const })
  }
  const roots = [...new Set(paths.map(normalizeDownloadPath).filter(Boolean))]
  if (roots.length === 0) {
    throw Object.assign(new Error('paths required'), { code: 'BAD_REQUEST' as const })
  }

  const sharedParent = commonParentDir(roots)
  const items: ZipPlanItem[] = []
  let totalBytes = 0
  const seen = new Set<string>()

  for (const root of roots) {
    const walked = walkDownloadRoot(basePath, root)
    for (const item of walked) {
      const name = zipEntryName(item.rel, sharedParent)
      if (!name || seen.has(name)) continue
      if (items.length + 1 > MAX_ZIP_ENTRIES) {
        throw Object.assign(new Error(`文件过多（最多 ${MAX_ZIP_ENTRIES} 个）`), { code: 'TOO_MANY' as const })
      }
      if (totalBytes + item.size > MAX_ZIP_BYTES) {
        throw Object.assign(new Error('体积过大（超过 2GB）'), { code: 'TOO_LARGE' as const })
      }
      totalBytes += item.size
      seen.add(name)
      items.push({ name, abs: item.abs, size: item.size })
    }
  }

  if (items.length === 0) {
    throw Object.assign(new Error('没有可下载的文件'), { code: 'EMPTY' as const })
  }

  const zipName = roots.length === 1 ? `${basename(roots[0])}.zip` : 'download.zip'
  return { items, zipName }
}

/**
 * 异步流式 ZIP 打包：按文件分块流式读盘与推送，内存恒定在几 MB 级，
 * 彻底消除 2GB 大目录同步 readFileSync + zipSync 造成的 OOM 与主线程冻结。
 */
export function createZipDownloadStream(
  basePath: string,
  paths: string[],
): { stream: ReadableStream<Uint8Array>; zipName: string } {
  const { items, zipName } = planZipDownload(basePath, paths)

  let cancelled = false
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const zip = new Zip((err, chunk, final) => {
        if (cancelled) return
        if (err) {
          controller.error(err)
          return
        }
        if (chunk && chunk.byteLength > 0) {
          controller.enqueue(chunk)
        }
        if (final) {
          controller.close()
        }
      })

      void (async () => {
        try {
          for (const item of items) {
            if (cancelled) return
            const ext = extname(item.abs).toLowerCase()
            const entry = ALREADY_COMPRESSED_EXTS.has(ext)
              ? new ZipPassThrough(item.name)
              : new ZipDeflate(item.name, { level: 5 })
            zip.add(entry)

            const reader = Bun.file(item.abs).stream().getReader()
            try {
              for (;;) {
                if (cancelled) {
                  await reader.cancel().catch(() => {})
                  return
                }
                const { done, value } = await reader.read()
                if (done) break
                if (value && value.byteLength > 0) {
                  entry.push(value, false)
                }
              }
            } finally {
              try { reader.releaseLock() } catch { /* ignore */ }
            }
            entry.push(new Uint8Array(0), true)
          }
          if (!cancelled) zip.end()
        } catch (err) {
          if (!cancelled) controller.error(err)
        }
      })()
    },
    cancel() {
      cancelled = true
    },
  })

  return { stream, zipName }
}
