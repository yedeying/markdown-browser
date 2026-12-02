import sharp from 'sharp'

/**
 * 图片转码：把本地 PNG/JPG/WebP/HEIC 按客户端能力输出为 AVIF/WebP/JPEG，
 * 并按需缩放。
 *
 * 内存与可靠性防护：
 *  - 并发上限 TRANSFORM_MAX_CONCURRENCY = 6，排队队列上限 MAX_QUEUE_LENGTH = 64
 *  - singleflight 去重：同一缓存键并发冷请求共享同一次转码
 *  - LRU 缓存同时受条数（96）与总字节数（128MB）双上限约束
 *  - 像素炸弹上限 MAX_INPUT_PIXELS = 80MP；HEIC 解码采用零拷贝 Buffer 视图
 *  - 自动 EXIF `.rotate()` 与 `toBuffer({ resolveWithObject: true })` 单次解析
 */

export type OutputFormat = 'avif' | 'webp' | 'jpeg'
export interface AcceptEntry { type: string; q: number }

export const JPEG_MIME = 'image/jpeg'
export const WEBP_MIME = 'image/webp'
export const AVIF_MIME = 'image/avif'

export const ALLOWED_FMT = new Set(['avif', 'webp', 'jpeg', 'png'])

/** 服务端在「仅指定 fmt、未指定 w」时的缩放上限 */
export const DEFAULT_MAX_WIDTH = 1600

/** LRU 缓存双上限：条数 + 总字节数（128MB） */
const MAX_CACHE_ENTRIES = 96
const MAX_CACHE_BYTES = 128 * 1024 * 1024

/** 并发转码与排队队列硬上限 */
export const TRANSFORM_MAX_CONCURRENCY = 6
const MAX_QUEUE_LENGTH = 64

/** 单图最大像素数（8000 万像素），防御像素炸弹 OOM */
const MAX_INPUT_PIXELS = 80_000_000

/** 宽度量化步长，降低任意 ?w=1..4096 穿透缓存与 CPU DoS 风险 */
const WIDTH_BUCKETS = [160, 240, 320, 400, 480, 600, 640, 800, 960, 1200, 1600, 2048, 3072, 4096]

// ---------------------------------------------------------------------------
// 解析
// ---------------------------------------------------------------------------

export function parseAccept(header: string | undefined): AcceptEntry[] {
  if (!header) return []
  const entries: AcceptEntry[] = []
  for (const part of header.split(',')) {
    const segs = part.trim().split(';')
    const type = segs[0].trim().toLowerCase()
    if (!type) continue
    let q = 1
    for (let i = 1; i < segs.length; i++) {
      const m = segs[i].trim().match(/^q\s*=\s*([0-9.]+)$/i)
      if (m) {
        const v = parseFloat(m[1])
        if (!Number.isNaN(v)) q = v
      }
    }
    entries.push({ type, q })
  }
  return entries.sort((a, b) => b.q - a.q)
}

export function pickOutputFormat(acceptHeader: string | undefined): OutputFormat {
  const parsed = parseAccept(acceptHeader)
  const wanted = parsed.filter(e => e.q > 0)
  const accepts = (t: string) => wanted.some(e => e.type === t)
  const acceptsAny = accepts('*/*') || accepts('image/*')
  if (accepts('image/avif')) return 'avif'
  if (accepts('image/webp')) return 'webp'
  if (accepts('image/jpeg') || !acceptsAny) return 'jpeg'
  return 'webp'
}

export function normalizeFmtParam(raw: string | undefined): OutputFormat | null {
  if (!raw) return null
  const v = raw.toLowerCase()
  if (v === 'avif') return 'avif'
  if (v === 'webp') return 'webp'
  if (v === 'jpeg' || v === 'jpg') return 'jpeg'
  return null
}

/** 缩放宽度参数：0 / 非法 → 不缩放；向上吸附到标准档位防止任意宽度穿透缓存 */
export function normalizeWidthParam(raw: string | undefined): number {
  if (!raw) return 0
  const v = Math.round(Number(raw))
  if (!Number.isFinite(v) || v <= 0) return 0
  const clamped = Math.min(v, 4096)
  for (const b of WIDTH_BUCKETS) {
    if (clamped <= b) return b
  }
  return 4096
}

