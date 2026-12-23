import type { FunctionalComponent } from 'preact'
import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks'
import { useTheme } from './hooks/useTheme.js'
import { useFileTree } from './hooks/useFileTree.js'
import { useFileContent } from './hooks/useFileContent.js'
import { useSearch } from './hooks/useSearch.js'
import { useSSE } from './hooks/useSSE.js'
import Sidebar from './components/Sidebar.js'
import ContentArea from './components/ContentArea.js'
import SingleFileView from './components/SingleFileView.js'
import ShareFileView from './components/ShareFileView.js'
import ThemeToggle from './components/ThemeToggle.js'
import MountLanding from './components/MountLanding.js'
import AdminPanel from './components/AdminPanel.js'
import MountSelector from './components/MountSelector.js'
import SettingsDialog from './components/SettingsDialog.js'
import QuickOpenModal from './components/QuickOpenModal.js'
import CliDiffApp from './components/diff/CliDiffApp.js'
import DiffWorkspace from './components/diff/DiffWorkspace.js'
import { showToast } from './components/ui/Toast.js'
import { apiFetch, watchUrl, fetchPathStat, syncWatchedDirs, getSharePrefix } from './utils/fsApi.js'
import { revealHiddenForPath, isHiddenPath } from './utils/hiddenFiles.js'
import { getPref, getShowHidden, setPref, setShowHidden, subscribePref } from './utils/prefs.js'
import { isOverlayBlocking } from './utils/keyboardNav.js'
import type { FileNode, WatchEvent } from '../types.js'
import type { ClipboardState } from './components/FolderView.js'
import { clientPerfLog } from './utils/perfLog.js'
import { findNodeByPath } from './utils/treeNode.js'

// 模式由服务端注入（'dir' | 'single' | 'multi'）
declare global {
  interface Window {
    __VMD_MODE__: 'dir' | 'single' | 'multi' | 'diff'
    __VMD_DIR_NAME__: string
    __VMD_SHARE_TOKEN__?: string
    __VMD_SHARE_TYPE__?: 'file' | 'folder'
    __VMD_SHARE_PATH__?: string
    __VMD_MOUNTS__?: Array<{ alias: string; name: string }>
    __VMD_CURRENT_MOUNT__?: string
  }
}

/** URL 路径是否看起来像文件（末段含扩展名且不以 / 结尾），用于直链乐观并行拉取 */
function looksLikeFilePath(path: string): boolean {
  if (!path || path.endsWith('/')) return false
  const base = path.split('/').pop() || ''
  const dot = base.lastIndexOf('.')
  return dot > 0 && dot < base.length - 1
}

/** 根据 tree 构造虚拟根节点（path=''，children=tree） */
function makeRootNode(tree: FileNode[], dirName: string): FileNode {
  return { name: dirName, type: 'folder', path: '', children: tree }
}

const App: FunctionalComponent = () => {
  const { theme, toggle } = useTheme()
  const mode = window.__VMD_MODE__ || 'dir'

  // 单文件分享模式：直接渲染文件预览，无侧边栏
  if (window.__VMD_SHARE_TOKEN__ && window.__VMD_SHARE_TYPE__ === 'file') {
    return <ShareFileView />
  }

  if (mode === 'diff') {
    return <CliDiffApp theme={theme} onThemeToggle={toggle} />
  }

  if (mode === 'single') {
    return (
      <div style={{ height: '100vh', display: 'flex', flexDirection: 'column' }}>
        <div style={{ display: 'flex', justifyContent: 'flex-end', padding: '8px 16px', borderBottom: '1px solid var(--border)', background: 'var(--header-bg)' }}>
          <ThemeToggle theme={theme} onToggle={toggle} />
        </div>
        <SingleFileView theme={theme} />
      </div>
    )
  }

  // 多挂载模式：根据 URL 分发
  if (mode === 'multi') {
    return <MultiModeApp theme={theme} onThemeToggle={toggle} />
  }

  // Dir mode
  return <DirModeApp theme={theme} onThemeToggle={toggle} />
}

// ============================================================
// 多挂载模式：landing / admin / mount
// ============================================================

interface MultiProps {
  theme: 'dark' | 'light'
  onThemeToggle: () => void
}

