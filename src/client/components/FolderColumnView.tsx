import { useState, useEffect, useRef, useMemo, useCallback } from 'preact/hooks'
import type { FunctionalComponent } from 'preact'
import type { FileNode } from '../../types.js'
import { getFileType, getEditorLang, isBinaryContent } from '../utils/fileType.js'
import { getMdDraft, setMdDraft, clearMdDraft } from '../utils/mdDraft.js'
import { showToast } from './ui/Toast.js'
import { useLongPress } from '../hooks/useLongPress.js'
import Editor from './Editor.js'
import { apiFetch, displayAssetUrl, fsApi } from '../utils/fsApi.js'
import { filterVisible, isHiddenPath } from '../utils/hiddenFiles.js'
import { sortNodes } from '../utils/sortNodes.js'
import type { SortField, SortOrder } from '../utils/prefs.js'
import { getNodeIconName } from '../utils/nodeIcon.js'
import Icon from './ui/Icon.js'
import { SafePluginSlot } from './ui/ErrorBoundary.js'
import { pluginRegistry, usePluginsVersion } from '../plugins/registry.js'
import { registerBuiltinPlugins } from '../plugins/builtin/index.js'
import {
  getNavFocus,
  isOverlayBlocking,
  isTypingTarget,
  normalizeNavKey,
  scrollNavTarget,
  setNavFocus,
  stepIndex,
  consumeColumnSelectFirst,
  subscribeColumnSelectFirst,
  treeNodeTestId,
} from '../utils/keyboardNav.js'
import { useDelayedFlag } from '../hooks/useDelayedFlag.js'
import {
  findNodeByPath,
  syncColumnStackFromTree,
  collapseColumnStackOnHideHidden,
  computeColumnScrollLeft,
} from '../utils/columnStack.js'

registerBuiltinPlugins()

/** 列预览区按行滚动；滚得动返回 true，已到顶/底返回 false */
function scrollColPreviewByLine(dir: 'up' | 'down'): boolean {
  const panel = document.querySelector('.col-preview-panel')
  if (!(panel instanceof HTMLElement)) return false

  const preferred = [
    panel.querySelector('.col-preview-markdown'),
    panel.querySelector('.col-preview-jsonl'),
    panel.querySelector('.col-preview-plugin'),
    panel.querySelector('.col-preview-code .cm-scroller'),
    panel.querySelector('.col-preview-image'),
    panel.querySelector('.col-preview-text'),
  ]

  const seen = new Set<Element>()
  const candidates: HTMLElement[] = []
  for (const node of preferred) {
    if (node instanceof HTMLElement && !seen.has(node)) {
      seen.add(node)
      candidates.push(node)
    }
  }
  // 兜底：任意可纵向滚动的后代（含 CodeMirror 内部）
  for (const node of panel.querySelectorAll('*')) {
    if (!(node instanceof HTMLElement) || seen.has(node)) continue
    const oy = getComputedStyle(node).overflowY
    if (oy !== 'auto' && oy !== 'scroll' && oy !== 'overlay') continue
    seen.add(node)
    candidates.push(node)
  }

  const deltaSign = dir === 'down' ? 1 : -1
  for (const el of candidates) {
    const max = el.scrollHeight - el.clientHeight
    if (max <= 1) continue
    const lh = Number.parseFloat(getComputedStyle(el).lineHeight)
    const line = Number.isFinite(lh) && lh > 0 ? lh : 22
    // 一次翻约 1/4 屏（至少 3 行）
    const page = Math.max(line * 3, el.clientHeight * 0.25)
    const before = el.scrollTop
    const next = Math.max(0, Math.min(max, before + page * deltaSign))
    if (Math.abs(next - before) < 0.5) continue
    el.scrollTop = next
    return true
  }
  return false
}

interface PreviewState {
  node: FileNode
  content: string | null
  loading: boolean
  error: string | null
}

interface Props {
  rootNode: FileNode
  tree: FileNode[]
  onFileSelect: (node: FileNode) => void
  /** ↗ 全屏打开（媒体绕过 Lightbox，进入主内容区） */
  onOpenFull?: (node: FileNode) => void
  /**
   * 离开列视图时可读：当前浏览的最深目录（columnStack 末列）。
   * 列内钻入不写外层 selectedNode，切到列表/网格时用此同步。
   */
  activeFolderRef?: { current: FileNode | null }
  /** 列内浏览目录变化（用于面包屑），不触发外层跳转 */
  onActiveFolderChange?: (folder: FileNode) => void
  /**
   * 面包屑点到列根之下的某层时传入该 path，列 stack 截断到该目录。
   * 每次请求用递增 token，避免同 path 重复点击无效。
   */
  truncateRequest?: { path: string; token: number } | null
  /** 懒加载某层 children（列内钻入大目录时用） */
  loadChildren?: (path: string) => void
  theme: 'dark' | 'light'
  onContextMenu: (node: FileNode, e: MouseEvent) => void
  ctxTargetPath?: string | null
  onLongPress: (node: FileNode) => void
  /** 列区域空白处右键 */
  onBgContextMenu?: (e: MouseEvent) => void
  /** 是否显示隐藏文件（点文件），默认隐藏 */
  showHidden?: boolean
  /** 分享模式（访客只读，禁用列内编辑） */
  shareMode?: boolean
  /** 可选自定义保存处理（用于测试或上层注入） */
  onSaveFile?: (path: string, content: string) => Promise<boolean>
  sortField?: SortField
  sortOrder?: SortOrder
  /** 隐藏但保持挂载（例如切换到 Git Diff / History 时保留列栈与当前目录） */
  hidden?: boolean
}