export function isTranscodable(ext: string): boolean {
  const e = ext.toLowerCase()
  return (
    e === '.png' || e === '.jpg' || e === '.jpeg' || e === '.webp' ||
    e === '.heic' || e === '.heif'
  )
}

export function mustTranscodeForBrowser(ext: string): boolean {
  const e = ext.toLowerCase()
  return e === '.heic' || e === '.heif'
}

export function optionalImageTransformEnabled(): boolean {
  const raw = process.env.VMD_IMAGE_TRANSFORM?.trim().toLowerCase()
  if (raw === '0' || raw === 'false' || raw === 'off') return false
  if (raw === '1' || raw === 'true' || raw === 'on') return true
  return process.env.DOCKER_CONTAINER !== 'true' && !process.env.KUBERNETES_SERVICE_HOST
}

export function transformMaxWidth(ext: string, explicitW: number): number {
  if (explicitW > 0) return explicitW
  if (mustTranscodeForBrowser(ext)) return 0
  return DEFAULT_MAX_WIDTH
}

export function shouldTransformAsset(
  ext: string,
  explicitFmt: OutputFormat | null,
  explicitW: number,
): boolean {
  if (mustTranscodeForBrowser(ext)) return true
  if (!optionalImageTransformEnabled()) return false
  return explicitFmt !== null || explicitW > 0
}

export function fmtForExt(ext: string, requested: OutputFormat): OutputFormat {
  const e = ext.toLowerCase()
  if (e === '.jpg' || e === '.jpeg') {
    return requested === 'avif' || requested === 'webp' ? requested : 'jpeg'
  }
  return requested
}

// ---------------------------------------------------------------------------
// 缓存与并发
// ---------------------------------------------------------------------------

interface TransformOptions {
  data: Buffer
  ext: string
  fmt: OutputFormat
  maxWidth?: number
  mtimeMs?: number
  signal?: AbortSignal
}

export interface TransformResult {
  data: Buffer
  contentType: string
  passthrough: boolean
  info: { width: number; height: number; format: string }
}

const mimeFor = (fmt: OutputFormat): string =>
  fmt === 'avif' ? AVIF_MIME : fmt === 'webp' ? WEBP_MIME : JPEG_MIME

interface CachedImage {
  data: Buffer
  width: number
  height: number
}

/** 带总字节数与条目数双上限的 LRU */
class ByteBoundedLRU {
  private map = new Map<string, CachedImage>()
  private totalBytes = 0

  constructor(private maxEntries: number, private maxBytes: number) {}

  get(key: string): CachedImage | undefined {
    const v = this.map.get(key)
    if (v === undefined) return undefined
    this.map.delete(key)
    this.map.set(key, v)
    return v
  }

  set(key: string, value: CachedImage): void {
    // 单个结果超过总上限一半就不缓存，避免把热缓存全部挤空
    if (value.data.byteLength > this.maxBytes / 2) return
    const existing = this.map.get(key)
    if (existing) {
      this.totalBytes -= existing.data.byteLength
      this.map.delete(key)
    }
    this.map.set(key, value)
    this.totalBytes += value.data.byteLength

    while (this.map.size > this.maxEntries || this.totalBytes > this.maxBytes) {
      const oldestKey = this.map.keys().next().value
      if (oldestKey === undefined) break
      const oldest = this.map.get(oldestKey)
      if (oldest) this.totalBytes -= oldest.data.byteLength
      this.map.delete(oldestKey)
    }
  }
}

const cache = new ByteBoundedLRU(MAX_CACHE_ENTRIES, MAX_CACHE_BYTES)
const inflightByKey = new Map<string, Promise<TransformResult>>()

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new DOMException('Aborted', 'AbortError')
  }
}

let inFlight = 0
const queue: Array<() => void> = []

