import type { FileNode } from '../../types.js'

/** 在文件树中按相对路径查找对应节点（统一全仓共享实现，消除多处复制） */
export function findNodeByPath(nodes: FileNode[], path: string): FileNode | null {
  for (const node of nodes) {
    if (node.path === path) return node
    if (node.children) {
      const found = findNodeByPath(node.children, path)
      if (found) return found
    }
  }
  return null
}
