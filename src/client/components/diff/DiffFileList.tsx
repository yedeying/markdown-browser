import { useEffect, useRef } from 'preact/hooks'
import type { FunctionalComponent } from 'preact'
import type { DiffSessionItem } from '../../../shared/diff/types.js'

const STATUS_BADGE: Record<DiffSessionItem['status'], { code: string; title: string; cls: string }> = {
  modified: { code: 'M', title: '已修改', cls: 'is-modified' },
  added: { code: 'A', title: '新增', cls: 'is-added' },
  deleted: { code: 'D', title: '已删除', cls: 'is-deleted' },
  renamed: { code: 'R', title: '重命名', cls: 'is-renamed' },
  conflict: { code: 'C', title: '冲突', cls: 'is-conflict' },
}

interface Props {
  items: DiffSessionItem[]
  activeId: string | null
  onSelect: (id: string) => void
}

const DiffFileList: FunctionalComponent<Props> = ({ items, activeId, onSelect }) => {
  const listRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!activeId) return
    const el = listRef.current?.querySelector('.diff-file-item.active') as HTMLElement | null
    if (el && typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ block: 'nearest' })
    }
  }, [activeId])

  if (items.length === 0) return null

  const renderItem = (item: DiffSessionItem) => {
    const badge = STATUS_BADGE[item.status]
    const active = item.id === activeId
    const stageCls =
      item.stage === 'staged'
        ? 'is-staged'
        : item.stage === 'unstaged' || item.stage === 'untracked'
          ? 'is-unstaged'
          : badge.cls
    const stageTitle =
      item.stage === 'staged'
        ? `${badge.title}（已暂存）`
        : item.stage === 'unstaged' || item.stage === 'untracked'
          ? `${badge.title}（未暂存）`
          : badge.title
    return (
      <button
        key={item.id}
        type="button"
        class={`diff-file-item${active ? ' active' : ''}`}
        data-testid={`diff-file-item-${item.id}`}
        data-stage={item.stage}
        onClick={() => onSelect(item.id)}
        title={item.label}
      >
        <span class={`diff-status-badge ${stageCls}`} title={stageTitle}>
          {badge.code}
        </span>
        <span class="diff-file-item-name">{item.label}</span>
        <span class="diff-file-item-stats">
          {item.addedLines > 0 && <span class="diff-stat-add">+{item.addedLines}</span>}
          {item.removedLines > 0 && <span class="diff-stat-del">-{item.removedLines}</span>}
        </span>
      </button>
    )
  }

  const stagedItems = items.filter((item) => item.stage === 'staged')
  const unstagedItems = items.filter((item) => item.stage !== 'staged')
  const showGroups = stagedItems.length > 0 && unstagedItems.length > 0

  return (
    <aside class="diff-file-list" data-testid="diff-file-list" aria-label="变更文件列表">
      <div class="diff-file-list-header">变更文件（{items.length}）</div>
      <div class="diff-file-list-body" ref={listRef}>
        {showGroups ? (
          <>
            <div class="diff-file-group-label is-staged">已暂存（{stagedItems.length}）</div>
            {stagedItems.map(renderItem)}
            <div class="diff-file-group-label is-unstaged">未暂存（{unstagedItems.length}）</div>
            {unstagedItems.map(renderItem)}
          </>
        ) : (
          items.map(renderItem)
        )}
      </div>
    </aside>
  )
}

export default DiffFileList