const MultiModeApp: FunctionalComponent<MultiProps> = ({ theme, onThemeToggle }) => {
  const [route, setRoute] = useState(() => parseMultiRoute(window.location.pathname))

  useEffect(() => {
    const onPop = () => setRoute(parseMultiRoute(window.location.pathname))
    window.addEventListener('popstate', onPop)
    return () => window.removeEventListener('popstate', onPop)
  }, [])

  const mounts = window.__VMD_MOUNTS__ || []

  if (route.kind === 'admin') {
    return (
      <AdminPanel
        theme={theme}
        onThemeToggle={onThemeToggle}
        onNavigateHome={() => {
          window.history.pushState({}, '', '/')
          setRoute({ kind: 'landing' })
        }}
      />
    )
  }

  if (route.kind === 'mount') {
    // 设置当前挂载点供 fsApi 使用
    window.__VMD_CURRENT_MOUNT__ = route.alias
    const m = mounts.find(x => x.alias === route.alias)
    if (!m) {
      // 未知挂载点：回到 landing
      return (
        <MountLanding
          mounts={mounts}
          theme={theme}
          onThemeToggle={onThemeToggle}
          errorMsg={`挂载点不存在: ${route.alias}`}
          onOpenAdmin={() => {
            window.history.pushState({}, '', '/admin')
            setRoute({ kind: 'admin' })
          }}
        />
      )
    }
    // 挂载点内部文件路径（去掉 /m/alias 前缀）
    window.__VMD_DIR_NAME__ = m.name
    return <DirModeApp key={route.alias} theme={theme} onThemeToggle={onThemeToggle} mountAlias={route.alias} />
  }

  // landing
  window.__VMD_CURRENT_MOUNT__ = undefined
  return (
    <MountLanding
      mounts={mounts}
      theme={theme}
      onThemeToggle={onThemeToggle}
      onOpenAdmin={() => {
        window.history.pushState({}, '', '/admin')
        setRoute({ kind: 'admin' })
      }}
    />
  )
}

type MultiRoute =
  | { kind: 'landing' }
  | { kind: 'admin' }
  | { kind: 'mount'; alias: string; inner: string }

function parseMultiRoute(pathname: string): MultiRoute {
  if (pathname === '/' || pathname === '') return { kind: 'landing' }
  if (pathname === '/admin' || pathname.startsWith('/admin/')) return { kind: 'admin' }
  const m = pathname.match(/^\/m\/([a-zA-Z0-9_-]+)(\/.*)?$/)
  if (m) {
    return { kind: 'mount', alias: m[1], inner: m[2] || '/' }
  }
  return { kind: 'landing' }
}

interface DirModeProps {
  theme: 'dark' | 'light'
  onThemeToggle: () => void
  /** 多挂载模式下当前挂载点 alias，单挂载模式留空 */
  mountAlias?: string
}

