import { useRef, useState, useEffect, useCallback } from 'preact/hooks'
import type { FunctionalComponent, ComponentChildren, Ref } from 'preact'
import type { FileNode, SearchResult } from '../../types.js'
import type { SearchType } from '../hooks/useSearch.js'
import FileTree, { type FileTreeHandle } from './FileTree.js'
import SearchBar from './SearchBar.js'
import Icon from './ui/Icon.js'
import ContextMenu, { type ContextMenuItem } from './ContextMenu.js'
import ContextModal, { type ModalMode } from './ContextModal.js'
import ShareDialog from './ShareDialog.js'
import { showToast } from './ui/Toast.js'
import type { ClipboardState } from './FolderView.js'
import { fsApi } from '../utils/fsApi.js'
import { downloadNodes } from '../utils/download.js'
import { findNodeByPath } from '../utils/treeNode.js'
import { getFileIconName } from '../utils/nodeIcon.js'
import { filterTree, isHiddenPath } from '../utils/hiddenFiles.js'
import { clampSidebarWidth, getSidebarWidth, setSidebarWidth } from '../utils/prefs.js'
import { usePref } from '../hooks/usePref.js'
import { setNavFocus } from '../utils/keyboardNav.js'
import { useDelayedFlag } from '../hooks/useDelayedFlag.js'

interface Props {
  tree: FileNode[]
  currentPath: string | null
  onSelect: (node: FileNode) => void
  /** 文件夹展开时触发（用于懒加载 children） */
  onExpandFolder?: (path: string) => void
  /** 侧栏当前已展开目录集合变化时回调（供可视目录 watch 同步） */
  onExpandedFoldersChange?: (paths: string[]) => void
  query: string
  onQueryChange: (q: string) => void
  searchType: SearchType
  onTypeChange: (t: SearchType) => void
  searchResults: SearchResult[] | null
  searchLoading: boolean
  dirName: string
  // 移动端抽屉
  open?: boolean
  onClose?: () => void
  /** 桌面端侧边栏收起态 */
  collapsed?: boolean
  treeLoading?: boolean
  /** 额外的 header 内容（如多挂载切换器） */
  headerExtra?: ComponentChildren
  /** 是否显示隐藏文件（点文件），默认隐藏 */
  showHidden: boolean
  onToggleShowHidden: () => void
  /** 左侧目录树锚点路径（relativePoint） */
  relativePoint?: string | null
  /** 锚点目录加载错误信息 */
  anchorError?: string | null
  onSetRelativePoint?: (path: string) => void
  onClearRelativePoint?: () => void
  /** 剪贴板与文件操作（与列视图一致） */
  clipboard?: ClipboardState | null
  onCopy?: (nodes: FileNode[]) => void
  onCut?: (nodes: FileNode[]) => void
  onClearClipboard?: () => void
  shareMode?: boolean
  onRefreshDir?: (path: string) => void
  searchInputRef?: Ref<HTMLInputElement>
  searchTruncatedByDepth?: boolean
  searchDeepMode?: boolean
  onDeepSearch?: () => void
  /** 手动双文件对比 */
  compareSourcePath?: string | null
  onSelectCompareSource?: (path: string) => void
  onCompareFiles?: (leftPath: string, rightPath: string) => void
}

function parentDirOf(path: string): string {
  const idx = path.lastIndexOf('/')
  return idx === -1 ? '' : path.slice(0, idx)
}

