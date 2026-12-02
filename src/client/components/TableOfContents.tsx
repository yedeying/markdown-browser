import { useEffect, useState } from 'preact/hooks'
import type { FunctionalComponent } from 'preact'
import { expandHeadingAncestors, findElementByDomId } from '../utils/mdHeadingFold.js'

interface TocItem {
  id: string
  text: string
  level: number
}

interface Props {
  contentRef: { current: HTMLElement | null }
  /** 用于折叠状态写回 sessionStorage */
  filePath?: string | null
}

function readTocItems(el: HTMLElement): TocItem[] {
  const headings = el.querySelectorAll('h1, h2, h3, h4')
  const tocItems: TocItem[] = []
  headings.forEach((h) => {
    const id = h.getAttribute('id') || ''
    const level = parseInt(h.tagName[1], 10)
    tocItems.push({ id, text: h.textContent || '', level })
  })
  return tocItems
}

function sameTocItems(a: TocItem[], b: TocItem[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i].id !== b[i].id || a[i].text !== b[i].text || a[i].level !== b[i].level) {
      return false
    }
  }
  return true
}

const TableOfContents: FunctionalComponent<Props> = ({ contentRef, filePath }) => {
  const [items, setItems] = useState<TocItem[]>([])
  const [activeId, setActiveId] = useState('')

  // 用 MutationObserver + 内容变更比对替代无依赖 useEffect，彻底避免无限重渲染循环
  useEffect(() => {
    const el = contentRef.current
    if (!el) return

    const syncHeadings = () => {
      const next = readTocItems(el)
      setItems((prev) => (sameTocItems(prev, next) ? prev : next))
    }

    syncHeadings()

    if (typeof MutationObserver === 'undefined') return
    const observer = new MutationObserver(syncHeadings)
    observer.observe(el, { childList: true, subtree: true, characterData: true })
    return () => observer.disconnect()
  }, [contentRef, filePath])

  // 监听实际滚动容器（外层 .content-body），而非不滚动的 .markdown-body 自身
  useEffect(() => {
    const el = contentRef.current
    if (!el) return

    const scrollHost: HTMLElement = (el.closest('.content-body') as HTMLElement | null) || el
    let rafId = 0

    const updateActive = () => {
      rafId = 0
      const headings = el.querySelectorAll('h1, h2, h3, h4')
      let current = ''
      headings.forEach((h) => {
        if (h.getBoundingClientRect().top <= 100) {
          current = h.getAttribute('id') || ''
        }
      })
      setActiveId((prev) => (prev === current ? prev : current))
    }

    const handleScroll = () => {
      if (rafId) return
      if (typeof requestAnimationFrame === 'function') {
        rafId = requestAnimationFrame(updateActive)
      } else {
        updateActive()
      }
    }

    updateActive()
    scrollHost.addEventListener('scroll', handleScroll, { passive: true })
    return () => {
      scrollHost.removeEventListener('scroll', handleScroll)
      if (rafId && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(rafId)
      }
    }
  }, [contentRef, filePath, items.length])

  if (items.length === 0) return null

  return (
    <aside class="toc-panel">
      <div class="toc-header">📑 目录</div>
      <div class="toc-content">
        <ul class="toc-list">
          {items.map((item) => (
            <li key={item.id}>
              <a
                href={`#${item.id}`}
                class={`toc-h${item.level}${activeId === item.id ? ' active' : ''}`}
                data-target={item.id}
                onClick={(e) => {
                  e.preventDefault()
                  const root = contentRef.current
                  if (!root) return
                  expandHeadingAncestors(root, item.id, filePath)
                  const target = findElementByDomId(root, item.id)
                  target?.scrollIntoView({ behavior: 'smooth', block: 'start' })
                }}
              >
                {item.text}
              </a>
            </li>
          ))}
        </ul>
      </div>
    </aside>
  )
}

export default TableOfContents
