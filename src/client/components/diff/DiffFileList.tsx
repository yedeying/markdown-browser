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

  if (items.length <= 1) return null
  return (
    <aside class="diff-file-list" data-testid="diff-file-list" aria-label="变更文件列表">
      <div class="diff-file-list-header">变更文件（{items.length}）</div>
      <div class="diff-file-list-body" ref={listRef}>
        {items.map((item) => {
          const badge = STATUS_BADGE[item.status]
          const active = item.id === activeId
          return (
            <button
              key={item.id}
              type="button"
              class={`diff-file-item${active ? ' active' : ''}`}
              data-testid={`diff-file-item-${item.id}`}
              onClick={() => onSelect(item.id)}
              title={item.label}
            >
              <span class={`diff-status-badge ${badge.cls}`} title={badge.title}>
                {badge.code}
              </span>
              <span class="diff-file-item-name">{item.label}</span>
              <span class="diff-file-item-stats">
                {item.addedLines > 0 && <span class="diff-stat-add">+{item.addedLines}</span>}
                {item.removedLines > 0 && <span class="diff-stat-del">-{item.removedLines}</span>}
              </span>
            </button>
          )
        })}
      </div>
    </aside>
  )
}

export default DiffFileList
