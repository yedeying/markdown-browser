import { useState } from 'preact/hooks'
import type { FunctionalComponent } from 'preact'
import type { ThreeWayChoice, ThreeWayHunk, ThreeWaySegment, ThreeWayStatus } from '../../../shared/diff/types.js'
import { highlightCodeHtml } from './highlightLine.js'
import Editor from '../Editor.js'

interface Props {
  segments: ThreeWaySegment[]
  resolvedById: Record<string, { lines: string[]; status: ThreeWayStatus }>
  activeHunkId: string | null
  lang: string
  theme: 'dark' | 'light'
  localLabel: string
  mergedLabel: string
  remoteLabel: string
  fullMergedText: string
  editingMerged: boolean
  onChangeFullMerged: (text: string) => void
  onSelectHunk: (id: string) => void
  onResolveHunk: (hunk: ThreeWayHunk, choice: ThreeWayChoice, customText?: string) => void
}

const DiffThreeWayView: FunctionalComponent<Props> = ({
  segments,
  resolvedById,
  activeHunkId,
  lang,
  theme,
  localLabel,
  mergedLabel,
  remoteLabel,
  fullMergedText,
  editingMerged,
  onChangeFullMerged,
  onSelectHunk,
  onResolveHunk,
}) => {
  const [showBaseIds, setShowBaseIds] = useState<Set<string>>(() => new Set())
  const [editingHunkId, setEditingHunkId] = useState<string | null>(null)
  const [draft, setDraft] = useState('')

  if (editingMerged) {
    return (
      <div class="diff-side-editor-wrap" data-testid="diff-3way-full-editor">
        <div class="diff-side-editor-bar">
          <span>正在直接编辑：{mergedLabel}</span>
          <span class="diff-side-editor-hint">Esc 退出编辑回到冲突导航 · ⌘S 保存</span>
        </div>
        <div class="diff-side-editor-host">
          <Editor
            key="diff-3way-merged"
            value={fullMergedText}
            onChange={onChangeFullMerged}
            theme={theme}
            language={lang === 'plaintext' ? undefined : lang}
          />
        </div>
      </div>
    )
  }

  const toggleBase = (id: string) => {
    setShowBaseIds((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  return (
    <div class="diff-scroll diff-three-way" data-testid="diff-view-3way">
      <div class="diff-3way-head">
        <div><span>{localLabel}</span><span class="diff-ro-badge">只读</span></div>
        <div><span>{mergedLabel}</span></div>
        <div><span>{remoteLabel}</span><span class="diff-ro-badge">只读</span></div>
      </div>

      {segments.map((seg, idx) => {
        if (seg.type === 'equal') {
          return (
            <div key={`eq-${idx}`} class="diff-3way-equal">
              {seg.lines.map((line, li) => (
                <div key={li} class="diff-3way-eq-row">
                  <span dangerouslySetInnerHTML={{ __html: highlightCodeHtml(line, lang) }} />
                </div>
              ))}
            </div>
          )
        }

        const { hunk } = seg
        const entry = resolvedById[hunk.id] ?? { lines: hunk.resolvedLines, status: hunk.status }
        const isUnresolved = hunk.isConflict && entry.status === 'unresolved'
        const isActive = hunk.id === activeHunkId
        const showBase = showBaseIds.has(hunk.id)
        const isEditingThis = editingHunkId === hunk.id

        return (
          <div
            key={hunk.id}
            data-hunk-id={hunk.id}
            data-testid={`3way-hunk-${hunk.id}`}
            class={`diff-3way-hunk${hunk.isConflict ? ' is-conflict' : ''}${isUnresolved ? ' is-unresolved' : ' is-resolved'}${isActive ? ' is-active' : ''}`}
            onClick={() => onSelectHunk(hunk.id)}
          >
            <div class="diff-3way-bar">
              <span class={`diff-conflict-badge${isUnresolved ? ' is-danger' : ''}`}>
                {isUnresolved ? '冲突待解决' : hunk.isConflict ? `已解决 (${entry.status})` : `自动合并 (${entry.status})`}
              </span>
              <div class="diff-conflict-actions">
                <button
                  type="button"
                  class="btn diff-inline-btn"
                  data-testid={`3way-local-${hunk.id}`}
                  onClick={(e) => { e.stopPropagation(); onResolveHunk(hunk, 'local'); setEditingHunkId(null) }}
                >
                  采纳 {localLabel} (⌘→)
                </button>
                <button
                  type="button"
                  class="btn diff-inline-btn"
                  data-testid={`3way-remote-${hunk.id}`}
                  onClick={(e) => { e.stopPropagation(); onResolveHunk(hunk, 'remote'); setEditingHunkId(null) }}
                >
                  采纳 {remoteLabel} (⌘←)
                </button>
                <button
                  type="button"
                  class="btn diff-inline-btn"
                  data-testid={`3way-both-${hunk.id}`}
                  onClick={(e) => { e.stopPropagation(); onResolveHunk(hunk, 'both'); setEditingHunkId(null) }}
                >
                  保留双方
                </button>
                <button
                  type="button"
                  class="btn diff-inline-btn"
                  onClick={(e) => { e.stopPropagation(); toggleBase(hunk.id) }}
                >
                  {showBase ? '隐藏 BASE' : '查看 BASE'}
                </button>
                <button
                  type="button"
                  class="btn diff-inline-btn"
                  onClick={(e) => {
                    e.stopPropagation()
                    setDraft((entry.lines.length > 0 ? entry.lines : hunk.baseLines).join('\n'))
                    setEditingHunkId(hunk.id)
                  }}
                >
                  编辑此块
                </button>
              </div>
            </div>

            {showBase && (
              <div class="diff-conflict-base">
                <div class="diff-conflict-side-head">BASE</div>
                <pre>{hunk.baseLines.join('\n') || ' '}</pre>
              </div>
            )}

            <div class="diff-3way-cols">
              <pre class="diff-3way-col is-local">{hunk.localLines.join('\n') || ' '}</pre>
              <div class={`diff-3way-col is-merged${isUnresolved ? ' is-unresolved' : ''}`}>
                {isEditingThis ? (
                  <div class="diff-conflict-editor">
                    <textarea
                      class="diff-conflict-textarea"
                      value={draft}
                      onInput={(e) => setDraft((e.target as HTMLTextAreaElement).value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Escape') {
                          e.preventDefault()
                          e.stopPropagation()
                          setEditingHunkId(null)
                        }
                      }}
                    />
                    <div class="diff-conflict-editor-actions">
                      <button
                        type="button"
                        class="btn btn-primary diff-inline-btn"
                        onClick={() => { onResolveHunk(hunk, 'custom', draft); setEditingHunkId(null) }}
                      >
                        应用
                      </button>
                      <button type="button" class="btn diff-inline-btn" onClick={() => setEditingHunkId(null)}>
                        取消
                      </button>
                    </div>
                  </div>
                ) : (
                  <pre>{isUnresolved ? '（请选择 LOCAL / REMOTE / 保留双方 或直接编辑）' : (entry.lines.join('\n') || ' ')}</pre>
                )}
              </div>
              <pre class="diff-3way-col is-remote">{hunk.remoteLines.join('\n') || ' '}</pre>
            </div>
          </div>
        )
      })}
    </div>
  )
}

export default DiffThreeWayView
