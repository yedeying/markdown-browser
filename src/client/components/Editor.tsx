import { useEffect, useRef, useCallback, useState } from 'preact/hooks'
import type { FunctionalComponent, JSX, Ref } from 'preact'
import { forwardRef, useImperativeHandle } from 'preact/compat'
import { Decoration, type DecorationSet, EditorView, keymap } from '@codemirror/view'
import { EditorState, StateEffect, StateField } from '@codemirror/state'
import { defaultKeymap, historyKeymap, history, selectAll } from '@codemirror/commands'
import { oneDark } from '@codemirror/theme-one-dark'
import { lineNumbers, highlightActiveLineGutter, highlightSpecialChars, drawSelection } from '@codemirror/view'
import { indentOnInput, syntaxHighlighting, defaultHighlightStyle } from '@codemirror/language'
import prettier from 'prettier'
import prettierMarkdown from 'prettier/plugins/markdown'
import { getLangExtension } from '../utils/editorLang.js'
import { isOverlayBlocking } from '../utils/keyboardNav.js'
import Icon from './ui/Icon.js'

const MAX_SEARCH_MATCHES = 5000

interface SearchMatch {
  from: number
  to: number
}

function findAllMatches(docText: string, query: string, caseSensitive: boolean): SearchMatch[] {
  if (!query) return []
  const hay = caseSensitive ? docText : docText.toLowerCase()
  const needle = caseSensitive ? query : query.toLowerCase()
  if (!needle) return []
  const out: SearchMatch[] = []
  let pos = 0
  while (pos <= hay.length - needle.length) {
    const idx = hay.indexOf(needle, pos)
    if (idx === -1) break
    out.push({ from: idx, to: idx + needle.length })
    if (out.length >= MAX_SEARCH_MATCHES) break
    pos = idx + needle.length
  }
  return out
}

const setSearchDecorations = StateEffect.define<{ matches: SearchMatch[]; activeIndex: number }>()

const searchDecoField = StateField.define<DecorationSet>({
  create() {
    return Decoration.none
  },
  update(deco, tr) {
    for (const effect of tr.effects) {
      if (effect.is(setSearchDecorations)) {
        const { matches, activeIndex } = effect.value
        if (matches.length === 0) return Decoration.none
        const ranges = matches.map((m, idx) =>
          Decoration.mark({
            class: idx === activeIndex
              ? 'cm-vmd-search-match cm-vmd-search-match-active'
              : 'cm-vmd-search-match',
          }).range(m.from, m.to),
        )
        return Decoration.set(ranges, true)
      }
    }
    if (tr.docChanged) return deco.map(tr.changes)
    return deco
  },
  provide: (f) => EditorView.decorations.from(f),
})

function extractClipboardImages(dt: DataTransfer | null): File[] {
  if (!dt) return []
  const files: File[] = []
  if (dt.items) {
    for (let i = 0; i < dt.items.length; i++) {
      const item = dt.items[i]
      if (item.kind === 'file' && item.type.startsWith('image/')) {
        const f = item.getAsFile()
        if (f) files.push(f)
      }
    }
  }
  if (files.length === 0 && dt.files) {
    for (let i = 0; i < dt.files.length; i++) {
      const f = dt.files[i]
      if (f.type.startsWith('image/')) files.push(f)
    }
  }
  return files
}

interface Props {
  value: string
  onChange?: (value: string) => void
  theme: 'dark' | 'light'
  readOnly?: boolean
  language?: string  // 'markdown' | 'javascript' | 'typescript' | 'css' | 'html' | 'json' | 'plaintext'
  onPasteImage?: (file: File) => Promise<string | null>
}

export interface EditorHandle {
  selectAll: () => void
  getScrollDOM: () => HTMLElement | null
  getSelection: () => string
}