const Sidebar: FunctionalComponent<Props> = ({
  tree,
  currentPath,
  onSelect,
  onExpandFolder,
  onExpandedFoldersChange,
  query,
  onQueryChange,
  searchType,
  onTypeChange,
  searchResults,
  searchLoading,
  dirName,
  open,
  onClose,
  collapsed = false,
  treeLoading,
  headerExtra,
  showHidden,
  onToggleShowHidden,
  relativePoint = null,
  anchorError = null,
  onSetRelativePoint,
  onClearRelativePoint,
  clipboard = null,
  onCopy,
  onCut,
  onClearClipboard,
  shareMode = false,
  onRefreshDir,
  searchInputRef,
  searchTruncatedByDepth = false,
  searchDeepMode = false,
  onDeepSearch,
  compareSourcePath = null,
  onSelectCompareSource,
  onCompareFiles,
}) => {
  const treeRef = useRef<FileTreeHandle>(null)
  const asideRef = useRef<HTMLElement>(null)
  const [searchMaxDepth] = usePref('searchMaxDepth')

  const visibleTree = filterTree(tree, showHidden)
  const anchorPath = relativePoint || null
  const anchorNode = anchorPath ? findNodeByPath(visibleTree, anchorPath) : null
  const anchorName = anchorNode?.name || (anchorPath ? anchorPath.split('/').pop() || anchorPath : dirName)
  const displayNodes = anchorPath ? (anchorNode?.children ?? []) : visibleTree
  const isOutsideAnchor = Boolean(
    anchorPath &&
    currentPath !== null &&
    currentPath !== anchorPath &&
    !currentPath.startsWith(anchorPath + '/'),
  )
  const anchorLoading = !!anchorPath && !anchorError && (!anchorNode || anchorNode.children == null)
  const isTreeLoading = anchorPath ? anchorLoading : !!treeLoading
  const showTreeSkeleton = useDelayedFlag(isTreeLoading, 500)

  // ── 右键菜单与文件操作状态 ─────────────────────────────────
  const [ctxMenu, setCtxMenu] = useState<{
    x: number
    y: number
    target: FileNode | null
    isRoot?: boolean
  } | null>(null)
  const [modal, setModal] = useState<{
    mode: ModalMode
    node?: FileNode
    parentPath?: string
    message?: string
  } | null>(null)
  const [shareTarget, setShareTarget] = useState<FileNode | null>(null)
  const [busy, setBusy] = useState(false)

  // ── 宽度拖拽调整（200px–min(50vw, 1200px)），初始值从 localStorage 读取 ──
  const [width, setWidth] = useState<number>(() => getSidebarWidth())
  const [isResizing, setIsResizing] = useState(false)
  // 拖拽过程中读最新宽度（回调是 memo 过的，闭包里的 width 会过期）
  const widthRef = useRef(width)
  const dragRef = useRef<{ startX: number; startWidth: number } | null>(null)

  useEffect(() => {
    asideRef.current?.style.setProperty('--sidebar-width', `${width}px`)
  }, [width])

  const handlePointerMove = useCallback((e: PointerEvent) => {
    const drag = dragRef.current
    if (!drag) return
    // 拖拽中只更新 UI；落盘留到 pointerup，避免每帧写 localStorage
    const next = clampSidebarWidth(drag.startWidth + (e.clientX - drag.startX))
    widthRef.current = next
    setWidth(next)
  }, [])

  const handlePointerUp = useCallback(() => {
    if (dragRef.current) setSidebarWidth(widthRef.current)
    dragRef.current = null
    setIsResizing(false)
    window.removeEventListener('pointermove', handlePointerMove)
    window.removeEventListener('pointerup', handlePointerUp)
    window.removeEventListener('pointercancel', handlePointerUp)
  }, [handlePointerMove])

  useEffect(() => {
    return () => {
      window.removeEventListener('pointermove', handlePointerMove)
      window.removeEventListener('pointerup', handlePointerUp)
      window.removeEventListener('pointercancel', handlePointerUp)
    }
  }, [handlePointerMove, handlePointerUp])

  const handleResizeStart = (e: PointerEvent) => {
    e.preventDefault()
    dragRef.current = { startX: e.clientX, startWidth: widthRef.current }
    setIsResizing(true)
    window.addEventListener('pointermove', handlePointerMove)
    window.addEventListener('pointerup', handlePointerUp)
    window.addEventListener('pointercancel', handlePointerUp)
  }

  const handleSelect = (node: FileNode) => {
    setNavFocus('tree')
    onSelect(node)
    onClose?.()
  }

  const handleDownload = useCallback(async (target: FileNode) => {
    try {
      if (target.type === 'folder') {
        showToast('正在打包下载…', 'success')
      }
      await downloadNodes([target])
    } catch (e) {
      showToast(e instanceof Error ? e.message : String(e), 'error')
    }
  }, [])

  const handlePaste = useCallback(async (destDir: string) => {
    if (!clipboard || busy) return
    setBusy(true)
    const paths = clipboard.nodes.map(n => n.path)
    const res = clipboard.mode === 'copy'
      ? await fsApi.copy(paths, destDir)
      : await fsApi.move(paths, destDir)
    setBusy(false)
    if (res.ok) {
      const count = 'copied' in res ? res.copied : 'moved' in res ? res.moved : 0
      showToast(`${clipboard.mode === 'copy' ? '复制' : '移动'}了 ${count} 项`, 'success')
      if (clipboard.mode === 'cut') {
        onClearClipboard?.()
        const parents = new Set(paths.map(parentDirOf))
        for (const p of parents) onRefreshDir?.(p)
      }
      onRefreshDir?.(destDir)
    } else {
      showToast(`操作失败: ${res.error}`, 'error')
    }
  }, [clipboard, busy, onClearClipboard, onRefreshDir])

  const handleModalConfirm = useCallback(async (value: string) => {
    if (!modal || busy) return
    setBusy(true)
    try {
      if (modal.mode === 'mkdir') {
        const parent = modal.parentPath ?? (anchorPath ?? '')
        const newPath = parent ? `${parent}/${value}` : value
        const res = await fsApi.mkdir(newPath)
        setModal(null)
        if (res.ok) {
          showToast('文件夹已创建', 'success')
          onRefreshDir?.(parent)
        } else {
          showToast(`创建失败: ${res.error}`, 'error')
        }
      } else if (modal.mode === 'touch') {
        const parent = modal.parentPath ?? (anchorPath ?? '')
        const newPath = parent ? `${parent}/${value}` : value
        const res = await fsApi.touch(newPath)
        setModal(null)
        if (res.ok) {
          showToast('文件已创建', 'success')
          onRefreshDir?.(parent)
        } else {
          showToast(`创建失败: ${res.error}`, 'error')
        }
      } else if (modal.mode === 'rename' && modal.node) {
        const target = modal.node
        const res = await fsApi.rename(target.path, value)
        setModal(null)
        if (res.ok) {
          showToast('重命名成功', 'success')
          if (anchorPath) {
            if (anchorPath === target.path) {
              onSetRelativePoint?.(res.newPath)
            } else if (anchorPath.startsWith(target.path + '/')) {
              onSetRelativePoint?.(res.newPath + anchorPath.slice(target.path.length))
            }
          }
          onRefreshDir?.(parentDirOf(target.path))
        } else {
          showToast(`重命名失败: ${res.error}`, 'error')
        }
      } else if (modal.mode === 'confirm' && modal.node) {
        const target = modal.node
        const res = await fsApi.delete([target.path])
        setModal(null)
        if (res.ok) {
          showToast(`已删除 ${res.deleted} 项`, 'success')
          if (anchorPath && (anchorPath === target.path || anchorPath.startsWith(target.path + '/'))) {
            onClearRelativePoint?.()
          }
          onRefreshDir?.(parentDirOf(target.path))
        } else {
          showToast(`删除失败: ${res.error}`, 'error')
        }
      }
    } finally {
      setBusy(false)
    }
  }, [modal, busy, anchorPath, onRefreshDir, onSetRelativePoint, onClearRelativePoint])

  const handleNodeContextMenu = useCallback((node: FileNode, e: MouseEvent) => {
    setCtxMenu({ x: e.clientX, y: e.clientY, target: node })
  }, [])

  const handleCtxMenuRelocate = useCallback((e: MouseEvent) => {
    e.preventDefault()
    e.stopPropagation()
    const x = e.clientX
    const y = e.clientY
    const overlay = document.querySelector('.ctx-overlay') as HTMLElement | null
    const menuEl = document.querySelector('.ctx-menu') as HTMLElement | null
    if (overlay) overlay.style.pointerEvents = 'none'
    if (menuEl) menuEl.style.pointerEvents = 'none'
    const el = document.elementFromPoint(x, y) as HTMLElement | null
    if (overlay) overlay.style.pointerEvents = ''
    if (menuEl) menuEl.style.pointerEvents = ''

    if (!el) {
      setCtxMenu(null)
      return
    }
    if (el.closest('.sidebar-root-row')) {
      setCtxMenu({
        x,
        y,
        target: anchorPath
          ? (anchorNode ?? { name: anchorName, type: 'folder', path: anchorPath })
          : { name: dirName, type: 'folder', path: '' },
        isRoot: true,
      })
      return
    }
    const pathEl = el.closest('[data-path]') as HTMLElement | null
    const path = pathEl?.dataset?.path
    if (path) {
      const hit = findNodeByPath(visibleTree, path)
        ?? (visibleSearchResults?.some(r => r.filePath === path)
          ? { name: path.split('/').pop() || path, type: 'file' as const, path }
          : undefined)
      if (hit) {
        setCtxMenu({ x, y, target: hit })
        return
      }
    }
    if (el.closest('.file-list')) {
      setCtxMenu({ x, y, target: null })
      return
    }
    setCtxMenu(null)
  }, [anchorPath, anchorNode, anchorName, dirName, visibleTree])

  const buildCtxMenuItems = (): ContextMenuItem[] => {
    if (!ctxMenu) return []
    const { target, isRoot } = ctxMenu
    const baseDir = anchorPath ?? ''

    // 空白区域右键
    if (!target) {
      const items: ContextMenuItem[] = []
      if (anchorPath) {
        items.push({
          label: '清除锚点',
          icon: 'x',
          onClick: () => onClearRelativePoint?.(),
        })
      }
      if (!shareMode) {
        items.push(
          {
            label: '新建文件夹',
            icon: 'folder-plus',
            separator: !!anchorPath,
            onClick: () => setModal({ mode: 'mkdir', parentPath: baseDir }),
          },
          {
            label: '新建文件',
            icon: 'file-plus',
            onClick: () => setModal({ mode: 'touch', parentPath: baseDir }),
          },
          {
            label: '粘贴',
            icon: 'paste',
            separator: true,
            disabled: !clipboard,
            onClick: () => { void handlePaste(baseDir) },
          },
        )
      }
      return items
    }

    // 根行 / 锚点根行右键
    if (isRoot) {
      const items: ContextMenuItem[] = [
        {
          label: '打开文件夹',
          icon: 'folder-open',
          onClick: () => handleSelect(target),
        },
      ]
      if (anchorPath) {
        items.push(
          {
            label: '清除锚点',
            icon: 'x',
            onClick: () => onClearRelativePoint?.(),
          },
          {
            label: '下载',
            icon: 'download',
            onClick: () => { void handleDownload(target) },
          },
        )
      }
      if (!shareMode) {
        items.push(
          {
            label: '新建文件夹',
            icon: 'folder-plus',
            separator: true,
            onClick: () => setModal({ mode: 'mkdir', parentPath: baseDir }),
          },
          {
            label: '新建文件',
            icon: 'file-plus',
            onClick: () => setModal({ mode: 'touch', parentPath: baseDir }),
          },
          {
            label: '粘贴',
            icon: 'paste',
            separator: true,
            disabled: !clipboard,
            onClick: () => { void handlePaste(baseDir) },
          },
        )
        if (anchorPath) {
          items.push({
            label: '分享',
            icon: 'link',
            separator: true,
            onClick: () => setShareTarget(target),
          })
        }
      }
      return items
    }

    // 分享模式：仅打开 / 锚点 / 下载
    if (shareMode) {
      return [
        {
          label: target.type === 'folder' ? '打开文件夹' : '打开文件',
          icon: target.type === 'folder' ? 'folder-open' : 'file',
          onClick: () => handleSelect(target),
        },
        ...(target.type === 'folder' ? [{
          label: anchorPath === target.path ? '清除锚点' : '设为锚点',
          icon: anchorPath === target.path ? 'x' : 'anchor',
          onClick: () => {
            if (anchorPath === target.path) onClearRelativePoint?.()
            else onSetRelativePoint?.(target.path)
          },
        } as ContextMenuItem] : []),
        {
          label: '下载',
          icon: 'download',
          onClick: () => { void handleDownload(target) },
        },
      ]
    }

    const pasteDest = target.type === 'folder' ? target.path : parentDirOf(target.path)

    return [
      {
        label: target.type === 'folder' ? '打开文件夹' : '打开文件',
        icon: target.type === 'folder' ? 'folder-open' : 'file',
        onClick: () => handleSelect(target),
      },
      ...(target.type === 'folder' ? [{
        label: anchorPath === target.path ? '清除锚点' : '设为锚点',
        icon: anchorPath === target.path ? 'x' : 'anchor',
        onClick: () => {
          if (anchorPath === target.path) onClearRelativePoint?.()
          else onSetRelativePoint?.(target.path)
        },
      } as ContextMenuItem] : []),
      ...(target.type === 'file' && onSelectCompareSource ? [
        {
          label: '选择用于对比',
          icon: 'git-compare',
          onClick: () => onSelectCompareSource(target.path),
        } as ContextMenuItem,
        ...(compareSourcePath && compareSourcePath !== target.path && onCompareFiles ? [{
          label: `与 ${compareSourcePath.split('/').pop()} 对比`,
          icon: 'arrow-left-right',
          onClick: () => onCompareFiles(compareSourcePath, target.path),
        } as ContextMenuItem] : []),
      ] : []),
      {
        label: '下载',
        icon: 'download',
        onClick: () => { void handleDownload(target) },
      },
      ...(target.type === 'folder' ? [{
        label: '新建文件夹',
        icon: 'folder-plus',
        separator: true,
        onClick: () => setModal({ mode: 'mkdir', parentPath: target.path }),
      }, {
        label: '新建文件',
        icon: 'file-plus',
        onClick: () => setModal({ mode: 'touch', parentPath: target.path }),
      }] as ContextMenuItem[] : []),
      {
        label: '重命名',
        icon: 'pencil',
        separator: true,
        onClick: () => setModal({ mode: 'rename', node: target }),
      },
      {
        label: '复制',
        icon: 'copy',
        onClick: () => onCopy?.([target]),
      },
      {
        label: '剪切',
        icon: 'scissors',
        onClick: () => onCut?.([target]),
      },
      {
        label: '粘贴',
        icon: 'paste',
        disabled: !clipboard,
        onClick: () => { void handlePaste(pasteDest) },
      },
      {
        label: '分享',
        icon: 'link',
        separator: true,
        onClick: () => setShareTarget(target),
      },
      {
        label: '删除',
        icon: 'trash',
        danger: true,
        onClick: () => setModal({
          mode: 'confirm',
          node: target,
          message: `确认删除 "${target.name}"？此操作不可撤销。`,
        }),
      },
    ]
  }

  const visibleSearchResults = searchResults
    ? (showHidden
      ? searchResults
      : searchResults.filter((r) => {
          const rel = anchorPath && r.filePath.startsWith(anchorPath + '/')
            ? r.filePath.slice(anchorPath.length + 1)
            : r.filePath
          return !isHiddenPath(rel)
        }))
    : searchResults
  const isSearching = query.trim().length > 0

  const rootTargetNode: FileNode = anchorPath
    ? (anchorNode ?? { name: anchorName, type: 'folder', path: anchorPath })
    : { name: dirName, type: 'folder', path: '', children: [] }
  const ctxTargetPath = ctxMenu && !ctxMenu.isRoot ? (ctxMenu.target?.path ?? null) : null

  return (
    <>
      {open && (
        <div class="sidebar-overlay" onClick={onClose} />
      )}
      <aside
        class={`sidebar${isResizing ? ' is-resizing' : ''}`}
        data-open={String(!!open)}
        data-collapsed={String(!!collapsed)}
        ref={asideRef}
      >
        <div class="sidebar-header">
          {headerExtra && <div style={{ marginBottom: '8px' }}>{headerExtra}</div>}
          <div class="sidebar-title">
            <Icon name="book" size={16} aria-hidden="true" />
            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: 1 }}>{dirName}</span>
            <button
              class="sidebar-hidden-toggle-btn"
              data-testid="toggle-hidden-files"
              aria-label={showHidden ? '隐藏点文件' : '显示隐藏文件'}
              aria-pressed={showHidden}
              title={showHidden ? '隐藏点文件' : '显示隐藏文件'}
              onClick={onToggleShowHidden}
            >
              <Icon name={showHidden ? 'eye' : 'eye-off'} size={15} aria-hidden="true" />
            </button>
          </div>
          <SearchBar
            query={query}
            onQueryChange={onQueryChange}
            searchType={searchType}
            onTypeChange={onTypeChange}
            loading={searchLoading}
            inputRef={searchInputRef}
          />
        </div>
        <div class="sidebar-tree-pin">
          {/* 根节点行（设置锚点时显示为锚点目录，固定于树顶部不随列表滚动） */}
          <div
            class={`folder-row sidebar-root-row${anchorPath ? ' is-anchored' : ''} ${currentPath === (anchorPath ?? '') ? 'active' : ''} ${ctxMenu?.isRoot ? 'ctx-target' : ''}`}
            style={{ paddingLeft: '8px' }}
            data-path={anchorPath ?? ''}
            title={anchorPath || dirName}
            onClick={() => handleSelect(rootTargetNode)}
            onContextMenu={(e) => {
              e.preventDefault()
              e.stopPropagation()
              setCtxMenu({ x: e.clientX, y: e.clientY, target: rootTargetNode, isRoot: true })
            }}
          >
            <Icon
              name={anchorPath ? 'anchor' : 'home'}
              size={15}
              class={`folder-icon${anchorPath ? ' sidebar-anchor-icon' : ''}`}
              aria-hidden="true"
            />
            <span class="folder-name" style={{ fontSize: '13px', flex: 1 }}>
              {anchorPath ? anchorName : dirName}
            </span>
            {anchorPath && (
              <button
                type="button"
                class="sidebar-anchor-clear-btn"
                data-testid="sidebar-clear-anchor"
                title="清除锚点"
                aria-label="清除锚点"
                onClick={(e) => {
                  e.stopPropagation()
                  onClearRelativePoint?.()
                }}
              >
                <Icon name="x" size={13} aria-hidden="true" />
              </button>
            )}
            <button
              type="button"
              class="sidebar-collapse-btn"
              title="折叠全部"
              onClick={(e) => { e.stopPropagation(); treeRef.current?.collapseAll() }}
            >⊖</button>
          </div>
          {isOutsideAnchor && (
            <div class="sidebar-outside-anchor" data-testid="sidebar-outside-anchor">
              <Icon name="external-link" size={13} class="sidebar-outside-anchor-icon" aria-hidden="true" />
              <span class="sidebar-outside-anchor-text" title={currentPath || '/'}>
                当前位置在锚点外
              </span>
              <button
                type="button"
                class="sidebar-outside-anchor-btn"
                onClick={() => onClearRelativePoint?.()}
              >
                清除锚点
              </button>
            </div>
          )}
        </div>
        <div
          class="file-list"
          onContextMenu={(e) => {
            if (e.defaultPrevented) return
            e.preventDefault()
            const items = shareMode && !anchorPath ? [] : undefined
            if (items && items.length === 0) return
            setCtxMenu({ x: e.clientX, y: e.clientY, target: null })
          }}
        >
          {isSearching ? (
            searchLoading && (!visibleSearchResults || visibleSearchResults.length === 0) ? (
              <div style={{ color: 'var(--text-muted)', fontSize: '13px', padding: '12px 8px', textAlign: 'center' }}>
                搜索中…
              </div>
            ) : visibleSearchResults && visibleSearchResults.length === 0 ? (
              <div class="search-empty-box">
                <div>{searchType === 'name' && searchTruncatedByDepth && !searchDeepMode ? `前 ${searchMaxDepth} 层未找到匹配文件` : '无匹配结果'}</div>
                {searchType === 'name' && searchTruncatedByDepth && !searchDeepMode && onDeepSearch && (
                  <button
                    type="button"
                    class="btn search-deep-btn"
                    data-testid="search-deep-btn"
                    onClick={onDeepSearch}
                  >
                    深搜全部目录
                  </button>
                )}
              </div>
            ) : (
              <div class="search-results-list" data-testid="search-results-list">
                {(visibleSearchResults ?? []).map((r) => {
                  const displayPath = anchorPath && r.filePath.startsWith(anchorPath + '/')
                    ? r.filePath.slice(anchorPath.length + 1)
                    : r.filePath
                  const relDir = parentDirOf(displayPath)
                  const fileNode: FileNode = { name: r.fileName, type: 'file', path: r.filePath }
                  return (
                    <div
                      key={r.filePath}
                      class={`file-row search-result-row ${currentPath === r.filePath ? 'active' : ''} ${ctxTargetPath === r.filePath ? 'ctx-target' : ''}`}
                      data-path={r.filePath}
                      data-testid="search-result-item"
                      onClick={() => handleSelect(fileNode)}
                      onDblClick={() => handleSelect(fileNode)}
                      onContextMenu={(e) => {
                        e.preventDefault()
                        e.stopPropagation()
                        handleNodeContextMenu(fileNode, e as MouseEvent)
                      }}
                      title={r.filePath}
                    >
                      <Icon name={getFileIconName(r.fileName)} size={15} class="file-icon" aria-hidden="true" />
                      <div class="file-info">
                        <div class="file-name">{r.fileName}</div>
                        {relDir && <div class="search-result-path">{relDir}</div>}
                        {r.matches.slice(0, 2).map((m) => (
                          <div key={m.lineNumber} class="search-result-snippet" title={m.lineContent}>
                            L{m.lineNumber}: {m.lineContent}
                          </div>
                        ))}
                      </div>
                    </div>
                  )
                })}
                {searchType === 'name' && !searchLoading && searchTruncatedByDepth && !searchDeepMode && onDeepSearch && (
                  <div class="search-deep-footer">
                    <span>仅搜索前 {searchMaxDepth} 层</span>
                    <button
                      type="button"
                      class="btn search-deep-btn"
                      data-testid="search-deep-btn"
                      onClick={onDeepSearch}
                    >
                      深搜全部目录
                    </button>
                  </div>
                )}
              </div>
            )
          ) : anchorPath && anchorError ? (
            <div class="sidebar-anchor-error" data-testid="sidebar-anchor-error">
              <div>锚点目录加载失败</div>
              <button
                type="button"
                class="btn sidebar-anchor-error-btn"
                onClick={() => onClearRelativePoint?.()}
              >
                清除锚点
              </button>
            </div>
          ) : isTreeLoading && showTreeSkeleton ? (
            <div class="tree-skeleton">
              {[0.7, 0.5, 0.85, 0.6, 0.75, 0.45, 0.9, 0.55].map((w, i) => (
                <div key={i} class="tree-skeleton-row" style={{ paddingLeft: `${8 + (i % 3) * 12}px` }}>
                  <div class="tree-skeleton-icon" />
                  <div class="tree-skeleton-line" style={{ width: `${w * 100}%` }} />
                </div>
              ))}
            </div>
          ) : isTreeLoading ? null : (
            <FileTree
              ref={treeRef}
              nodes={displayNodes}
              basePath={anchorPath ?? ''}
              currentPath={currentPath}
              onSelect={handleSelect}
              onOpenFile={handleSelect}
              onExpand={onExpandFolder}
              onExpandedChange={onExpandedFoldersChange}
              onContextMenu={handleNodeContextMenu}
              ctxTargetPath={ctxTargetPath}
              searchResults={null}
              mobileMode={!!open}
            />
          )}
        </div>
        <div
          class="sidebar-resize-handle"
          data-testid="sidebar-resize-handle"
          onPointerDown={handleResizeStart}
        />
      </aside>
      {ctxMenu && (() => {
        const items = buildCtxMenuItems()
        if (items.length === 0) return null
        return (
          <ContextMenu
            x={ctxMenu.x}
            y={ctxMenu.y}
            items={items}
            onClose={() => setCtxMenu(null)}
            onContextMenuAt={handleCtxMenuRelocate}
          />
        )
      })()}
      {modal && (
        <ContextModal
          open={true}
          mode={modal.mode}
          initialValue={modal.mode === 'rename' ? modal.node?.name : ''}
          confirmMessage={modal.message}
          onConfirm={(v) => { void handleModalConfirm(v) }}
          onCancel={() => setModal(null)}
        />
      )}
      {shareTarget && (
        <ShareDialog
          path={shareTarget.path}
          type={shareTarget.type}
          name={shareTarget.name}
          onClose={() => setShareTarget(null)}
        />
      )}
    </>
  )
}

export default Sidebar
