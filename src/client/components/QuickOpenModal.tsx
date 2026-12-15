import { useEffect, useRef, useState, useCallback } from 'preact/hooks'
import type { FunctionalComponent, JSX } from 'preact'
import { createPortal } from 'preact/compat'
import type { FileNode, SearchResult } from '../../types.js'
import { apiFetch, withHidden } from '../utils/fsApi.js'
import { isHiddenPath } from '../utils/hiddenFiles.js'
import { getFileIconName } from '../utils/nodeIcon.js'
import { getSplitPathMatchedIndices } from '../../shared/searchScore.js'
import { usePref } from '../hooks/usePref.js'
import Icon from './ui/Icon.js'

interface Props {
  open: boolean
  onClose: () => void
  onSelectFile: (node: FileNode) => void
  showHidden: boolean
  relativePoint: string | null
  dirName: string
}

function renderHighlightedIndices(text: string, hits: Set<number>): JSX.Element[] | string {
  if (hits.size === 0) return text
  const parts: JSX.Element[] = []
  let i = 0
  while (i < text.length) {
    const isHit = hits.has(i)
    let j = i + 1
    while (j < text.length && hits.has(j) === isHit) j++
    const slice = text.slice(i, j)
    parts.push(
      isHit
        ? <mark key={i} class="quick-open-mark">{slice}</mark>
        : <span key={i}>{slice}</span>,
    )
    i = j
  }
  return parts
}

function getRelativeDirLabel(filePath: string, relativePoint: string | null): string {
  const relFromAnchor = relativePoint && filePath.startsWith(relativePoint + '/')
    ? filePath.slice(relativePoint.length + 1)
    : filePath
  const idx = relFromAnchor.lastIndexOf('/')
  return idx === -1 ? '.' : relFromAnchor.slice(0, idx)
}

