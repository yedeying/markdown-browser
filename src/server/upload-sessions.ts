/**
 * Chunked upload sessions — staging under `<mount>/.vmd-upload/<id>/`
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync, readdirSync, rmSync, renameSync, openSync, writeSync, closeSync, fstatSync, lstatSync } from 'fs'
import { join, dirname } from 'path'
import { randomUUID } from 'crypto'
import { hasReservedSegment, UPLOAD_STAGING_DIRNAME } from './reserved-files.js'
import { hasParentTraversalSegment, isInsideRealPath, resolveWritableInside } from './path-safety.js'

export const UPLOAD_STAGING_DIR = UPLOAD_STAGING_DIRNAME
export const CHUNK_SIZE = 4 * 1024 * 1024
export const SMALL_FILE_MAX = 8 * 1024 * 1024
export const MAX_FILE_SIZE = 2 * 1024 * 1024 * 1024
export const SESSION_TTL_MS = 48 * 60 * 60 * 1000

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export interface UploadSessionMeta {
  uploadId: string
  path: string
  size: number
  chunkSize: number
  overwrite: boolean
  received: number[]
  createdAt: number
}

export function isValidUploadId(uploadId: string): boolean {
  return typeof uploadId === 'string' && UUID_RE.test(uploadId)
}

function assertValidUploadId(uploadId: string): void {
  if (!isValidUploadId(uploadId)) {
    throw Object.assign(new Error('无效的 uploadId'), { code: 'BAD_UPLOAD_ID' as const })
  }
}

function stagingRoot(basePath: string): string {
  return join(basePath, UPLOAD_STAGING_DIR)
}

function sessionDir(basePath: string, uploadId: string): string {
  assertValidUploadId(uploadId)
  const root = stagingRoot(basePath)
  const dir = join(root, uploadId)
  if (!isInsideRealPath(dir, root, false)) {
    throw Object.assign(new Error('无效的 uploadId'), { code: 'BAD_UPLOAD_ID' as const })
  }
  return dir
}

function metaPath(basePath: string, uploadId: string): string {
  return join(sessionDir(basePath, uploadId), 'meta.json')
}

function partPath(basePath: string, uploadId: string, index: number): string {
  return join(sessionDir(basePath, uploadId), `part-${String(index).padStart(5, '0')}`)
}

function readMeta(basePath: string, uploadId: string): UploadSessionMeta | null {
  if (!isValidUploadId(uploadId)) return null
  try {
    const raw = readFileSync(metaPath(basePath, uploadId), 'utf8')
    const parsed = JSON.parse(raw) as UploadSessionMeta
    if (!parsed || typeof parsed !== 'object' || parsed.uploadId !== uploadId) return null
    return parsed
  } catch {
    return null
  }
}

function writeMeta(basePath: string, meta: UploadSessionMeta): void {
  const dst = metaPath(basePath, meta.uploadId)
  const tmp = `${dst}.tmp.${randomUUID().slice(0, 8)}`
  writeFileSync(tmp, JSON.stringify(meta), 'utf8')
  renameSync(tmp, dst)
}

/** Reject user destinations that target staging itself (case-insensitive) */
export function isUploadStagingPath(relPath: string): boolean {
  const n = relPath.replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase()
  const dir = UPLOAD_STAGING_DIR.toLowerCase()
  return n === dir || n.startsWith(`${dir}/`) || n.split('/').includes(dir)
}

function assertValidUploadTargetPath(basePath: string, relPath: string): string {
  const normalized = relPath.replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '')
  if (!normalized || hasParentTraversalSegment(normalized)) {
    throw Object.assign(new Error('非法路径'), { code: 'BAD_PATH' as const })
  }
  if (hasReservedSegment(normalized) || isUploadStagingPath(normalized)) {
    throw Object.assign(new Error('服务端托管文件不可覆盖'), { code: 'RESERVED' as const })
  }
  return resolveWritableInside(basePath, normalized, { allowSelf: false })
}

export function expectedChunkCount(size: number, chunkSize = CHUNK_SIZE): number {
  if (size <= 0) return 1
  return Math.ceil(size / chunkSize)
}

function purgeExpiredSessions(basePath: string): void {
  const root = stagingRoot(basePath)
  if (!existsSync(root)) return
  const now = Date.now()
  for (const name of readdirSync(root)) {
    if (!isValidUploadId(name)) {
      rmSync(join(root, name), { recursive: true, force: true })
      continue
    }
    const meta = readMeta(basePath, name)
    if (!meta || now - meta.createdAt > SESSION_TTL_MS) {
      rmSync(join(root, name), { recursive: true, force: true })
    }
  }
}

function findResumable(basePath: string, path: string, size: number): UploadSessionMeta | null {
  const root = stagingRoot(basePath)
  if (!existsSync(root)) return null
  for (const name of readdirSync(root)) {
    if (!isValidUploadId(name)) continue
    const meta = readMeta(basePath, name)
    if (!meta) continue
    if (meta.path === path && meta.size === size && Date.now() - meta.createdAt <= SESSION_TTL_MS) {
      return meta
    }
  }
  return null
}

