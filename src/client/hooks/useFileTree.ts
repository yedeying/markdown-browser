import { useState, useEffect, useCallback, useRef } from 'preact/hooks'
import type { FileNode } from '../../types.js'
import { apiFetch, withHidden, checkDirsMtime } from '../utils/fsApi.js'
import { clientPerfLog, clientPerfTimed } from '../utils/perfLog.js'
import { findNodeByPath } from '../utils/treeNode.js'
import { patchChildren } from '../utils/treePatch.js'

/**
 * 懒加载文件树。
 * 首次加载根目录 1 层；文件夹展开时再按需 fetch 子节点。
 * tree-change SSE 事件携带 affectedPath 时只失效相关子树。
 *
 * showHidden 变化时整棵树重新拉取：服务端列表默认不含点文件，
 * 光靠客户端过滤是拿不到隐藏节点的。
 */
export function useFileTree(showHidden = false) {
  const [tree, setTree] = useState<FileNode[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  // 子层加载失败的路径 → 错误信息（用于文件夹视图显示错误与重试，而不是永久骨架屏）
  const [childErrors, setChildErrors] = useState<Record<string, string>>({})
  // 已加载 children 的路径集合（path='' 代表根）
  const loadedRef = useRef<Set<string>>(new Set())
  const treeRef = useRef<FileNode[]>(tree)
  treeRef.current = tree
  // 正在加载的路径，避免重复请求；resolve 为拉取到的子节点（失败/过期为 null）
  const inflightRef = useRef<Map<string, Promise<FileNode[] | null>>>(new Map())
  /** 每路径世代：晚到的响应不得写回 tree（含与 refresh 并行） */
  const fetchGenRef = useRef<Map<string, number>>(new Map())
  /** 全局刷新世代：showHidden 切换/全量 refresh 时递增，使所有在飞子目录请求全部失效 */
  const epochRef = useRef(0)
  /** 已校验目录的最近一次 mtimeMs（供断线重连 / 切回前台增量补刷） */
  const dirMtimeRef = useRef<Map<string, number>>(new Map())

  /** 拉取指定路径下一层 */
  const fetchLevel = useCallback(async (path: string): Promise<FileNode[]> => {
    const t0 = performance.now()
    const q = path
      ? `/api/files?path=${encodeURIComponent(path)}&depth=0`
      : `/api/files?path=&depth=0`
    const res = await apiFetch(withHidden(q, showHidden))
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const data = await res.json() as FileNode[]
    clientPerfTimed('fetchLevel', performance.now() - t0, {
      path: path || '(root)',
      nodes: data.length,
    })
    return data
  }, [showHidden])

  const bumpGen = (path: string): number => {
    const gen = (fetchGenRef.current.get(path) ?? 0) + 1
    fetchGenRef.current.set(path, gen)
    return gen
  }

  /**
   * 仅拉取指定目录下一层节点（带 inflight 去重），不直接写 tree。
   * 供深链文件夹首屏直出使用，避免等待祖先链加载。
   * 不递增 fetchGen，以免误杀共享祖先上的并发 ensurePathLoaded 请求。
   */
  const fetchDirChildren = useCallback(async (path: string): Promise<FileNode[] | null> => {
    const existing = inflightRef.current.get(path)
    if (existing) return existing

    const epoch = epochRef.current
    let promise!: Promise<FileNode[] | null>
    promise = (async () => {
      try {
        const children = await fetchLevel(path)
        if (epochRef.current !== epoch) return null
        return children
      } catch {
        return null
      } finally {
        if (inflightRef.current.get(path) === promise) {
          inflightRef.current.delete(path)
        }
      }
    })()
    inflightRef.current.set(path, promise)
    return promise
  }, [fetchLevel])

  /**
   * 加载指定路径下一层并合并到 tree；已加载过则不重复。
   * force=true 用于 mkdir/touch/失败重试：使在飞请求过期并重新拉取。
   */
  const loadChildren = useCallback(async (path: string, force = false) => {
    if (!force && loadedRef.current.has(path)) return

    const existing = inflightRef.current.get(path)
    if (existing) {
      await existing
      if (!force) return
      // force：并入的请求可能是 mutation 前的空列表；结束后若仍无在飞则再拉一次
      const again = inflightRef.current.get(path)
      if (again) {
        await again
        return
      }
    } else if (!force && loadedRef.current.has(path)) {
      return
    }

    // 先抬世代，再启动 fetch：任何在飞的旧请求完成时都会被丢弃
    const gen = bumpGen(path)
    const epoch = epochRef.current

    let promise!: Promise<FileNode[] | null>
    promise = (async () => {
      const t0 = performance.now()
      clientPerfLog('loadChildren:start', { path: path || '(root)', force, gen })
      try {
        const children = await fetchLevel(path)
        if (epochRef.current !== epoch || fetchGenRef.current.get(path) !== gen) {
          clientPerfLog('loadChildren:stale', { path: path || '(root)', gen })
          return null
        }
        // 若目标文件夹尚不在 tree 中（如深链竞态早于祖先加载），不标记为已加载，
        // 仍返回 children 供 ensurePathLoaded 复用并自顶向下合并。
        if (path === '' || findNodeByPath(treeRef.current, path)) {
          loadedRef.current.add(path)
        }
        setTree((prev) => {
          if (path !== '' && !findNodeByPath(prev, path)) {
            loadedRef.current.delete(path)
            return prev
          }
          loadedRef.current.add(path)
          return patchChildren(prev, path, children)
        })
        setChildErrors(prev => {
          if (!(path in prev)) return prev
          const next = { ...prev }
          delete next[path]
          return next
        })
        clientPerfTimed('loadChildren:done', performance.now() - t0, {
          path: path || '(root)',
          children: children.length,
        })
        return children
      } catch (e) {
        if (epochRef.current !== epoch || fetchGenRef.current.get(path) !== gen) return null
        // 保留已有结构，但记录错误：调用方（文件夹视图）据此显示错误与重试入口
        setChildErrors(prev => ({ ...prev, [path]: String(e) }))
        clientPerfLog('loadChildren:error', { path: path || '(root)', error: String(e) })
        return null
      } finally {
        if (inflightRef.current.get(path) === promise) {
          inflightRef.current.delete(path)
        }
      }
    })()
    inflightRef.current.set(path, promise)
    await promise
  }, [fetchLevel])

  /** 完整刷新（或按 affectedPath 局部失效） */
  const refresh = useCallback(async (affectedPath?: string) => {
    if (affectedPath !== undefined) {
      // 从未展开过的目录不必拉取——否则 watch 噪音会打爆 /api/files。
      // 若 affected 自身未加载，改刷最近已加载祖先（上传嵌套目录时常见）。
      // 首次加载在飞也算已加载：在飞响应可能早于本次变更，必须重拉。
      // 不得把祖先标成未加载：祖先 children 仍留在 tree 里，列视图不会再懒加载，
      // 之后祖先自身的 tree-change 又会因“未加载”被跳过，只能整页刷新才看得到新文件。
      const isLoaded = (p: string) => loadedRef.current.has(p) || inflightRef.current.has(p)
      let reloadPath = affectedPath
      let shouldReload = isLoaded(affectedPath)
      if (!shouldReload) {
        let cur = affectedPath
        while (cur) {
          const i = cur.lastIndexOf('/')
          cur = i === -1 ? '' : cur.slice(0, i)
          if (isLoaded(cur)) {
            reloadPath = cur
            shouldReload = true
            break
          }
        }
      }
      if (!shouldReload) {
        clientPerfLog('refresh:skip-unloaded', { path: affectedPath || '(root)' })
        return
      }
      // 与 mkdir/touch 后的 force loadChildren 共用通道，避免并行 bumpGen 互标 stale
      await loadChildren(reloadPath, true)
      return
    }
    const epoch = ++epochRef.current
    const gen = bumpGen('')
    loadedRef.current = new Set()
    let rootPromise!: Promise<FileNode[] | null>
    rootPromise = (async () => {
      try {
        setLoading(true)
        const root = await fetchLevel('')
        if (epochRef.current !== epoch || fetchGenRef.current.get('') !== gen) return null
        // 全量根刷新：不保留旧子树（showHidden 切换等）
        setTree(root)
        loadedRef.current.add('')
        setChildErrors({})
        setError(null)
        return root
      } catch (e) {
        if (epochRef.current !== epoch || fetchGenRef.current.get('') !== gen) return null
        setError(String(e))
        return null
      } finally {
        if (epochRef.current === epoch && fetchGenRef.current.get('') === gen) setLoading(false)
        if (inflightRef.current.get('') === rootPromise) {
          inflightRef.current.delete('')
        }
      }
    })()
    inflightRef.current.set('', rootPromise)
    await rootPromise
  }, [fetchLevel, loadChildren])

  useEffect(() => {
    void refresh()
  }, [showHidden])

  /**
   * 深链：并发拉取所有尚未加载的祖先目录并按自顶向下顺序合并到 tree。
   * includeSelf=true 时再加载 path 自身（文件夹视图需要 children）。
   * prefetched 可传入已预取的目录节点，避免重复请求。
   */
  const ensurePathLoaded = useCallback(async (
    fullPath: string,
    includeSelf: boolean,
    prefetched?: Map<string, FileNode[]>,
  ) => {
    const parts = fullPath.split('/').filter(Boolean)
    const last = includeSelf ? parts.length : Math.max(0, parts.length - 1)
    const dirs: string[] = ['']
    for (let i = 0; i < last; i++) {
      dirs.push(parts.slice(0, i + 1).join('/'))
    }

    const fetched = new Map<string, FileNode[]>()
    const gens = new Map<string, number>()
    const epoch = epochRef.current

    if (prefetched) {
      for (const dir of dirs) {
        const nodes = prefetched.get(dir)
        if (nodes) fetched.set(dir, nodes)
      }
    }

    const missing = dirs.filter((d) => !loadedRef.current.has(d) && !fetched.has(d))
    if (missing.length === 0 && fetched.size === 0) return

    if (missing.length > 0) {
      await Promise.all(
        missing.map(async (dir) => {
          const existing = inflightRef.current.get(dir)
          if (existing) {
            const children = await existing
            if (epochRef.current !== epoch) return
            if (children) {
              fetched.set(dir, children)
              return
            }
            if (loadedRef.current.has(dir)) return
            // 在飞请求失败或过期（返回 null），且目标目录仍未加载：回落由本次重新拉取
          }
          const gen = bumpGen(dir)
          gens.set(dir, gen)
          let p!: Promise<FileNode[] | null>
          p = (async () => {
            try {
              const children = await fetchLevel(dir)
              if (epochRef.current === epoch && fetchGenRef.current.get(dir) === gen) {
                fetched.set(dir, children)
                return children
              }
              return null
            } catch (e) {
              if (epochRef.current === epoch && fetchGenRef.current.get(dir) === gen) {
                setChildErrors((prev) => ({ ...prev, [dir]: String(e) }))
              }
              return null
            } finally {
              if (inflightRef.current.get(dir) === p) {
                inflightRef.current.delete(dir)
              }
            }
          })()
          inflightRef.current.set(dir, p)
          await p
        }),
      )
    }

    if (fetched.size === 0 || epochRef.current !== epoch) return
    setTree((prev) => {
      let next = prev
      for (const dir of dirs) {
        const children = fetched.get(dir)
        if (!children) continue
        const expectedGen = gens.get(dir)
        if (expectedGen !== undefined && fetchGenRef.current.get(dir) !== expectedGen) continue
        next = patchChildren(next, dir, children)
        if (dir === '' || findNodeByPath(next, dir) != null) {
          loadedRef.current.add(dir)
        }
      }
      return next
    })
  }, [fetchLevel])

  /**
   * 轻量批量校验可视目录的 mtimeMs，仅重拉实际发生变更的目录。
   * 首次检查仅记录基线 mtimeMs，不触发多余的 /api/files。
   */
  const checkAndRefreshDirs = useCallback(async (paths: string[]): Promise<string[]> => {
    const unique = [...new Set(paths)]
    const loadedDirs = unique.filter((p) => loadedRef.current.has(p) || inflightRef.current.has(p))
    if (loadedDirs.length === 0) return []
    const payload = loadedDirs.map((p) => ({
      path: p,
      mtimeMs: dirMtimeRef.current.get(p),
    }))
    const res = await checkDirsMtime(payload)
    if (!res) return []
    for (const [p, m] of Object.entries(res.mtimes)) {
      dirMtimeRef.current.set(p, m)
    }
    if (res.changed.length > 0) {
      await Promise.all(res.changed.map((p) => refresh(p)))
    }
    return res.changed
  }, [refresh])

  return { tree, loading, error, childErrors, refresh, loadChildren, fetchDirChildren, ensurePathLoaded, checkAndRefreshDirs }
}