const Editor = forwardRef<EditorHandle, Props>(({ value, onChange, theme, readOnly, language, onPasteImage }, ref) => {
  const containerRef = useRef<HTMLDivElement>(null)
  const viewRef = useRef<EditorView | null>(null)
  const onChangeRef = useRef(onChange)
  onChangeRef.current = onChange
  const onPasteImageRef = useRef(onPasteImage)
  onPasteImageRef.current = onPasteImage
  const pasteSeqRef = useRef(0)
  /** 正在把外部 value 写入 CM，避免再触发 onChange → 回写打架 */
  const applyingExternalRef = useRef(false)

  // 全文搜索栏状态（替代浏览器原生 Cmd/Ctrl+F，突破虚拟滚动仅渲染可视行的限制）
  const [findOpen, setFindOpen] = useState(false)
  const [findQuery, setFindQuery] = useState('')
  const [caseSensitive, setCaseSensitive] = useState(false)
  const [matches, setMatches] = useState<SearchMatch[]>([])
  const [activeIndex, setActiveIndex] = useState(0)
  const findInputRef = useRef<HTMLInputElement>(null)
  const matchesRef = useRef<SearchMatch[]>([])
  matchesRef.current = matches
  const activeIndexRef = useRef(0)
  activeIndexRef.current = activeIndex

  useImperativeHandle(ref, () => ({
    selectAll: () => {
      const view = viewRef.current
      if (!view) return
      selectAll(view)
      view.focus()
    },
    getScrollDOM: () => viewRef.current?.scrollDOM ?? null,
    getSelection: () => {
      const view = viewRef.current
      if (!view) return ''
      const { state } = view
      const sel = state.selection.main
      if (sel.empty) return ''
      return state.sliceDoc(sel.from, sel.to)
    },
  }))

  const isMarkdown = !language || language === 'markdown'

  const formatWithPrettier = useCallback(async (view: EditorView) => {
    if (readOnly || !isMarkdown) return
    try {
      const current = view.state.doc.toString()
      const formatted = await prettier.format(current, {
        parser: 'markdown',
        plugins: [prettierMarkdown],
        proseWrap: 'preserve',
        tabWidth: 2,
      })
      const result = formatted.replace(/\n$/, '')
      if (result !== current) {
        const cursor = view.state.selection.main.head
        view.dispatch({
          changes: { from: 0, to: view.state.doc.length, insert: result },
          selection: { anchor: Math.min(cursor, result.length) }
        })
        onChangeRef.current?.(result)
      }
    } catch {
      // prettier format failed, ignore
    }
  }, [readOnly, isMarkdown])

  useEffect(() => {
    if (!containerRef.current) return

    const extensions = [
      lineNumbers(),
      highlightActiveLineGutter(),
      highlightSpecialChars(),
      drawSelection(),
      history(),
      indentOnInput(),
      syntaxHighlighting(defaultHighlightStyle, { fallback: true }),
      getLangExtension(language),
      keymap.of([...defaultKeymap, ...historyKeymap]),
      EditorView.lineWrapping,
      EditorView.theme({
        '.cm-content, .cm-gutters': {
          fontSize: 'var(--editor-font-size)',
        },
      }),
      searchDecoField,
      EditorView.updateListener.of((update) => {
        if (update.docChanged && !applyingExternalRef.current) {
          onChangeRef.current?.(update.state.doc.toString())
        }
      }),
      EditorView.domEventHandlers({
        blur: (_event, view) => {
          formatWithPrettier(view)
        },
        paste: (event, view) => {
          const upload = onPasteImageRef.current
          if (readOnly || !isMarkdown || !upload) return false
          const images = extractClipboardImages(event.clipboardData)
          if (images.length === 0) return false
          event.preventDefault()

          const placeholders = images.map((_, idx) => {
            const token = `vmd-paste-${++pasteSeqRef.current}-${idx}`
            return `![Uploading...](${token})`
          })
          const combined = placeholders.join('\n')
          const sel = view.state.selection.main
          const insertFrom = sel.from
          view.dispatch({
            changes: { from: sel.from, to: sel.to, insert: combined },
            selection: { anchor: insertFrom + combined.length },
          })

          void Promise.all(
            images.map(async (file, idx) => {
              const placeholder = placeholders[idx]
              let relativePath: string | null = null
              try {
                relativePath = await upload(file)
              } catch {
                relativePath = null
              }
              if (viewRef.current !== view) return
              const doc = view.state.doc.toString()
              const pos = doc.indexOf(placeholder)
              if (pos === -1) return
              const replacement = relativePath ? `![](${relativePath})` : ''
              view.dispatch({
                changes: { from: pos, to: pos + placeholder.length, insert: replacement },
              })
            }),
          )
          return true
        },
      }),
      EditorState.readOnly.of(readOnly ?? false),
    ]

    if (theme === 'dark') {
      extensions.push(oneDark)
    }

    const state = EditorState.create({
      doc: value,
      extensions,
    })

    const view = new EditorView({
      state,
      parent: containerRef.current,
    })

    viewRef.current = view

    return () => {
      view.destroy()
      viewRef.current = null
    }
  }, [theme, language, formatWithPrettier, readOnly]) // theme / language / readOnly 变化时重建；不含 value/onChange

  // 外部 value 变化时更新内容（切换文件 / 静默重载）；输入本身不走这里
  useEffect(() => {
    const view = viewRef.current
    if (!view) return
    const current = view.state.doc.toString()
    if (current === value) return
    applyingExternalRef.current = true
    view.dispatch({
      changes: { from: 0, to: current.length, insert: value },
    })
    applyingExternalRef.current = false
  }, [value])

  // 劫持 Cmd/Ctrl+F，打开编辑器内置全文搜索栏
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'f') {
        if (isOverlayBlocking()) return
        const view = viewRef.current
        if (!view) return
        e.preventDefault()
        e.stopPropagation()
        const sel = view.state.selection.main
        if (!sel.empty) {
          const selectedText = view.state.sliceDoc(sel.from, sel.to)
          if (selectedText && !selectedText.includes('\n')) {
            setFindQuery(selectedText)
          }
        }
        setFindOpen(true)
        requestAnimationFrame(() => {
          findInputRef.current?.focus()
          findInputRef.current?.select()
        })
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [])

  // 搜索条件或文档变化时重新计算全文匹配并更新高亮装饰
  useEffect(() => {
    const view = viewRef.current
    if (!view) return
    if (!findOpen || !findQuery) {
      setMatches([])
      setActiveIndex(0)
      view.dispatch({ effects: setSearchDecorations.of({ matches: [], activeIndex: -1 }) })
      return
    }
    const nextMatches = findAllMatches(view.state.doc.toString(), findQuery, caseSensitive)
    const nextIdx = nextMatches.length > 0 ? Math.min(activeIndexRef.current, nextMatches.length - 1) : 0
    setMatches(nextMatches)
    setActiveIndex(nextIdx)
    view.dispatch({ effects: setSearchDecorations.of({ matches: nextMatches, activeIndex: nextIdx }) })
  }, [findOpen, findQuery, caseSensitive, value, theme, language, readOnly])

  const jumpToMatch = useCallback((targetIdx: number) => {
    const view = viewRef.current
    const list = matchesRef.current
    if (!view || list.length === 0) return
    const wrapped = ((targetIdx % list.length) + list.length) % list.length
    const target = list[wrapped]
    setActiveIndex(wrapped)
    view.dispatch({
      selection: { anchor: target.from, head: target.to },
      effects: [
        setSearchDecorations.of({ matches: list, activeIndex: wrapped }),
        EditorView.scrollIntoView(target.from, { y: 'center' }),
      ],
    })
  }, [])

  const applyQueryAndScroll = useCallback((nextQuery: string, nextCase = caseSensitive) => {
    const view = viewRef.current
    if (!view) return
    const nextMatches = findAllMatches(view.state.doc.toString(), nextQuery, nextCase)
    setMatches(nextMatches)
    setActiveIndex(0)
    if (nextMatches.length > 0) {
      view.dispatch({
        effects: [
          setSearchDecorations.of({ matches: nextMatches, activeIndex: 0 }),
          EditorView.scrollIntoView(nextMatches[0].from, { y: 'center' }),
        ],
      })
    } else {
      view.dispatch({ effects: setSearchDecorations.of({ matches: [], activeIndex: -1 }) })
    }
  }, [caseSensitive])

  const closeFind = useCallback(() => {
    setFindOpen(false)
    viewRef.current?.focus()
  }, [])

  return (
    <div
      ref={containerRef}
      style={{ position: 'relative', height: '100%', overflow: 'hidden', display: 'flex', flexDirection: 'column' }}
      class="cm-host"
    >
      {findOpen && (
        <div class="editor-find-bar" data-testid="editor-find-bar">
          <input
            ref={findInputRef}
            type="text"
            name="vmd-editor-find"
            class="editor-find-input"
            data-testid="editor-find-input"
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="off"
            spellcheck={false}
            aria-autocomplete="none"
            data-form-type="other"
            data-lpignore="true"
            data-1p-ignore="true"
            placeholder="在全文中查找..."
            value={findQuery}
            onInput={(e) => {
              const next = (e.target as HTMLInputElement).value
              setFindQuery(next)
              applyQueryAndScroll(next, caseSensitive)
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault()
                jumpToMatch(e.shiftKey ? activeIndexRef.current - 1 : activeIndexRef.current + 1)
              } else if (e.key === 'Escape') {
                e.preventDefault()
                e.stopPropagation()
                closeFind()
              }
            }}
          />
          <span class="editor-find-count" data-testid="editor-find-count">
            {findQuery ? `${matches.length > 0 ? activeIndex + 1 : 0} / ${matches.length}` : ''}
          </span>
          <button
            type="button"
            class={`editor-find-btn${caseSensitive ? ' is-active' : ''}`}
            data-testid="editor-find-case"
            title="区分大小写"
            aria-pressed={caseSensitive}
            onClick={() => {
              const nextCase = !caseSensitive
              setCaseSensitive(nextCase)
              applyQueryAndScroll(findQuery, nextCase)
            }}
          >
            Aa
          </button>
          <button
            type="button"
            class="editor-find-btn"
            data-testid="editor-find-prev"
            title="上一个 (Shift+Enter)"
            disabled={matches.length === 0}
            onClick={() => jumpToMatch(activeIndexRef.current - 1)}
          >
            ↑
          </button>
          <button
            type="button"
            class="editor-find-btn"
            data-testid="editor-find-next"
            title="下一个 (Enter)"
            disabled={matches.length === 0}
            onClick={() => jumpToMatch(activeIndexRef.current + 1)}
          >
            ↓
          </button>
          <button
            type="button"
            class="editor-find-btn"
            data-testid="editor-find-close"
            title="关闭 (Esc)"
            aria-label="关闭查找"
            onClick={closeFind}
          >
            <Icon name="x" size={14} aria-hidden="true" />
          </button>
        </div>
      )}
    </div>
  )
}) as (props: Props & { ref?: Ref<EditorHandle> }) => JSX.Element

export default Editor
