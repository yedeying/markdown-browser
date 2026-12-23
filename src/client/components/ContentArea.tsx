import { useRef, useState, useEffect, useCallback, useMemo } from 'preact/hooks'
import type { FunctionalComponent, ComponentChildren } from 'preact'
import MarkdownPreview from './MarkdownPreview.js'
import Editor, { type EditorHandle } from './Editor.js'
import FolderView, { type ClipboardState } from './FolderView.js'
import FolderBreadcrumb from './FolderBreadcrumb.js'
import { getFileType, getEditorLang, isBinaryContent } from '../utils/fileType.js'
import type { FileNode } from '../../types.js'
import ShareDialog from './ShareDialog.js'
import { apiFetch, fsApi, getSharePrefix } from '../utils/fsApi.js'
import { downloadSingleFile } from '../utils/download.js'
import Icon from './ui/Icon.js'
import Skeleton from './ui/Skeleton.js'
import EmptyState from './ui/EmptyState.js'
import { SafePluginSlot } from './ui/ErrorBoundary.js'
import ExternalUpdateBanner from './ui/ExternalUpdateBanner.js'
import { showToast } from './ui/Toast.js'
import { getScroll, setScroll } from '../utils/scrollMemory.js'
import { stickyScrollToEnd } from '../utils/scrollPin.js'
import { findNodeByPath } from '../utils/treeNode.js'
import { getMdDraft, setMdDraft, clearMdDraft } from '../utils/mdDraft.js'
import { hasConflictMarkers } from '../../shared/diff/conflictParser.js'
import type { DiffFilePatch } from '../../shared/diff/types.js'
import DiffWorkspace from './diff/DiffWorkspace.js'
import { useDelayedFlag } from '../hooks/useDelayedFlag.js'
import { mediaPlaylistForPath } from '../utils/galleryMedia.js'
import { pluginRegistry, usePluginsVersion } from '../plugins/registry.js'
import { registerBuiltinPlugins } from '../plugins/builtin/index.js'
import { usePluginPref } from '../plugins/prefs.js'
import { hasPendingPluginJump, takePluginJump } from '../plugins/jumpStore.js'
import type { PluginSettingDef } from '../plugins/types.js'
import {
  computeSymmetricReadingWidth,
  getPref,
  setPref,
  subscribePref,
} from '../utils/prefs.js'

registerBuiltinPlugins()

/** 工具栏内嵌插件设置控件（支持 select 与 toggle） */
const PluginToolbarControl: FunctionalComponent<{
  pluginId: string
  setting: PluginSettingDef
}> = ({ pluginId, setting }) => {
  if (setting.type === 'toggle') {
    const [checked, setChecked] = usePluginPref<boolean>(pluginId, setting.key, Boolean(setting.defaultValue))
    return (
      <button
        type="button"
        class={`btn${checked ? ' active' : ''}`}
        data-testid={`plugin-setting-${pluginId}-${setting.key}`}
        aria-pressed={checked}
        onClick={() => setChecked(!checked)}
      >
        {setting.label}
      </button>
    )
  }
  const allowed = setting.options?.map((o) => o.value)
  const [val, setVal] = usePluginPref<string>(pluginId, setting.key, String(setting.defaultValue), allowed)
  return (
    <select
      class="plugin-toolbar-select"
      data-testid={`plugin-setting-${pluginId}-${setting.key}`}
      aria-label={setting.label}
      value={val}
      onChange={(e) => setVal((e.currentTarget as HTMLSelectElement).value)}
    >
      {(setting.options || []).map(({ value, label }) => (
        <option value={value} key={value}>{label}</option>
      ))}
    </select>
  )
}

/** 移动端更多菜单内的插件设置项（支持 select 与 toggle） */
const PluginDropdownSetting: FunctionalComponent<{
  pluginId: string
  setting: PluginSettingDef
  onDone: () => void
}> = ({ pluginId, setting, onDone }) => {
  if (setting.type === 'toggle') {
    const [checked, setChecked] = usePluginPref<boolean>(pluginId, setting.key, Boolean(setting.defaultValue))
    return (
      <button
        type="button"
        class={`header-dropdown-item${checked ? ' active' : ''}`}
        onClick={() => { setChecked(!checked); onDone() }}
      >
        {setting.label}{checked ? ' ✓' : ''}
      </button>
    )
  }
  const allowed = setting.options?.map((o) => o.value)
  const [val, setVal] = usePluginPref<string>(pluginId, setting.key, String(setting.defaultValue), allowed)
  return (
    <>
      <div class="header-dropdown-label">{setting.label}</div>
      {(setting.options || []).map(({ value, label }) => (
        <button
          class={`header-dropdown-item${val === value ? ' active' : ''}`}
          key={value}
          onClick={() => { setVal(value); onDone() }}
        >
          {label}
        </button>
      ))}
    </>
  )
}

/** 绕过容器上的 scroll-behavior: smooth，瞬间设置 scrollTop，避免恢复阅读位置或切文件时缓慢滚动 */
function setScrollTopInstant(el: HTMLElement, top: number): void {
  const prev = el.style.scrollBehavior
  el.style.scrollBehavior = 'auto'
  el.scrollTop = top
  el.style.scrollBehavior = prev
}

type ViewMode = 'preview' | 'edit' | 'code-only'

interface Props {
  filePath: string | null
  content: string | null
  /** content 已对应当前 filePath；缺省时回退为 !loading && content != null（单文件模式） */
  contentReady?: boolean
  loading: boolean
  error: string | null
  theme: 'dark' | 'light'
  onSave?: (path: string, content: string) => Promise<boolean>
  onSSEEvent?: (cb: () => void) => void
  /**
   * SSE 检测到磁盘文件变化、且当前无未保存改动时，由 App 触发的静默重载（重新 loadFile）。
   * 返回 false 表示重载被抑制（例如刚刚自己保存过），此时不应再等待恢复滚动位置。
   */
  onSilentReload?: () => void | boolean | Promise<boolean>
  /** 文件夹 children 懒加载失败的错误信息（避免骨架屏永久 shimmer） */
  folderLoadError?: string | null
  /** 重试加载文件夹 children */
  onRetryLoadChildren?: (path: string) => void
  watchConnected?: boolean
  onNavigate?: (path: string) => void
  themeToggle?: ComponentChildren
  onOpenSettings?: () => void
  // 移动端汉堡菜单
  onToggleSidebar?: () => void
  // 桌面端左侧目录收起/展开
  sidebarCollapsed?: boolean
  onToggleDesktopSidebar?: () => void
  // 文件夹视图相关
  selectedNode?: FileNode | null
  tree?: FileNode[]
  onSelectNode?: (node: FileNode) => void
  /** 懒加载：文件夹 children 未就绪时触发拉取 */
  loadChildren?: (path: string, force?: boolean) => void
  // 剪贴板（App 级别管理）
  clipboard?: ClipboardState | null
  onCopy?: (nodes: FileNode[]) => void
  onCut?: (nodes: FileNode[]) => void
  onClearClipboard?: () => void
  // 应用内导航（手势处理，由父组件决定行为）
  onSwipe?: (direction: 'left' | 'right') => void
  // 分享模式（访客只读）
  shareMode?: boolean
  /** 是否显示隐藏文件（点文件），默认隐藏 */
  showHidden?: boolean
  /** 手动双文件对比透传给 FolderView */
  compareSourcePath?: string | null
  onSelectCompareSource?: (path: string) => void
  onCompareFiles?: (leftPath: string, rightPath: string) => void
}