interface ColumnFolderPaneProps {
  folderNode: FileNode
  colIndex: number
  childrenReady: boolean
  children: FileNode[]
  selectedPath: string | null
  ctxTargetPath?: string | null
  /** 当前键盘/焦点列：该列选中为强高亮；祖先列为弱高亮 */
  isActiveCol: boolean
  onRowClick: (node: FileNode, colIndex: number) => void
  onRowDoubleClick?: (node: FileNode) => void
  onContextMenu: (node: FileNode, e: MouseEvent) => void
  makeLongPress: (node: FileNode) => object
}

/** 列内图片预览：换图时先藏旧帧，解码完成后再显示，避免 A→B 时仍显示 A */
const ColPreviewImage: FunctionalComponent<{ path: string; name: string }> = ({ path, name }) => {
  const [ready, setReady] = useState(false)
  const showLoading = useDelayedFlag(!ready, 500)

  useEffect(() => {
    setReady(false)
  }, [path])

  return (
    <div class="col-preview-image">
      {!ready && (
        showLoading ? (
          <div class="col-preview-placeholder col-preview-image-status">加载中...</div>
        ) : (
          <div class="col-preview-image-status" aria-hidden="true" />
        )
      )}
      <img
        key={path}
        src={displayAssetUrl(path)}
        alt={name}
        class={ready ? 'is-loaded' : ''}
        ref={(el) => {
          // 缓存命中时可能同步 complete，补一次以免一直卡住
          if (el?.complete && el.naturalWidth > 0) setReady(true)
        }}
        onLoad={() => setReady(true)}
        onError={() => setReady(true)}
      />
    </div>
  )
}

/** 单列：children 未就绪时延迟 500ms 显示 loading，避免误显示「空文件夹」 */
const ColumnFolderPane: FunctionalComponent<ColumnFolderPaneProps> = ({
  folderNode,
  colIndex,
  childrenReady,
  children,
  selectedPath,
  ctxTargetPath = null,
  isActiveCol,
  onRowClick,
  onRowDoubleClick,
  onContextMenu,
  makeLongPress,
}) => {
  const showLoading = useDelayedFlag(!childrenReady, 500)

  return (
    <div
      class={['folder-column', isActiveCol ? 'is-active-col' : ''].filter(Boolean).join(' ')}
      data-testid="folder-column"
    >
      <div class="folder-column-header">{folderNode.name}/</div>
      {!childrenReady ? (
        showLoading ? (
          <div class="folder-column-loading" data-testid="folder-column-loading">加载中…</div>
        ) : (
          <div class="folder-column-loading folder-column-loading-quiet" aria-hidden="true" />
        )
      ) : children.length === 0 ? (
        <div class="folder-column-empty">空文件夹</div>
      ) : (
        children.map((node) => {
          const isSelected = selectedPath === node.path
          // 懒加载前 children 为空；目录一律显示 ▶，避免点开后才出现
          const showFolderChevron = node.type === 'folder'
          const lpHandlers = makeLongPress(node)
          return (
            <div
              key={node.path}
              class={[
                'folder-column-row',
                isSelected ? (isActiveCol ? 'active' : 'active is-ancestor') : '',
                showFolderChevron ? 'has-children' : '',
                node.type === 'file' && isSelected && isActiveCol ? 'kb-focus' : '',
                ctxTargetPath === node.path ? 'ctx-target' : '',
              ].filter(Boolean).join(' ')}
              data-path={node.path}
              onClick={() => onRowClick(node, colIndex)}
              onDblClick={(e) => {
                if (node.type !== 'file') return
                e.stopPropagation()
                onRowDoubleClick?.(node)
              }}
              onContextMenu={(e) => onContextMenu(node, e as MouseEvent)}
              {...lpHandlers}
              title={node.name}
            >
              <Icon name={getNodeIconName(node)} size={14} class="row-icon" aria-hidden="true" />
              <span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {node.name}
              </span>
            </div>
          )
        })
      )}
    </div>
  )
}

