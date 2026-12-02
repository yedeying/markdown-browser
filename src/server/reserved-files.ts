/**
 * 服务端托管的状态文件与目录
 *
 * 这些文件/目录住在被服务的目录里，但它们是服务端状态或运行时代码，不是用户内容：
 * - .vmd-config.json      决定下一次启动的根目录（startupMode / singleMountAlias）
 * - .vmd-config.json.tmp  上面这个文件原子写（tmp + rename）的中间文件，
 *                         抢先写它等于改写配置
 * - .vmd-shares.json      免登录分享令牌
 * - .vmd-upload           分片上传暂存目录（篡改 meta.json 可劫持合并落盘路径）
 * - .vmd-plugins          外部运行时插件目录（可写将导致持久化同源 JS 注入）
 *
 * 通用文件接口（读、写、改名、复制、移动、删除、列表、搜索、下载、分享）必须一律拒绝它们，
 * 否则任何能访问内容接口的客户端都能改写服务端行为或注入代码。
 */
import { lstatSync, readdirSync } from 'fs'
import { join } from 'path'

export const CONFIG_FILENAME = '.vmd-config.json'
export const SHARES_FILENAME = '.vmd-shares.json'
export const UPLOAD_STAGING_DIRNAME = '.vmd-upload'
export const PLUGINS_DIRNAME = '.vmd-plugins'

const RESERVED_FILENAMES = new Set([
  CONFIG_FILENAME,
  `${CONFIG_FILENAME}.tmp`,
  SHARES_FILENAME,
  UPLOAD_STAGING_DIRNAME,
  PLUGINS_DIRNAME,
])

/** 大小写不敏感：macOS / Windows 上 .VMD-Config.JSON / .VMD-UPLOAD 写的是同一个目标 */
export function isReservedFilename(name: string): boolean {
  return RESERVED_FILENAMES.has(name.toLowerCase())
}

/** 路径里任意一段命中保留名就算命中（覆盖子目录里的配置文件和复制/移动的目标目录） */
export function hasReservedSegment(relPath: string): boolean {
  return relPath
    .replace(/\\/g, '/')
    .split('/')
    .some(seg => seg !== '' && isReservedFilename(seg))
}

/**
 * 检查目标目录内部是否包含保留文件/目录（用于拦截对父目录的 delete/rename/move/copy 绕过）。
 * 只做浅/有限深度遍历且不跟随 symlink，避免死循环。
 */
export function directoryContainsReserved(absPath: string, maxDepth = 6): boolean {
  if (maxDepth < 0) return false
  let st: ReturnType<typeof lstatSync>
  try {
    st = lstatSync(absPath)
  } catch {
    return false
  }
  if (!st.isDirectory()) return false

  let entries: string[]
  try {
    entries = readdirSync(absPath)
  } catch {
    return false
  }
  for (const name of entries) {
    if (isReservedFilename(name)) return true
    if (maxDepth > 0) {
      const child = join(absPath, name)
      try {
        if (lstatSync(child).isDirectory() && directoryContainsReserved(child, maxDepth - 1)) {
          return true
        }
      } catch { /* ignore */ }
    }
  }
  return false
}