const ContentArea: FunctionalComponent<Props> = ({
  filePath,
  content,
  contentReady: contentReadyProp,
  loading,
  error,
  theme,
  onSave,
  onSilentReload,
  folderLoadError = null,
  onRetryLoadChildren,
  watchConnected,
  onNavigate,
  themeToggle,
  onOpenSettings,
  onToggleSidebar,
  sidebarCollapsed = false,
  onToggleDesktopSidebar,
  selectedNode,
  tree,
  onSelectNode,
  loadChildren,
  clipboard,
  onCopy,
  onCut,
  onClearClipboard,
  onSwipe,
  shareMode = false,
  showHidden = false,
  compareSourcePath = null,
  onSelectCompareSource,
  onCompareFiles,
}) => {
  const isShareMode = shareMode || !!getSharePrefix()
  const pluginsVersion = usePluginsVersion()
  const fileType = filePath ? getFileType(filePath) : 'markdown'
  const isEditable = fileType === 'markdown' || fileType === 'code' || fileType === 'text'
  const contentReady = contentReadyProp ?? (!loading && content !== null)
  const mediaPlaylist = useMemo(() => {
    if (!filePath || (fileType !== 'image' && fileType !== 'video')) return []
    return mediaPlaylistForPath(filePath, tree, showHidden)
  }, [filePath, fileType, tree, showHidden])

  const handleMediaNavigate = useCallback((path: string) => {
    const node = findNodeByPath(tree || [], path)
    if (node && onSelectNode) {
      onSelectNode(node)
      return
    }
    onNavigate?.(path)
  }, [tree, onSelectNode, onNavigate])

  // 按插件注册表解析当前文件插件（高优先级专用插件优先，sniff 返回 null 自动回落）
  const resolvedFile = useMemo(() => {
    if (!filePath) return null
    return pluginRegistry.resolveFile(filePath, contentReady ? content : null)
  }, [filePath, content, contentReady, pluginsVersion])
  const activePlugin = resolvedFile?.plugin ?? null
  const activePluginId = activePlugin?.id ?? '__none__'
  const pluginModes = activePlugin?.modes ?? []
  const defaultPluginMode = activePlugin?.defaultMode ?? pluginModes[0]?.id ?? 'preview'
  const allowedPluginModes = useMemo(() => pluginModes.map((m) => m.id), [activePluginId])
  const [storedPluginMode, setStoredPluginMode] = usePluginPref<string>(
    activePluginId,
    'mode',
    defaultPluginMode,
    allowedPluginModes.length > 0 ? allowedPluginModes : undefined,
  )
  const activePluginMode = allowedPluginModes.length > 0
    ? (allowedPluginModes.includes(storedPluginMode) ? storedPluginMode : defaultPluginMode)
    : defaultPluginMode

  const isSplitEditable = !!activePlugin?.supportsSplitEdit
  const hasCustomPreview = !!activePlugin?.renderMain && !activePlugin.editorOnly
  const diffTotalStats = useMemo(() => {
    if (activePlugin?.id !== 'builtin.diff' || !Array.isArray(resolvedFile?.parsed)) return null
    const files = resolvedFile!.parsed as DiffFilePatch[]
    return {
      added: files.reduce((s, f) => s + f.addedLines, 0),
      removed: files.reduce((s, f) => s + f.removedLines, 0),
      files: files.length,
    }
  }, [activePlugin?.id, resolvedFile?.parsed])

  // 默认视图由命中插件同步决定，避免切换时闪烁
  const defaultViewMode: ViewMode =
    hasCustomPreview ? 'preview' : (isEditable ? 'code-only' : 'preview')
  const [viewModeOverride, setViewModeOverride] = useState<{ path: string; mode: ViewMode } | null>(null)
  const viewMode: ViewMode =
    filePath && viewModeOverride?.path === filePath
      ? viewModeOverride.mode
      : defaultViewMode
  const setViewMode = useCallback((mode: ViewMode) => {
    if (!filePath) return
    setViewModeOverride({ path: filePath, mode })
  }, [filePath])

  const [editContent, setEditContent] = useState(content || '')
  const [unsaved, setUnsaved] = useState(false)
  /** 编辑态右侧预览节流，避免每键全量 marked/katex */
  const [livePreviewMd, setLivePreviewMd] = useState(content || '')
  const livePreviewAtRef = useRef(0)
  const livePreviewTrailRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const livePreviewPendingRef = useRef(content || '')
  const [saving, setSaving] = useState(false)
  const [conflictModePath, setConflictModePath] = useState<string | null>(null)
  const fileHasConflicts = useMemo(
    () => !isShareMode && isEditable && contentReady && content !== null && hasConflictMarkers(content),
    [isShareMode, isEditable, contentReady, content],
  )
  const showingConflictResolver = !!filePath && fileHasConflicts && conflictModePath === filePath
  // SSE 检测到磁盘变化、但本地有未保存编辑时：不静默覆盖，弹出提示条让用户选择
  const [externalUpdatePending, setExternalUpdatePending] = useState(false)
  // 待恢复滚动位置的文件路径与可选实时高度（打开文件 / 静默重载都会置位）；
  // 记路径而不是布尔值，这样切到别的文件时上一个待恢复请求会自动失效。
  // top 非空时优先用重载前现场捕获的 scrollTop（避免 200ms 防抖未落盘或 sessionStorage 不可用），否则读 getScroll。
  const restoreScrollForRef = useRef<{ path: string; top: number | null } | null>(null)
  const contentBodyRef = useRef<HTMLDivElement>(null)
  const tocRef = useRef<HTMLElement | null>(null)
  const previewContentRef = useRef<HTMLElement | null>(null)
  const editorRef = useRef<EditorHandle | null>(null)
  const previewPaneRef = useRef<HTMLDivElement>(null)

  // 文件切换时重置未保存态与滚动；视图模式由 defaultViewMode 同步决定，不在此异步 set
  useEffect(() => {
    setUnsaved(false)
    setExternalUpdatePending(false)
    setEditContent('') // 立刻清空，避免下一文件用 code-only 时闪一帧旧 raw
    if (contentBodyRef.current) {
      setScrollTopInstant(contentBodyRef.current, 0)
    }
    restoreScrollForRef.current = filePath ? { path: filePath, top: null } : null
  }, [filePath])

  // content 就绪后同步编辑缓冲；未保存时不覆盖；Markdown 存在未提交本地草稿时自动恢复而不改写磁盘
  useEffect(() => {
    if (contentReady && content !== null && !unsaved) {
      if (!isShareMode && fileType === 'markdown' && filePath) {
        const draft = getMdDraft(filePath)
        if (draft !== null && draft !== content) {
          setEditContent(draft)
          setUnsaved(true)
          return
        }
        if (draft === content) {
          clearMdDraft(filePath)
        }
      }
      setEditContent(content)
    }
  }, [content, contentReady, unsaved, filePath, fileType, isShareMode])

  // 未保存用本地缓冲；否则直接用已就绪的 content，避免 effect 晚一帧导致 raw 闪烁
  const editorValue = unsaved
    ? editContent
    : (contentReady && content !== null ? content : editContent)

  // 双栏编辑：预览节流 ~50ms（leading + trailing，连打时定期刷新）
  livePreviewPendingRef.current = editorValue
  useEffect(() => {
    if (viewMode !== 'edit') {
      if (livePreviewTrailRef.current) {
        clearTimeout(livePreviewTrailRef.current)
        livePreviewTrailRef.current = null
      }
      setLivePreviewMd(editorValue)
      return
    }

    const INTERVAL = 50
    const elapsed = Date.now() - livePreviewAtRef.current
    if (elapsed >= INTERVAL) {
      if (livePreviewTrailRef.current) {
        clearTimeout(livePreviewTrailRef.current)
        livePreviewTrailRef.current = null
      }
      livePreviewAtRef.current = Date.now()
      setLivePreviewMd(editorValue)
      return
    }

    // 已有 trailing：只更新 pending，不重置计时（否则会退化成防抖）
    if (livePreviewTrailRef.current) return
    livePreviewTrailRef.current = setTimeout(() => {
      livePreviewTrailRef.current = null
      livePreviewAtRef.current = Date.now()
      setLivePreviewMd(livePreviewPendingRef.current)
    }, INTERVAL - elapsed)
  }, [editorValue, viewMode])

  useEffect(() => () => {
    if (livePreviewTrailRef.current) {
      clearTimeout(livePreviewTrailRef.current)
      livePreviewTrailRef.current = null
    }
  }, [])

  const handleEditorChange = useCallback((value: string) => {
    setEditContent(value)
    const isDirty = value !== content
    setUnsaved(isDirty)
    if (filePath && fileType === 'markdown' && !isShareMode) {
      if (isDirty) {
        setMdDraft(filePath, value)
      } else {
        clearMdDraft(filePath)
      }
    }
  }, [content, filePath, fileType, isShareMode])

  const handlePasteImage = useCallback(async (file: File): Promise<string | null> => {
    if (!filePath || isShareMode || fileType !== 'markdown') return null
    const res = await fsApi.pasteImage(filePath, file)
    if (!res.ok) {
      showToast(`图片粘贴失败: ${res.error}`, 'error')
      return null
    }
    return res.relativePath
  }, [filePath, isShareMode, fileType])

  // 全选：调用 CodeMirror 的 selectAll
  const handleSelectAll = useCallback(() => {
    editorRef.current?.selectAll()
  }, [])

  const handleCopyAll = useCallback(() => {
    const selection = editorRef.current?.getSelection() ?? ''
    const text = selection || editContent || content || ''
    if (!text) return
    navigator.clipboard.writeText(text).then(() => {
      showToast(selection ? '已复制选区' : '已复制全文', 'success')
    }).catch(() => {
      showToast('复制失败', 'error')
    })
  }, [editContent, content])

  const activeFilePathRef = useRef(filePath)
  activeFilePathRef.current = filePath
  const editContentRef = useRef(editContent)
  editContentRef.current = editContent

  const handleSave = useCallback(async () => {
    if (!filePath || !onSave) return
    const targetPath = filePath
    const snapshot = editContent
    setSaving(true)
    const ok = await onSave(targetPath, snapshot)
    setSaving(false)
    if (ok) {
      if (getFileType(targetPath) === 'markdown' && !isShareMode && getMdDraft(targetPath) === snapshot) {
        clearMdDraft(targetPath)
      }
      // 仅当仍在同一文件且保存期间用户未继续输入新内容时才清除 unsaved
      if (activeFilePathRef.current === targetPath && editContentRef.current === snapshot) {
        setUnsaved(false)
        // 本地内容已落盘，外部变更提示条不再适用
        setExternalUpdatePending(false)
      }
      showToast('保存成功', 'success')
    } else {
      showToast('保存失败', 'error')
    }
  }, [filePath, editContent, onSave])

  const handleCheckboxToggle = useCallback(async (index: number, checked: boolean) => {
    if (!filePath || !onSave) return
    // 基于 editContent（编辑框当前内容）替换，而非 content（磁盘内容）
    // 避免覆盖用户正在编辑的内容
    let count = -1
    const base = editContent || content || ''
    const newContent = base.replace(/^(\s*[-*+]\s+)\[([ x])\]/gm, (_match, prefix) => {
      count++
      if (count === index) {
        return `${prefix}[${checked ? 'x' : ' '}]`
      }
      return _match
    })
    if (newContent !== base) {
      // 同步更新编辑框内容，保持编辑态一致
      setEditContent(newContent)
      const ok = await onSave(filePath, newContent)
      if (ok && fileType === 'markdown' && !isShareMode) {
        clearMdDraft(filePath)
        setUnsaved(false)
      }
    }
  }, [filePath, editContent, content, onSave])

  // navigate-file 事件监听（相对 .md 链接导航）
  useEffect(() => {
    if (!onNavigate) return
    const handler = (e: Event) => {
      const { path } = (e as CustomEvent<{ path: string }>).detail
      if (path) onNavigate(path)
    }
    window.addEventListener('navigate-file', handler)
    return () => window.removeEventListener('navigate-file', handler)
  }, [onNavigate])

  // SSE 磁盘文件变化事件（由 App 转发）：
  // - 无未保存改动（预览 / 编辑但已保存）→ 静默重载并恢复滚动位置
  // - 有未保存改动 → 不覆盖，弹出提示条让用户选择
  useEffect(() => {
    let cancelled = false
    const handler = async (e: Event) => {
      const { path, reconnect } = (e as CustomEvent<{ path: string; reconnect?: boolean }>).detail
      if (!filePath || path !== filePath) return
      if (unsaved) {
        // SSE 重连补查时，仅在磁盘内容确实与已加载基准不同才提示外部更新，避免误报
        if (reconnect && content !== null) {
          try {
            const res = await apiFetch(`/api/file/${encodeURI(path)}`)
            if (cancelled || activeFilePathRef.current !== path) return
            if (res.ok && (await res.text()) === content) return
          } catch {
            return
          }
        }
        if (cancelled || activeFilePathRef.current !== path) return
        setExternalUpdatePending(true)
      } else {
        const liveTop = contentBodyRef.current ? contentBodyRef.current.scrollTop : null
        if (liveTop !== null) setScroll(filePath, liveTop)
        restoreScrollForRef.current = { path: filePath, top: liveTop }
        const reloaded = await onSilentReload?.()
        // 重载被抑制（self-save 窗口内或内容无变化）：撤回待恢复标记，
        // 否则它会残留到下一次无关的 content 变化上
        if (reloaded === false && restoreScrollForRef.current?.path === filePath) {
          restoreScrollForRef.current = null
        }
      }
    }
    window.addEventListener('vmd:file-reload', handler)
    return () => {
      cancelled = true
      window.removeEventListener('vmd:file-reload', handler)
    }
  }, [filePath, unsaved, content, onSilentReload])

  // 提示条：加载新版本 —— 主动放弃本地未保存编辑，重载磁盘内容
  const handleExternalReload = useCallback(async () => {
    setExternalUpdatePending(false)
    setUnsaved(false)
    if (filePath && fileType === 'markdown' && !isShareMode) {
      clearMdDraft(filePath)
    }
    const liveTop = contentBodyRef.current ? contentBodyRef.current.scrollTop : null
    if (filePath && liveTop !== null) setScroll(filePath, liveTop)
    restoreScrollForRef.current = filePath ? { path: filePath, top: liveTop } : null
    const reloaded = await onSilentReload?.()
    if (reloaded === false && restoreScrollForRef.current?.path === filePath) {
      restoreScrollForRef.current = null
    }
  }, [filePath, fileType, isShareMode, onSilentReload])

  // 提示条：忽略 —— 保留本地未保存编辑，不重载
  const handleDismissExternalUpdate = useCallback(() => {
    setExternalUpdatePending(false)
  }, [])

  // 内容渲染完成后恢复滚动位置（同步首帧 + rAF 重试，等待预览重新排版）。
  // 覆盖两种场景：会话内重新打开同一文件、SSE 静默重载。
  useEffect(() => {
    const pending = restoreScrollForRef.current
    if (!pending) return
    // 已经切到别的文件：待恢复请求作废
    if (pending.path !== filePath) {
      restoreScrollForRef.current = null
      return
    }
    // 内容尚未到达，等下一次 content 变化
    if (!contentReady) return
    // 列视图插件带 jumpState 跳转：让位给下面的插件定位 effect，避免被旧像素位置覆盖
    if (hasPendingPluginJump(pending.path)) {
      restoreScrollForRef.current = null
      return
    }
    restoreScrollForRef.current = null
    const target = pending.top !== null ? pending.top : getScroll(pending.path)
    if (!target) return
    const apply = () => {
      if (contentBodyRef.current) setScrollTopInstant(contentBodyRef.current, target)
    }
    apply()
    requestAnimationFrame(() => {
      apply()
      requestAnimationFrame(apply)
    })
  }, [content, contentReady, filePath])

  // 消费列视图插件写入的 jump payload 并交给插件完成定位
  useEffect(() => {
    if (!filePath || !contentReady || viewMode !== 'preview' || !activePlugin?.onConsumeJump) return
    const payload = takePluginJump(activePlugin.id, filePath)
    if (payload === null) return
    let frames = 0
    let rafId = 0
    const locate = () => {
      const container = contentBodyRef.current
      try {
        if (container && activePlugin.onConsumeJump?.({ path: filePath, payload, container })) {
          return
        }
      } catch (err) {
        console.error(`[vmd:plugin] ${activePlugin.id} onConsumeJump failed:`, err)
        return
      }
      if (++frames > 40) return
      rafId = requestAnimationFrame(locate)
    }
    rafId = requestAnimationFrame(locate)
    return () => cancelAnimationFrame(rafId)
  }, [filePath, contentReady, viewMode, activePlugin, activePluginMode, selectedNode])

  // 预览模式下滚动位置持久化（防抖）。
  // 卸载/切文件时 flush 一次，避免最后 200ms 内的滚动被丢掉。
  useEffect(() => {
    const el = contentBodyRef.current
    if (!el || viewMode !== 'preview' || !filePath) return
    let timer: ReturnType<typeof setTimeout>
    let dirty = false
    const persist = () => {
      dirty = false
      setScroll(filePath, el.scrollTop)
    }
    const flush = () => {
      if (!dirty) return
      clearTimeout(timer)
      persist()
    }
    const handleScroll = () => {
      dirty = true
      clearTimeout(timer)
      timer = setTimeout(persist, 200)
    }
    el.addEventListener('scroll', handleScroll, { passive: true })
    // 关闭标签页 / 切后台也要落盘（pagehide 在移动端比 beforeunload 可靠）
    window.addEventListener('pagehide', flush)
    return () => {
      flush()
      clearTimeout(timer)
      el.removeEventListener('scroll', handleScroll)
      window.removeEventListener('pagehide', flush)
    }
  }, [viewMode, filePath])

  // 双栏编辑模式的滚动同步（编辑器 ↔ 预览，按百分比）
  useEffect(() => {
    if (viewMode !== 'edit') return

    let cleanup: (() => void) | undefined
    let cleanupSticky: (() => void) | undefined
    let raf = 0
    let tries = 0

    // 等 DOM 渲染完毕后再绑定；Editor 的 EditorView 由子组件 effect 创建，
    // 可能晚于父组件这一帧，拿不到 ref 就继续等而不是放弃。
    const bind = () => {
      const scrollDOM = editorRef.current?.getScrollDOM()
      const previewEl = previewPaneRef.current
      if (!scrollDOM || !previewEl) {
        if (++tries < 300) raf = requestAnimationFrame(bind)
        return
      }

      // 双向同步只在「用户正在操作的那一侧」生效：程序化写入另一侧会产生回声 scroll，
      // 若回声又反过来写回，就会和编辑器不断增高的高度互相拉扯（表现为滚不到底、总被拉回）。
      // 因此：记录自己写入的目标位置，回声到达时跳过；并且回声不触发反向同步。
      const EPS = 2
      let expectedEditorTop: number | null = null
      let expectedPreviewTop: number | null = null
      /** 'editor' | 'preview'：当前由哪一侧驱动 */
      let driver: 'editor' | 'preview' | null = null

      const syncFromEditor = () => {
        const top = scrollDOM.scrollTop
        if (expectedEditorTop !== null && Math.abs(top - expectedEditorTop) <= EPS) {
          // 自己写进去的位置的回声
          expectedEditorTop = null
          return
        }
        expectedEditorTop = null
        if (driver === 'preview') return
        driver = 'editor'
        const edMax = scrollDOM.scrollHeight - scrollDOM.clientHeight
        const pvMax = previewEl.scrollHeight - previewEl.clientHeight
        // 编辑器贴底就直接把预览也贴底：两侧高度估算方式不同，百分比在中段会漂
        const target =
          edMax > 0 && top >= edMax - EPS ? pvMax : (top / (edMax || 1)) * pvMax
        if (Math.abs(previewEl.scrollTop - target) > EPS) {
          expectedPreviewTop = target
          previewEl.scrollTop = target
        }
        requestAnimationFrame(() => {
          if (driver === 'editor') driver = null
        })
      }

      const syncFromPreview = () => {
        const top = previewEl.scrollTop
        if (expectedPreviewTop !== null && Math.abs(top - expectedPreviewTop) <= EPS) {
          expectedPreviewTop = null
          return
        }
        expectedPreviewTop = null
        if (driver === 'editor') return
        driver = 'preview'
        const pvMax = previewEl.scrollHeight - previewEl.clientHeight
        const edMax = scrollDOM.scrollHeight - scrollDOM.clientHeight
        const target =
          pvMax > 0 && top >= pvMax - EPS ? edMax : (top / (pvMax || 1)) * edMax
        if (Math.abs(scrollDOM.scrollTop - target) > EPS) {
          expectedEditorTop = target
          scrollDOM.scrollTop = target
        }
        requestAnimationFrame(() => {
          if (driver === 'preview') driver = null
        })
      }

      scrollDOM.addEventListener('scroll', syncFromEditor, { passive: true })
      previewEl.addEventListener('scroll', syncFromPreview, { passive: true })

      // 编辑器内容高度在滚动中被逐步测量变高，一次滚到底到不了真正末尾，这里补齐；
      // 预览侧同理（图片/代码块懒渲染也会改变高度）
      cleanupSticky = stickyScrollToEnd(scrollDOM)
      const cleanupStickyPreview = stickyScrollToEnd(previewEl)

      cleanup = () => {
        scrollDOM.removeEventListener('scroll', syncFromEditor)
        previewEl.removeEventListener('scroll', syncFromPreview)
        cleanupSticky?.()
        cleanupStickyPreview()
      }
    }

    raf = requestAnimationFrame(bind)

    return () => {
      cancelAnimationFrame(raf)
      cleanup?.()
      cleanupSticky?.()
    }
  }, [viewMode])

  // 纯编辑器视图：挂上同样的「一次滚到底」补齐。
  // Editor 是子组件，其 EditorView（含 scrollDOM）要等它自己的 effect 才创建，
  // 父组件这一帧的 rAF 可能早于它，拿不到 ref 就必须继续等，不能只试一次。
  useEffect(() => {
    if (viewMode !== 'code-only') return
    let cleanup: (() => void) | undefined
    let raf = 0
    let tries = 0
    const attach = () => {
      const scrollDOM = editorRef.current?.getScrollDOM()
      if (scrollDOM) {
        cleanup = stickyScrollToEnd(scrollDOM)
        return
      }
      if (++tries < 300) raf = requestAnimationFrame(attach)
    }
    raf = requestAnimationFrame(attach)
    return () => {
      cancelAnimationFrame(raf)
      cleanup?.()
    }
  }, [viewMode, filePath])

  // Ctrl/Cmd+S 快捷键
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === 's') {
        e.preventDefault()
        if (unsaved && isEditable && onSave) {
          handleSave()
        }
      }
    }
    window.addEventListener('keydown', handler)
    return () => window.removeEventListener('keydown', handler)
  }, [unsaved, isEditable, onSave, handleSave])

  // 分享弹窗
  const [shareDialogOpen, setShareDialogOpen] = useState(false)

  // 下载当前文件
  const handleDownload = useCallback(() => {
    if (!filePath) return
    downloadSingleFile(filePath)
  }, [filePath])

  // 移动端左右滑手势：右滑后退/展开侧边栏，左滑前进（由父组件决定行为）
  const swipeRef = useRef<{ x: number; y: number; t: number } | null>(null)
  const mainRef = useRef<HTMLElement>(null)
  useEffect(() => {
    const el = mainRef.current
    if (!el) return

    const onTouchStart = (e: TouchEvent) => {
      const t = e.touches[0]
      swipeRef.current = { x: t.clientX, y: t.clientY, t: Date.now() }
    }

    const onTouchEnd = (e: TouchEvent) => {
      if (!swipeRef.current) return
      const t = e.changedTouches[0]
      const dx = t.clientX - swipeRef.current.x
      const dy = t.clientY - swipeRef.current.y
      const dt = Date.now() - swipeRef.current.t
      swipeRef.current = null

      // 必须是以水平方向为主的快速滑动
      if (Math.abs(dx) < 60 || Math.abs(dy) > Math.abs(dx) * 0.6 || dt > 400) return

      if (dx > 0) {
        // 右滑
        onSwipe?.('right')
      } else {
        // 左滑
        onSwipe?.('left')
      }
    }

    el.addEventListener('touchstart', onTouchStart, { passive: true })
    el.addEventListener('touchend', onTouchEnd, { passive: true })
    return () => {
      el.removeEventListener('touchstart', onTouchStart)
      el.removeEventListener('touchend', onTouchEnd)
    }
  }, [onSwipe])

  // 移动端更多菜单
  const [moreMenuOpen, setMoreMenuOpen] = useState(false)
  const moreMenuRef = useRef<HTMLDivElement>(null)
  // 点击外部关闭 more 菜单
  useEffect(() => {
    if (!moreMenuOpen) return
    const handler = (e: MouseEvent) => {
      if (moreMenuRef.current && !moreMenuRef.current.contains(e.target as Node)) {
        setMoreMenuOpen(false)
      }
    }
    document.addEventListener('mousedown', handler)
    return () => document.removeEventListener('mousedown', handler)
  }, [moreMenuOpen])

  const fileName = filePath ? filePath.split('/').pop() : null
  const isFolderView = selectedNode?.type === 'folder'

  // 右侧文章目录（TOC）收起/展开开关（持久化到 localStorage）
  const [tocCollapsed, setTocCollapsedState] = useState(() => getPref('tocCollapsed'))
  useEffect(() => subscribePref('tocCollapsed', setTocCollapsedState), [])
  const handleToggleToc = useCallback(() => {
    setPref('tocCollapsed', !getPref('tocCollapsed'))
  }, [])

  // 阅读视野对称拖拽调宽（左右任一侧拖动，居中内容对称增减 2Δx）
  const readingFrameRef = useRef<HTMLDivElement>(null)
  const [resizingWidth, setResizingWidth] = useState<number | null>(null)
  const readingDragRef = useRef<{
    side: 'left' | 'right'
    startX: number
    startWidth: number
    maxAvailable: number
    currentWidth: number
  } | null>(null)

  const handleReadingResizeMove = useCallback((e: PointerEvent) => {
    const drag = readingDragRef.current
    if (!drag) return
    const next = computeSymmetricReadingWidth(
      drag.startWidth,
      e.clientX - drag.startX,
      drag.side,
      drag.maxAvailable,
    )
    drag.currentWidth = next
    document.documentElement.style.setProperty('--reading-width', `${next}px`)
    setResizingWidth(next)
  }, [])

  const handleReadingResizeEnd = useCallback(() => {
    const drag = readingDragRef.current
    if (drag) {
      setPref('readingWidthCustom', drag.currentWidth)
    }
    readingDragRef.current = null
    setResizingWidth(null)
    window.removeEventListener('pointermove', handleReadingResizeMove)
    window.removeEventListener('pointerup', handleReadingResizeEnd)
    window.removeEventListener('pointercancel', handleReadingResizeEnd)
  }, [handleReadingResizeMove])

  useEffect(() => {
    return () => {
      window.removeEventListener('pointermove', handleReadingResizeMove)
      window.removeEventListener('pointerup', handleReadingResizeEnd)
      window.removeEventListener('pointercancel', handleReadingResizeEnd)
    }
  }, [handleReadingResizeMove, handleReadingResizeEnd])

  const startReadingWidthResize = (side: 'left' | 'right', e: PointerEvent) => {
    e.preventDefault()
    const frameEl = readingFrameRef.current
    const bodyEl = contentBodyRef.current
    if (!frameEl || !bodyEl) return
    const frameWidth = frameEl.getBoundingClientRect().width
    const bodyStyle = getComputedStyle(bodyEl)
    const padX =
      (Number.parseFloat(bodyStyle.paddingLeft) || 0) +
      (Number.parseFloat(bodyStyle.paddingRight) || 0)
    const maxAvailable = Math.max(frameWidth, bodyEl.clientWidth - padX)
    const startWidth = Math.round(frameWidth)
    readingDragRef.current = {
      side,
      startX: e.clientX,
      startWidth,
      maxAvailable,
      currentWidth: startWidth,
    }
    setResizingWidth(startWidth)
    window.addEventListener('pointermove', handleReadingResizeMove)
    window.addEventListener('pointerup', handleReadingResizeEnd)
    window.addEventListener('pointercancel', handleReadingResizeEnd)
  }

  const resetReadingWidthCustom = () => {
    setPref('readingWidthCustom', null)
  }

  // 长文档回到顶部：按当前视图绑定实际滚动容器（preview / code-only / edit）
  const [showBackTop, setShowBackTop] = useState(false)
  const activeScrollElRef = useRef<HTMLElement | null>(null)
  useEffect(() => {
    setShowBackTop(false)
    activeScrollElRef.current = null
    if (isFolderView || !filePath) return

    let cleanup: (() => void) | undefined
    const bind = () => {
      const el =
        viewMode === 'preview'
          ? contentBodyRef.current
          : viewMode === 'code-only'
            ? (editorRef.current?.getScrollDOM() ?? null)
            : previewPaneRef.current
      if (!el) return false
      activeScrollElRef.current = el
      const sync = () => setShowBackTop(el.scrollTop > 300)
      sync()
      el.addEventListener('scroll', sync, { passive: true })
      cleanup = () => el.removeEventListener('scroll', sync)
      return true
    }

    let rafId = 0
    if (!bind() && typeof requestAnimationFrame === 'function') {
      rafId = requestAnimationFrame(() => { bind() })
    }
    return () => {
      if (rafId && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rafId)
      cleanup?.()
    }
  }, [filePath, viewMode, contentReady, isFolderView, activePluginId, activePluginMode])

  const handleScrollToTop = useCallback(() => {
    const el =
      activeScrollElRef.current
      ?? (viewMode === 'preview'
        ? contentBodyRef.current
        : viewMode === 'code-only'
          ? (editorRef.current?.getScrollDOM() ?? null)
          : previewPaneRef.current)
    el?.scrollTo({ top: 0, behavior: 'smooth' })
    if (viewMode === 'edit') {
      editorRef.current?.getScrollDOM()?.scrollTo({ top: 0, behavior: 'smooth' })
    }
  }, [viewMode])
  // 懒加载文件夹：children 未就绪（非空文件夹的首次进入）时先显示骨架屏，
  // 避免把"还没加载"误判为"空文件夹"
  const folderChildrenReady = !isFolderView || selectedNode!.children != null
  const displayName = isFolderView ? selectedNode!.name : fileName

  // 文件夹插件解析（如含 index.html 的目录命中 builtin.site-folder）
  const folderPlugin = useMemo(
    () => (isFolderView ? pluginRegistry.resolveFolder(selectedNode ?? null) : null),
    [isFolderView, selectedNode, pluginsVersion],
  )
  const folderPluginId = folderPlugin?.id ?? '__folder_none__'
  const folderModes = folderPlugin?.modes ?? []
  const folderDefaultMode = folderPlugin?.defaultMode ?? folderModes[0]?.id ?? 'folder'
  const allowedFolderModes = useMemo(() => folderModes.map((m) => m.id), [folderPluginId])
  const [storedFolderMode, setStoredFolderMode] = usePluginPref<string>(
    folderPluginId,
    'mode',
    folderDefaultMode,
    allowedFolderModes.length > 0 ? allowedFolderModes : undefined,
  )
  const activeFolderMode = allowedFolderModes.length > 0
    ? (allowedFolderModes.includes(storedFolderMode) ? storedFolderMode : folderDefaultMode)
    : folderDefaultMode
  const folderPluginCustomActive = !!folderPlugin?.renderFolder && activeFolderMode !== 'folder'

  // 骨架延迟半秒：快速加载时不闪一下占位
  const folderLoadPending = isFolderView && !folderChildrenReady && !folderLoadError
  const showFolderSkeleton = useDelayedFlag(folderLoadPending, 500)
  const requiresTextContent = filePath ? pluginRegistry.requiresContentForPath(filePath) : true
  const fileLoadPending =
    !!filePath &&
    !isFolderView &&
    requiresTextContent &&
    (loading || !contentReady)
  const showFileSkeleton = useDelayedFlag(fileLoadPending, 500)

  // 文件夹 children 未就绪时触发懒加载（App 侧通常已在 onSelect 时触发，这里作为兜底）
  useEffect(() => {
    if (isFolderView && selectedNode!.children == null && selectedNode!.path) {
      loadChildren?.(selectedNode!.path)
    }
  }, [isFolderView, selectedNode?.path, selectedNode?.children, loadChildren])

  // 文件视图面包屑：目录部分（父级路径段）+ 文件名尾段，复用列/文件夹视图的样式
  const fileDirPath = (() => {
    if (isFolderView || !filePath) return null
    const parts = filePath.split('/')
    if (parts.length <= 1) return null   // 根目录下的文件，只有一段，无需面包屑
    return parts.slice(0, -1).join('/')
  })()

  // 渲染主内容区
  const renderContent = () => {
    // 文件夹视图优先
    if (selectedNode?.type === 'folder') {
      // children 未就绪（懒加载进行中）：显示骨架屏，不误判为空文件夹
      if (!folderChildrenReady) {
        // 加载失败：给出错误与重试入口，而不是永久 shimmer
        if (folderLoadError) {
          return (
            <EmptyState
              icon={<Icon name="alert" size={28} aria-hidden="true" />}
              title="加载文件夹失败"
              description={folderLoadError}
              action={
                <button
                  class="btn"
                  data-testid="folder-load-retry"
                  onClick={() => onRetryLoadChildren?.(selectedNode!.path)}
                >
                  重试
                </button>
              }
            />
          )
        }
        // 延迟半秒再出骨架，避免刚出就上屏导致闪烁
        return showFolderSkeleton ? <Skeleton variant="folder" /> : null
      }
      // 文件夹插件自定义视图（如静态站点 iframe 预览）
      if (folderPluginCustomActive && folderPlugin?.renderFolder) {
        const renderFolder = folderPlugin.renderFolder
        return (
          <SafePluginSlot
            resetKey={`${folderPlugin.id}:${selectedNode.path}:${activeFolderMode}`}
            label={folderPlugin.name}
            render={() => renderFolder({ node: selectedNode, mode: activeFolderMode })}
          />
        )
      }
      return (
        <FolderView
          node={selectedNode}
          tree={tree || []}
          onSelect={onSelectNode || (() => {})}
          currentFilePath={filePath}
          theme={theme}
          clipboard={clipboard}
          onCopy={onCopy}
          onCut={onCut}
          onClearClipboard={onClearClipboard}
          shareMode={isShareMode}
          showHidden={showHidden}
          loadChildren={loadChildren}
          compareSourcePath={compareSourcePath}
          onSelectCompareSource={onSelectCompareSource}
          onCompareFiles={onCompareFiles}
        />
      )
    }

    if (!filePath) {
      return (
        <EmptyState
          icon={<Icon name="book" size={40} aria-hidden="true" />}
          title="选择左侧文件开始浏览"
        />
      )
    }

    // 媒体类等不依赖文本内容的插件：直接独占主区域渲染（保留全高舞台）
    if (activePlugin && activePlugin.requiresContent === false && activePlugin.renderMain) {
      const renderMain = activePlugin.renderMain
      return (
        <SafePluginSlot
          resetKey={`${activePlugin.id}:${filePath}:${activePluginMode}`}
          label={activePlugin.name}
          render={() => renderMain({
            filePath,
            fileName: fileName || filePath,
            content: '',
            parsed: resolvedFile?.parsed ?? null,
            mode: activePluginMode,
            theme,
            node: selectedNode ?? null,
            contentBodyRef,
            previewContentRef,
            onSelectNode,
            mediaPlaylist,
            onMediaNavigate: handleMediaNavigate,
          })}
        />
      )
    }

    // filePath 有值但内容尚未对应该路径：延迟半秒再出骨架；更快则空白，绝不渲染旧文件 raw
    if (fileLoadPending) {
      if (showFileSkeleton) {
        return (
          <div class="file-loading">
            <div class="file-loading-bars">
              {[0.6, 1, 0.75, 0.9, 0.5, 0.8, 0.65, 0.95, 0.7, 0.55, 0.85, 0.4].map((w, i) => (
                <div key={i} class="file-loading-line" style={{ width: `${w * 100}%`, animationDelay: `${i * 0.04}s` }} />
              ))}
            </div>
          </div>
        )
      }
      return null
    }

    if (error) {
      return (
        <EmptyState
          icon={<Icon name="alert" size={40} aria-hidden="true" />}
          title={`加载失败: ${error}`}
        />
      )
    }

    if (content !== null && isBinaryContent(content)) {
      return (
        <EmptyState
          icon={<Icon name="ban" size={40} aria-hidden="true" />}
          title="不支持预览此文件类型"
        />
      )
    }

    // 不支持的文件类型
    if (fileType === 'unsupported') {
      return (
        <EmptyState
          icon={<Icon name="ban" size={40} aria-hidden="true" />}
          title="不支持预览此文件类型"
        />
      )
    }

    // 单文件内联 Git 冲突解决器
    if (showingConflictResolver && content !== null) {
      return (
        <div class="content-conflict-wrap" data-testid="content-conflict-resolver">
          <DiffWorkspace
            kind="conflict-file"
            outputLabel={fileName || filePath}
            outputContent={content}
            theme={theme}
            onSave={onSave ? async (_side, next) => await onSave(filePath, next) : undefined}
            onClose={() => setConflictModePath(null)}
          />
        </div>
      )
    }

    // 代码/文本：纯编辑器模式
    if (viewMode === 'code-only') {
      return (
        <div class="code-only-view">
          <div class="editor-wrapper">
            <Editor
              key={filePath}
              ref={editorRef}
              value={editorValue}
              onChange={handleEditorChange}
              theme={theme}
              language={getEditorLang(filePath, content)}
              onPasteImage={!isShareMode && fileType === 'markdown' && filePath ? handlePasteImage : undefined}
            />
          </div>
        </div>
      )
    }

    // 插件预览模式（Markdown / JSONL / HTML / 任意外部扩展插件）
    if (viewMode === 'preview') {
      const renderToc = activePlugin?.renderToc
      const tocNode = renderToc && contentReady && content !== null
        ? (
          <SafePluginSlot
            resetKey={`${activePlugin!.id}:toc:${filePath}:${activePluginMode}`}
            label={`${activePlugin!.name} 目录`}
            render={() => renderToc({
              filePath,
              parsed: resolvedFile?.parsed ?? null,
              mode: activePluginMode,
              scrollContainerRef: contentBodyRef,
              previewContentRef,
            })}
          />
        )
        : null
      const previewContent = activePlugin?.id === 'builtin.markdown' && unsaved ? editorValue : content
      const renderMain = activePlugin?.renderMain
      const mainNode = contentReady && previewContent !== null && renderMain
        ? (
          <SafePluginSlot
            resetKey={`${activePlugin!.id}:main:${filePath}:${activePluginMode}`}
            label={activePlugin!.name}
            render={() => renderMain({
              filePath,
              fileName: fileName || filePath,
              content: previewContent,
              parsed: resolvedFile?.parsed ?? null,
              mode: activePluginMode,
              theme,
              node: selectedNode ?? null,
              contentBodyRef,
              previewContentRef,
              onSave: onSave ? async (next: string) => { await onSave(filePath, next) } : undefined,
              onCheckboxToggle: onSave ? handleCheckboxToggle : undefined,
              onSelectNode,
            })}
          />
        )
        : null
      const isFullBleedPlugin = activePlugin?.id === 'builtin.diff'
      const enableWidthDrag = activePlugin?.id === 'builtin.markdown' && contentReady && previewContent !== null && previewContent !== ''
      return (
        <div style={{ display: 'flex', flex: 1, overflow: 'hidden' }}>
          <div
            ref={contentBodyRef}
            class={isFullBleedPlugin ? 'content-body content-body-fullbleed' : 'content-body'}
            style={{ flex: 1 }}
          >
            {enableWidthDrag ? (
              <div
                ref={readingFrameRef}
                class={`reading-width-frame${resizingWidth !== null ? ' is-resizing' : ''}`}
                data-testid="reading-width-frame"
              >
                <div
                  class="reading-width-handle reading-width-handle-left"
                  data-testid="reading-width-handle-left"
                  title="左右对称拖拽调整阅读宽度（双击恢复预设）"
                  onPointerDown={(e) => startReadingWidthResize('left', e as unknown as PointerEvent)}
                  onDblClick={resetReadingWidthCustom}
                />
                {mainNode}
                <div
                  class="reading-width-handle reading-width-handle-right"
                  data-testid="reading-width-handle-right"
                  title="左右对称拖拽调整阅读宽度（双击恢复预设）"
                  onPointerDown={(e) => startReadingWidthResize('right', e as unknown as PointerEvent)}
                  onDblClick={resetReadingWidthCustom}
                />
                {resizingWidth !== null && (
                  <div class="reading-width-badge" data-testid="reading-width-badge">
                    {resizingWidth}px
                  </div>
                )}
              </div>
            ) : mainNode}
          </div>
          {tocNode && (
            <div
              class="toc-panel-wrap"
              data-testid="toc-panel-wrap"
              data-collapsed={String(tocCollapsed)}
            >
              {tocNode}
            </div>
          )}
        </div>
      )
    }

    // Markdown 编辑模式（双栏，无顶部分栏标题）
    return (
      <div class="editor-view">
        <div class="editor-pane">
          <div class="editor-wrapper">
            <Editor
              key={filePath}
              ref={editorRef}
              value={editorValue}
              onChange={handleEditorChange}
              theme={theme}
              language="markdown"
              onPasteImage={!isShareMode && fileType === 'markdown' && filePath ? handlePasteImage : undefined}
            />
          </div>
        </div>
        <div class="editor-pane">
          <div class="preview-pane" ref={previewPaneRef}>
            <MarkdownPreview
              markdown={livePreviewMd}
              filePath={filePath}
              onCheckboxToggle={onSave ? handleCheckboxToggle : undefined}
            />
          </div>
        </div>
      </div>
    )
  }

  return (
    <main class="content-area" ref={mainRef}>
      <div class="content-header">
        <div class="current-file">
          {/* 移动端汉堡菜单按钮 */}
          {onToggleSidebar && (
            <button class="hamburger-btn" onClick={onToggleSidebar} aria-label="菜单">
              <Icon name="menu" size={18} aria-hidden="true" />
            </button>
          )}
          {/* 桌面端左侧目录收起/展开按钮 */}
          {onToggleDesktopSidebar && (
            <button
              type="button"
              class="sidebar-toggle-btn"
              data-testid="toggle-sidebar"
              onClick={onToggleDesktopSidebar}
              aria-label={sidebarCollapsed ? '展开左侧目录' : '收起左侧目录'}
              aria-expanded={!sidebarCollapsed}
              title={sidebarCollapsed ? '展开左侧目录 (Ctrl+\\)' : '收起左侧目录 (Ctrl+\\)'}
            >
              <Icon name={sidebarCollapsed ? 'panel-left-open' : 'panel-left-close'} size={17} aria-hidden="true" />
            </button>
          )}
          {displayName ? (
            <>
              {!isFolderView && unsaved && <span style={{ color: 'var(--accent)' }}>● </span>}
              <span class="current-file-heading">
                {isFolderView && (
                  <Icon name="folder" size={14} class="current-file-icon" aria-hidden="true" />
                )}
                <span class="current-file-title">{displayName}</span>
              </span>
              {!isFolderView && diffTotalStats && (
                <span
                  class="diff-total-stats"
                  data-testid="diff-total-stats"
                  title={`共 ${diffTotalStats.files} 个文件变更`}
                >
                  <span class="diff-stat-add">+{diffTotalStats.added}</span>
                  <span class="diff-stat-del">-{diffTotalStats.removed}</span>
                </span>
              )}
              {!isFolderView && watchConnected !== undefined && (
                <span
                  class={`watch-indicator ${watchConnected ? '' : 'disconnected'}`}
                  style={{ display: 'inline-block', marginLeft: '8px', verticalAlign: 'middle' }}
                  title={watchConnected ? '热更新已连接' : '热更新已断开'}
                />
              )}
            </>
          ) : '选择一个文件开始浏览'}
        </div>
        <div class="header-actions">
          {themeToggle}
          {folderPlugin && folderModes.length > 0 && (
            <div class="site-view-toggle" role="group" aria-label={folderPlugin.name}>
              {folderModes.map((m) => {
                const isActive = activeFolderMode === m.id
                const testId = folderPlugin.id === 'builtin.site-folder'
                  ? `site-view-${m.id}`
                  : `folder-plugin-mode-${m.id}`
                return (
                  <button
                    key={m.id}
                    class={`site-view-tab${isActive ? ' active' : ''}`}
                    data-testid={testId}
                    aria-pressed={isActive}
                    onClick={() => setStoredFolderMode(m.id)}
                  >
                    {m.label}
                  </button>
                )
              })}
            </div>
          )}
          {!isShareMode && (
            (isFolderView && selectedNode && selectedNode.path !== undefined)
            || (!isFolderView && !!filePath)
          ) && (
            <button
              class="header-icon-btn"
              onClick={() => setShareDialogOpen(true)}
              title={isFolderView ? '分享此文件夹' : '分享此文件'}
              aria-label={isFolderView ? '分享此文件夹' : '分享此文件'}
            >
              <Icon name="share" size={16} aria-hidden="true" />
            </button>
          )}
          {!isFolderView && viewMode === 'preview' && filePath && activePlugin?.renderToc && (
            <button
              type="button"
              class="header-icon-btn toc-toggle-btn"
              data-testid="toggle-toc"
              onClick={handleToggleToc}
              aria-label={tocCollapsed ? '展开文章目录' : '收起文章目录'}
              aria-expanded={!tocCollapsed}
              title={tocCollapsed ? '展开文章目录' : '收起文章目录'}
            >
              <Icon name={tocCollapsed ? 'panel-right-open' : 'panel-right-close'} size={16} aria-hidden="true" />
            </button>
          )}
          {onOpenSettings && (
            <button
              class="header-icon-btn"
              data-testid="open-settings"
              onClick={onOpenSettings}
              title="设置"
              aria-label="打开设置"
            >
              <Icon name="sliders" size={16} aria-hidden="true" />
            </button>
          )}
          {/* 文件视图下的操作按钮（文件夹视图时隐藏） */}
          {!isFolderView && (
            <>
              {/* 分享模式：显示下载按钮，隐藏编辑/保存 */}
              {isShareMode && filePath && (
                <button class="btn" onClick={handleDownload} title="下载文件">下载</button>
              )}

              {/* 非分享模式：保存按钮（有未保存修改时） */}
              {!isShareMode && isEditable && filePath && unsaved && onSave && (
                <button
                  class="btn unsaved"
                  data-testid="file-save-btn"
                  onClick={handleSave}
                  disabled={saving}
                >
                  {saving ? '保存中...' : '保存'}
                </button>
              )}

              {/* 非分享模式桌面端：直接显示所有操作按钮 */}
              {!isShareMode && (
                <div class="desktop-btn-group">
                  {filePath && (
                    <button class="btn" onClick={handleDownload} title="下载文件" data-testid="file-download-btn">下载</button>
                  )}
                  {filePath && (viewMode === 'edit' || viewMode === 'code-only') && (
                    <button class="btn" onClick={handleSelectAll} title="全选文件内容">全选</button>
                  )}
                  {filePath && (editContent || content) && (
                    <button class="btn" onClick={handleCopyAll} title="复制全文到剪贴板">复制</button>
                  )}
                  {isSplitEditable && filePath && (
                    <>
                      <button
                        class={`btn ${viewMode === 'preview' ? 'active' : ''}`}
                        data-testid="md-mode-preview"
                        onClick={() => setViewMode('preview')}
                      >预览</button>
                      <button
                        class={`btn ${viewMode === 'edit' ? 'active' : ''}`}
                        data-testid="md-mode-split"
                        onClick={() => setViewMode('edit')}
                        disabled={!contentReady}
                      >分栏</button>
                      <button
                        class={`btn ${viewMode === 'code-only' ? 'active' : ''}`}
                        data-testid="md-mode-edit"
                        onClick={() => setViewMode('code-only')}
                        disabled={!contentReady}
                      >编辑</button>
                    </>
                  )}
                  {/* 通用插件模式切换：根据命中插件声明的 modes + supportsSource 自动渲染 */}
                  {!isSplitEditable && hasCustomPreview && filePath && (pluginModes.length > 0 || activePlugin?.supportsSource) && (
                    <div class="jsonl-mode-toggle" data-testid="plugin-mode-toggle">
                      {(pluginModes.length > 0 ? pluginModes : [{ id: 'preview', label: '预览' }]).map((m) => (
                        <button
                          key={m.id}
                          class={`btn ${viewMode === 'preview' && activePluginMode === m.id ? 'active' : ''}`}
                          data-testid={`plugin-mode-${m.id}`}
                          onClick={() => {
                            setViewMode('preview')
                            if (pluginModes.length > 0) setStoredPluginMode(m.id)
                          }}
                        >
                          {m.label}
                        </button>
                      ))}
                      {activePlugin?.supportsSource && (
                        <button
                          class={`btn ${viewMode === 'code-only' ? 'active' : ''}`}
                          data-testid="plugin-mode-source"
                          onClick={() => setViewMode('code-only')}
                          disabled={!contentReady}
                        >源码</button>
                      )}
                    </div>
                  )}
                  {/* 插件声明的工具栏快捷设置项（支持 select 与 toggle） */}
                  {activePlugin && viewMode === 'preview' && filePath && (activePlugin.settings || [])
                    .filter((s) => s.inToolbar && (!s.toolbarModes || s.toolbarModes.includes(activePluginMode)))
                    .map((s) => (
                      <PluginToolbarControl key={`${activePlugin.id}:${s.key}`} pluginId={activePlugin.id} setting={s} />
                    ))}
                </div>
              )}

              {/* 非分享模式移动端：更多操作按钮 + dropdown */}
              {!isShareMode && filePath && (
                <div ref={moreMenuRef} style={{ position: 'relative' }}>
                  <button
                    class="header-more-btn"
                    onClick={() => setMoreMenuOpen(o => !o)}
                    aria-label="更多操作"
                    title="更多"
                  >
                    <Icon name="more" size={18} aria-hidden="true" />
                  </button>
                  {moreMenuOpen && (
                    <div class="header-dropdown">
                      {filePath && (
                        <button
                          class="header-dropdown-item"
                          data-testid="file-download-more"
                          onClick={() => { handleDownload(); setMoreMenuOpen(false) }}
                        >
                          下载
                        </button>
                      )}
                      {(viewMode === 'edit' || viewMode === 'code-only') && (
                        <button class="header-dropdown-item" onClick={() => { handleSelectAll(); setMoreMenuOpen(false) }}>
                          全选
                        </button>
                      )}
                      {(editContent || content) && (
                        <button class="header-dropdown-item" onClick={() => { handleCopyAll(); setMoreMenuOpen(false) }}>
                          复制全文
                        </button>
                      )}
                      {isSplitEditable && (
                        <>
                          <button
                            class={`header-dropdown-item${viewMode === 'preview' ? ' active' : ''}`}
                            onClick={() => { setViewMode('preview'); setMoreMenuOpen(false) }}
                          >预览模式</button>
                          <button
                            class={`header-dropdown-item${viewMode === 'edit' ? ' active' : ''}`}
                            onClick={() => { setViewMode('edit'); setMoreMenuOpen(false) }}
                            disabled={!contentReady}
                          >分栏模式</button>
                          <button
                            class={`header-dropdown-item${viewMode === 'code-only' ? ' active' : ''}`}
                            onClick={() => { setViewMode('code-only'); setMoreMenuOpen(false) }}
                            disabled={!contentReady}
                          >编辑模式</button>
                        </>
                      )}
                      {!isSplitEditable && hasCustomPreview && (pluginModes.length > 0 || activePlugin?.supportsSource) && (
                        <>
                          {(pluginModes.length > 0 ? pluginModes : [{ id: 'preview', label: '预览' }]).map((m) => (
                            <button
                              key={m.id}
                              class={`header-dropdown-item${viewMode === 'preview' && activePluginMode === m.id ? ' active' : ''}`}
                              onClick={() => {
                                setViewMode('preview')
                                if (pluginModes.length > 0) setStoredPluginMode(m.id)
                                setMoreMenuOpen(false)
                              }}
                            >
                              {m.label}视图
                            </button>
                          ))}
                          {activePlugin?.supportsSource && (
                            <button
                              class={`header-dropdown-item${viewMode === 'code-only' ? ' active' : ''}`}
                              disabled={!contentReady}
                              onClick={() => { setViewMode('code-only'); setMoreMenuOpen(false) }}
                            >源码编辑</button>
                          )}
                          {viewMode === 'preview' && (activePlugin?.settings || [])
                            .filter((s) => s.inToolbar && (!s.toolbarModes || s.toolbarModes.includes(activePluginMode)))
                            .map((s) => (
                              <PluginDropdownSetting
                                key={`${activePlugin!.id}:${s.key}`}
                                pluginId={activePlugin!.id}
                                setting={s}
                                onDone={() => setMoreMenuOpen(false)}
                              />
                            ))}
                        </>
                      )}
                    </div>
                  )}
                </div>
              )}
            </>
          )}
        </div>
      </div>

      {externalUpdatePending && (
        <ExternalUpdateBanner
          onReload={handleExternalReload}
          onDismiss={handleDismissExternalUpdate}
        />
      )}

      {!isFolderView && fileHasConflicts && !showingConflictResolver && filePath && (
        <div class="diff-conflict-banner" data-testid="file-conflict-banner">
          <Icon name="alert" size={15} aria-hidden="true" />
          <span>检测到 Git 合并冲突标记（&lt;&lt;&lt;&lt;&lt;&lt;&lt; / ======= / &gt;&gt;&gt;&gt;&gt;&gt;&gt;）</span>
          <button
            type="button"
            class="btn btn-primary diff-inline-btn"
            data-testid="open-conflict-resolver"
            onClick={() => setConflictModePath(filePath)}
          >
            打开冲突解决器
          </button>
        </div>
      )}

      {/* 文件视图面包屑（与列模式共用 FolderBreadcrumb 样式与交互） */}
      {fileDirPath !== null && onSelectNode && (
        <FolderBreadcrumb
          path={fileDirPath}
          rootName={(window as typeof window & { __VMD_DIR_NAME__?: string }).__VMD_DIR_NAME__ || '文件库'}
          tree={tree || []}
          leaf={fileName || undefined}
          onNavigate={(node) => onSelectNode(node)}
        />
      )}

      {renderContent()}

      {showBackTop && !isFolderView && filePath && (
        <button
          type="button"
          class={`back-to-top visible${viewMode === 'preview' && activePlugin?.renderToc && !tocCollapsed ? ' has-toc' : ''}`}
          data-testid="back-to-top"
          aria-label="回到顶部"
          title="回到顶部"
          onClick={handleScrollToTop}
        >
          <Icon name="arrow-up" size={18} aria-hidden="true" />
        </button>
      )}

      {/* 分享弹窗 */}
      {shareDialogOpen && isFolderView && selectedNode && (
        <ShareDialog
          path={selectedNode.path}
          type="folder"
          name={selectedNode.name}
          onClose={() => setShareDialogOpen(false)}
        />
      )}
      {shareDialogOpen && !isFolderView && filePath && fileName && (
        <ShareDialog
          path={filePath}
          type="file"
          name={fileName}
          onClose={() => setShareDialogOpen(false)}
        />
      )}
    </main>
  )
}

export default ContentArea
