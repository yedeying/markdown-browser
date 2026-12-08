import { useEffect, useRef, useState } from 'preact/hooks'
import type { FunctionalComponent } from 'preact'
import mermaid from 'mermaid'
import 'katex/dist/katex.min.css'
import renderMathInElement from 'katex/dist/contrib/auto-render'
import { parseMarkdownPreview } from '../utils/parseMarkdownPreview.js'
import {
  setupMarkdownHeadingFolds,
  toggleHeadingFold,
  expandHeadingAncestors,
  findElementByDomId,
} from '../utils/mdHeadingFold.js'
import MediaLightbox, { type MediaLightboxItem } from './MediaLightbox.js'

mermaid.initialize({ startOnLoad: false, theme: 'default', securityLevel: 'strict' })

interface Props {
  markdown: string
  contentRef?: { current: HTMLElement | null }
  className?: string
  filePath?: string
  onCheckboxToggle?: (index: number, checked: boolean) => void
}

function inferImageName(img: HTMLImageElement, pathOrUrl: string): string {
  const alt = img.getAttribute('alt')?.trim()
  if (alt) return alt
  const clean = pathOrUrl.split(/[?#]/)[0] || ''
  const base = clean.split('/').pop() || ''
  if (!base) return 'image'
  try {
    return decodeURIComponent(base)
  } catch {
    return base
  }
}

const MarkdownPreview: FunctionalComponent<Props> = ({ markdown, contentRef, className, filePath, onCheckboxToggle }) => {
  const containerRef = useRef<HTMLDivElement>(null)
  const filePathRef = useRef(filePath)
  filePathRef.current = filePath
  const lastScrolledHashRef = useRef('')
  const [lightbox, setLightbox] = useState<{ items: MediaLightboxItem[]; startIndex: number } | null>(null)

  useEffect(() => {
    setLightbox(null)
  }, [filePath])

  useEffect(() => {
    if (!containerRef.current) return

    containerRef.current.innerHTML = parseMarkdownPreview(markdown, filePath)
    setupMarkdownHeadingFolds(containerRef.current, filePath)

    // 渲染后按 DOM 文档顺序重新给 checkbox 编号
    // （marked 的 listitem 是从内到外渲染，导致索引是后序；DOM 顺序是先序，和源码行顺序一致）
    containerRef.current.querySelectorAll<HTMLInputElement>('.task-checkbox').forEach((cb, i) => {
      cb.dataset.taskIdx = String(i)
    })

    // 渲染 Mermaid
    const mermaidEls = containerRef.current.querySelectorAll('.mermaid')
    if (mermaidEls.length > 0) {
      mermaid.run({ nodes: Array.from(mermaidEls) as HTMLElement[] })
    }

    // 渲染 KaTeX
    renderMathInElement(containerRef.current, {
      delimiters: [
        { left: '$$', right: '$$', display: true },
        { left: '$', right: '$', display: false },
      ],
      throwOnError: false,
    })

    // 表格排序（跳过顶部 frontmatter 元数据表）
    containerRef.current.querySelectorAll('table:not(.md-frontmatter)').forEach((table) => {
      table.querySelectorAll('th').forEach((th, i) => {
        (th as HTMLElement).onclick = () => {
          const tbody = table.querySelector('tbody') || table
          const rows = Array.from(tbody.querySelectorAll('tr')).filter(r => r.querySelector('td'))
          const asc = !th.classList.contains('sort-asc')
          table.querySelectorAll('th').forEach(h => h.classList.remove('sort-asc', 'sort-desc'))
          th.classList.add(asc ? 'sort-asc' : 'sort-desc')
          rows.sort((a, b) => {
            const av = (a as HTMLTableRowElement).cells[i]?.textContent?.trim() || ''
            const bv = (b as HTMLTableRowElement).cells[i]?.textContent?.trim() || ''
            const an = parseFloat(av), bn = parseFloat(bv)
            if (!isNaN(an) && !isNaN(bn)) return asc ? an - bn : bn - an
            return asc ? av.localeCompare(bv) : bv.localeCompare(av)
          })
          rows.forEach(r => tbody.appendChild(r))
        }
      })
    })

    // URL hash：展开祖先后滚动（仅在文件切换或 hash 变化时执行，避免文件热更新把阅读位置拉回旧 hash）
    const hash = window.location.hash.replace(/^#/, '')
    const hashKey = hash ? `${filePath || ''}#${hash}` : ''
    if (hash && lastScrolledHashRef.current !== hashKey) {
      lastScrolledHashRef.current = hashKey
      expandHeadingAncestors(containerRef.current, hash, filePath)
      requestAnimationFrame(() => {
        findElementByDomId(containerRef.current!, hash)?.scrollIntoView({ block: 'start' })
      })
    } else if (!hash) {
      lastScrolledHashRef.current = ''
    }

    // 暴露 ref
    if (contentRef) {
      contentRef.current = containerRef.current
    }
  }, [markdown, filePath])

  // 复制按钮 + checkbox + 标题折叠 事件委托
  useEffect(() => {
    const el = containerRef.current
    if (!el) return

    const handleClick = (e: MouseEvent) => {
      const target = e.target as HTMLElement

      // 文档内相对 .md 链接跳转（事件委托替代内联 onclick，防止 JS 注入）
      const navLink = target.closest('a[data-md-nav]') as HTMLAnchorElement | null
      if (navLink && el.contains(navLink)) {
        const navPath = navLink.dataset.mdNav
        if (navPath) {
          e.preventDefault()
          window.dispatchEvent(new CustomEvent('navigate-file', { detail: { path: navPath } }))
        }
        return
      }

      const foldBtn = target.closest('.md-fold-toggle')
      if (foldBtn && el.contains(foldBtn)) {
        e.preventDefault()
        e.stopPropagation()
        const section = foldBtn.closest('.md-fold') as HTMLElement | null
        if (section) toggleHeadingFold(section, filePathRef.current)
        return
      }

      // 复制按钮
      if (target.classList.contains('copy-btn')) {
        const code = target.dataset.code || ''
        const decoded = code
          .replace(/&amp;/g, '&')
          .replace(/&lt;/g, '<')
          .replace(/&gt;/g, '>')
          .replace(/&quot;/g, '"')
        navigator.clipboard.writeText(decoded).then(() => {
          target.textContent = '已复制'
          target.classList.add('copied')
          setTimeout(() => {
            target.textContent = '复制'
            target.classList.remove('copied')
          }, 2000)
        })
        return
      }

      // 图片点击 → 全屏预览（跳过包裹在超链接里的图片）
      if (target.tagName === 'IMG' && !target.closest('a')) {
        const clickedImg = target as HTMLImageElement
        const clickedSrc = clickedImg.getAttribute('src') || clickedImg.src
        if (clickedSrc) {
          e.preventDefault()
          e.stopPropagation()
          const imgs = Array.from(el.querySelectorAll<HTMLImageElement>('img')).filter(
            (img) => !img.closest('a') && Boolean(img.getAttribute('src') || img.src),
          )
          const items: MediaLightboxItem[] = imgs.map((img) => {
            const src = img.getAttribute('src') || img.src
            const assetPath = img.dataset.assetPath || undefined
            const path = assetPath || src
            return {
              name: inferImageName(img, path),
              path,
              kind: 'image',
              src,
              assetPath,
            }
          })
          const startIndex = Math.max(0, imgs.indexOf(clickedImg))
          setLightbox({ items, startIndex })
          return
        }
      }

      // checkbox 勾选
      {
        let cb: HTMLInputElement | null = null
        let browserAlreadyToggled = false

        if (target.classList.contains('task-checkbox')) {
          cb = target as HTMLInputElement
          browserAlreadyToggled = true
        } else {
          if ((target as HTMLElement).closest('a, button')) return
          const li = target.closest('.task-list-item')
          if (li) {
            cb = li.querySelector(':scope > .task-checkbox, :scope > p > .task-checkbox')
          }
        }

        if (cb) {
          const idx = cb.dataset.taskIdx
          if (idx !== undefined && onCheckboxToggle) {
            if (!browserAlreadyToggled) {
              cb.checked = !cb.checked
            }
            onCheckboxToggle(parseInt(idx, 10), cb.checked)
          }
        }
      }
    }

    el.addEventListener('click', handleClick)
    return () => el.removeEventListener('click', handleClick)
  }, [onCheckboxToggle])

  return (
    <>
      <div
        ref={containerRef}
        class={`markdown-body ${className || ''}`}
        data-testid="markdown-preview"
      />
      {lightbox && (
        <MediaLightbox
          items={lightbox.items}
          startIndex={lightbox.startIndex}
          onClose={() => setLightbox(null)}
        />
      )}
    </>
  )
}

export default MarkdownPreview
