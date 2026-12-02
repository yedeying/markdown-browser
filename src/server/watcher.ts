import { watch, realpathSync } from 'fs'
import { dirname, join, relative } from 'path'
import type { WatchEvent } from '../types.js'
import { isInsideRealPath } from './path-safety.js'

type SSEWriter = (data: string) => void | Promise<unknown>

export interface FileWatcher {
  addClient: (writer: SSEWriter, clientId?: string) => void
  removeClient: (writer: SSEWriter, clientId?: string) => void
  /** 订阅 watcher 关闭事件（用于立刻终止挂起的 SSE 连接并清理定时器） */
  onClose?: (listener: () => void) => () => void
  close: () => void
  /** 订阅内部事件（供缓存失效使用；不走 SSE 通道） */
  onEvent: (listener: (e: WatchEvent) => void) => () => void
  /**
   * 主动通知目录列表变化（文件 API 写成功后调用）。
   * 不依赖 OS watcher，避免删改后缓存/SSE 漏更新。
   */
  notifyTreeChange: (affectedPath: string) => void
  /**
   * 按需 watch：确保 relPath（挂载点相对路径，'' = 根）及其祖先链被监听。
   * 由 /api/files（展开/列目录）、/api/file（编辑器打开）、/api/stat 触发。
   */
  ensureWatched: (relPath: string) => void
  /** 显式释放对 relPath 及其不再被其他活跃路径覆盖的祖先的监听 */
  releasePath: (relPath: string) => void
  /** 按客户端会话显式同步其当前可视目录集合（服务端取所有活跃会话的并集） */
  syncWatched: (clientId: string, relPaths: string[]) => void
  /** 当前活跃（已 watch）目录数，供诊断 */
  activeCount: () => number
}

const DEBOUNCE_MS = 200
/** SSE 断开后的宽限期（ms）：覆盖页面刷新与短断线重连，避免 watch 被瞬间清空 */
const DEFAULT_DISCONNECT_GRACE_MS = 15_000
/** 单客户端最多同步的可视目录数 */
const MAX_CLIENT_SYNC_PATHS = 128
/** 最多同时跟踪的 sync clientId 数，防止伪造 clientId 无限泄漏内存与 fd */
const MAX_SYNC_CLIENTS = 128
/** 活跃叶路径上限 */
const MAX_ACTIVE_PATHS = 512
/** 全局 FSWatcher 硬上限，防止多客户端并集+祖先闭包打满 inotify/ulimit */
const MAX_WATCHERS = 512

const WATCH_NOISE_PREFIXES = [
  'Library/',
  'Library',
  '.Trash/',
  '.Trash',
  '.cache/',
  '.cache',
  '.npm/',
  '.npm',
  '.bun/',
  '.bun',
  '.local/share/Trash/',
  'AppData/Local/',
  'AppData/Roaming/',
]

const WATCH_NOISE_SEGMENTS = new Set([
  'node_modules',
  '.git',
  'Cache',
  'Caches',
  'Cache_Data',
  'Code Cache',
  'GPUCache',
  'GrShaderCache',
  'ShaderCache',
  'Service Worker',
  'IndexedDB',
  'Local Storage',
  'Session Storage',
  'com.apple.bird',
])