export async function withConcurrency<T>(
  task: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  throwIfAborted(signal)

  if (inFlight >= TRANSFORM_MAX_CONCURRENCY) {
    if (queue.length >= MAX_QUEUE_LENGTH) {
      throw new Error('Image transform queue saturated')
    }
    await new Promise<void>((resolve, reject) => {
      const entry = () => {
        cleanup()
        resolve()
      }
      const onAbort = () => {
        const idx = queue.indexOf(entry)
        if (idx >= 0) queue.splice(idx, 1)
        cleanup()
        reject(new DOMException('Aborted', 'AbortError'))
      }
      const cleanup = () => signal?.removeEventListener('abort', onAbort)
      queue.push(entry)
      signal?.addEventListener('abort', onAbort, { once: true })
      if (signal?.aborted) onAbort()
    })
  }

  throwIfAborted(signal)
  inFlight++
  try {
    throwIfAborted(signal)
    return await task()
  } finally {
    inFlight--
    queue.shift()?.()
  }
}

/** 等待共享 singleflight Promise，同时响应当前调用方的 AbortSignal */
function awaitWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise
  if (signal.aborted) return Promise.reject(new DOMException('Aborted', 'AbortError'))
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new DOMException('Aborted', 'AbortError'))
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (v) => {
        signal.removeEventListener('abort', onAbort)
        resolve(v)
      },
      (e) => {
        signal.removeEventListener('abort', onAbort)
        reject(e)
      },
    )
  })
}

export async function transformImage(opts: TransformOptions): Promise<TransformResult> {
  const ext = opts.ext.toLowerCase()
  if (!isTranscodable(ext)) {
    return passthroughResult(opts.data, ext)
  }

  const fmt = fmtForExt(ext, opts.fmt)
  const maxWidth = opts.maxWidth ?? 0
  const cacheKey = [
    ext,
    fmt,
    maxWidth,
    opts.mtimeMs ?? 0,
    opts.data.length,
    opts.data.subarray(0, 32).toString('hex'),
    opts.data.subarray(-32).toString('hex'),
  ].join('|')

  const cached = cache.get(cacheKey)
  if (cached) {
    return {
      data: cached.data,
      contentType: mimeFor(fmt),
      passthrough: false,
      info: { width: cached.width, height: cached.height, format: fmt },
    }
  }

  const shared = inflightByKey.get(cacheKey)
  if (shared) {
    return awaitWithSignal(shared, opts.signal)
  }

  const work = withConcurrency(async () => {
    throwIfAborted(opts.signal)
    try {
      return await encodeWithSharp(opts.data, ext, fmt, maxWidth, cacheKey)
    } catch (e) {
      if (e instanceof DOMException && e.name === 'AbortError') throw e
      if (!mustTranscodeForBrowser(ext)) {
        return passthroughResult(opts.data, ext)
      }
      try {
        throwIfAborted(opts.signal)
        const raw = await decodeHeicToRgba(opts.data)
        throwIfAborted(opts.signal)
        return await encodeRawRgba(raw, fmt, maxWidth, cacheKey)
      } catch (fallbackErr) {
        if (fallbackErr instanceof DOMException && fallbackErr.name === 'AbortError') {
          throw fallbackErr
        }
        throw e
      }
    }
  }, opts.signal)

  inflightByKey.set(cacheKey, work)
  work.finally(() => {
    if (inflightByKey.get(cacheKey) === work) {
      inflightByKey.delete(cacheKey)
    }
  }).catch(() => {})

  return work
}

interface RgbaFrame {
  width: number
  height: number
  data: Uint8Array
}

async function decodeHeicToRgba(data: Buffer): Promise<RgbaFrame> {
  const { default: decodeHeic } = await import('heic-decode')
  const decoded = await decodeHeic({ buffer: data })
  if (
    !Number.isFinite(decoded.width) ||
    !Number.isFinite(decoded.height) ||
    decoded.width <= 0 ||
    decoded.height <= 0 ||
    decoded.width * decoded.height > MAX_INPUT_PIXELS
  ) {
    throw new Error('Image dimensions exceed pixel limit')
  }
  // 零拷贝包装，避免整帧 RGBA 内存翻倍
  const rawBytes = decoded.data instanceof Uint8Array
    ? decoded.data
    : new Uint8Array(decoded.data as ArrayBuffer)
  return {
    width: decoded.width,
    height: decoded.height,
    data: rawBytes,
  }
}

