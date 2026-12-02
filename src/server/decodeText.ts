/**
 * 将文件字节解码为预览用文本。
 * 顺序：BOM → 严格 UTF-8 → gb18030/gbk（若运行时支持）→ UTF-8 替换 → latin1。
 * 含大量 NUL 的内容仍返回字符串，由客户端 isBinaryContent 拦截。
 */

/** 文本预览单文件最大字节数（20MB），防止百兆日志/未知二进制同步全量读盘 OOM */
export const MAX_TEXT_PREVIEW_BYTES = 20 * 1024 * 1024

export function decodeTextBuffer(buf: Buffer): string {
  if (buf.length === 0) return ''

  // UTF-8 BOM
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return buf.subarray(3).toString('utf-8')
  }
  // UTF-16 LE BOM
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return buf.subarray(2).toString('utf-16le')
  }
  // UTF-16 BE BOM：按偶数字节对交换，避免奇数长度末尾凭空多出一个 0x00 字节
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    const evenBytes = Math.floor((buf.length - 2) / 2) * 2
    const swapped = Buffer.allocUnsafe(evenBytes)
    for (let i = 0; i < evenBytes; i += 2) {
      swapped[i] = buf[i + 3]
      swapped[i + 1] = buf[i + 2]
    }
    return swapped.toString('utf-16le')
  }

  // 严格 UTF-8
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf)
  } catch {
    // continue
  }

  // 常见中文/东亚编码（Bun / 部分 Node 支持）
  for (const enc of ['gb18030', 'gbk', 'shift_jis', 'euc-jp', 'big5'] as const) {
    try {
      return new TextDecoder(enc, { fatal: true }).decode(buf)
    } catch {
      // try next
    }
  }

  // 宽松 UTF-8（替换非法序列）
  try {
    return new TextDecoder('utf-8', { fatal: false }).decode(buf)
  } catch {
    // continue
  }

  // 最后回落：单字节保留全部数据，避免抛错
  return buf.toString('latin1')
}
