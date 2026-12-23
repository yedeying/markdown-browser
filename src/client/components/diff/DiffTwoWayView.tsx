import { useState } from 'preact/hooks'
import type { FunctionalComponent } from 'preact'
import type {
  ConflictChoice,
  ConflictHunk,
  ConflictSegment,
  DiffBlock,
  DiffHunk,
  DiffItemStatus,
  DiffLineRow,
  MergeDirection,
} from '../../../shared/diff/types.js'
import { highlightCodeHtml, renderSpansHtml } from './highlightLine.js'
import Icon from '../ui/Icon.js'
import Editor from '../Editor.js'

export interface TwoWayViewProps {
  mode: 'split' | 'unified'
  blocks: DiffBlock[]
  activeHunkId: string | null
  lang: string
  leftLabel: string
  rightLabel: string
  leftWritable: boolean
  rightWritable: boolean
  theme: 'dark' | 'light'
  leftText?: string
  rightText?: string
  editingSide: 'left' | 'right' | null
  onChangeSideText?: (side: 'left' | 'right', value: string) => void
  onSelectHunk: (hunkId: string) => void
  onMergeHunk?: (hunk: DiffHunk, direction: MergeDirection) => void
  isBinary?: boolean
  fileStatus?: DiffItemStatus
  headerNote?: string
}