async function encodeRawRgba(
  raw: RgbaFrame,
  fmt: OutputFormat,
  maxWidth: number,
  cacheKey: string,
): Promise<TransformResult> {
  const rawBuf = Buffer.from(raw.data.buffer, raw.data.byteOffset, raw.data.byteLength)
  let img = sharp(rawBuf, {
    limitInputPixels: MAX_INPUT_PIXELS,
    raw: { width: raw.width, height: raw.height, channels: 4 },
  })
  if (maxWidth > 0 && raw.width > maxWidth) {
    img = img.resize({ width: maxWidth, withoutEnlargement: true, fit: 'inside' })
  }
  const { data: out, info } = await encodeSharpPipeline(img, fmt, maxWidth)
  const w = info.width ?? raw.width
  const h = info.height ?? raw.height
  cache.set(cacheKey, { data: out, width: w, height: h })
  return {
    data: out,
    contentType: mimeFor(fmt),
    passthrough: false,
    info: { width: w, height: h, format: fmt },
  }
}

async function encodeWithSharp(
  data: Buffer,
  ext: string,
  fmt: OutputFormat,
  maxWidth: number,
  cacheKey: string,
): Promise<TransformResult> {
  const img = sharp(data, { limitInputPixels: MAX_INPUT_PIXELS })
  const meta = await img.metadata()
  const width = meta.width ?? 0
  const height = meta.height ?? 0
  if (width * height > MAX_INPUT_PIXELS) {
    throw new Error('Image dimensions exceed pixel limit')
  }
  if (meta.format === 'svg') {
    const passthrough = passthroughResult(data, ext)
    passthrough.info.format = 'svg'
    return passthrough
  }
  if (meta.format === 'gif') {
    const passthrough = passthroughResult(data, ext)
    passthrough.info.format = 'gif'
    return passthrough
  }

  // 自动纠正手机照片 EXIF 方向
  let pipeline = img.rotate()
  const orientedWidth = (meta.orientation ?? 1) >= 5 ? height : width
  if (maxWidth > 0 && orientedWidth > maxWidth) {
    pipeline = pipeline.resize({ width: maxWidth, withoutEnlargement: true, fit: 'inside' })
  }

  const { data: out, info } = await encodeSharpPipeline(pipeline, fmt, maxWidth)
  const w = info.width ?? width
  const h = info.height ?? height
  cache.set(cacheKey, { data: out, width: w, height: h })
  return {
    data: out,
    contentType: mimeFor(fmt),
    passthrough: false,
    info: { width: w, height: h, format: fmt },
  }
}

async function encodeSharpPipeline(
  img: ReturnType<typeof sharp>,
  fmt: OutputFormat,
  maxWidth: number,
): Promise<{ data: Buffer; info: { width?: number; height?: number } }> {
  if (fmt === 'avif') {
    const effort = maxWidth > 0 && maxWidth <= 800 ? 2 : 4
    return img.avif({ quality: 60, effort }).toBuffer({ resolveWithObject: true })
  }
  if (fmt === 'webp') {
    return img.webp({ quality: maxWidth > 0 && maxWidth <= 800 ? 72 : 80 }).toBuffer({ resolveWithObject: true })
  }
  return img.jpeg({ quality: 80, mozjpeg: true }).toBuffer({ resolveWithObject: true })
}

function passthroughResult(data: Buffer, ext: string): TransformResult {
  const mime: Record<string, string> = {
    '.gif': 'image/gif',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
    '.avif': 'image/avif',
    '.heic': 'image/heic',
    '.heif': 'image/heif',
    '.pdf': 'application/pdf',
    '.zip': 'application/zip',
  }
  return {
    data,
    contentType: mime[ext] ?? 'application/octet-stream',
    passthrough: true,
    info: { width: 0, height: 0, format: ext.replace('.', '') },
  }
}

export const NON_TRANSCODABLE_IMAGE_EXTS = new Set(['.gif', '.svg', '.ico', '.bmp', '.avif'])
