/**
 * 视频封面：浏览器对 HEVC/MOV 常截出黑帧，改为服务端取帧。
 * 优先 macOS qlmanage（系统自带），其次 PATH 里的 ffmpeg。
 *
 * 可靠性防护：
 * - 并发上限（3）+ 队列上限（32）+ singleflight 去重，防止瀑布流并发打满 CPU/IO
 * - 15s 硬超时 + SIGTERM 后 2s SIGKILL 兜底，stderr 上限 16KB
 * - ffmpeg 加 -nostdin/-loglevel error/-protocol_whitelist file 与 file: 前缀，
 *   并在 -ss 1 失败时自动回退 -ss 0（兼容 <1s 短视频）
 */
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { spawn } from 'node:child_process'
import sharp from 'sharp'

export type VideoPosterResult = {
  data: Buffer
  contentType: string
  width: number
  height: number
}

type CacheEntry = { data: Buffer; contentType: string; width: number; height: number; mtimeMs: number }

const MAX_CACHE = 64
const MAX_CONCURRENCY = 3
const MAX_QUEUE = 32
const CMD_TIMEOUT_MS = 15_000
const KILL_GRACE_MS = 2_000
const MAX_STDERR_BYTES = 16 * 1024
const WIDTH_BUCKETS = [200, 320, 400, 480, 640, 800, 1024, 1280]

const cache = new Map<string, CacheEntry>()
const inflight = new Map<string, Promise<VideoPosterResult | null>>()

let activeCount = 0
const waitQueue: Array<() => void> = []

function normalizePosterWidth(raw?: number): number {
  const clamped = Math.max(64, Math.min(Math.round(raw ?? 400), 1280))
  for (const b of WIDTH_BUCKETS) {
    if (clamped <= b) return b
  }
  return 1280
}

function cacheGet(key: string, mtimeMs: number): CacheEntry | null {
  const hit = cache.get(key)
  if (!hit) return null
  if (hit.mtimeMs !== mtimeMs) {
    cache.delete(key)
    return null
  }
  cache.delete(key)
  cache.set(key, hit)
  return hit
}

function cacheSet(key: string, entry: CacheEntry): void {
  if (cache.has(key)) cache.delete(key)
  cache.set(key, entry)
  while (cache.size > MAX_CACHE) {
    const oldest = cache.keys().next().value
    if (oldest === undefined) break
    cache.delete(oldest)
  }
}

async function withPosterConcurrency<T>(task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError')
  if (activeCount >= MAX_CONCURRENCY) {
    if (waitQueue.length >= MAX_QUEUE) {
      throw new Error('Video poster queue saturated')
    }
    await new Promise<void>((resolve, reject) => {
      const entry = () => {
        cleanup()
        resolve()
      }
      const onAbort = () => {
        const idx = waitQueue.indexOf(entry)
        if (idx >= 0) waitQueue.splice(idx, 1)
        cleanup()
        reject(new DOMException('Aborted', 'AbortError'))
      }
      const cleanup = () => signal?.removeEventListener('abort', onAbort)
      waitQueue.push(entry)
      signal?.addEventListener('abort', onAbort, { once: true })
      if (signal?.aborted) onAbort()
    })
  }
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError')
  activeCount++
  try {
    return await task()
  } finally {
    activeCount--
    waitQueue.shift()?.()
  }
}

function runCmd(
  cmd: string,
  args: string[],
  signal?: AbortSignal,
  timeoutMs = CMD_TIMEOUT_MS,
): Promise<{ code: number; stderr: string }> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Aborted', 'AbortError'))
      return
    }
    const child = spawn(cmd, args, { stdio: ['ignore', 'ignore', 'pipe'] })
    let stderr = ''
    let settled = false
    let killTimer: ReturnType<typeof setTimeout> | null = null

    const forceKillLater = () => {
      try { child.kill('SIGTERM') } catch { /* ignore */ }
      killTimer = setTimeout(() => {
        try { child.kill('SIGKILL') } catch { /* ignore */ }
      }, KILL_GRACE_MS)
      killTimer.unref?.()
    }

    const cleanup = () => {
      clearTimeout(timeoutTimer)
      if (killTimer) clearTimeout(killTimer)
      signal?.removeEventListener('abort', onAbort)
    }

    const timeoutTimer = setTimeout(() => {
      if (settled) return
      settled = true
      forceKillLater()
      cleanup()
      reject(new Error(`${cmd} timed out after ${timeoutMs}ms`))
    }, timeoutMs)
    timeoutTimer.unref?.()

    const onAbort = () => {
      if (settled) return
      settled = true
      forceKillLater()
      cleanup()
      reject(new DOMException('Aborted', 'AbortError'))
    }

    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderr.length < MAX_STDERR_BYTES) {
        stderr += chunk.toString('utf8').slice(0, MAX_STDERR_BYTES - stderr.length)
      }
    })

    signal?.addEventListener('abort', onAbort, { once: true })
    child.on('error', (err) => {
      if (settled) return
      settled = true
      cleanup()
      reject(err)
    })
    child.on('close', (code) => {
      if (settled) return
      settled = true
      cleanup()
      resolve({ code: code ?? 1, stderr })
    })
  })
}

