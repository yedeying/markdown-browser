/** Markdown 本地草稿（localStorage）持久化工具：仅在手动保存后清除，不自动覆盖磁盘文件 */

import { getSharePrefix } from './fsApi.js'

type WinWithMount = { __VMD_CURRENT_MOUNT__?: string }

function getScope(): string {
  const share = getSharePrefix()
  if (share) return share
  const winMount = typeof window !== 'undefined'
    ? (window as unknown as WinWithMount).__VMD_CURRENT_MOUNT__
    : undefined
  const globalMount = (globalThis as unknown as WinWithMount).__VMD_CURRENT_MOUNT__
  return winMount || globalMount || 'default'
}

export function getMdDraftKey(path: string): string {
  return `vmd_md_draft:${getScope()}:${path}`
}

export function getMdDraft(path: string): string | null {
  try {
    return localStorage.getItem(getMdDraftKey(path))
  } catch {
    return null
  }
}

export function setMdDraft(path: string, content: string): void {
  try {
    localStorage.setItem(getMdDraftKey(path), content)
  } catch {
    // 忽略配额溢出或隐私模式禁用错误
  }
}

export function clearMdDraft(path: string): void {
  try {
    localStorage.removeItem(getMdDraftKey(path))
  } catch {
    // ignore
  }
}

export function hasMdDraft(path: string): boolean {
  return getMdDraft(path) !== null
}