const QuickOpenModal: FunctionalComponent<Props> = ({
  open,
  onClose,
  onSelectFile,
  showHidden,
  relativePoint,
  dirName,
}) => {
  const [query, setQuery] = useState('')
  const [results, setResults] = useState<SearchResult[]>([])
  const [loading, setLoading] = useState(false)
  const [truncatedByDepth, setTruncatedByDepth] = useState(false)
  const [deepMode, setDeepMode] = useState(false)
  const [activeIndex, setActiveIndex] = useState(0)
  const [searchMaxDepth] = usePref('searchMaxDepth')

  const inputRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const reqGenRef = useRef(0)

  // 打开时聚焦并选中输入框
  useEffect(() => {
    if (!open) return
    setActiveIndex(0)
    const raf = requestAnimationFrame(() => {
      inputRef.current?.focus()
      inputRef.current?.select()
    })
    return () => cancelAnimationFrame(raf)
  }, [open])

  // 条件变化时重置深搜态，禁止自动进入深搜
  useEffect(() => {
    setDeepMode(false)
  }, [query, relativePoint, showHidden, searchMaxDepth])

  // 执行防抖搜索请求
  useEffect(() => {
    if (!open) return
    const gen = ++reqGenRef.current
    if (!query.trim()) {
      setResults([])
      setLoading(false)
      setTruncatedByDepth(false)
      setActiveIndex(0)
      return
    }

    const ctrl = new AbortController()
    const timer = setTimeout(async () => {
      setLoading(true)
      try {
        const baseParam = relativePoint ? `&baseDir=${encodeURIComponent(relativePoint)}` : ''
        const depthParam = deepMode ? '&deep=1' : `&maxDepth=${searchMaxDepth}`
        const res = await apiFetch(
          withHidden(`/api/search?q=${encodeURIComponent(query)}&type=name${baseParam}${depthParam}`, showHidden),
          { signal: ctrl.signal },
        )
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
        const truncated = res.headers.get('X-Vmd-Search-Truncated') === 'depth'
        const raw = await res.json()
        if (reqGenRef.current !== gen || ctrl.signal.aborted) return
        const list = Array.isArray(raw) ? (raw as SearchResult[]) : []
        const visible = showHidden
          ? list
          : list.filter((r) => {
              const rel = relativePoint && r.filePath.startsWith(relativePoint + '/')
                ? r.filePath.slice(relativePoint.length + 1)
                : r.filePath
              return !isHiddenPath(rel)
            })
        setTruncatedByDepth(truncated)
        setResults(visible)
        setActiveIndex(0)
      } catch {
        if (reqGenRef.current !== gen || ctrl.signal.aborted) return
        setTruncatedByDepth(false)
        setResults([])
      } finally {
        if (reqGenRef.current === gen) setLoading(false)
      }
    }, 150)

    return () => {
      clearTimeout(timer)
      ctrl.abort()
    }
  }, [open, query, relativePoint, showHidden, deepMode, searchMaxDepth])

  const openResult = useCallback((r: SearchResult) => {
    onSelectFile({ name: r.fileName, type: 'file', path: r.filePath })
    onClose()
  }, [onSelectFile, onClose])

  const moveSelection = useCallback((delta: number) => {
    setActiveIndex((prev) => {
      if (results.length === 0) return 0
      const next = ((prev + delta) % results.length + results.length) % results.length
      requestAnimationFrame(() => {
        const el = listRef.current?.querySelectorAll('[data-testid="quick-open-item"]')[next] as HTMLElement | undefined
        el?.scrollIntoView?.({ block: 'nearest' })
      })
      return next
    })
  }, [results.length])

  if (!open) return null

  const scopeName = relativePoint ? (relativePoint.split('/').pop() || relativePoint) : dirName
  const hasQuery = query.trim().length > 0

  const modal = (
    <div
      class="modal-overlay quick-open-overlay"
      data-testid="quick-open-modal"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
    >
      <div class="quick-open-box" role="dialog" aria-label="快速搜索文件">
        <div class="quick-open-header">
          <Icon name="search" size={16} class="quick-open-search-icon" aria-hidden="true" />
          <input
            ref={inputRef}
            type="text"
            name="vmd-quick-open"
            class="quick-open-input"
            data-testid="quick-open-input"
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="off"
            spellcheck={false}
            aria-autocomplete="none"
            data-form-type="other"
            data-lpignore="true"
            data-1p-ignore="true"
            placeholder="搜索文件名或相对路径..."
            value={query}
            onInput={(e) => setQuery((e.target as HTMLInputElement).value)}
            onKeyDown={(e) => {
              if (e.key === 'ArrowDown' || (e.ctrlKey && !e.metaKey && e.key.toLowerCase() === 'n')) {
                e.preventDefault()
                moveSelection(1)
              } else if (e.key === 'ArrowUp' || (e.ctrlKey && !e.metaKey && e.key.toLowerCase() === 'p')) {
                e.preventDefault()
                moveSelection(-1)
              } else if (e.key === 'Enter') {
                e.preventDefault()
                const target = results[activeIndex]
                if (target) openResult(target)
              } else if (e.key === 'Escape') {
                e.preventDefault()
                e.stopPropagation()
                onClose()
              }
            }}
          />
          {query && (
            <button
              type="button"
              class="quick-open-clear-btn"
              data-testid="quick-open-clear"
              aria-label="清空搜索"
              onClick={() => {
                setQuery('')
                inputRef.current?.focus()
              }}
            >
              <Icon name="x" size={14} aria-hidden="true" />
            </button>
          )}
          <span
            class={`quick-open-scope${relativePoint ? ' is-anchored' : ''}`}
            data-testid="quick-open-scope"
            title={relativePoint ? `锚点目录：${relativePoint}` : `根目录：${dirName}`}
          >
            <Icon name={relativePoint ? 'anchor' : 'home'} size={12} aria-hidden="true" />
            <span>{scopeName}</span>
          </span>
        </div>

        <div class="quick-open-body" ref={listRef} data-testid="quick-open-list">
          {!hasQuery ? (
            <div class="quick-open-hint">
              <div>输入文件名或路径关键词快速打开（默认搜索前 {searchMaxDepth} 层）</div>
              <div class="quick-open-shortcuts">↑↓ 选择 · Enter 打开 · Esc 关闭</div>
            </div>
          ) : loading && results.length === 0 ? (
            <div class="quick-open-hint">搜索中…</div>
          ) : results.length === 0 ? (
            <div class="quick-open-empty">
              <div>{truncatedByDepth && !deepMode ? `前 ${searchMaxDepth} 层未找到匹配文件` : '无匹配文件'}</div>
              {truncatedByDepth && !deepMode && (
                <button
                  type="button"
                  class="btn search-deep-btn"
                  data-testid="quick-open-deep-btn"
                  onClick={() => setDeepMode(true)}
                >
                  深搜全部目录
                </button>
              )}
            </div>
          ) : (
            results.map((r, i) => {
              const relFromAnchor = relativePoint && r.filePath.startsWith(relativePoint + '/')
                ? r.filePath.slice(relativePoint.length + 1)
                : r.filePath
              const relDir = getRelativeDirLabel(r.filePath, relativePoint)
              const { nameIndices, dirIndices } = getSplitPathMatchedIndices(relFromAnchor, r.fileName, query)
              const active = i === activeIndex
              return (
                <div
                  key={r.filePath}
                  class={`quick-open-item${active ? ' active' : ''}`}
                  data-testid="quick-open-item"
                  data-path={r.filePath}
                  title={r.filePath}
                  onMouseEnter={() => setActiveIndex(i)}
                  onClick={() => openResult(r)}
                >
                  <Icon name={getFileIconName(r.fileName)} size={16} class="quick-open-file-icon" aria-hidden="true" />
                  <span class="quick-open-name">{renderHighlightedIndices(r.fileName, nameIndices)}</span>
                  <span class="quick-open-relpath">{renderHighlightedIndices(relDir, dirIndices)}</span>
                </div>
              )
            })
          )}
        </div>

        {hasQuery && results.length > 0 && (
          <div class="quick-open-footer">
            <span>
              {loading ? '更新中…' : `共 ${results.length} 项（按匹配度排序）${!deepMode && truncatedByDepth ? ` · 仅前 ${searchMaxDepth} 层` : ''}`}
            </span>
            {!loading && truncatedByDepth && !deepMode && (
              <button
                type="button"
                class="btn search-deep-btn"
                data-testid="quick-open-deep-btn"
                onClick={() => setDeepMode(true)}
              >
                深搜全部目录
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  )

  return createPortal(modal, document.body)
}

export default QuickOpenModal
