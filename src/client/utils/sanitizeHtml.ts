/**
 * Markdown 渲染 HTML 安全消毒工具。
 *
 * - 浏览器 / DOM 环境：使用 DOMPurify 严格清洗，移除 <script>/<iframe>/<svg>/<math>/事件属性与危险 URI。
 *   按当前 window 通过 WeakMap 缓存实例，兼容真实浏览器与测试环境中动态替换的 happy-dom Window。
 * - 非 DOM 环境（如纯 Bun 单测调用 parseMarkdownPreview）：执行无 DOM 兜底清洗，确保任意环境下不产出 XSS 向量。
 */
import createDOMPurify from 'dompurify'

const SAFE_LINK_PROTOCOL_RE = /^(?:https?:|mailto:|tel:)/i
const SAFE_DATA_IMAGE_RE = /^data:image\/(?:png|jpeg|jpg|gif|webp|avif);base64,[a-z0-9+/=\s]+$/i

/** 校验链接/图片 URL 是否安全（拒绝 javascript: / vbscript: / data:text/html / data:image/svg+xml 等） */
export function isSafeHref(raw: string, allowDataImage = false): boolean {
  const trimmed = raw.trim()
  if (!trimmed) return true
  // 去掉控制字符与空白再判协议，防 "java\tscript:" 绕过
  const compact = trimmed.replace(/[\u0000-\u001f\u007f\s]+/g, '')
  if (compact.startsWith('#') || compact.startsWith('/') || compact.startsWith('./') || compact.startsWith('../')) {
    return !compact.startsWith('//')
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(compact)) {
    if (SAFE_LINK_PROTOCOL_RE.test(compact)) return true
    if (allowDataImage && SAFE_DATA_IMAGE_RE.test(trimmed)) return true
    return false
  }
  // 无协议前缀的相对路径（例如 images/a.png）
  return true
}

const FORBID_TAGS = [
  'script', 'iframe', 'object', 'embed', 'applet',
  'form', 'base', 'meta', 'link', 'style',
  'svg', 'math', 'template', 'noscript',
]

const ALLOWED_ATTR = [
  'href', 'src', 'alt', 'title', 'class', 'id',
  'target', 'rel', 'open', 'type', 'checked', 'disabled',
  'colspan', 'rowspan', 'align', 'width', 'height', 'loading', 'decoding',
  'data-code', 'data-asset-path', 'data-md-nav', 'data-task-idx', 'data-heading-id',
]

const purifierByWindow = new WeakMap<object, ReturnType<typeof createDOMPurify>>()

function getDomPurify(): ReturnType<typeof createDOMPurify> | null {
  if (typeof window === 'undefined' || typeof document === 'undefined') return null
  const win = window as unknown as object
  const cached = purifierByWindow.get(win)
  if (cached) return cached

  const factory = createDOMPurify as unknown
  let instance: ReturnType<typeof createDOMPurify>
  if (typeof factory === 'function') {
    instance = (factory as (w: Window) => ReturnType<typeof createDOMPurify>)(window)
  } else if (factory && typeof (factory as { sanitize?: unknown }).sanitize === 'function') {
    instance = factory as ReturnType<typeof createDOMPurify>
  } else {
    return null
  }

  // 仅允许 task list 的 checkbox input，丢弃其他任意 input/button 劫持
  instance.addHook('uponSanitizeElement', (node) => {
    const el = node as Element
    if (!el || el.nodeType !== 1) return
    const tag = el.tagName?.toLowerCase()
    if (tag === 'input') {
      const type = (el.getAttribute('type') || '').toLowerCase()
      if (type !== 'checkbox') {
        el.parentNode?.removeChild(el)
      }
    }
  })

  instance.addHook('afterSanitizeAttributes', (node) => {
    const el = node as Element
    if (!el || el.nodeType !== 1) return
    const href = el.getAttribute('href')
    if (href !== null && !isSafeHref(href, false)) {
      el.removeAttribute('href')
    }
    const src = el.getAttribute('src')
    if (src !== null && !isSafeHref(src, true)) {
      el.removeAttribute('src')
    }
    if (el.tagName?.toLowerCase() === 'a' && el.getAttribute('target') === '_blank') {
      el.setAttribute('rel', 'noopener noreferrer')
    }
  })

  purifierByWindow.set(win, instance)
  return instance
}

/** 非 DOM 环境兜底清洗（剥离危险标签、on* 事件与危险协议属性） */
function fallbackSanitizeHtml(html: string): string {
  const blockedTags = FORBID_TAGS.join('|')
  let out = html
    // 移除带内容块的危险标签
    .replace(new RegExp(`<(${blockedTags})\\b[^>]*>[\\s\\S]*?<\\/\\1>`, 'gi'), '')
    // 移除自闭合/孤立危险标签
    .replace(new RegExp(`<\\/?(${blockedTags})\\b[^>]*>`, 'gi'), '')
    // 移除内联事件处理器（onclick / onerror / onload 等）
    .replace(/\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    // 移除 href/src/action/formaction 中的危险协议
    .replace(
      /\s+(href|src|xlink:href|formaction|action)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi,
      (full, attr: string, d1?: string, d2?: string, d3?: string) => {
        const val = d1 ?? d2 ?? d3 ?? ''
        const allowDataImg = attr.toLowerCase() === 'src'
        return isSafeHref(val, allowDataImg) ? full : ''
      },
    )
  return out
}

export function sanitizeMarkdownHtml(html: string): string {
  const preCleaned = fallbackSanitizeHtml(html)
  const purifier = getDomPurify()
  if (purifier && typeof purifier.sanitize === 'function') {
    const purified = purifier.sanitize(preCleaned, {
      FORBID_TAGS,
      ALLOWED_ATTR,
      ALLOW_DATA_ATTR: false,
      ADD_ATTR: ['data-code', 'data-asset-path', 'data-md-nav', 'data-task-idx', 'data-heading-id'],
    })
    return fallbackSanitizeHtml(purified)
  }
  return preCleaned
}