async function viaQlmanage(
  filePath: string,
  size: number,
  signal?: AbortSignal,
): Promise<Buffer | null> {
  if (process.platform !== 'darwin') return null
  const dir = await mkdtemp(join(tmpdir(), 'vmd-poster-'))
  try {
    const { code } = await runCmd('qlmanage', ['-t', '-s', String(size), '-o', dir, '--', filePath], signal)
    if (code !== 0) return null
    const outName = `${basename(filePath)}.png`
    const outPath = join(dir, outName)
    try {
      return await readFile(outPath)
    } catch {
      const { readdirSync } = await import('node:fs')
      const png = readdirSync(dir).find((n) => n.toLowerCase().endsWith('.png'))
      if (!png) return null
      return await readFile(join(dir, png))
    }
  } catch (e) {
    if (e instanceof DOMException && e.name === 'AbortError') throw e
    return null
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

async function runFfmpegAt(
  filePath: string,
  size: number,
  seekSec: string,
  outPath: string,
  signal?: AbortSignal,
): Promise<Buffer | null> {
  const { code } = await runCmd(
    'ffmpeg',
    [
      '-nostdin',
      '-loglevel', 'error',
      '-y',
      '-ss', seekSec,
      '-protocol_whitelist', 'file',
      '-i', `file:${filePath}`,
      '-frames:v', '1',
      '-vf', `scale=${size}:-2`,
      '-q:v', '3',
      outPath,
    ],
    signal,
  )
  if (code !== 0) return null
  try {
    return await readFile(outPath)
  } catch {
    return null
  }
}

async function viaFfmpeg(
  filePath: string,
  size: number,
  signal?: AbortSignal,
): Promise<Buffer | null> {
  const dir = await mkdtemp(join(tmpdir(), 'vmd-poster-ff-'))
  const outPath = join(dir, 'poster.jpg')
  try {
    // 优先取 1s 帧避开片头黑帧；若视频不足 1s 则回退 0s 帧
    const atOne = await runFfmpegAt(filePath, size, '1', outPath, signal)
    if (atOne && atOne.byteLength > 0) return atOne
    return await runFfmpegAt(filePath, size, '0', outPath, signal)
  } catch (e) {
    if (e instanceof DOMException && e.name === 'AbortError') throw e
    return null
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

/**
 * 生成视频封面（webp）。无可用工具时返回 null。
 */
export async function extractVideoPoster(
  filePath: string,
  opts?: { maxWidth?: number; signal?: AbortSignal },
): Promise<VideoPosterResult | null> {
  const maxWidth = normalizePosterWidth(opts?.maxWidth)
  const st = await stat(filePath)
  const key = `${filePath}|${maxWidth}`
  const hit = cacheGet(key, st.mtimeMs)
  if (hit) {
    return {
      data: hit.data,
      contentType: hit.contentType,
      width: hit.width,
      height: hit.height,
    }
  }

  const existing = inflight.get(key)
  if (existing) {
    return existing
  }

  const work = withPosterConcurrency(async () => {
    const raw =
      (await viaQlmanage(filePath, maxWidth, opts?.signal))
      ?? (await viaFfmpeg(filePath, maxWidth, opts?.signal))
    if (!raw) return null

    const pipeline = sharp(raw).rotate().resize({
      width: maxWidth,
      height: maxWidth,
      fit: 'inside',
      withoutEnlargement: true,
    })
    const { data, info } = await pipeline.webp({ quality: 72 }).toBuffer({ resolveWithObject: true })
    const entry: CacheEntry = {
      data,
      contentType: 'image/webp',
      width: info.width,
      height: info.height,
      mtimeMs: st.mtimeMs,
    }
    cacheSet(key, entry)
    return {
      data: entry.data,
      contentType: entry.contentType,
      width: entry.width,
      height: entry.height,
    }
  }, opts?.signal)

  inflight.set(key, work)
  work.finally(() => {
    if (inflight.get(key) === work) inflight.delete(key)
  }).catch(() => {})

  return work
}

/** 测试用：清空封面缓存 */
export function clearVideoPosterCache(): void {
  cache.clear()
}
