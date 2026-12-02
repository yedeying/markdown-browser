/**
 * 目录树缓存（LRU + TTL + 总节点数上限）
 *
 * 作用：避免重复 readdir/stat 大目录；按 mount 分区可整体失效
 * 键：`${scope}:${relativePath}` —— scope 通常是 mount alias 或 basePath
 */
import type { FileNode } from '../types.js'

interface Entry {
  nodes: FileNode[]
  nodeCount: number
  expiresAt: number
  /** 目录本身的 mtimeMs；命中前做 O(1) stat 校验，防止漏事件导致脏缓存 */
  dirMtimeMs?: number
}

function countTreeNodes(nodes: FileNode[]): number {
  let total = 0
  for (const n of nodes) {
    total++
    if (n.children && n.children.length > 0) {
      total += countTreeNodes(n.children)
    }
  }
  return total
}

export class TreeCache {
  private map = new Map<string, Entry>()
  private totalNodes = 0
  private maxEntries: number
  private maxTotalNodes: number
  private ttlMs: number

  constructor(maxEntries = 500, ttlMs = 60_000, maxTotalNodes = 100_000) {
    this.maxEntries = maxEntries
    this.ttlMs = ttlMs
    this.maxTotalNodes = maxTotalNodes
  }

  private key(scope: string, relPath: string): string {
    return `${scope}:${relPath}`
  }

  private deleteKey(k: string): void {
    const existing = this.map.get(k)
    if (!existing) return
    this.totalNodes = Math.max(0, this.totalNodes - existing.nodeCount)
    this.map.delete(k)
  }

  get(scope: string, relPath: string, currentMtimeMs?: number): FileNode[] | null {
    const k = this.key(scope, relPath)
    const entry = this.map.get(k)
    if (!entry) return null
    if (Date.now() > entry.expiresAt) {
      this.deleteKey(k)
      return null
    }
    if (
      currentMtimeMs !== undefined &&
      entry.dirMtimeMs !== undefined &&
      entry.dirMtimeMs !== currentMtimeMs
    ) {
      this.deleteKey(k)
      return null
    }
    // LRU：重新插入到末尾
    this.map.delete(k)
    this.map.set(k, entry)
    return entry.nodes
  }

  set(scope: string, relPath: string, nodes: FileNode[], dirMtimeMs?: number) {
    const nodeCount = countTreeNodes(nodes)
    // 单条超大树（如全盘深度搜索）不缓存，避免直接冲刷全部热缓存或 OOM
    if (nodeCount > this.maxTotalNodes / 2) return

    const k = this.key(scope, relPath)
    this.deleteKey(k)
    this.map.set(k, { nodes, nodeCount, expiresAt: Date.now() + this.ttlMs, dirMtimeMs })
    this.totalNodes += nodeCount

    while (this.map.size > this.maxEntries || this.totalNodes > this.maxTotalNodes) {
      const first = this.map.keys().next().value
      if (!first) break
      this.deleteKey(first)
    }
  }

  /** 失效指定 scope 的全部条目 */
  invalidateScope(scope: string) {
    const prefix = `${scope}:`
    for (const key of Array.from(this.map.keys())) {
      if (key.startsWith(prefix)) this.deleteKey(key)
    }
  }

  /** 失效 scope 下特定路径及其所有祖先（因为祖先的子节点集发生变化） */
  invalidatePath(scope: string, relPath: string) {
    let cur = relPath.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
    while (true) {
      this.deleteKey(this.key(scope, cur))
      if (!cur) break
      const i = cur.lastIndexOf('/')
      cur = i === -1 ? '' : cur.slice(0, i)
    }
  }

  clear() {
    this.map.clear()
    this.totalNodes = 0
  }

  size(): number {
    return this.map.size
  }
}

/** 全局单例（进程范围共享） */
export const treeCache = new TreeCache()
