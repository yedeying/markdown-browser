import { useEffect, useState } from 'preact/hooks'
import type { FileNode } from '../../types.js'
import type { IconName } from '../components/ui/Icon.js'
import type { MatchPathContext, ResolvedFilePlugin, VmdPlugin } from './types.js'

export function extractExt(nameOrPath: string): string {
  const base = nameOrPath.split('/').pop() ?? nameOrPath
  const dot = base.lastIndexOf('.')
  if (dot <= 0) return ''
  return base.slice(dot).toLowerCase()
}

export class PluginRegistry {
  private plugins: VmdPlugin<any>[] = []
  private version = 0
  private listeners = new Set<() => void>()

  private notify() {
    this.version++
    for (const fn of this.listeners) fn()
  }

  getVersion(): number {
    return this.version
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }

  register(plugin: VmdPlugin<any>, opts?: { external?: boolean }): void {
    if (!plugin || typeof plugin.id !== 'string' || !plugin.id.trim()) return
    if (plugin.target !== 'file' && plugin.target !== 'folder') return
    if (typeof plugin.matchPath !== 'function') return

    // 禁止外部插件以相同 ID 静默劫持内置插件
    if (opts?.external && plugin.id.startsWith('builtin.')) {
      console.warn(`[vmd:plugin] Refused external plugin attempting to override builtin id "${plugin.id}"`)
      return
    }

    const safePriority = Number.isFinite(plugin.priority) ? plugin.priority : 0
    const normalized: VmdPlugin<any> = safePriority === plugin.priority
      ? plugin
      : { ...plugin, priority: safePriority }

    const idx = this.plugins.findIndex((p) => p.id === normalized.id)
    if (idx >= 0) {
      if (opts?.external && this.plugins[idx].id.startsWith('builtin.')) return
      this.plugins[idx] = normalized
    } else {
      this.plugins.push(normalized)
    }
    this.plugins.sort((a, b) => b.priority - a.priority)
    this.notify()
  }

  unregister(id: string): void {
    const before = this.plugins.length
    this.plugins = this.plugins.filter((p) => p.id !== id)
    if (this.plugins.length !== before) this.notify()
  }

  getAll(): ReadonlyArray<VmdPlugin<any>> {
    return this.plugins
  }

  getById(id: string): VmdPlugin<any> | undefined {
    return this.plugins.find((p) => p.id === id)
  }

  private safeMatchPath(plugin: VmdPlugin<any>, ctx: MatchPathContext): boolean {
    try {
      return Boolean(plugin.matchPath(ctx))
    } catch (err) {
      console.error(`[vmd:plugin] ${plugin.id} matchPath failed:`, err)
      return false
    }
  }

  /** 阶段 1：按路径初筛文件插件（零 IO，供文件树图标与是否读取正文使用） */
  matchFileByPath(path: string): VmdPlugin<any> | null {
    const name = path.split('/').pop() ?? path
    const ctx: MatchPathContext = { path, name, ext: extractExt(name), isFolder: false }
    for (const plugin of this.plugins) {
      if (plugin.target !== 'file') continue
      if (this.safeMatchPath(plugin, ctx)) return plugin
    }
    return null
  }

  /**
   * 判断该路径是否需要走 /api/file/* 拉取文本正文：
   * - 按优先级检查命中的确定性插件（无 sniffAndParse）；若命中 requiresContent=false 返回 false。
   * - 若先命中宽泛 sniffAndParse 插件，仅当下面没有 requiresContent=false 媒体插件时才需要拉文本。
   */
  requiresContentForPath(path: string): boolean {
    const name = path.split('/').pop() ?? path
    const ctx: MatchPathContext = { path, name, ext: extractExt(name), isFolder: false }
    for (const plugin of this.plugins) {
      if (plugin.target !== 'file') continue
      if (!this.safeMatchPath(plugin, ctx)) continue
      if (plugin.requiresContent === false) return false
      if (!plugin.sniffAndParse) return true
    }
    return true
  }

  /** 阶段 1 + 2：结合路径与内容按优先级解析最终生效的文件插件 */
  resolveFile(path: string, content: string | null, opts?: { compact?: boolean }): ResolvedFilePlugin | null {
    const name = path.split('/').pop() ?? path
    const pathCtx: MatchPathContext = { path, name, ext: extractExt(name), isFolder: false }

    for (const plugin of this.plugins) {
      if (plugin.target !== 'file') continue
      if (!this.safeMatchPath(plugin, pathCtx)) continue

      if (plugin.sniffAndParse) {
        if (content === null) continue
        try {
          const parsed = plugin.sniffAndParse({ path, name, content, compact: opts?.compact })
          if (parsed !== null && parsed !== undefined) {
            return { plugin, parsed }
          }
        } catch (err) {
          console.error(`[vmd:plugin] ${plugin.id} sniffAndParse failed:`, err)
        }
        continue
      }

      return { plugin, parsed: null }
    }
    return null
  }

  /** 解析命中当前文件夹的插件（如含 index.html 的静态站点预览） */
  resolveFolder(node: FileNode | null): VmdPlugin<any> | null {
    if (!node || node.type !== 'folder') return null
    const ctx: MatchPathContext = {
      path: node.path,
      name: node.name,
      ext: '',
      isFolder: true,
      children: node.children,
    }
    for (const plugin of this.plugins) {
      if (plugin.target !== 'folder') continue
      if (this.safeMatchPath(plugin, ctx)) return plugin
    }
    return null
  }

  /** 文件树图标：优先采用最高优先级命中插件的 icon */
  getIconForFile(name: string): IconName | null {
    const plugin = this.matchFileByPath(name)
    return plugin?.icon ?? null
  }

  /** 收集所有声明了可配置设置项的插件（供 SettingsDialog 动态渲染） */
  getPluginsWithSettings(): VmdPlugin<any>[] {
    return this.plugins.filter((p) => Array.isArray(p.settings) && p.settings.length > 0)
  }
}

export const pluginRegistry = new PluginRegistry()

/** 订阅插件注册表变更（外部插件异步加载完成后自动触发宿主重渲染） */
export function usePluginsVersion(): number {
  const [v, setV] = useState(() => pluginRegistry.getVersion())
  useEffect(() => pluginRegistry.subscribe(() => setV(pluginRegistry.getVersion())), [])
  return v
}