const DirModeApp: FunctionalComponent<DirModeProps> = ({ theme, onThemeToggle, mountAlias }) => {
  // 多挂载模式（/m/alias）或分享模式（/share/<token>）：URL 前缀须保留，避免 pushState 抹掉前缀
  const sharePrefix = getSharePrefix()
  const urlPrefix = sharePrefix || (mountAlias ? `/m/${mountAlias}` : '')
  const encodeUrlPath = (p: string) =>
    p.split('/').filter(Boolean).map(encodeURIComponent).join('/')
  const buildUrl = (p: string) => {
    const encoded = p ? encodeUrlPath(p) : ''
    return `${urlPrefix}${encoded ? `/${encoded}` : '/'}`
  }
  const stripPrefix = (pathname: string) => {
    let raw = pathname
    if (urlPrefix && raw.startsWith(urlPrefix)) {
      raw = raw.slice(urlPrefix.length).replace(/^\/+|\/+$/g, '')
    } else {
      raw = raw.replace(/^\/+|\/+$/g, '')
    }
    // window.location.pathname 保持浏览器 URL 编码（中文 → %E9...），
    // 若不先解码，后续 loadFile 的 encodeURI 会二次编码（% → %25），
    // 服务端 decodeURIComponent 后仍是非中文字面量 → 404 → 直出空白。
    try {
      return decodeURIComponent(raw)
    } catch {
      return raw
    }
  }

  // 左侧目录树锚点（relativePoint）：按挂载/分享前缀隔离持久化
  const relativePointKey = `vmd_relative_point:${urlPrefix || 'default'}`
  const initialAnchor = useMemo(() => {
    try {
      const saved = localStorage.getItem(relativePointKey)
      return saved || null
    } catch {
      return null
    }
  }, [relativePointKey])

  // 隐藏文件显隐：与 usePref 等价；直链或已保存锚点含隐藏段时同步打开开关，
  // 让首轮列表就带上 showHidden=1，树和面包屑能看见当前位置。
  const [showHidden, setShowHiddenState] = useState(() => {
    revealHiddenForPath(stripPrefix(window.location.pathname))
    if (initialAnchor) revealHiddenForPath(initialAnchor)
    return getShowHidden()
  })
  useEffect(() => subscribePref('showHidden', setShowHiddenState), [])
  const handleToggleShowHidden = useCallback(() => {
    setShowHidden(!showHidden)
  }, [showHidden])

  const [relativePoint, setRelativePointState] = useState<string | null>(initialAnchor)

  const { tree, loading: treeLoading, error: treeError, childErrors, refresh, loadChildren, fetchDirChildren, ensurePathLoaded, checkAndRefreshDirs } = useFileTree(showHidden)
  const { content, loadedPath, loading, error, currentPath, loadFile, selectFile, saveFile, setContentForPath } = useFileContent()
  const {
    query,
    setQuery,
    searchType,
    setSearchType,
    results,
    loading: searchLoading,
    truncatedByDepth,
    deepMode,
    triggerDeepSearch,
  } = useSearch(tree, showHidden, relativePoint)
  const searchInputRef = useRef<HTMLInputElement>(null)

  // 每个标签页固定一个 clientId，用于 SSE 会话绑定与可视目录显式 watch 同步
  const watchClientId = useMemo(() => {
    const rand = Math.random().toString(36).slice(2, 10)
    return `c_${Date.now().toString(36)}_${rand}`
  }, [])
  const [expandedFolders, setExpandedFolders] = useState<string[]>([])

  // selectedNode 记录当前选中项（可以是文件夹或文件）
  const [selectedNode, setSelectedNode] = useState<FileNode | null>(null)
  // 移动端 Sidebar 抽屉开关
  const [sidebarOpen, setSidebarOpen] = useState(false)
  // 桌面端左侧目录收起/展开开关（持久化到 localStorage）
  const [sidebarCollapsed, setSidebarCollapsedState] = useState(() => getPref('sidebarCollapsed'))
  useEffect(() => subscribePref('sidebarCollapsed', setSidebarCollapsedState), [])
  const handleToggleDesktopSidebar = useCallback(() => {
    setPref('sidebarCollapsed', !sidebarCollapsed)
  }, [sidebarCollapsed])

  // Ctrl/Cmd + \ 快捷键切换桌面端左侧目录
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key === '\\') {
        e.preventDefault()
        setPref('sidebarCollapsed', !getPref('sidebarCollapsed'))
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])

  // Cmd/Ctrl + P 快捷键打开 IDE 式全局文件快速搜索
  const [quickOpen, setQuickOpen] = useState(false)
  const quickOpenRef = useRef(quickOpen)
  quickOpenRef.current = quickOpen
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'p') {
        if (isOverlayBlocking() && !quickOpenRef.current) return
        e.preventDefault()
        e.stopPropagation()
        setQuickOpen((v) => !v)
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [])

  const [settingsOpen, setSettingsOpen] = useState(false)
  // 剪贴板（跨文件夹复制/剪切）
  const [clipboard, setClipboard] = useState<ClipboardState | null>(null)
  // 手动双文件对比状态（写入 URL ?diff=<left>&with=<right>，刷新不丢失）
  const parseDiffQuery = () => {
    try {
      const sp = new URLSearchParams(window.location.search)
      const left = sp.get('diff')
      const right = sp.get('with')
      if (left && right) return { left, right }
    } catch { /* ignore */ }
    return null
  }
  const [compareSourcePath, setCompareSourcePath] = useState<string | null>(null)
  const [activeDiffPair, setActiveDiffPair] = useState<{ left: string; right: string } | null>(() => parseDiffQuery())
  const [diffContents, setDiffContents] = useState<{ left: string; right: string; loading: boolean; error: string | null }>({
    left: '',
    right: '',
    loading: false,
    error: null,
  })
  const [diffPickerSide, setDiffPickerSide] = useState<'left' | 'right' | null>(null)

  const syncDiffUrl = useCallback((pair: { left: string; right: string } | null) => {
    try {
      const url = new URL(window.location.href)
      if (pair) {
        url.searchParams.set('diff', pair.left)
        url.searchParams.set('with', pair.right)
      } else {
        url.searchParams.delete('diff')
        url.searchParams.delete('with')
      }
      window.history.pushState(window.history.state, '', url.pathname + url.search + url.hash)
    } catch { /* ignore */ }
  }, [])

  const handleSelectCompareSource = useCallback((path: string) => {
    setCompareSourcePath(path)
    const name = path.split('/').pop() || path
    showToast(`已选定对比基准：${name}（再右键另一个文件即可对比）`, 'success')
  }, [])

  const handleCompareFiles = useCallback((left: string, right: string) => {
    const pair = { left, right }
    setActiveDiffPair(pair)
    syncDiffUrl(pair)
  }, [syncDiffUrl])

  const handleCloseDiff = useCallback(() => {
    setActiveDiffPair(null)
    syncDiffUrl(null)
  }, [syncDiffUrl])

  useEffect(() => {
    if (!activeDiffPair) return
    let cancelled = false
    setDiffContents((prev) => ({ ...prev, loading: true, error: null }))
    void (async () => {
      try {
        const [lr, rr] = await Promise.all([
          apiFetch(`/api/file/${encodeURI(activeDiffPair.left)}`),
          apiFetch(`/api/file/${encodeURI(activeDiffPair.right)}`),
        ])
        if (!lr.ok) throw new Error(`左侧读取失败: HTTP ${lr.status}`)
        if (!rr.ok) throw new Error(`右侧读取失败: HTTP ${rr.status}`)
        const [lt, rt] = await Promise.all([lr.text(), rr.text()])
        if (cancelled) return
        setDiffContents({ left: lt, right: rt, loading: false, error: null })
      } catch (e) {
        if (cancelled) return
        setDiffContents({ left: '', right: '', loading: false, error: String(e) })
      }
    })()
    return () => { cancelled = true }
  }, [activeDiffPair?.left, activeDiffPair?.right])
  const setRelativePoint = useCallback((path: string | null) => {
    const normalized = path ? path.replace(/^\/+|\/+$/g, '') : null
    setRelativePointState(normalized || null)
    try {
      if (normalized) localStorage.setItem(relativePointKey, normalized)
      else localStorage.removeItem(relativePointKey)
    } catch { /* ignore */ }
    if (normalized) {
      revealHiddenForPath(normalized)
      void ensurePathLoaded(normalized, true)
    }
  }, [relativePointKey, ensurePathLoaded])

  // 刷新或切换 showHidden 后确保锚点目录节点及其子层已加载
  useEffect(() => {
    if (!relativePoint) return
    revealHiddenForPath(relativePoint)
    void ensurePathLoaded(relativePoint, true)
  }, [relativePoint, showHidden, ensurePathLoaded])

  // 锚点或祖先目录加载失败时透传错误给 Sidebar，避免骨架屏一直转圈
  const anchorError = useMemo(() => {
    if (!relativePoint) return null
    if (treeError) return treeError
    if (childErrors['']) return childErrors['']
    const parts = relativePoint.split('/').filter(Boolean)
    let cur = ''
    for (const part of parts) {
      cur = cur ? `${cur}/${part}` : part
      if (childErrors[cur]) return childErrors[cur]
    }
    return null
  }, [relativePoint, treeError, childErrors])

  // 应用内导航栈（手势前进/后退，不依赖浏览器历史，避免退到登录页）
  const navStackRef = useRef<FileNode[]>([])
  const navIndexRef = useRef<number>(-1)
  // 导航历史状态（用于手势判断）
  const [hasNavHistory, setHasNavHistory] = useState(false)

  // 当前界面真正可视/活跃的目录集合（根目录 + 侧栏已展开目录 + 当前选中目录/当前文件父目录）
  const visibleWatchDirs = useMemo(() => {
    const set = new Set<string>([''])
    if (relativePoint) set.add(relativePoint)
    for (const p of expandedFolders) set.add(p)
    if (selectedNode?.type === 'folder') {
      set.add(selectedNode.path)
    } else if (selectedNode?.type === 'file' && selectedNode.path) {
      const idx = selectedNode.path.lastIndexOf('/')
      set.add(idx === -1 ? '' : selectedNode.path.slice(0, idx))
    }
    if (currentPath) {
      const idx = currentPath.lastIndexOf('/')
      set.add(idx === -1 ? '' : currentPath.slice(0, idx))
    }
    return [...set]
  }, [expandedFolders, selectedNode, currentPath, relativePoint])

  const visibleWatchDirsRef = useRef<string[]>(visibleWatchDirs)
  visibleWatchDirsRef.current = visibleWatchDirs
  const currentPathRef = useRef<string | null>(currentPath)
  currentPathRef.current = currentPath

  const handleSSEEvent = useCallback((event: WatchEvent) => {
    if (event.type === 'tree-change') {
      const p = refresh(event.affectedPath)
      if (event.affectedPath === undefined && relativePoint) {
        void p.then(() => ensurePathLoaded(relativePoint, true))
      }
    } else if (event.type === 'reload' && currentPath) {
      // 精准匹配：携带 path 时仅在命中当前打开文件才重载，避免无关文件变更触发刷新
      if (!event.path || event.path === currentPath) {
        window.dispatchEvent(new CustomEvent('vmd:file-reload', { detail: { path: currentPath } }))
      }
    }
  }, [currentPath, refresh, relativePoint, ensurePathLoaded])

  const handleSSEReconnect = useCallback(() => {
    const dirs = visibleWatchDirsRef.current
    void syncWatchedDirs(watchClientId, dirs)
    void checkAndRefreshDirs(dirs)
    if (currentPathRef.current) {
      window.dispatchEvent(new CustomEvent('vmd:file-reload', {
        detail: { path: currentPathRef.current, reconnect: true },
      }))
    }
  }, [watchClientId, checkAndRefreshDirs])

  const watchConnected = useSSE(watchUrl(watchClientId), handleSSEEvent, handleSSEReconnect)

  // 可视目录集合变化或 SSE 初次连上时：防抖同步服务端 watch + 记录 mtime 基线
  useEffect(() => {
    const timer = setTimeout(() => {
      void syncWatchedDirs(watchClientId, visibleWatchDirs)
      void checkAndRefreshDirs(visibleWatchDirs)
    }, 300)
    return () => clearTimeout(timer)
  }, [watchClientId, visibleWatchDirs, watchConnected, checkAndRefreshDirs])

  // 页面从后台切回前台（含手机切应用/锁屏恢复）：补同步 watch 并按 mtime 增量补刷离线变更
  const lastVisCheckRef = useRef(0)
  useEffect(() => {
    const onVisChange = () => {
      if (document.visibilityState !== 'visible') return
      const now = Date.now()
      if (now - lastVisCheckRef.current < 2000) return
      lastVisCheckRef.current = now
      const dirs = visibleWatchDirsRef.current
      void syncWatchedDirs(watchClientId, dirs)
      void checkAndRefreshDirs(dirs)
    }
    document.addEventListener('visibilitychange', onVisChange)
    return () => document.removeEventListener('visibilitychange', onVisChange)
  }, [watchClientId, checkAndRefreshDirs])

  // SSE 断开且页面处于前台时的轻量降级兜底：每 15s 对可视目录做一次 O(1) stat 校验，恢复即停
  useEffect(() => {
    if (watchConnected) return
    const timer = setInterval(() => {
      if (document.visibilityState !== 'visible') return
      void checkAndRefreshDirs(visibleWatchDirsRef.current)
    }, 15_000)
    return () => clearInterval(timer)
  }, [watchConnected, checkAndRefreshDirs])

  const dirName = window.__VMD_DIR_NAME__ || 'Markdown Browser'
  const deepLinkDoneRef = useRef(false)
  /** 导航世代：深链异步完成前若用户已点别处，丢弃过期 setSelectedNode */
  const navGenRef = useRef(0)

  const handleSelect = useCallback((node: FileNode, fromSwipe = false) => {
    // 选中隐藏路径时打开开关（与直链同一并集策略）
    revealHiddenForPath(node.path)
    navGenRef.current++
    setSelectedNode(node)
    // path='' 是根节点
    const url = buildUrl(node.path)
    window.history.pushState({ path: node.path, isFolder: node.type === 'folder' }, '', url)
    if (node.type === 'file') {
      selectFile(node.path)
    } else if (node.type === 'folder' && node.path) {
      // 懒加载：进入文件夹时预加载下一层
      loadChildren(node.path)
    }
    if (!fromSwipe) {
      const stack = navStackRef.current
      const idx = navIndexRef.current
      stack.splice(idx + 1)
      stack.push(node)
      navIndexRef.current = stack.length - 1
      setHasNavHistory(stack.length - 1 > 0)
    }
  }, [selectFile, loadChildren, urlPrefix])

  // 关掉「显示隐藏」时：当前选中/URL 仍在隐藏路径，退到工作区根
  const prevShowHiddenRef = useRef(showHidden)
  useEffect(() => {
    const prev = prevShowHiddenRef.current
    prevShowHiddenRef.current = showHidden
    if (!(prev && !showHidden)) return
    const path = selectedNode?.path || stripPrefix(window.location.pathname)
    if (!path || !isHiddenPath(path)) return
    handleSelect(makeRootNode(tree, dirName))
  }, [showHidden, handleSelect, selectedNode, tree, dirName])

  // SSE 静默重载：返回是否真的重载了（self-save 窗口内或磁盘内容无变化时返回 false），
  // ContentArea 据此决定是否还要恢复滚动位置
  const handleSilentReload = useCallback(async (): Promise<boolean> => {
    if (!currentPath) return false
    return await loadFile(currentPath, { silent: true })
  }, [currentPath, loadFile])

  const handleSave = useCallback(async (path: string, text: string): Promise<boolean> => {
    const ok = await saveFile(path, text)
    if (ok) {
      setContentForPath(path, text)
    }
    return ok
  }, [saveFile, setContentForPath])

  // 应用内手势后退（右滑）：在导航栈里向前走
  const handleSwipeBack = useCallback(() => {
    const idx = navIndexRef.current
    if (idx <= 0) return false
    const prev = navStackRef.current[idx - 1]
    navIndexRef.current = idx - 1
    setHasNavHistory(idx - 1 > 0)
    handleSelect(prev, true)
    return true
  }, [handleSelect])

  // 应用内手势前进（左滑）：在导航栈里向后走
  const handleSwipeForward = useCallback(() => {
    const stack = navStackRef.current
    const idx = navIndexRef.current
    if (idx >= stack.length - 1) return false
    const next = stack[idx + 1]
    navIndexRef.current = idx + 1
    setHasNavHistory(idx + 1 > 0)
    handleSelect(next, true)
    return true
  }, [handleSelect])

  // 统一手势处理：右滑时，有历史则后退，无历史则展开侧边栏
  const handleSwipe = useCallback((direction: 'left' | 'right') => {
    if (direction === 'right') {
      // 右滑：有历史则后退，无历史则展开侧边栏
      const didGoBack = handleSwipeBack()
      if (!didGoBack) {
        setSidebarOpen(true)
      }
    } else {
      // 左滑：前进
      handleSwipeForward()
    }
  }, [handleSwipeBack, handleSwipeForward])

  // 页面初始加载：立即从 URL pathname 恢复文件或文件夹（不等待根目录树加载完毕）
  useEffect(() => {
    if (deepLinkDoneRef.current) return

    const path = stripPrefix(window.location.pathname)
    if (!path) return

    // 隐藏直链：首屏已 reveal；若状态尚未为 true 则再推一把并等待
    if (isHiddenPath(path) && !showHidden) {
      revealHiddenForPath(path)
      setShowHidden(true)
      return
    }

    deepLinkDoneRef.current = true
    const gen = ++navGenRef.current

    void (async () => {
      const existing = findNodeByPath(tree, path)
      if (existing) {
        if (gen !== navGenRef.current) return
        clientPerfLog('deepLink:hit', { path, type: existing.type, treeReady: tree.length })
        setSelectedNode(existing)
        if (existing.type === 'file') selectFile(path)
        else if (existing.type === 'folder') await loadChildren(path)
        if (gen !== navGenRef.current) return
        window.history.replaceState({ path, isFolder: existing.type === 'folder' }, '', buildUrl(path))
        return
      }

      // 乐观并行：带扩展名的 URL 立即启动文件正文/媒体加载，与 /api/stat 并行执行
      const optimisticFile = looksLikeFilePath(path)
      let filePromise: Promise<boolean> | null = null
      if (optimisticFile) {
        const baseName = path.split('/').pop() || path
        clientPerfLog('deepLink:optimistic-file', { path })
        setSelectedNode({ name: baseName, type: 'file', path })
        filePromise = selectFile(path)
        window.history.replaceState({ path, isFolder: false }, '', buildUrl(path))
      }

      const stat = await fetchPathStat(path)
      if (gen !== navGenRef.current) return
      if (!stat) {
        clientPerfLog('deepLink:stat-miss', { path })
        if (!optimisticFile) {
          setSelectedNode({ name: path.split('/').pop() || path, type: 'file', path })
          selectFile(path)
          window.history.replaceState({ path, isFolder: false }, '', buildUrl(path))
        }
        return
      }

      clientPerfLog('deepLink:stat', { path, type: stat.type })
      if (stat.type === 'folder') {
        // 先直出当前目标目录视图，再拉取自身子节点，最后后台补齐祖先树（避免被祖先链阻塞）
        setSelectedNode({ name: stat.name, type: 'folder', path })
        window.history.replaceState({ path, isFolder: true }, '', buildUrl(path))
        const children = await fetchDirChildren(path)
        if (gen !== navGenRef.current) return
        if (children) {
          setSelectedNode({ name: stat.name, type: 'folder', path, children })
        }
        void ensurePathLoaded(path, true, children ? new Map([[path, children]]) : undefined)
      } else {
        if (!optimisticFile) {
          setSelectedNode({ name: stat.name, type: 'file', path })
          filePromise = selectFile(path)
          window.history.replaceState({ path, isFolder: false }, '', buildUrl(path))
        }
        if (filePromise) await filePromise
        if (gen !== navGenRef.current) return
        void ensurePathLoaded(path, false)
      }
    })()
  }, [showHidden])

  // tree 变化时：仅在 URL 对应节点「出现 / 类型变化 / 路径变化」时更新 selectedNode。
  // 同路径不重写——文件夹 children 已在渲染时从 tree 解析；避免延迟 load 触发无意义
  // setSelectedNode，把树/列光标拽回或清空浏览进度。
  useEffect(() => {
    if (tree.length === 0) return
    const path = stripPrefix(window.location.pathname)

    if (!path) {
      setSelectedNode((prev) => (prev?.path === '' ? prev : makeRootNode(tree, dirName)))
      return
    }

    const node = findNodeByPath(tree, path)
    if (!node) return
    setSelectedNode((prev) => {
      if (prev?.path === node.path && prev?.type === node.type) return prev
      return node
    })
  }, [tree])

  // 浏览器前进/后退
  const handlePopState = useCallback((e: PopStateEvent) => {
    setActiveDiffPair(parseDiffQuery())
    const path = e.state?.path ?? stripPrefix(window.location.pathname)
    const isFolder = e.state?.isFolder
    revealHiddenForPath(path)

    if (!path) {
      setSelectedNode(makeRootNode(tree, dirName))
      setHasNavHistory(false)
      return
    }

    if (isFolder) {
      const node = findNodeByPath(tree, path)
      if (node) setSelectedNode(node)
    } else {
      selectFile(path)
      const node = findNodeByPath(tree, path) ?? { name: path.split('/').pop() || path, type: 'file' as const, path }
      setSelectedNode(node)
    }
  }, [selectFile, tree, dirName, urlPrefix])

  useEffect(() => {
    window.addEventListener('popstate', handlePopState)
    return () => window.removeEventListener('popstate', handlePopState)
  }, [handlePopState])

  // 注意：不要用 currentPath（异步加载结果）回写 selectedNode。
  // 快速上下键时旧请求后完成会把树光标拽回去；选中态以 handleSelect 的实时选择为准。

  return (
    <>
      <div class="app-layout">
        <Sidebar
          tree={tree}
          currentPath={selectedNode?.path ?? stripPrefix(window.location.pathname)}
          onSelect={handleSelect}
          onExpandFolder={(path) => loadChildren(path)}
          onExpandedFoldersChange={setExpandedFolders}
          query={query}
          onQueryChange={setQuery}
          searchType={searchType}
          onTypeChange={setSearchType}
          searchResults={results}
          searchLoading={searchLoading}
          dirName={dirName}
          open={sidebarOpen}
          onClose={() => setSidebarOpen(false)}
          collapsed={sidebarCollapsed}
          treeLoading={treeLoading}
          showHidden={showHidden}
          onToggleShowHidden={handleToggleShowHidden}
          relativePoint={relativePoint}
          anchorError={anchorError}
          onSetRelativePoint={(p) => setRelativePoint(p)}
          onClearRelativePoint={() => setRelativePoint(null)}
          clipboard={clipboard}
          onCopy={(nodes) => setClipboard({ nodes, mode: 'copy' })}
          onCut={(nodes) => setClipboard({ nodes, mode: 'cut' })}
          onClearClipboard={() => setClipboard(null)}
          shareMode={!!window.__VMD_SHARE_TOKEN__}
          onRefreshDir={(p) => { void loadChildren(p, true) }}
          searchInputRef={searchInputRef}
          searchTruncatedByDepth={truncatedByDepth}
          searchDeepMode={deepMode}
          onDeepSearch={triggerDeepSearch}
          compareSourcePath={compareSourcePath}
          onSelectCompareSource={handleSelectCompareSource}
          onCompareFiles={handleCompareFiles}
          headerExtra={
            mountAlias ? (
              <MountSelector
                currentAlias={mountAlias}
                mounts={window.__VMD_MOUNTS__ || []}
              />
            ) : null
          }
        />
        <div style={{ flex: 1, display: 'flex', flexDirection: 'column', overflow: 'hidden', minWidth: 0 }}>
          {activeDiffPair ? (
            <div class="web-diff-host" data-testid="web-diff-host">
              {diffContents.loading ? (
                <div class="diff-empty-state">正在加载对比文件…</div>
              ) : diffContents.error ? (
                <div class="diff-empty-state">
                  <div>{diffContents.error}</div>
                  <button type="button" class="btn" onClick={handleCloseDiff}>关闭对比</button>
                </div>
              ) : (
                <DiffWorkspace
                  kind="file-2way"
                  leftPath={activeDiffPair.left}
                  rightPath={activeDiffPair.right}
                  leftLabel={activeDiffPair.left}
                  rightLabel={activeDiffPair.right}
                  leftContent={diffContents.left}
                  rightContent={diffContents.right}
                  leftWritable={!window.__VMD_SHARE_TOKEN__}
                  rightWritable={!window.__VMD_SHARE_TOKEN__}
                  theme={theme}
                  onSave={!window.__VMD_SHARE_TOKEN__ ? async (side, next) => {
                    const targetPath = side === 'left' ? activeDiffPair.left : activeDiffPair.right
                    const ok = await saveFile(targetPath, next)
                    if (ok) {
                      setDiffContents((p) => side === 'left' ? { ...p, left: next } : { ...p, right: next })
                      if (currentPath === targetPath) setContentForPath(targetPath, next)
                    }
                    return ok
                  } : undefined}
                  onSwap={() => {
                    const swapped = { left: activeDiffPair.right, right: activeDiffPair.left }
                    setActiveDiffPair(swapped)
                    syncDiffUrl(swapped)
                  }}
                  onPickFile={(side) => setDiffPickerSide(side)}
                  onClose={handleCloseDiff}
                />
              )}
            </div>
          ) : (
          <ContentArea
          filePath={currentPath}
          content={content}
          contentReady={!!currentPath && loadedPath === currentPath}
          loading={loading}
          error={error}
          theme={theme}
          onSave={handleSave}
          onSilentReload={handleSilentReload}
          watchConnected={watchConnected}
          onNavigate={(path: string) => {
            // navigate-file 内部触发，path 是文件路径
            const node = findNodeByPath(tree, path) ?? { name: path.split('/').pop() || path, type: 'file' as const, path }
            handleSelect(node)
          }}
            onToggleSidebar={() => setSidebarOpen(o => !o)}
            sidebarCollapsed={sidebarCollapsed}
            onToggleDesktopSidebar={handleToggleDesktopSidebar}
            themeToggle={<ThemeToggle theme={theme} onToggle={onThemeToggle} />}
            onOpenSettings={() => setSettingsOpen(true)}
          selectedNode={
            // 始终用 tree 上的最新节点渲染文件夹，避免 mkdir/SSE 后 selectedNode 快照 children 过期；
            // 若树上节点尚未挂载 children 而直链已预取 children，则保留已预取的 children
            selectedNode?.type === 'folder'
              ? (selectedNode.path === ''
                ? makeRootNode(tree, dirName)
                : (() => {
                    const treeNode = findNodeByPath(tree, selectedNode.path)
                    if (!treeNode) return selectedNode
                    if (treeNode.children == null && selectedNode.children != null) {
                      return { ...treeNode, children: selectedNode.children }
                    }
                    return treeNode
                  })())
              : selectedNode
          }
          tree={tree}
          onSelectNode={handleSelect}
          loadChildren={loadChildren}
          folderLoadError={
            selectedNode?.type === 'folder' ? childErrors[selectedNode.path] ?? null : null
          }
          onRetryLoadChildren={(path: string) => { void loadChildren(path, true) }}
          clipboard={clipboard}
          onCopy={(nodes) => setClipboard({ nodes, mode: 'copy' })}
          onCut={(nodes) => setClipboard({ nodes, mode: 'cut' })}
          onClearClipboard={() => setClipboard(null)}
          onSwipe={handleSwipe}
          shareMode={!!window.__VMD_SHARE_TOKEN__}
            showHidden={showHidden}
            compareSourcePath={compareSourcePath}
            onSelectCompareSource={handleSelectCompareSource}
            onCompareFiles={handleCompareFiles}
          />
          )}
        </div>
      </div>
      {settingsOpen && (
        <SettingsDialog
          onClose={() => setSettingsOpen(false)}
          currentMountAlias={mountAlias}
          // 分享链接的访客不是管理员，挂载设置对他们不可见
          mountConfigurable={!window.__VMD_SHARE_TOKEN__}
        />
      )}
      <QuickOpenModal
        open={quickOpen || diffPickerSide !== null}
        onClose={() => {
          setQuickOpen(false)
          setDiffPickerSide(null)
        }}
        onSelectFile={(node) => {
          if (diffPickerSide && activeDiffPair) {
            const next = diffPickerSide === 'left'
              ? { ...activeDiffPair, left: node.path }
              : { ...activeDiffPair, right: node.path }
            setDiffPickerSide(null)
            setActiveDiffPair(next)
            syncDiffUrl(next)
            return
          }
          handleSelect(node)
        }}
        showHidden={showHidden}
        relativePoint={relativePoint}
        dirName={dirName}
      />
    </>
  )
}

export default App