export function initUploadSession(
  basePath: string,
  path: string,
  size: number,
  overwrite: boolean,
): UploadSessionMeta {
  if (size < 0 || size > MAX_FILE_SIZE) {
    throw new Error(`文件大小超出限制（最大 ${MAX_FILE_SIZE} 字节）`)
  }
  assertValidUploadTargetPath(basePath, path)
  purgeExpiredSessions(basePath)

  const existing = findResumable(basePath, path, size)
  if (existing) {
    existing.overwrite = overwrite
    writeMeta(basePath, existing)
    return existing
  }

  const uploadId = randomUUID()
  mkdirSync(sessionDir(basePath, uploadId), { recursive: true })
  const meta: UploadSessionMeta = {
    uploadId,
    path,
    size,
    chunkSize: CHUNK_SIZE,
    overwrite,
    received: [],
    createdAt: Date.now(),
  }
  writeMeta(basePath, meta)
  return meta
}

export function writeUploadChunk(
  basePath: string,
  uploadId: string,
  index: number,
  data: Uint8Array,
): UploadSessionMeta {
  assertValidUploadId(uploadId)
  const meta = readMeta(basePath, uploadId)
  if (!meta) throw new Error('上传会话不存在或已过期')
  const total = expectedChunkCount(meta.size, meta.chunkSize)
  if (!Number.isInteger(index) || index < 0 || index >= total) throw new Error('分片索引无效')

  const expectedLen = index === total - 1
    ? meta.size - meta.chunkSize * (total - 1)
    : meta.chunkSize
  // empty file: one chunk of length 0
  const want = meta.size === 0 ? 0 : expectedLen
  if (data.byteLength !== want) {
    throw new Error(`分片大小不匹配：期望 ${want}，收到 ${data.byteLength}`)
  }

  writeFileSync(partPath(basePath, uploadId, index), data)
  if (!meta.received.includes(index)) {
    meta.received.push(index)
    meta.received.sort((a, b) => a - b)
    writeMeta(basePath, meta)
  }
  return meta
}

function assertNotDirectoryTarget(finalAbs: string): void {
  try {
    const st = lstatSync(finalAbs)
    if (st.isDirectory()) {
      throw Object.assign(new Error('目标路径是已存在的目录，不可覆盖'), { code: 'IS_DIRECTORY' as const })
    }
  } catch (e) {
    const err = e as NodeJS.ErrnoException & { code?: string }
    if (err.code === 'ENOENT') return
    throw e
  }
}

export function completeUploadSession(basePath: string, uploadId: string): string {
  assertValidUploadId(uploadId)
  const meta = readMeta(basePath, uploadId)
  if (!meta) throw new Error('上传会话不存在或已过期')

  const total = expectedChunkCount(meta.size, meta.chunkSize)
  if (meta.received.length !== total) {
    throw new Error(`分片不完整：${meta.received.length}/${total}`)
  }
  for (let i = 0; i < total; i++) {
    if (!meta.received.includes(i)) throw new Error(`缺少分片 ${i}`)
  }

  // 落盘前再次强制校验 meta.path，防止磁盘 meta.json 被外部篡改导致越界覆写
  const finalAbs = assertValidUploadTargetPath(basePath, meta.path)
  if (existsSync(finalAbs) && !meta.overwrite) {
    throw Object.assign(new Error('文件已存在'), { code: 'EXISTS' as const })
  }
  assertNotDirectoryTarget(finalAbs)

  mkdirSync(dirname(finalAbs), { recursive: true })
  const tmpAbs = `${finalAbs}.vmd-uploading.${uploadId.slice(0, 8)}`
  const fd = openSync(tmpAbs, 'w')
  try {
    for (let i = 0; i < total; i++) {
      const buf = readFileSync(partPath(basePath, uploadId, i))
      writeSync(fd, buf)
    }
    const st = fstatSync(fd)
    if (st.size !== meta.size) {
      throw new Error(`组装后大小不符：期望 ${meta.size}，实际 ${st.size}`)
    }
  } catch (e) {
    try { closeSync(fd) } catch { /* ignore */ }
    try { rmSync(tmpAbs, { force: true }) } catch { /* ignore */ }
    throw e
  }
  closeSync(fd)

  try {
    renameSync(tmpAbs, finalAbs)
  } catch (e) {
    try { rmSync(tmpAbs, { force: true }) } catch { /* ignore */ }
    throw e
  }
  rmSync(sessionDir(basePath, uploadId), { recursive: true, force: true })
  return meta.path
}

export function deleteUploadSession(basePath: string, uploadId: string): void {
  const dir = sessionDir(basePath, uploadId)
  if (existsSync(dir)) rmSync(dir, { recursive: true, force: true })
}

export function writeSingleUpload(
  basePath: string,
  relPath: string,
  data: Uint8Array,
  overwrite: boolean,
): string {
  if (data.byteLength > MAX_FILE_SIZE) {
    throw new Error(`文件大小超出限制（最大 ${MAX_FILE_SIZE} 字节）`)
  }
  const finalAbs = assertValidUploadTargetPath(basePath, relPath)
  if (existsSync(finalAbs) && !overwrite) {
    throw Object.assign(new Error('文件已存在'), { code: 'EXISTS' as const })
  }
  assertNotDirectoryTarget(finalAbs)
  mkdirSync(dirname(finalAbs), { recursive: true })
  const tmpAbs = `${finalAbs}.vmd-uploading.${randomUUID().slice(0, 8)}`
  try {
    writeFileSync(tmpAbs, data)
    renameSync(tmpAbs, finalAbs)
  } catch (e) {
    try { rmSync(tmpAbs, { force: true }) } catch { /* ignore */ }
    throw e
  }
  return relPath
}