const FolderColumnView: FunctionalComponent<Props> = ({
  rootNode,
  tree,
  onFileSelect,
  onOpenFull,
  activeFolderRef,
  onActiveFolderChange,
  truncateRequest = null,
  loadChildren,
  theme,
  onContextMenu,
  ctxTargetPath = null,
  onLongPress,
  onBgContextMenu,
  showHidden = false,
  shareMode = false,
  onSaveFile,
  sortField = 'name',
  sortOrder = 'asc',
  hidden = false,
}) => {
  const hiddenRef = useRef(hidden)
  hiddenRef.current = hidden
  const [columnStack, setColumnStack] = useState<FileNode[]>([rootNode])
  const [selectedInCol, setSelectedInCol] = useState<Record<number, string>>({})
  const [preview, setPreview] = useState<PreviewState | null>(null)
  /** 文件预览焦点：→ 进入后上下只翻预览行，← 退回列光标 */
  const [previewFocus, setPreviewFocus] = useState(false)
  /** 列预览内联编辑态 */
  const [colEditing, setColEditing] = useState(false)
  const [colEditContent, setColEditContent] = useState('')
  const [colUnsaved, setColUnsaved] = useState(false)
  const [colSaving, setColSaving] = useState(false)
  const colEditingRef = useRef(false)
  colEditingRef.current = colEditing
  const colUnsavedRef = useRef(false)
  colUnsavedRef.current = colUnsaved
  const colSavingRef = useRef(false)
  colSavingRef.current = colSaving
  const colEditContentRef = useRef('')
  colEditContentRef.current = colEditContent
  const showPreviewSkeleton = useDelayedFlag(!!preview?.loading, 500)
  const wrapRef = useRef<HTMLDivElement>(null)
  const rootNodeRef = useRef(rootNode)
  rootNodeRef.current = rootNode
  const treeRef = useRef(tree)
  treeRef.current = tree
  const showHiddenRef = useRef(showHidden)
  showHiddenRef.current = showHidden
  const prevShowHiddenRef = useRef(showHidden)
  const sortFieldRef = useRef(sortField)
  sortFieldRef.current = sortField
  const sortOrderRef = useRef(sortOrder)
  sortOrderRef.current = sortOrder

  // 同步「当前浏览目录」给外层（面包屑展示 + 切出列视图时提交）
  useEffect(() => {
    const folder = columnStack[columnStack.length - 1] ?? rootNode
    if (activeFolderRef) activeFolderRef.current = folder
    onActiveFolderChange?.(folder)
  }, [columnStack, rootNode, activeFolderRef, onActiveFolderChange])

  // 关掉显示隐藏：列栈含隐藏目录则退回列根，隐藏文件的选中/预览一并丢掉
  useEffect(() => {
    const prev = prevShowHiddenRef.current
    prevShowHiddenRef.current = showHidden
    if (!(prev && !showHidden)) return
    setColumnStack((stack) => collapseColumnStackOnHideHidden(stack, rootNodeRef.current))
    setSelectedInCol((sel) => {
      const next: Record<number, string> = {}
      let changed = false
      for (const [k, v] of Object.entries(sel)) {
        if (isHiddenPath(v)) {
          changed = true
          continue
        }
        next[Number(k)] = v
      }
      return changed ? next : sel
    })
    setPreview((p) => (p && isHiddenPath(p.node.path) ? null : p))
    setPreviewFocus(false)
  }, [showHidden])

  // 面包屑：截断到指定目录（含列根 = 只留一列）
  useEffect(() => {
    if (!truncateRequest) return
    const target = truncateRequest.path
    setPreview(null)
    setPreviewFocus(false)
    setSelectedInCol({})
    setColumnStack((prev) => {
      const idx = prev.findIndex((n) => n.path === target)
      if (idx >= 0) return prev.slice(0, idx + 1)
      if (rootNodeRef.current.path === target) return [rootNodeRef.current]
      return prev
    })
  }, [truncateRequest?.token])

  /** 用完整 tree 上的节点，避免列内缓存的浅节点没有 children */
  const resolveFolder = (folder: FileNode): FileNode =>
    findNodeByPath(treeRef.current, folder.path) ?? folder

  // 加载预览内容（世代号 + AbortController：快速切换文件时立即中止旧网络请求）
  const previewGenRef = useRef(0)
  const previewAbortRef = useRef<AbortController | null>(null)
  const loadPreview = async (node: FileNode) => {
    const gen = ++previewGenRef.current
    previewAbortRef.current?.abort()
    previewAbortRef.current = null
    const ft = getFileType(node.name)
    // 图片/视频/PDF/外部二进制插件（requiresContent === false）不需要 fetch 文本内容
    if (
      ft === 'image' ||
      ft === 'video' ||
      ft === 'pdf' ||
      ft === 'unsupported' ||
      !pluginRegistry.requiresContentForPath(node.path)
    ) {
      if (gen !== previewGenRef.current) return
      setPreview({ node, content: null, loading: false, error: null })
      return
    }
    const ctrl = new AbortController()
    previewAbortRef.current = ctrl
    setPreview({ node, content: null, loading: true, error: null })
    try {
      const res = await apiFetch(`/api/file/${encodeURI(node.path)}`, { signal: ctrl.signal })
      if (gen !== previewGenRef.current || ctrl.signal.aborted) return
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const text = await res.text()
      if (gen !== previewGenRef.current || ctrl.signal.aborted) return
      setPreview({ node, content: text, loading: false, error: null })
    } catch (e) {
      if (gen !== previewGenRef.current || ctrl.signal.aborted) return
      setPreview({ node, content: null, loading: false, error: String(e) })
    }
  }
  const loadPreviewRef = useRef(loadPreview)
  loadPreviewRef.current = loadPreview

  const selectFirstInColumn = () => {
    const root = rootNodeRef.current
    const children = sortNodes(
      filterVisible(root.children || [], showHiddenRef.current),
      sortFieldRef.current,
      sortOrderRef.current,
    )
    setColumnStack([root])
    setPreview(null)
    if (children.length === 0) {
      setSelectedInCol({})
      setNavFocus('folder')
      return
    }
    const first = children[0]
    if (first.type === 'folder') {
      const fresh = resolveFolder(first)
      setColumnStack([root, fresh])
      setSelectedInCol({ 0: first.path })
      setPreview(null)
    } else {
      setSelectedInCol({ 0: first.path })
      setColumnStack([root])
      void loadPreviewRef.current(first)
    }
    setNavFocus('folder')
    requestAnimationFrame(() => {
      const scope = wrapRef.current ?? document
      scrollNavTarget(scope.querySelector(`[data-path="${CSS.escape(first.path)}"]`))
    })
  }

  // 根节点切换时重置
  useEffect(() => {
    previewGenRef.current++
    setColumnStack([rootNode])
    setSelectedInCol({})
    setPreview(null)
  }, [rootNode.path])

  // tree 变化后同步各列：已删除的路径从 stack 截断，避免继续展示幽灵目录
  useEffect(() => {
    setColumnStack((prev) => syncColumnStackFromTree(prev, tree, rootNode))
    setSelectedInCol((prev) => {
      const next: Record<number, string> = {}
      let changed = false
      for (const [k, v] of Object.entries(prev)) {
        // 虚拟根 path '' 不在 tree 节点里，但选中值不会是 ''
        if (v === '' || findNodeByPath(tree, v)) next[Number(k)] = v
        else changed = true
      }
      if (!changed && Object.keys(next).length === Object.keys(prev).length) return prev
      return next
    })
    setPreview((p) => {
      if (!p) return p
      return findNodeByPath(tree, p.node.path) ? p : null
    })
  }, [tree, rootNode.path])

  // 列内目录尚未拉过 children：触发懒加载
  useEffect(() => {
    if (!loadChildren) return
    for (const folder of columnStack) {
      if (folder.children == null) {
        loadChildren(folder.path)
      }
    }
  }, [columnStack, loadChildren, tree])

  // 树 Enter：打开目录后选中第一列第一项
  useEffect(() => {
    const trySelect = () => {
      if (!consumeColumnSelectFirst()) return
      selectFirstInColumn()
    }
    trySelect()
    return subscribeColumnSelectFirst(trySelect)
  }, [rootNode.path])

  const makeLongPress = useLongPress<FileNode>({ onLongPress })

  const pendingEnterRef = useRef<{ folderPath: string; colIndex: number } | null>(null)

  const handleRowClick = (node: FileNode, colIndex: number) => {
    setNavFocus('folder')
    pendingEnterRef.current = null
    if (node.type === 'folder') {
      const fresh = resolveFolder(node)
      setColumnStack(prev => [...prev.slice(0, colIndex + 1), fresh])
      setSelectedInCol(prev => {
        const next: Record<number, string> = {}
        for (const [k, v] of Object.entries(prev)) {
          if (Number(k) < colIndex) next[Number(k)] = v
        }
        next[colIndex] = node.path
        return next
      })
      setPreview(null)
      setPreviewFocus(false)
      previewGenRef.current++
    } else {
      setSelectedInCol(prev => {
        const next: Record<number, string> = {}
        for (const [k, v] of Object.entries(prev)) {
          if (Number(k) < colIndex) next[Number(k)] = v
        }
        next[colIndex] = node.path
        return next
      })
      setColumnStack(prev => prev.slice(0, colIndex + 1))
      setPreviewFocus(false)
      // 只加载预览，不触发外层跳转
      loadPreview(node)
    }
  }

  /** →：进入目录；若尚未懒加载则先挂列等待，解析后再选首项 */
  const applyEnterSelection = (folder: FileNode, colIndex: number, fresh: FileNode) => {
    const nextChildren = sortNodes(
      filterVisible(fresh.children || [], showHidden),
      sortField,
      sortOrder,
    )
    const first = nextChildren.find((n) => n.type === 'folder') ?? nextChildren[0]

    if (first?.type === 'folder') {
      const firstFresh = resolveFolder(first)
      setColumnStack((prev) => [...prev.slice(0, colIndex + 1), fresh, firstFresh])
      setSelectedInCol((prev) => {
        const next: Record<number, string> = {}
        for (const [k, v] of Object.entries(prev)) {
          if (Number(k) < colIndex) next[Number(k)] = v
        }
        next[colIndex] = folder.path
        next[colIndex + 1] = first.path
        return next
      })
      setPreview(null)
      setPreviewFocus(false)
    } else if (first) {
      setColumnStack((prev) => [...prev.slice(0, colIndex + 1), fresh])
      setSelectedInCol((prev) => {
        const next: Record<number, string> = {}
        for (const [k, v] of Object.entries(prev)) {
          if (Number(k) < colIndex) next[Number(k)] = v
        }
        next[colIndex] = folder.path
        next[colIndex + 1] = first.path
        return next
      })
      setPreviewFocus(false)
      loadPreview(first)
    } else {
      // 空目录：保留子列，不回退
      setColumnStack((prev) => [...prev.slice(0, colIndex + 1), fresh])
      setSelectedInCol((prev) => {
        const next: Record<number, string> = {}
        for (const [k, v] of Object.entries(prev)) {
          if (Number(k) < colIndex) next[Number(k)] = v
        }
        next[colIndex] = folder.path
        return next
      })
      setPreview(null)
      setPreviewFocus(false)
    }

    if (first) {
      requestAnimationFrame(() => {
        const scope = wrapRef.current ?? document
        scrollNavTarget(scope.querySelector(`[data-path="${CSS.escape(first.path)}"]`))
      })
    }
  }

  const enterFolderSelectingFirst = (folder: FileNode, colIndex: number) => {
    setNavFocus('folder')
    const fresh = resolveFolder(folder)

    // 尚未拉取 children：先挂上子列并等待解析，避免当成空目录
    if (fresh.children == null) {
      pendingEnterRef.current = { folderPath: folder.path, colIndex }
      setColumnStack((prev) => [...prev.slice(0, colIndex + 1), fresh])
      setSelectedInCol((prev) => {
        const next: Record<number, string> = {}
        for (const [k, v] of Object.entries(prev)) {
          if (Number(k) < colIndex) next[Number(k)] = v
        }
        next[colIndex] = folder.path
        return next
      })
      setPreview(null)
      setPreviewFocus(false)
      return
    }

    pendingEnterRef.current = null
    applyEnterSelection(folder, colIndex, fresh)
  }

  // 懒加载完成后：补完「→ 进入未扫描目录」的首项选中
  useEffect(() => {
    const pending = pendingEnterRef.current
    if (!pending) return
    if (!columnStack.some((n) => n.path === pending.folderPath)) {
      pendingEnterRef.current = null
      return
    }
    const fresh = findNodeByPath(tree, pending.folderPath)
      ?? columnStack.find((n) => n.path === pending.folderPath)
    if (!fresh || fresh.children == null) return
    pendingEnterRef.current = null
    applyEnterSelection(
      { name: fresh.name, type: 'folder', path: fresh.path },
      pending.colIndex,
      fresh,
    )
  }, [tree, columnStack])

  const onFileSelectRef = useRef(onFileSelect)
  onFileSelectRef.current = onFileSelect

  const previewRef = useRef(preview)
  previewRef.current = preview
  const previewFocusRef = useRef(previewFocus)
  previewFocusRef.current = previewFocus

  // 切换预览文件或列根目录时重置列内编辑态
  const previewNodePath = preview?.node.path ?? null
  useEffect(() => {
    setColEditing(false)
    setColEditContent('')
    setColUnsaved(false)
  }, [previewNodePath, rootNode.path])

  const isPreviewEditable = useMemo(() => {
    if (shareMode || !preview || preview.loading || preview.error || preview.content === null) {
      return false
    }
    if (isBinaryContent(preview.content)) return false
    const ft = getFileType(preview.node.name)
    return ft === 'markdown' || ft === 'code' || ft === 'text'
  }, [shareMode, preview])

  const handleToggleColEdit = useCallback(() => {
    const p = previewRef.current
    if (!p || p.content === null) return
    if (colEditingRef.current) {
      setColEditing(false)
      setColUnsaved(false)
      return
    }
    const ft = getFileType(p.node.name)
    if (ft === 'markdown') {
      const draft = getMdDraft(p.node.path)
      if (draft !== null && draft !== p.content) {
        setColEditContent(draft)
        setColUnsaved(true)
      } else {
        if (draft === p.content) clearMdDraft(p.node.path)
        setColEditContent(p.content)
        setColUnsaved(false)
      }
    } else {
      setColEditContent(p.content)
      setColUnsaved(false)
    }
    setColEditing(true)
  }, [])

  const handleColEditorChange = useCallback((value: string) => {
    setColEditContent(value)
    const p = previewRef.current
    const base = p?.content ?? ''
    const isDirty = value !== base
    setColUnsaved(isDirty)
    if (p && !shareMode && getFileType(p.node.name) === 'markdown') {
      if (isDirty) setMdDraft(p.node.path, value)
      else clearMdDraft(p.node.path)
    }
  }, [shareMode])

  const handleColSave = useCallback(async () => {
    const p = previewRef.current
    if (!p || colSavingRef.current) return
    const targetPath = p.node.path
    const snapshot = colEditContentRef.current
    setColSaving(true)
    let ok = false
    try {
      if (onSaveFile) {
        ok = await onSaveFile(targetPath, snapshot)
      } else {
        const res = await apiFetch(`/api/save/${encodeURI(targetPath)}`, {
          method: 'POST',
          headers: { 'Content-Type': 'text/plain' },
          body: snapshot,
        })
        ok = res.ok
      }
    } catch {
      ok = false
    }
    setColSaving(false)
    if (ok) {
      if (getFileType(p.node.name) === 'markdown' && !shareMode && getMdDraft(targetPath) === snapshot) {
        clearMdDraft(targetPath)
      }
      setPreview((prev) => (prev && prev.node.path === targetPath ? { ...prev, content: snapshot } : prev))
      if (previewRef.current?.node.path === targetPath && colEditContentRef.current === snapshot) {
        setColUnsaved(false)
      }
      showToast('保存成功', 'success')
    } else {
      showToast('保存失败', 'error')
    }
  }, [onSaveFile, shareMode])

  const handleColSaveRef = useRef(handleColSave)
  handleColSaveRef.current = handleColSave

  const handleColPasteImage = useCallback(async (file: File): Promise<string | null> => {
    const p = previewRef.current
    if (!p || shareMode || getFileType(p.node.name) !== 'markdown') return null
    const res = await fsApi.pasteImage(p.node.path, file)
    if (!res.ok) {
      showToast(`图片粘贴失败: ${res.error}`, 'error')
      return null
    }
    return res.relativePath
  }, [shareMode])

  // 列内编辑态支持 Cmd/Ctrl+S 手动保存
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (hiddenRef.current) return
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
        if (colEditingRef.current && colUnsavedRef.current) {
          e.preventDefault()
          e.stopImmediatePropagation()
          void handleColSaveRef.current()
        }
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [])

  // 列视图键盘导航
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (hiddenRef.current) return
      if (colEditingRef.current) return
      if (getNavFocus() !== 'folder') return
      // 列预览内只读 CodeMirror 不阻断翻行 / 换文件
      const inColPreview = !!(e.target as Element | null)?.closest?.('.col-preview-panel')
      if (isTypingTarget(e.target) && !inColPreview) return
      if (isOverlayBlocking()) return
      const dir = normalizeNavKey(e)
      if (!dir) return

      const activeCol = (() => {
        const keys = Object.keys(selectedInCol).map(Number)
        if (keys.length === 0) return Math.max(0, columnStack.length - 1)
        return Math.max(...keys)
      })()
      const folderNode = columnStack[activeCol] ?? columnStack[0]
      if (!folderNode) return
      const colChildren = sortNodes(
        filterVisible(folderNode.children || [], showHidden),
        sortField,
        sortOrder,
      )
      if (colChildren.length === 0 && dir !== 'left') return

      if (dir === 'up' || dir === 'down') {
        e.preventDefault()
        const curPath = selectedInCol[activeCol]
        const curIdx = curPath ? colChildren.findIndex((n) => n.path === curPath) : -1
        // 仅文件预览焦点（→ 进入）时上下翻预览；列光标阶段只换行选中
        if (previewFocusRef.current) {
          scrollColPreviewByLine(dir)
          return
        }
        const nextIdx = stepIndex(curIdx, colChildren.length, dir === 'down' ? 1 : -1)
        if (nextIdx < 0 || nextIdx === curIdx) return
        const next = colChildren[nextIdx]
        handleRowClick(next, activeCol)
        requestAnimationFrame(() => {
          const scope = wrapRef.current ?? document
          scrollNavTarget(scope.querySelector(`[data-path="${CSS.escape(next.path)}"]`))
        })
        return
      }

      if (dir === 'right' || dir === 'enter') {
        e.preventDefault()
        e.stopImmediatePropagation()
        const curPath = selectedInCol[activeCol]
        const cur = curPath ? colChildren.find((n) => n.path === curPath) : null

        if (dir === 'enter') {
          if (cur?.type === 'folder') {
            handleRowClick(cur, activeCol)
          } else if (cur) {
            onFileSelectRef.current(cur)
          }
          return
        }

        // → / l：文件 → 进入预览焦点；目录 → 进入子列
        if (cur?.type === 'file') {
          if (!previewRef.current || previewRef.current.node.path !== cur.path) {
            handleRowClick(cur, activeCol)
          }
          setPreviewFocus(true)
          requestAnimationFrame(() => {
            scrollNavTarget(document.querySelector('.col-preview-panel'))
          })
          return
        }

        const targetFolder =
          cur?.type === 'folder' ? cur : colChildren.find((n) => n.type === 'folder')
        if (targetFolder) {
          enterFolderSelectingFirst(targetFolder, activeCol)
        }
        return
      }

      if (dir === 'left') {
        e.preventDefault()
        e.stopImmediatePropagation()
        pendingEnterRef.current = null
        // 文件预览焦点：← 先退回列光标
        if (previewFocusRef.current) {
          setPreviewFocus(false)
          return
        }
        // 最左列：焦点交回侧栏树，光标停在当前展示目录；清除列视图选中
        if (activeCol === 0) {
          const root = rootNodeRef.current
          setColumnStack([root])
          setSelectedInCol({})
          setPreview(null)
          setPreviewFocus(false)
          setNavFocus('tree')
          onFileSelectRef.current(root)
          requestAnimationFrame(() => {
            const sel = root.path
              ? `[data-testid="${treeNodeTestId(root.path)}"]`
              : '.sidebar-root-row'
            scrollNavTarget(document.querySelector(sel))
          })
          return
        }
        // 非最左列：收回一列，光标回到上一列已选目录
        const newStack = columnStack.slice(0, activeCol)
        setColumnStack(newStack)
        setSelectedInCol((prev) => {
          const next = { ...prev }
          for (const k of Object.keys(next).map(Number)) {
            if (k >= activeCol) delete next[k]
          }
          return next
        })
        setPreview(null)
        setPreviewFocus(false)
      }
    }

    window.addEventListener('keydown', handler, true)
    return () => window.removeEventListener('keydown', handler, true)
  }, [columnStack, selectedInCol, showHidden, sortField, sortOrder, previewFocus])


  const pluginsVersion = usePluginsVersion()

  // 列视图统一按插件注册表解析（compact=true 供专用插件裁剪解析成本）
  const resolvedPreview = useMemo(() => {
    const p = preview
    if (!p) return null
    return pluginRegistry.resolveFile(p.node.path, p.content, { compact: true })
  }, [preview?.node.path, preview?.content, pluginsVersion])

  const renderPreviewContent = (p: PreviewState) => {
    const ft = getFileType(p.node.name)

    if (p.loading) {
      if (!showPreviewSkeleton) return null
      return (
        <div class="col-preview-placeholder">
          <span style={{ color: 'var(--text-muted)', fontSize: '13px' }}>加载中...</span>
        </div>
      )
    }

    if (p.error) {
      return (
        <div class="col-preview-placeholder">
          <span style={{ color: 'var(--danger)', fontSize: '13px' }}>加载失败</span>
        </div>
      )
    }

    // 列内编辑态：无论是 Markdown 还是其它文本/代码文件，统一只展示文本编辑器
    if (colEditing && isPreviewEditable) {
      return (
        <div class="col-preview-code" data-testid="col-preview-editor">
          <Editor
            key={`${p.node.path}:edit`}
            value={colEditContent}
            onChange={handleColEditorChange}
            theme={theme}
            readOnly={false}
            language={getEditorLang(p.node.name, colEditContent)}
            onPasteImage={!shareMode && getFileType(p.node.name) === 'markdown' ? handleColPasteImage : undefined}
          />
        </div>
      )
    }

    // 若外部/高优先级插件接管了列预览，则优先交给插件并用 ErrorBoundary 隔离；默认图片走内置 ColPreviewImage
    const hasCustomColumnPreview =
      resolvedPreview?.plugin.renderColumnPreview &&
      (p.content !== null || resolvedPreview.plugin.requiresContent === false)

    if (ft === 'image' && (!hasCustomColumnPreview || resolvedPreview!.plugin.id === 'builtin.image')) {
      return <ColPreviewImage key={p.node.path} path={p.node.path} name={p.node.name} />
    }

    if (hasCustomColumnPreview && resolvedPreview) {
      const renderCol = resolvedPreview.plugin.renderColumnPreview!
      return (
        <div class="col-preview-plugin">
          <SafePluginSlot
            resetKey={`${resolvedPreview.plugin.id}:col:${p.node.path}`}
            label={resolvedPreview.plugin.name}
            render={() => renderCol({
              node: p.node,
              content: p.content ?? '',
              parsed: resolvedPreview.parsed,
              theme,
              onOpenFile: onFileSelect,
            })}
          />
        </div>
      )
    }

    if ((ft === 'code' || ft === 'text') && p.content !== null) {
      return (
        <div class="col-preview-code">
          <Editor
            value={p.content}
            theme={theme}
            readOnly={true}
            language={getEditorLang(p.node.name, p.content)}
          />
        </div>
      )
    }

    // 不支持预览
    return (
      <div class="col-preview-placeholder">
        <Icon name={getNodeIconName(p.node)} size={32} class="col-preview-icon" aria-hidden="true" />
        <div style={{ color: 'var(--text-muted)', fontSize: '13px' }}>{p.node.name}</div>
        {p.node.size && (
          <div style={{ color: 'var(--text-muted)', fontSize: '12px', marginTop: '4px' }}>{p.node.size}</div>
        )}
      </div>
    )
  }

  const activeColIndex = useMemo(() => {
    const selKeys = Object.keys(selectedInCol).map(Number)
    if (selKeys.length === 0) return Math.max(0, columnStack.length - 1)
    return Math.min(Math.max(...selKeys), Math.max(0, columnStack.length - 1))
  }, [selectedInCol, columnStack.length])

  // 统一同步列容器横向滚动：无论点击、键盘 ←/→ 或打开/关闭预览改变列区宽度，
  // 始终把旧祖先列向左隐藏，保持当前活跃列与右侧预览区贴合且不裁切活跃列
  const hasPreview = preview !== null
  useEffect(() => {
    if (hidden) return
    const raf = requestAnimationFrame(() => {
      const wrap = wrapRef.current
      if (!wrap) return
      const cols = wrap.querySelectorAll<HTMLElement>('[data-testid="folder-column"]')
      if (cols.length === 0) return
      const activeEl = cols[Math.min(activeColIndex, cols.length - 1)]
      const lastEl = cols[cols.length - 1]
      if (!activeEl || !lastEl) return
      wrap.scrollLeft = computeColumnScrollLeft(
        activeEl.offsetLeft,
        lastEl.offsetLeft + lastEl.offsetWidth,
        wrap.clientWidth,
        wrap.scrollWidth,
      )
    })
    return () => cancelAnimationFrame(raf)
  }, [activeColIndex, columnStack.length, hasPreview, hidden])

  return (
    <div
      class={`folder-columns-outer${hasPreview ? ' has-preview' : ''}`}
      style={hidden ? { display: 'none' } : undefined}
      onPointerDown={() => setNavFocus('folder')}
      onContextMenu={(e) => onBgContextMenu?.(e as MouseEvent)}
    >
      {/* 左侧：目录列（固定宽度，多列时向左隐藏旧列，为右侧预览留足空间） */}
      <div class="folder-columns-wrap" ref={wrapRef}>
        {columnStack.map((folderNode, colIndex) => {
          const childrenReady = folderNode.children != null
          const children = childrenReady
            ? sortNodes(filterVisible(folderNode.children || [], showHidden), sortField, sortOrder)
            : []
          return (
            <ColumnFolderPane
              key={`${folderNode.path}-${colIndex}`}
              folderNode={folderNode}
              colIndex={colIndex}
              childrenReady={childrenReady}
              children={children}
              selectedPath={selectedInCol[colIndex] ?? null}
              ctxTargetPath={ctxTargetPath}
              isActiveCol={colIndex === activeColIndex}
              onRowClick={handleRowClick}
              onRowDoubleClick={(node) => (onOpenFull ?? onFileSelect)(node)}
              onContextMenu={onContextMenu}
              makeLongPress={makeLongPress}
            />
          )
        })}
      </div>

      {/* 右侧：预览区（flex:1 填满剩余空间） */}
      {preview ? (
        <div class={`col-preview-panel${previewFocus ? ' kb-focus' : ''}`} data-preview-focus={previewFocus ? '1' : undefined}>
          <div class="col-preview-panel-header">
            <span class="col-preview-panel-title">
              {isPreviewEditable && colEditing && colUnsaved && (
                <span style={{ color: 'var(--accent)' }}>● </span>
              )}
              {preview.node.name}
            </span>
            {isPreviewEditable && colEditing && colUnsaved && (
              <button
                type="button"
                class="btn unsaved col-preview-save-btn"
                data-testid="col-preview-save"
                onClick={() => void handleColSave()}
                disabled={colSaving}
              >
                {colSaving ? '保存中...' : '保存'}
              </button>
            )}
            {isPreviewEditable && (
              <button
                type="button"
                class={`col-preview-open-btn col-preview-edit-btn${colEditing ? ' active' : ''}`}
                data-testid="col-preview-edit-toggle"
                aria-label={colEditing ? '取消编辑' : '编辑'}
                aria-pressed={colEditing}
                title={colEditing ? '取消编辑' : '编辑'}
                onClick={handleToggleColEdit}
              >
                <Icon name="pencil" size={14} aria-hidden="true" />
              </button>
            )}
            <button
              type="button"
              class="col-preview-open-btn"
              data-testid="col-preview-open-full"
              aria-label="全屏打开"
              title="全屏打开"
              onClick={() => (onOpenFull ?? onFileSelect)(preview.node)}
            >
              <Icon name="maximize-2" size={14} aria-hidden="true" />
            </button>
          </div>
          {renderPreviewContent(preview)}
        </div>
      ) : (
        <div class="col-preview-panel col-preview-panel-empty">
          <span>选择文件以预览</span>
        </div>
      )}
    </div>
  )
}

export default FolderColumnView