const DiffTwoWayView: FunctionalComponent<TwoWayViewProps> = ({
  mode,
  blocks,
  activeHunkId,
  lang,
  leftLabel,
  rightLabel,
  leftWritable,
  rightWritable,
  theme,
  leftText = '',
  rightText = '',
  editingSide,
  onChangeSideText,
  onSelectHunk,
  onMergeHunk,
  isBinary,
  fileStatus,
  headerNote,
}) => {
  const [expandedCtx, setExpandedCtx] = useState<Set<string>>(() => new Set())

  const toggleExpand = (id: string) => {
    setExpandedCtx((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  if (isBinary) {
    return (
      <div class="diff-empty-state" data-testid="diff-binary-notice">
        <Icon name="file" size={32} aria-hidden="true" />
        <div>二进制文件变更（不支持文本对比）</div>
      </div>
    )
  }

  // 全侧行内编辑态（支持直接手改文本，Esc 退回 hunk 导航）
  if (editingSide && onChangeSideText) {
    const isLeft = editingSide === 'left'
    return (
      <div class="diff-side-editor-wrap" data-testid={`diff-side-editor-${editingSide}`}>
        <div class="diff-side-editor-bar">
          <span>正在直接编辑：{isLeft ? leftLabel : rightLabel}</span>
          <span class="diff-side-editor-hint">Esc 退出编辑回到差异导航 · ⌘S 保存</span>
        </div>
        <div class="diff-side-editor-host">
          <Editor
            key={`diff-edit-${editingSide}`}
            value={isLeft ? leftText : rightText}
            onChange={(v) => onChangeSideText(editingSide, v)}
            theme={theme}
            language={lang === 'plaintext' ? undefined : lang}
          />
        </div>
      </div>
    )
  }

  if (blocks.length === 0 || !blocks.some((b) => b.type === 'hunk')) {
    if (fileStatus === 'added') {
      return (
        <div class="diff-empty-state" data-testid="diff-empty-new-file">
          <Icon name="file" size={28} aria-hidden="true" />
          <div>新增空文件</div>
        </div>
      )
    }
    if (fileStatus === 'deleted') {
      return (
        <div class="diff-empty-state" data-testid="diff-empty-deleted-file">
          <Icon name="file" size={28} aria-hidden="true" />
          <div>删除空文件</div>
        </div>
      )
    }
    if (fileStatus === 'renamed') {
      return (
        <div class="diff-empty-state" data-testid="diff-empty-renamed-file">
          <Icon name="file" size={28} aria-hidden="true" />
          <div>文件重命名（内容无变化）</div>
        </div>
      )
    }
    return (
      <div class="diff-empty-state" data-testid="diff-no-changes">
        <Icon name="check" size={28} aria-hidden="true" />
        <div>两份文件内容完全一致</div>
      </div>
    )
  }

  const renderSplitRow = (row: DiffLineRow, key: string) => {
    const leftCls =
      row.kind === 'remove' || row.kind === 'modify'
        ? 'diff-cell-del'
        : row.kind === 'add'
          ? 'diff-cell-empty'
          : ''
    const rightCls =
      row.kind === 'add' || row.kind === 'modify'
        ? 'diff-cell-add'
        : row.kind === 'remove'
          ? 'diff-cell-empty'
          : ''
    const leftHtml =
      row.kind === 'add'
        ? ''
        : row.kind === 'modify'
          ? renderSpansHtml(row.leftSpans, row.leftText, lang)
          : highlightCodeHtml(row.leftText, lang)
    const rightHtml =
      row.kind === 'remove'
        ? ''
        : row.kind === 'modify'
          ? renderSpansHtml(row.rightSpans, row.rightText, lang)
          : highlightCodeHtml(row.rightText, lang)

    return (
      <tr key={key} class={`diff-row diff-row-${row.kind}`}>
        <td class={`diff-ln ${leftCls}`}>{row.leftNo ?? ''}</td>
        <td class={`diff-code ${leftCls}`}>
          <span dangerouslySetInnerHTML={{ __html: leftHtml }} />
        </td>
        <td class="diff-mid-cell" aria-hidden="true" />
        <td class={`diff-ln ${rightCls}`}>{row.rightNo ?? ''}</td>
        <td class={`diff-code ${rightCls}`}>
          <span dangerouslySetInnerHTML={{ __html: rightHtml }} />
        </td>
      </tr>
    )
  }

  const renderUnifiedRows = (row: DiffLineRow, key: string) => {
    if (row.kind === 'equal') {
      const html = highlightCodeHtml(row.leftText, lang)
      return (
        <tr key={key} class="diff-row diff-row-equal">
          <td class="diff-ln">{row.leftNo ?? ''}</td>
          <td class="diff-ln">{row.rightNo ?? ''}</td>
          <td class="diff-sign"> </td>
          <td class="diff-code"><span dangerouslySetInnerHTML={{ __html: html }} /></td>
        </tr>
      )
    }
    const out = []
    if (row.kind === 'remove' || row.kind === 'modify') {
      const html =
        row.kind === 'modify'
          ? renderSpansHtml(row.leftSpans, row.leftText, lang)
          : highlightCodeHtml(row.leftText, lang)
      out.push(
        <tr key={`${key}-l`} class="diff-row diff-row-remove">
          <td class="diff-ln diff-cell-del">{row.leftNo ?? ''}</td>
          <td class="diff-ln diff-cell-del" />
          <td class="diff-sign diff-cell-del">-</td>
          <td class="diff-code diff-cell-del"><span dangerouslySetInnerHTML={{ __html: html }} /></td>
        </tr>,
      )
    }
    if (row.kind === 'add' || row.kind === 'modify') {
      const html =
        row.kind === 'modify'
          ? renderSpansHtml(row.rightSpans, row.rightText, lang)
          : highlightCodeHtml(row.rightText, lang)
      out.push(
        <tr key={`${key}-r`} class="diff-row diff-row-add">
          <td class="diff-ln diff-cell-add" />
          <td class="diff-ln diff-cell-add">{row.rightNo ?? ''}</td>
          <td class="diff-sign diff-cell-add">+</td>
          <td class="diff-code diff-cell-add"><span dangerouslySetInnerHTML={{ __html: html }} /></td>
        </tr>,
      )
    }
    return out
  }

  return (
    <div class={`diff-scroll diff-mode-${mode}`} data-testid={`diff-view-${mode}`}>
      {headerNote && <div class="diff-header-note">{headerNote}</div>}
      {mode === 'split' ? (
        <table class="diff-table diff-table-split">
          <colgroup>
            <col class="diff-col-ln" />
            <col class="diff-col-code" />
            <col class="diff-col-mid" />
            <col class="diff-col-ln" />
            <col class="diff-col-code" />
          </colgroup>
          <thead>
            <tr class="diff-col-headers">
              <th colSpan={2} title={leftLabel}>
                <span class="diff-col-label">{leftLabel}</span>
                {!leftWritable && <span class="diff-ro-badge">只读</span>}
              </th>
              <th class="diff-mid-head" aria-hidden="true" />
              <th colSpan={2} title={rightLabel}>
                <span class="diff-col-label">{rightLabel}</span>
                {!rightWritable && <span class="diff-ro-badge">只读</span>}
              </th>
            </tr>
          </thead>
          {blocks.map((block) => {
            if (block.type === 'context') {
              const isCollapsed = block.collapsed && !expandedCtx.has(block.id)
              if (isCollapsed) {
                return (
                  <tbody key={block.id} class="diff-tbody-ctx">
                    <tr class="diff-row-expander">
                      <td colSpan={5}>
                        <button
                          type="button"
                          class="diff-expand-btn"
                          data-testid={`diff-expand-${block.id}`}
                          onClick={() => toggleExpand(block.id)}
                        >
                          展开 {block.lines.length} 行未变更内容
                        </button>
                      </td>
                    </tr>
                  </tbody>
                )
              }
              return (
                <tbody key={block.id} class="diff-tbody-ctx">
                  {block.lines.map((row, idx) => renderSplitRow(row, `${block.id}-${idx}`))}
                </tbody>
              )
            }

            const { hunk } = block
            const isActive = hunk.id === activeHunkId
            const canMergeL2R = rightWritable && !!onMergeHunk
            const canMergeR2L = leftWritable && !!onMergeHunk
            return (
              <tbody
                key={hunk.id}
                data-hunk-id={hunk.id}
                data-testid={`diff-hunk-${hunk.id}`}
                class={`diff-tbody-hunk diff-hunk-${hunk.kind}${isActive ? ' is-active' : ''}`}
                onClick={() => onSelectHunk(hunk.id)}
              >
                {(canMergeL2R || canMergeR2L) && (
                  <tr class="diff-hunk-action-row">
                    <td colSpan={2} class="diff-hunk-action-spacer" />
                    <td class="diff-hunk-gutter-cell">
                      <div class="diff-gutter-actions">
                        {canMergeL2R && (
                          <button
                            type="button"
                            class="diff-gutter-btn"
                            data-testid={`diff-merge-l2r-${hunk.id}`}
                            title="将左侧此块拷贝到右侧 (⌘→)"
                            aria-label="拷贝到右侧"
                            onClick={(e) => {
                              e.stopPropagation()
                              onSelectHunk(hunk.id)
                              onMergeHunk!(hunk, 'left-to-right')
                            }}
                          >
                            <Icon name="arrow-right" size={12} aria-hidden="true" />
                          </button>
                        )}
                        {canMergeR2L && (
                          <button
                            type="button"
                            class="diff-gutter-btn"
                            data-testid={`diff-merge-r2l-${hunk.id}`}
                            title="将右侧此块拷贝到左侧 (⌘←)"
                            aria-label="拷贝到左侧"
                            onClick={(e) => {
                              e.stopPropagation()
                              onSelectHunk(hunk.id)
                              onMergeHunk!(hunk, 'right-to-left')
                            }}
                          >
                            <Icon name="arrow-left" size={12} aria-hidden="true" />
                          </button>
                        )}
                      </div>
                    </td>
                    <td colSpan={2} class="diff-hunk-action-spacer" />
                  </tr>
                )}
                {hunk.rows.map((row, idx) => renderSplitRow(row, `${hunk.id}-${idx}`))}
              </tbody>
            )
          })}
        </table>
      ) : (
        <table class="diff-table diff-table-unified">
          <colgroup>
            <col class="diff-col-ln" />
            <col class="diff-col-ln" />
            <col class="diff-col-sign" />
            <col class="diff-col-code" />
          </colgroup>
          <thead>
            <tr class="diff-col-headers">
              <th colSpan={4}>
                <span class="diff-col-label">{leftLabel} → {rightLabel}</span>
              </th>
            </tr>
          </thead>
          {blocks.map((block) => {
            if (block.type === 'context') {
              const isCollapsed = block.collapsed && !expandedCtx.has(block.id)
              if (isCollapsed) {
                return (
                  <tbody key={block.id} class="diff-tbody-ctx">
                    <tr class="diff-row-expander">
                      <td colSpan={4}>
                        <button
                          type="button"
                          class="diff-expand-btn"
                          data-testid={`diff-expand-${block.id}`}
                          onClick={() => toggleExpand(block.id)}
                        >
                          展开 {block.lines.length} 行未变更内容
                        </button>
                      </td>
                    </tr>
                  </tbody>
                )
              }
              return (
                <tbody key={block.id} class="diff-tbody-ctx">
                  {block.lines.map((row, idx) => renderUnifiedRows(row, `${block.id}-${idx}`))}
                </tbody>
              )
            }

            const { hunk } = block
            const isActive = hunk.id === activeHunkId
            return (
              <tbody
                key={hunk.id}
                data-hunk-id={hunk.id}
                data-testid={`diff-hunk-${hunk.id}`}
                class={`diff-tbody-hunk diff-hunk-${hunk.kind}${isActive ? ' is-active' : ''}`}
                onClick={() => onSelectHunk(hunk.id)}
              >
                {onMergeHunk && (rightWritable || leftWritable) && (
                  <tr class="diff-hunk-unified-bar">
                    <td colSpan={4}>
                      <div class="diff-unified-actions">
                        {rightWritable && (
                          <button
                            type="button"
                            class="btn diff-inline-btn"
                            onClick={(e) => {
                              e.stopPropagation()
                              onSelectHunk(hunk.id)
                              onMergeHunk(hunk, 'left-to-right')
                            }}
                          >
                            采纳左侧 → (⌘→)
                          </button>
                        )}
                        {leftWritable && (
                          <button
                            type="button"
                            class="btn diff-inline-btn"
                            onClick={(e) => {
                              e.stopPropagation()
                              onSelectHunk(hunk.id)
                              onMergeHunk(hunk, 'right-to-left')
                            }}
                          >
                            ← 采纳右侧 (⌘←)
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                )}
                {hunk.rows.map((row, idx) => renderUnifiedRows(row, `${hunk.id}-${idx}`))}
              </tbody>
            )
          })}
        </table>
      )}
    </div>
  )
}

export interface ConflictInlineViewProps {
  segments: ConflictSegment[]
  resolutions: Record<string, string[]>
  activeHunkId: string | null
  lang: string
  onSelectHunk: (hunkId: string) => void
  onResolve: (hunk: ConflictHunk, choice: ConflictChoice, customText?: string) => void
}

export const ConflictInlineView: FunctionalComponent<ConflictInlineViewProps> = ({
  segments,
  resolutions,
  activeHunkId,
  lang,
  onSelectHunk,
  onResolve,
}) => {
  const [editingId, setEditingId] = useState<string | null>(null)
  const [draft, setDraft] = useState('')
  const [showBaseIds, setShowBaseIds] = useState<Set<string>>(() => new Set())

  const startCustomEdit = (hunk: ConflictHunk) => {
    const existing = resolutions[hunk.id]
    setDraft((existing ?? hunk.leftLines).join('\n'))
    setEditingId(hunk.id)
    onSelectHunk(hunk.id)
  }

  return (
    <div class="diff-scroll diff-conflict-view" data-testid="diff-conflict-view">
      {segments.map((seg, idx) => {
        if (seg.type === 'text') {
          return (
            <pre key={`txt-${idx}`} class="diff-conflict-plain">
              {seg.lines.map((line, li) => (
                <div key={li} class="diff-conflict-plain-line">
                  <span dangerouslySetInnerHTML={{ __html: highlightCodeHtml(line, lang) }} />
                </div>
              ))}
            </pre>
          )
        }
        const { hunk } = seg
        const resolved = resolutions[hunk.id]
        const isActive = hunk.id === activeHunkId
        const isEditing = editingId === hunk.id
        const showBase = showBaseIds.has(hunk.id)
        return (
          <div
            key={hunk.id}
            data-hunk-id={hunk.id}
            data-testid={`conflict-hunk-${hunk.id}`}
            class={`diff-conflict-card${isActive ? ' is-active' : ''}${resolved ? ' is-resolved' : ' is-unresolved'}`}
            onClick={() => onSelectHunk(hunk.id)}
          >
            <div class="diff-conflict-bar">
              <span class="diff-conflict-badge">
                {resolved ? '已解决' : '待解决冲突'}
              </span>
              <div class="diff-conflict-actions">
                <button
                  type="button"
                  class="btn diff-inline-btn"
                  data-testid={`conflict-left-${hunk.id}`}
                  onClick={(e) => { e.stopPropagation(); onResolve(hunk, 'left'); setEditingId(null) }}
                >
                  采纳 {hunk.leftLabel} (⌘→)
                </button>
                <button
                  type="button"
                  class="btn diff-inline-btn"
                  data-testid={`conflict-right-${hunk.id}`}
                  onClick={(e) => { e.stopPropagation(); onResolve(hunk, 'right'); setEditingId(null) }}
                >
                  采纳 {hunk.rightLabel} (⌘←)
                </button>
                <button
                  type="button"
                  class="btn diff-inline-btn"
                  data-testid={`conflict-both-${hunk.id}`}
                  onClick={(e) => { e.stopPropagation(); onResolve(hunk, 'both'); setEditingId(null) }}
                >
                  保留双方
                </button>
                {hunk.baseLines !== undefined && (
                  <button
                    type="button"
                    class="btn diff-inline-btn"
                    onClick={(e) => {
                      e.stopPropagation()
                      setShowBaseIds((prev) => {
                        const next = new Set(prev)
                        if (next.has(hunk.id)) next.delete(hunk.id)
                        else next.add(hunk.id)
                        return next
                      })
                    }}
                  >
                    {showBase ? '隐藏 BASE' : '查看 BASE'}
                  </button>
                )}
                <button
                  type="button"
                  class="btn diff-inline-btn"
                  onClick={(e) => { e.stopPropagation(); startCustomEdit(hunk) }}
                >
                  手动编辑
                </button>
              </div>
            </div>

            {showBase && hunk.baseLines && (
              <div class="diff-conflict-base">
                <div class="diff-conflict-side-head">BASE ({hunk.baseLabel || 'ancestor'})</div>
                <pre>{hunk.baseLines.join('\n') || ' '}</pre>
              </div>
            )}

            <div class="diff-conflict-sides">
              <div class="diff-conflict-side is-left">
                <div class="diff-conflict-side-head">{hunk.leftLabel}</div>
                <pre>{hunk.leftLines.join('\n') || ' '}</pre>
              </div>
              <div class="diff-conflict-side is-right">
                <div class="diff-conflict-side-head">{hunk.rightLabel}</div>
                <pre>{hunk.rightLines.join('\n') || ' '}</pre>
              </div>
            </div>

            {isEditing ? (
              <div class="diff-conflict-editor">
                <textarea
                  class="diff-conflict-textarea"
                  value={draft}
                  onInput={(e) => setDraft((e.target as HTMLTextAreaElement).value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Escape') {
                      e.preventDefault()
                      e.stopPropagation()
                      setEditingId(null)
                    }
                  }}
                />
                <div class="diff-conflict-editor-actions">
                  <button
                    type="button"
                    class="btn btn-primary diff-inline-btn"
                    onClick={() => {
                      onResolve(hunk, 'custom', draft)
                      setEditingId(null)
                    }}
                  >
                    应用修改
                  </button>
                  <button type="button" class="btn diff-inline-btn" onClick={() => setEditingId(null)}>
                    取消
                  </button>
                </div>
              </div>
            ) : resolved ? (
              <div class="diff-conflict-result">
                <div class="diff-conflict-side-head">合并结果</div>
                <pre>{resolved.join('\n') || ' '}</pre>
              </div>
            ) : null}
          </div>
        )
      })}
    </div>
  )
}

export default DiffTwoWayView
