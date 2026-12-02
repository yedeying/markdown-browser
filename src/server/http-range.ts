/** Parse `Range: bytes=START-END` for single-range video/asset responses. */
import { createReadStream, statSync } from 'fs'
import { Readable } from 'node:stream'

export interface ByteRange {
  start: number
  end: number
}

export type StrictRangeResult =
  | { kind: 'none' }
  | { kind: 'ok'; range: ByteRange }
  | { kind: 'unsatisfiable' }

export function parseBytesRangeStrict(
  header: string | undefined,
  size: number,
): StrictRangeResult {
  if (!header) return { kind: 'none' }
  if (size <= 0) return { kind: 'unsatisfiable' }
  const m = /^bytes=(\d*)-(\d*)$/i.exec(header.trim())
  if (!m) return { kind: 'unsatisfiable' }
  const startRaw = m[1]
  const endRaw = m[2]
  if (startRaw === '' && endRaw === '') return { kind: 'unsatisfiable' }

  let start: number
  let end: number
  if (startRaw === '') {
    // bytes=-N → last N bytes
    const suffix = Number(endRaw)
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return { kind: 'unsatisfiable' }
    start = Math.max(0, size - suffix)
    end = size - 1
  } else {
    start = Number(startRaw)
    end = endRaw === '' ? size - 1 : Number(endRaw)
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) {
      return { kind: 'unsatisfiable' }
    }
  }

  if (start < 0 || end < start || start >= size) return { kind: 'unsatisfiable' }
  end = Math.min(end, size - 1)
  return { kind: 'ok', range: { start, end } }
}

export function parseBytesRange(
  header: string | undefined,
  size: number,
): ByteRange | null {
  const res = parseBytesRangeStrict(header, size)
  return res.kind === 'ok' ? res.range : null
}

/**
 * 统一的 Bun.file 流式 HTTP Range 响应（支持 200 / 206 / 416），
 * 供 dir / single / share 视频与大文件资源复用，避免 readFileSync OOM。
 */
export function createRangeFileResponse(
  filePath: string,
  contentType: string,
  rangeHeader: string | undefined,
  extraHeaders: Record<string, string> = {},
): Response {
  const size = statSync(filePath).size
  const file = Bun.file(filePath)
  const headers = new Headers({
    'Content-Type': contentType,
    'Cache-Control': 'public, max-age=3600',
    'Accept-Ranges': 'bytes',
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders,
  })

  const parsed = parseBytesRangeStrict(rangeHeader, size)
  if (parsed.kind === 'unsatisfiable') {
    headers.set('Content-Range', `bytes */${size}`)
    return new Response(null, { status: 416, headers })
  }
  if (parsed.kind === 'ok') {
    const { start, end } = parsed.range
    const length = end - start + 1
    headers.set('Content-Range', `bytes ${start}-${end}/${size}`)
    headers.set('Content-Length', String(length))
    // 使用 createReadStream({ start, end }) 转 Web Stream，避免 Bun.file().slice() 在部分 Response 路径下未精确截断的问题
    const rangeStream = Readable.toWeb(createReadStream(filePath, { start, end })) as ReadableStream<Uint8Array>
    return new Response(rangeStream, { status: 206, headers })
  }

  headers.set('Content-Length', String(size))
  return new Response(file, { status: 200, headers })
}
