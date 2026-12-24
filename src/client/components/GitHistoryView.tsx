import { useCallback, useEffect, useMemo, useState } from 'preact/hooks'
import type { FunctionalComponent } from 'preact'
import { buildGitGraphRows, type GitCommitDetail, type GitCommitSummary } from '../../shared/diff/gitGraph.js'
import { parseUnifiedDiff } from '../../shared/diff/unifiedPatch.js'
import { apiFetch } from '../utils/fsApi.js'
import DiffWorkspace from './diff/DiffWorkspace.js'
import Icon from './ui/Icon.js'
import { showToast } from './ui/Toast.js'

const GRAPH_COLORS = [
  '#ff7b47',
  '#58a6ff',
  '#3fb950',
  '#d2a8ff',
  '#e3b341',
  '#f778ba',
]

const ROW_HEIGHT = 36
const LANE_WIDTH = 16
const GRAPH_PAD_X = 12
const PAGE_SIZE = 60

interface Props {
  browsePath: string
  theme: 'dark' | 'light'
  branch?: string
  scopePath?: string
}

function formatRelativeTime(unixSeconds: number): string {
  const diff = Math.max(0, Math.floor(Date.now() / 1000) - unixSeconds)
  if (diff < 60) return '刚刚'
  if (diff < 3600) return `${Math.floor(diff / 60)} 分钟前`
  if (diff < 86400) return `${Math.floor(diff / 3600)} 小时前`
  if (diff < 86400 * 30) return `${Math.floor(diff / 86400)} 天前`
  const d = new Date(unixSeconds * 1000)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

function formatDateTime(unixSeconds: number): string {
  const d = new Date(unixSeconds * 1000)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

function classifyRef(ref: string): { label: string; cls: string } {
  const r = ref.trim()
  if (r.startsWith('HEAD -> ')) return { label: r.slice('HEAD -> '.length), cls: 'is-head' }
  if (r === 'HEAD') return { label: 'HEAD', cls: 'is-head' }
  if (r.startsWith('tag: ')) return { label: r.slice('tag: '.length), cls: 'is-tag' }
  if (r.includes('/')) return { label: r, cls: 'is-remote' }
  return { label: r, cls: 'is-branch' }
}

const GitHistoryView: FunctionalComponent<Props> = ({ browsePath, theme, branch, scopePath }) => {
  const [commits, setCommits] = useState<GitCommitSummary[]>([])
  const [hasMore, setHasMore] = useState(false)
  const [loading, setLoading] = useState(true)
  const [loadingMore, setLoadingMore] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [refreshSeq, setRefreshSeq] = useState(0)

  const [selectedHash, setSelectedHash] = useState<string | null>(null)
  const [detail, setDetail] = useState<GitCommitDetail | null>(null)
  const [detailLoading, setDetailLoading] = useState(false)
  const [detailError, setDetailError] = useState<string | null>(null)

  const fetchPage = useCallback(async (skip: number, append: boolean, signal?: AbortSignal) => {
    if (append) setLoadingMore(true)
    else {
      setLoading(true)
      setError(null)
    }
    try {
      const res = await apiFetch(
        `/api/git/log?path=${encodeURIComponent(browsePath)}&limit=${PAGE_SIZE}&skip=${skip}`,
        { signal },
      )
      if (signal?.aborted) return
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const data = await res.json() as {
        commits?: GitCommitSummary[]
        hasMore?: boolean
      }
      if (signal?.aborted) return
      const incoming = data.commits || []
      setCommits((prev) => (append ? [...prev, ...incoming] : incoming))
      setHasMore(Boolean(data.hasMore))
    } catch (e) {
      if (signal?.aborted) return
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      if (!signal?.aborted) {
        setLoading(false)
        setLoadingMore(false)
      }
    }
  }, [browsePath])

  useEffect(() => {
    setSelectedHash(null)
    setDetail(null)
    setDetailError(null)
    const ac = new AbortController()
    void fetchPage(0, false, ac.signal)
    return () => ac.abort()
  }, [fetchPage, refreshSeq])

  useEffect(() => {
    if (!selectedHash) {
      setDetail(null)
      setDetailError(null)
      return
    }
    const ac = new AbortController()
    setDetailLoading(true)
    setDetailError(null)
    void (async () => {
      try {
        const res = await apiFetch(
          `/api/git/commit?path=${encodeURIComponent(browsePath)}&hash=${encodeURIComponent(selectedHash)}`,
          { signal: ac.signal },
        )
        if (ac.signal.aborted) return
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
        const data = await res.json() as GitCommitDetail
        if (ac.signal.aborted) return
        setDetail(data)
      } catch (e) {
        if (ac.signal.aborted) return
        setDetailError(e instanceof Error ? e.message : String(e))
        setDetail(null)
      } finally {
        if (!ac.signal.aborted) setDetailLoading(false)
      }
    })()
    return () => ac.abort()
  }, [selectedHash, browsePath])

  // Esc 返回提交列表
  useEffect(() => {
    if (!selectedHash) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        setSelectedHash(null)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [selectedHash])

  const graphRows = useMemo(() => buildGitGraphRows(commits), [commits])
  const globalMaxLane = useMemo(
    () => graphRows.reduce((m, r) => Math.max(m, r.maxLane), 0),
    [graphRows],
  )
  const svgWidth = Math.max(32, GRAPH_PAD_X * 2 + globalMaxLane * LANE_WIDTH)

  const detailStats = useMemo(() => {
    if (!detail?.patchContent) return null
    const files = parseUnifiedDiff(detail.patchContent)
    if (files.length === 0) return null
    return {
      added: files.reduce((s, f) => s + f.addedLines, 0),
      removed: files.reduce((s, f) => s + f.removedLines, 0),
      files: files.length,
    }
  }, [detail?.patchContent])

  const selectedIndex = selectedHash ? commits.findIndex((c) => c.hash === selectedHash) : -1

  const copyHash = (hash: string) => {
    void navigator.clipboard?.writeText(hash).then(
      () => showToast(`已复制 ${hash.slice(0, 7)}`, 'success'),
      () => showToast('复制失败', 'error'),
    )
  }

  // ── View Commit 详情视图 ─────────────────────────────────────
  if (selectedHash) {
    return (
      <div class="git-commit-detail" data-testid="git-commit-detail">
        <div class="git-commit-detail-header">
          <div class="git-commit-detail-nav">
            <button
              type="button"
              class="btn diff-tool-btn"
              data-testid="git-history-back"
              onClick={() => setSelectedHash(null)}
            >
              <Icon name="arrow-left" size={14} aria-hidden="true" /> 返回历史
            </button>
            <button
              type="button"
              class="btn diff-tool-btn"
              data-testid="git-commit-prev"
              disabled={selectedIndex <= 0}
              title="较新的提交"
              aria-label="较新的提交"
              onClick={() => selectedIndex > 0 && setSelectedHash(commits[selectedIndex - 1].hash)}
            >
              <Icon name="arrow-up" size={14} aria-hidden="true" />
            </button>
            <button
              type="button"
              class="btn diff-tool-btn"
              data-testid="git-commit-next"
              disabled={selectedIndex === -1 || selectedIndex >= commits.length - 1}
              title="较早的提交"
              aria-label="较早的提交"
              onClick={() => selectedIndex >= 0 && selectedIndex < commits.length - 1 && setSelectedHash(commits[selectedIndex + 1].hash)}
            >
              <Icon name="arrow-down" size={14} aria-hidden="true" />
            </button>
          </div>

          {detail && (
            <div class="git-commit-detail-main">
              <div class="git-commit-detail-title-row">
                <span class="git-commit-detail-subject">{detail.subject}</span>
                {detailStats && (
                  <span
                    class="diff-total-stats"
                    data-testid="git-commit-detail-total"
                    title={`共 ${detailStats.files} 个文件变更`}
                  >
                    <span class="diff-stat-add">+{detailStats.added}</span>
                    <span class="diff-stat-del">-{detailStats.removed}</span>
                  </span>
                )}
              </div>
              <div class="git-commit-detail-meta">
                <button
                  type="button"
                  class="git-commit-hash-btn"
                  title="点击复制完整 Hash"
                  onClick={() => copyHash(detail.hash)}
                >
                  {detail.shortHash}
                </button>
                <span>{detail.author}</span>
                <span class="git-commit-meta-sep">·</span>
                <span>{formatDateTime(detail.timestamp)}</span>
                {detail.scopePath && (
                  <span class="folder-git-diff-scope">范围: {detail.scopePath}</span>
                )}
                {detail.refs.map((ref) => {
                  const info = classifyRef(ref)
                  return <span key={ref} class={`git-ref-badge ${info.cls}`}>{info.label}</span>
                })}
              </div>
              {detail.body.trim() && (
                <pre class="git-commit-body">{detail.body.trim()}</pre>
              )}
            </div>
          )}
        </div>

        <div class="git-commit-detail-body">
          {detailLoading ? (
            <div class="diff-empty-state">正在加载提交详情…</div>
          ) : detailError ? (
            <div class="diff-empty-state">加载提交详情失败：{detailError}</div>
          ) : !detail?.patchContent.trim() ? (
            <div class="diff-empty-state">该提交在当前目录范围下没有文本变更</div>
          ) : (
            <DiffWorkspace
              kind="patch"
              patchContent={detail.patchContent}
              theme={theme}
            />
          )}
        </div>
      </div>
    )
  }

  // ── Graph Commit 列表视图 ────────────────────────────────────
  return (
    <div class="git-history-view" data-testid="git-history-list">
      <div class="git-history-header">
        <div class="git-history-header-left">
          <Icon name="git-graph" size={14} aria-hidden="true" />
          <span class="git-history-title">提交历史</span>
          {branch && <span class="git-ref-badge is-head">{branch}</span>}
          {scopePath && <span class="folder-git-diff-scope">范围: {scopePath}</span>}
          <span class="git-history-count">{commits.length}{hasMore ? '+' : ''} 条</span>
        </div>
        <button
          type="button"
          class="btn diff-tool-btn"
          data-testid="git-history-refresh"
          onClick={() => setRefreshSeq((n) => n + 1)}
          title="刷新提交历史"
        >
          刷新
        </button>
      </div>

      {loading ? (
        <div class="diff-empty-state" data-testid="git-history-loading">正在加载提交历史…</div>
      ) : error ? (
        <div class="diff-empty-state">
          <div>加载提交历史失败：{error}</div>
          <button type="button" class="btn" onClick={() => setRefreshSeq((n) => n + 1)}>重试</button>
        </div>
      ) : commits.length === 0 ? (
        <div class="diff-empty-state" data-testid="git-history-empty">当前目录暂无提交记录</div>
      ) : (
        <div class="git-history-scroll">
          {graphRows.map((row, idx) => {
            const x = (lane: number) => GRAPH_PAD_X + lane * LANE_WIDTH
            const cy = ROW_HEIGHT / 2
            const nodeColor = GRAPH_COLORS[row.colorIdx % GRAPH_COLORS.length]
            const isHead = row.commit.refs.some((r) => r.startsWith('HEAD'))

            return (
              <button
                key={row.commit.hash}
                type="button"
                class="git-history-row"
                data-testid="git-history-row"
                onClick={() => setSelectedHash(row.commit.hash)}
                title={`${row.commit.shortHash} — ${row.commit.subject}`}
              >
                <svg
                  class="git-graph-svg"
                  width={svgWidth}
                  height={ROW_HEIGHT}
                  viewBox={`0 0 ${svgWidth} ${ROW_HEIGHT}`}
                  aria-hidden="true"
                >
                  {row.incoming.map((e, ei) => {
                    const col = GRAPH_COLORS[e.colorIdx % GRAPH_COLORS.length]
                    const x1 = x(e.fromLane)
                    const x2 = x(e.toLane)
                    const d = x1 === x2
                      ? `M ${x1} 0 L ${x2} ${cy}`
                      : `M ${x1} 0 C ${x1} ${cy * 0.6}, ${x2} ${cy * 0.4}, ${x2} ${cy}`
                    return <path key={`in-${ei}`} d={d} stroke={col} stroke-width="2" fill="none" />
                  })}
                  {row.outgoing.map((e, ei) => {
                    const col = GRAPH_COLORS[e.colorIdx % GRAPH_COLORS.length]
                    const x1 = x(e.fromLane)
                    const x2 = x(e.toLane)
                    const d = x1 === x2
                      ? `M ${x1} ${cy} L ${x2} ${ROW_HEIGHT}`
                      : `M ${x1} ${cy} C ${x1} ${cy + cy * 0.4}, ${x2} ${cy + cy * 0.6}, ${x2} ${ROW_HEIGHT}`
                    return <path key={`out-${ei}`} d={d} stroke={col} stroke-width="2" fill="none" />
                  })}
                  <circle
                    cx={x(row.lane)}
                    cy={cy}
                    r={isHead || idx === 0 ? 5 : 4}
                    fill={nodeColor}
                    stroke={isHead || idx === 0 ? 'var(--bg)' : 'none'}
                    stroke-width={isHead || idx === 0 ? 1.5 : 0}
                  />
                </svg>

                <span class="git-history-main">
                  <span class="git-history-refs">
                    {row.commit.refs.map((ref) => {
                      const info = classifyRef(ref)
                      return <span key={ref} class={`git-ref-badge ${info.cls}`}>{info.label}</span>
                    })}
                  </span>
                  <span class="git-history-subject">{row.commit.subject}</span>
                </span>

                <span class="git-history-meta">
                  <span class="git-history-hash">{row.commit.shortHash}</span>
                  <span class="git-history-author">{row.commit.author}</span>
                  <span class="git-history-time">{formatRelativeTime(row.commit.timestamp)}</span>
                </span>
              </button>
            )
          })}

          {hasMore && (
            <div class="git-history-more">
              <button
                type="button"
                class="btn"
                data-testid="git-history-load-more"
                disabled={loadingMore}
                onClick={() => void fetchPage(commits.length, true)}
              >
                {loadingMore ? '加载中…' : '加载更多提交'}
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  )
}

export default GitHistoryView