export function shouldIgnoreWatchPath(filename: string): boolean {
  const normalized = filename.replace(/\\/g, '/').replace(/^\.\//, '')
  if (!normalized || normalized === '.') return false
  for (const prefix of WATCH_NOISE_PREFIXES) {
    if (normalized === prefix.replace(/\/$/, '') || normalized.startsWith(prefix)) return true
  }
  return normalized.split('/').some((seg) => WATCH_NOISE_SEGMENTS.has(seg))
}

export function createWatcher(target: string): FileWatcher {
  const clients = new Set<SSEWriter>()
  const listeners = new Set<(e: WatchEvent) => void>()
  const closeListeners = new Set<() => void>()

  function dropWriter(writer: SSEWriter) {
    clients.delete(writer)
  }

  function broadcast(event: WatchEvent) {
    const payload = `data: ${JSON.stringify(event)}\n\n`
    for (const writer of Array.from(clients)) {
      try {
        const res = writer(payload)
        if (res && typeof (res as Promise<unknown>).catch === 'function') {
          void (res as Promise<unknown>).catch(() => dropWriter(writer))
        }
      } catch {
        dropWriter(writer)
      }
    }
    for (const l of listeners) {
      try { l(event) } catch { /* ignore */ }
    }
  }

  // 单文件场景：防抖 reload
  let timer: ReturnType<typeof setTimeout> | null = null
  const watcher = watch(target, { recursive: false }, () => {
    if (timer) clearTimeout(timer)
    timer = setTimeout(() => broadcast({ type: 'reload', mtime: Date.now() }), DEBOUNCE_MS)
  })

  watcher.on('error', () => { /* ignore */ })

  const pingInterval = setInterval(() => {
    broadcast({ type: 'ping' })
  }, 25_000)
  pingInterval.unref?.()

  return {
    addClient(writer) { clients.add(writer) },
    removeClient(writer) { clients.delete(writer) },
    onClose(listener) {
      closeListeners.add(listener)
      return () => closeListeners.delete(listener)
    },
    close() {
      if (timer) clearTimeout(timer)
      clearInterval(pingInterval)
      watcher.close()
      for (const fn of closeListeners) {
        try { fn() } catch { /* ignore */ }
      }
      closeListeners.clear()
      clients.clear()
      listeners.clear()
    },
    onEvent(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    notifyTreeChange() {},
    ensureWatched() {},
    releasePath() {},
    syncWatched() {},
    activeCount() { return 0 },
  }
}

export interface DirWatcherOptions {
  /** SSE 断开后的清理宽限期（ms），默认 15s */
  graceMs?: number
}

export function createDirWatcher(basePath: string, options?: DirWatcherOptions): FileWatcher {
  const graceMs = options?.graceMs ?? DEFAULT_DISCONNECT_GRACE_MS
  const clients = new Map<SSEWriter, string | undefined>()
  const clientConnCount = new Map<string, number>()
  const listeners = new Set<(e: WatchEvent) => void>()
  const closeListeners = new Set<() => void>()

  const activePaths = new Map<string, number>()
  const clientPaths = new Map<string, Set<string>>()
  const clientGraceTimers = new Map<string, ReturnType<typeof setTimeout>>()
  let globalGraceTimer: ReturnType<typeof setTimeout> | null = null
  const watchers = new Map<string, ReturnType<typeof watch>>()

  function scheduleClientCleanup(clientId: string, delayMs: number) {
    const prev = clientGraceTimers.get(clientId)
    if (prev) clearTimeout(prev)
    const t = setTimeout(() => {
      clientGraceTimers.delete(clientId)
      // 仅在该 clientId 确实已无活跃连接时才移除其订阅（消除重连竞态）
      if ((clientConnCount.get(clientId) ?? 0) > 0) return
      clientPaths.delete(clientId)
      reconcile()
    }, delayMs)
    t.unref?.()
    clientGraceTimers.set(clientId, t)
  }

  function removeClientInternal(writer: SSEWriter, explicitClientId?: string) {
    if (!clients.has(writer)) return
    const clientId = explicitClientId ?? clients.get(writer)
    clients.delete(writer)

    if (clientId) {
      const nextCount = Math.max(0, (clientConnCount.get(clientId) ?? 1) - 1)
      if (nextCount === 0) {
        clientConnCount.delete(clientId)
        if (clientPaths.has(clientId)) {
          scheduleClientCleanup(clientId, graceMs)
        }
      } else {
        clientConnCount.set(clientId, nextCount)
      }
    }

    if (clients.size === 0) {
      if (globalGraceTimer) clearTimeout(globalGraceTimer)
      globalGraceTimer = setTimeout(() => {
        globalGraceTimer = null
        if (clients.size === 0) clearActive()
      }, graceMs)
      globalGraceTimer.unref?.()
    }
  }

  function broadcast(event: WatchEvent) {
    const payload = `data: ${JSON.stringify(event)}\n\n`
    for (const [writer, cid] of Array.from(clients.entries())) {
      try {
        const res = writer(payload)
        if (res && typeof (res as Promise<unknown>).catch === 'function') {
          void (res as Promise<unknown>).catch(() => removeClientInternal(writer, cid))
        }
      } catch {
        removeClientInternal(writer, cid)
      }
    }
    for (const l of listeners) {
      try { l(event) } catch { /* ignore */ }
    }
  }

  const pending = new Map<string, { timer: ReturnType<typeof setTimeout> }>()

  function schedule(filename: string) {
    const normalized = filename.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
    if (shouldIgnoreWatchPath(normalized)) return
    const existing = pending.get(normalized)
    if (existing) clearTimeout(existing.timer)
    const timer = setTimeout(() => {
      pending.delete(normalized)
      if (normalized) {
        broadcast({ type: 'reload', mtime: Date.now(), path: normalized })
      }
      const affectedPath = dirname(normalized)
      broadcast({ type: 'tree-change', affectedPath: affectedPath === '.' ? '' : affectedPath })
    }, DEBOUNCE_MS)
    pending.set(normalized, { timer })
  }

  const normalizeRel = (p: string) => p.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')

  function reconcile() {
    const need = new Set<string>()
    const addWithAncestors = (p: string) => {
      let cur = p
      while (true) {
        if (need.size >= MAX_WATCHERS && !need.has(cur)) break
        need.add(cur)
        if (!cur) break
        const i = cur.lastIndexOf('/')
        cur = i === -1 ? '' : cur.slice(0, i)
      }
    }
    for (const p of activePaths.keys()) addWithAncestors(p)
    for (const set of clientPaths.values()) {
      for (const p of set) addWithAncestors(p)
    }

    // 先移除不再被覆盖的 watcher，释放 fd 配额
    for (const [abs, w] of watchers) {
      const rel = abs === basePath ? '' : relative(basePath, abs).replace(/\\/g, '/')
      if (need.has(rel)) continue
      try { w.close() } catch { /* ignore */ }
      watchers.delete(abs)
    }

    // 新增（严格受全局 MAX_WATCHERS 硬上限保护）
    for (const rel of need) {
      if (watchers.size >= MAX_WATCHERS) break
      const abs = rel ? join(basePath, rel) : basePath
      if (watchers.has(abs)) continue
      let w: ReturnType<typeof watch>
      try {
        w = watch(abs, { recursive: false }, (_eventType, filename) => {
          const name = typeof filename === 'string'
            ? filename
            : filename ? String(filename) : ''
          schedule(rel ? `${rel}/${name}` : name)
        })
      } catch {
        continue
      }
      w.on('error', () => { /* ignore symlink / 权限问题 */ })
      watchers.set(abs, w)
    }
  }

  function assertInside(relPath: string): boolean {
    const abs = relPath ? join(basePath, relPath) : basePath
    try {
      const realBase = realpathSync(basePath)
      const realAbs = realpathSync(abs)
      return isInsideRealPath(realAbs, realBase, true)
    } catch {
      return false
    }
  }

  function touch(p: string) {
    if (activePaths.has(p)) activePaths.delete(p)
    activePaths.set(p, Date.now())
  }

  function ensureWatched(relPath: string) {
    const norm = normalizeRel(relPath)
    if (!assertInside(norm)) return
    touch(norm)
    while (activePaths.size > MAX_ACTIVE_PATHS) {
      const oldest = activePaths.keys().next().value
      if (oldest === undefined) break
      activePaths.delete(oldest)
    }
    reconcile()
  }

  function releasePath(relPath: string) {
    const norm = normalizeRel(relPath)
    activePaths.delete(norm)
    for (const set of clientPaths.values()) set.delete(norm)
    reconcile()
  }

  function evictExcessClients() {
    while (clientPaths.size > MAX_SYNC_CLIENTS) {
      // 优先淘汰没有活跃 SSE 连接的僵尸 clientId
      let victim: string | undefined
      for (const cid of clientPaths.keys()) {
        if ((clientConnCount.get(cid) ?? 0) === 0) {
          victim = cid
          break
        }
      }
      if (!victim) victim = clientPaths.keys().next().value
      if (!victim) break
      const t = clientGraceTimers.get(victim)
      if (t) {
        clearTimeout(t)
        clientGraceTimers.delete(victim)
      }
      clientPaths.delete(victim)
    }
  }

  function syncWatched(clientId: string, relPaths: string[]) {
    if (!clientId) return
    const pendingTimer = clientGraceTimers.get(clientId)
    if (pendingTimer) {
      clearTimeout(pendingTimer)
      clientGraceTimers.delete(clientId)
    }
    if (globalGraceTimer) {
      clearTimeout(globalGraceTimer)
      globalGraceTimer = null
    }
    const next = new Set<string>()
    for (const raw of relPaths.slice(0, MAX_CLIENT_SYNC_PATHS)) {
      const norm = normalizeRel(raw)
      if (assertInside(norm)) next.add(norm)
    }
    if (next.size > 0) {
      // LRU 更新顺序
      if (clientPaths.has(clientId)) clientPaths.delete(clientId)
      clientPaths.set(clientId, next)
      evictExcessClients()
      // 若此时该 clientId 尚未建立 SSE 连接，挂上宽限清理定时器，防止无 SSE 调用造成永久 fd 泄漏
      if ((clientConnCount.get(clientId) ?? 0) === 0) {
        scheduleClientCleanup(clientId, Math.max(graceMs * 2, 1000))
      }
    } else {
      clientPaths.delete(clientId)
    }
    activePaths.clear()
    reconcile()
  }

  function clearActive() {
    activePaths.clear()
    clientPaths.clear()
    reconcile()
  }

  const pingInterval = setInterval(() => {
    broadcast({ type: 'ping' })
  }, 25_000)
  pingInterval.unref?.()

  return {
    addClient(writer, clientId) {
      if (!clients.has(writer)) {
        clients.set(writer, clientId)
        if (clientId) {
          clientConnCount.set(clientId, (clientConnCount.get(clientId) ?? 0) + 1)
        }
      }
      if (globalGraceTimer) {
        clearTimeout(globalGraceTimer)
        globalGraceTimer = null
      }
      if (clientId) {
        const t = clientGraceTimers.get(clientId)
        if (t) {
          clearTimeout(t)
          clientGraceTimers.delete(clientId)
        }
      }
    },
    removeClient(writer, clientId) {
      removeClientInternal(writer, clientId)
    },
    onClose(listener) {
      closeListeners.add(listener)
      return () => closeListeners.delete(listener)
    },
    close() {
      for (const { timer } of pending.values()) clearTimeout(timer)
      pending.clear()
      for (const t of clientGraceTimers.values()) clearTimeout(t)
      clientGraceTimers.clear()
      if (globalGraceTimer) {
        clearTimeout(globalGraceTimer)
        globalGraceTimer = null
      }
      clearInterval(pingInterval)
      for (const fn of closeListeners) {
        try { fn() } catch { /* ignore */ }
      }
      closeListeners.clear()
      clearActive()
      clients.clear()
      clientConnCount.clear()
      listeners.clear()
    },
    onEvent(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    notifyTreeChange(affectedPath: string) {
      const normalized = affectedPath.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
      broadcast({ type: 'tree-change', affectedPath: normalized })
    },
    ensureWatched,
    releasePath,
    syncWatched,
    activeCount() { return watchers.size },
  }
}
