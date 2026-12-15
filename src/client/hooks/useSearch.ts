import { useState, useEffect, useRef, useCallback } from 'preact/hooks'
import type { SearchResult, FileNode } from '../../types.js'
import { apiFetch, withHidden } from '../utils/fsApi.js'
import { usePref } from './usePref.js'

export type SearchType = 'name' | 'content'

/** showHidden / baseDir / searchMaxDepth 变化时重新查询：服务端默认不搜索点路径；文件名搜索默认限制层数，深搜需手动触发 */
export function useSearch(_tree: FileNode[], showHidden = false, baseDir: string | null = null) {
  const [searchMaxDepth] = usePref('searchMaxDepth')
  const [query, setQuery] = useState('')
  const [searchType, setSearchType] = useState<SearchType>('name')
  const [results, setResults] = useState<SearchResult[] | null>(null)
  const [loading, setLoading] = useState(false)
  const [deepMode, setDeepMode] = useState(false)
  const [truncatedByDepth, setTruncatedByDepth] = useState(false)
  const debounceTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const abortRef = useRef<AbortController | null>(null)
  const reqGenRef = useRef(0)

  // 查询条件或目录变化时退出深搜模式，不自动进入深搜
  useEffect(() => {
    setDeepMode(false)
  }, [query, searchType, showHidden, baseDir, searchMaxDepth])

  const triggerDeepSearch = useCallback(() => {
    setDeepMode(true)
  }, [])

  useEffect(() => {
    // 每次条件变更先递増世代并取消上一个在飞请求，防止慢响应回写或清空后覆盖
    const gen = ++reqGenRef.current
    abortRef.current?.abort()
    abortRef.current = null
    if (debounceTimer.current) {
      clearTimeout(debounceTimer.current)
      debounceTimer.current = null
    }

    if (!query.trim()) {
      setResults(null)
      setLoading(false)
      setTruncatedByDepth(false)
      return
    }

    // 无论 name 还是 content，懒加载模式下都走服务端，以获得全量结果
    debounceTimer.current = setTimeout(async () => {
      const ctrl = new AbortController()
      abortRef.current = ctrl
      setLoading(true)
      try {
        const baseParam = baseDir ? `&baseDir=${encodeURIComponent(baseDir)}` : ''
        const depthParam = searchType === 'name'
          ? (deepMode ? '&deep=1' : `&maxDepth=${searchMaxDepth}`)
          : ''
        const res = await apiFetch(
          withHidden(`/api/search?q=${encodeURIComponent(query)}&type=${searchType}${baseParam}${depthParam}`, showHidden),
          { signal: ctrl.signal },
        )
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
        const truncated = res.headers.get('X-Vmd-Search-Truncated') === 'depth'
        const data = await res.json()
        if (reqGenRef.current !== gen || ctrl.signal.aborted) return
        setTruncatedByDepth(truncated)
        setResults(Array.isArray(data) ? data : [])
      } catch {
        if (reqGenRef.current !== gen || ctrl.signal.aborted) return
        setTruncatedByDepth(false)
        setResults([])
      } finally {
        if (reqGenRef.current === gen) setLoading(false)
      }
    }, 250)

    return () => {
      if (debounceTimer.current) {
        clearTimeout(debounceTimer.current)
        debounceTimer.current = null
      }
      abortRef.current?.abort()
      abortRef.current = null
    }
  }, [query, searchType, showHidden, baseDir, deepMode, searchMaxDepth])

  return {
    query,
    setQuery,
    searchType,
    setSearchType,
    results,
    loading,
    truncatedByDepth,
    deepMode,
    searchMaxDepth,
    triggerDeepSearch,
  }
}
