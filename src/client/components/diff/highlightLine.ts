import hljs from 'highlight.js'
import { resolveHljsLang } from '../../utils/parseMarkdownPreview.js'
import type { InlineSpan } from '../../../shared/diff/types.js'

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

export function detectDiffLang(pathOrName?: string): string {
  if (!pathOrName) return 'plaintext'
  const base = pathOrName.split('/').pop() || pathOrName
  const dot = base.lastIndexOf('.')
  if (dot <= 0 || dot === base.length - 1) return 'plaintext'
  const ext = base.slice(dot + 1).toLowerCase()
  const alias: Record<string, string> = {
    ts: 'typescript',
    tsx: 'typescript',
    mts: 'typescript',
    cts: 'typescript',
    js: 'javascript',
    jsx: 'javascript',
    mjs: 'javascript',
    cjs: 'javascript',
    py: 'python',
    rb: 'ruby',
    rs: 'rust',
    md: 'markdown',
    markdown: 'markdown',
    yml: 'yaml',
    sh: 'bash',
    zsh: 'bash',
    htm: 'html',
    vue: 'xml',
    svelte: 'xml',
  }
  return resolveHljsLang(alias[ext] ?? ext)
}

/** 高亮无词级差异的整行（语法高亮 via highlight.js，缓存以保证滚屏流畅） */
const lineCache = new Map<string, string>()

export function highlightCodeHtml(text: string, lang: string): string {
  if (!text) return ' '
  if (!lang || lang === 'plaintext' || text.length > 600) {
    return escapeHtml(text)
  }
  const key = `${lang}\0${text}`
  const hit = lineCache.get(key)
  if (hit !== undefined) return hit
  let html: string
  try {
    html = hljs.highlight(text, { language: lang, ignoreIllegals: true }).value
  } catch {
    html = escapeHtml(text)
  }
  if (lineCache.size > 4000) lineCache.clear()
  lineCache.set(key, html)
  return html
}

/** 渲染带词级增删高亮的 InlineSpan 数组 */
export function renderSpansHtml(spans: InlineSpan[] | undefined, fallbackText: string, lang: string): string {
  if (!spans || spans.length === 0) {
    return highlightCodeHtml(fallbackText, lang)
  }
  return spans
    .map((s) => {
      const escaped = escapeHtml(s.text)
      if (s.kind === 'add') return `<mark class="diff-word-add">${escaped}</mark>`
      if (s.kind === 'remove') return `<mark class="diff-word-del">${escaped}</mark>`
      return escaped
    })
    .join('')
}
