// 侧边栏宽度 / 排序方式 / 隐藏文件显隐 —— 三项用户偏好的读写封装（localStorage）。
// 扩展为类型化偏好存储，供设置对话框与同页组件订阅同步。

const SIDEBAR_WIDTH_KEY = 'vmd_sidebar_width'
const SORT_KEY = 'vmd_sort'
const SHOW_HIDDEN_KEY = 'vmd_show_hidden'

export const SIDEBAR_WIDTH_MIN = 200
export const SIDEBAR_WIDTH_MAX = 1200
export const SIDEBAR_WIDTH_DEFAULT = 280

export const READING_WIDTH_MIN = 480
export const READING_WIDTH_MAX = 1800

export function clampReadingWidth(width: number, maxAvailable = READING_WIDTH_MAX): number {
  const upper = Math.min(READING_WIDTH_MAX, Math.max(READING_WIDTH_MIN, Math.floor(maxAvailable)))
  if (!Number.isFinite(width)) return 900
  return Math.min(upper, Math.max(READING_WIDTH_MIN, Math.round(width)))
}

/** 对称拖拽计算阅读宽度：左右任一侧拖动 Δx，居中容器总宽变化 ±2Δx */
export function computeSymmetricReadingWidth(
  startWidth: number,
  deltaX: number,
  side: 'left' | 'right',
  maxAvailable = READING_WIDTH_MAX,
): number {
  const signedDelta = side === 'right' ? deltaX : -deltaX
  return clampReadingWidth(startWidth + signedDelta * 2, maxAvailable)
}

export function clampSidebarWidth(
  width: number,
  viewportWidth = typeof window !== 'undefined' ? window.innerWidth : 1200,
): number {
  const max = Math.min(
    SIDEBAR_WIDTH_MAX,
    Math.max(SIDEBAR_WIDTH_MIN, Math.floor(viewportWidth * 0.5)),
  )
  return Math.min(max, Math.max(SIDEBAR_WIDTH_MIN, width))
}

// ── 排序偏好 ──────────────────────────────────────────────
// 注意：FileNode 目前只有 size（无 mtime），因此只支持这三个排序字段。
export type SortField = 'name' | 'type' | 'size'
export type SortOrder = 'asc' | 'desc'

export interface SortPref {
  field: SortField
  order: SortOrder
}

const SORT_FIELDS: SortField[] = ['name', 'type', 'size']
const DEFAULT_SORT: SortPref = { field: 'name', order: 'asc' }

// ── 类型化偏好 ────────────────────────────────────────────

export type ThemePref = 'dark' | 'light' | 'system'
export type LightPalettePref = 'paper' | 'warm' | 'sepia' | 'sage'
export type DarkPalettePref = 'dark' | 'charcoal' | 'dusk'
export type AccentPref = 'orange' | 'blue' | 'cyan' | 'green' | 'purple' | 'rose' | 'custom'
export type ReadingWidthPref = 720 | 900 | 1140 | 'full'
export type ReadingFontSizePref = 14 | 15 | 16 | 17
export type ReadingLineHeightPref = 1.55 | 1.7 | 1.9
export type FolderViewPref = 'list' | 'grid' | 'column' | 'masonry'
export type MasonryColModePref = 'auto' | 'size' | 'fixed'
export type MasonryColSizePref = 'narrow' | 'medium' | 'wide'
/** 瀑布流图片：列宽缩略图 or 原图（HEIC 仍会转码） */
export type MasonryImageQualityPref = 'thumb' | 'original'
export type EditorFontSizePref = 13 | 14 | 15

export const MASONRY_COL_COUNT_MIN = 1
export const MASONRY_COL_COUNT_MAX = 8
export const MASONRY_LOAD_CONCURRENCY_MIN = 1
export const MASONRY_LOAD_CONCURRENCY_MAX = 32
export const SEARCH_MAX_DEPTH_MIN = 1
export const SEARCH_MAX_DEPTH_MAX = 20
export const SEARCH_MAX_DEPTH_DEFAULT = 4

export function clampMasonryColCount(n: number): number {
  if (!Number.isFinite(n)) return 2
  return Math.min(MASONRY_COL_COUNT_MAX, Math.max(MASONRY_COL_COUNT_MIN, Math.round(n)))
}

export function clampMasonryLoadConcurrency(n: number): number {
  if (!Number.isFinite(n)) return 20
  return Math.min(
    MASONRY_LOAD_CONCURRENCY_MAX,
    Math.max(MASONRY_LOAD_CONCURRENCY_MIN, Math.round(n)),
  )
}

export function clampSearchMaxDepth(n: number): number {
  if (!Number.isFinite(n)) return SEARCH_MAX_DEPTH_DEFAULT
  return Math.min(SEARCH_MAX_DEPTH_MAX, Math.max(SEARCH_MAX_DEPTH_MIN, Math.round(n)))
}

export interface PrefValues {
  theme: ThemePref
  lightPalette: LightPalettePref
  darkPalette: DarkPalettePref
  accent: AccentPref
  accentCustom: string
  readingWidth: ReadingWidthPref
  readingWidthCustom: number | null
  readingFontSize: ReadingFontSizePref
  readingLineHeight: ReadingLineHeightPref
  folderView: FolderViewPref
  masonryColMode: MasonryColModePref
  masonryColSize: MasonryColSizePref
  masonryColCount: number
  masonryRecurse: boolean
  masonryImageQuality: MasonryImageQualityPref
  masonryLoadConcurrency: number
  sort: SortPref
  showHidden: boolean
  searchMaxDepth: number
  editorFontSize: EditorFontSizePref
  sidebarWidth: number
  sidebarCollapsed: boolean
  tocCollapsed: boolean
}

export type PrefKey = keyof PrefValues

const STORAGE_KEYS: Record<PrefKey, string> = {
  theme: 'vmd_theme',
  lightPalette: 'vmd_light_palette',
  darkPalette: 'vmd_dark_palette',
  accent: 'vmd_accent',
  accentCustom: 'vmd_accent_custom',
  readingWidth: 'vmd_reading_width',
  readingWidthCustom: 'vmd_reading_width_custom',
  readingFontSize: 'vmd_reading_font_size',
  readingLineHeight: 'vmd_reading_line_height',
  folderView: 'vmd_folder_view_mode',
  masonryColMode: 'vmd_masonry_col_mode',
  masonryColSize: 'vmd_masonry_col_size',
  masonryColCount: 'vmd_masonry_col_count',
  masonryRecurse: 'vmd_masonry_recurse',
  masonryImageQuality: 'vmd_masonry_image_quality',
  masonryLoadConcurrency: 'vmd_masonry_load_concurrency',
  sort: SORT_KEY,
  showHidden: SHOW_HIDDEN_KEY,
  searchMaxDepth: 'vmd_search_max_depth',
  editorFontSize: 'vmd_editor_font_size',
  sidebarWidth: SIDEBAR_WIDTH_KEY,
  sidebarCollapsed: 'vmd_sidebar_collapsed',
  tocCollapsed: 'vmd_toc_collapsed',
}

const THEME_PREFS: ThemePref[] = ['dark', 'light', 'system']
const LIGHT_PALETTES: LightPalettePref[] = ['paper', 'warm', 'sepia', 'sage']
const DARK_PALETTES: DarkPalettePref[] = ['dark', 'charcoal', 'dusk']
const ACCENT_PREFS: AccentPref[] = ['orange', 'blue', 'cyan', 'green', 'purple', 'rose', 'custom']
const READING_WIDTHS: ReadingWidthPref[] = [720, 900, 1140, 'full']
const READING_FONT_SIZES: ReadingFontSizePref[] = [14, 15, 16, 17]
const READING_LINE_HEIGHTS: ReadingLineHeightPref[] = [1.55, 1.7, 1.9]
const FOLDER_VIEWS: FolderViewPref[] = ['list', 'grid', 'column', 'masonry']
const MASONRY_COL_MODES: MasonryColModePref[] = ['auto', 'size', 'fixed']
const MASONRY_COL_SIZES: MasonryColSizePref[] = ['narrow', 'medium', 'wide']
const MASONRY_IMAGE_QUALITIES: MasonryImageQualityPref[] = ['thumb', 'original']
const EDITOR_FONT_SIZES: EditorFontSizePref[] = [13, 14, 15]

const DEFAULTS: PrefValues = {
  theme: 'dark',
  lightPalette: 'warm',
  darkPalette: 'dark',
  accent: 'orange',
  accentCustom: '#ff7b47',
  readingWidth: 900,
  readingWidthCustom: null,
  readingFontSize: 16,
  readingLineHeight: 1.7,
  folderView: 'list',
  masonryColMode: 'size',
  masonryColSize: 'narrow',
  masonryColCount: 2,
  masonryRecurse: false,
  // 先按原图 + 高并发体感，可在设置里改回缩略图
  masonryImageQuality: 'original',
  masonryLoadConcurrency: 20,
  sort: { ...DEFAULT_SORT },
  showHidden: false,
  searchMaxDepth: SEARCH_MAX_DEPTH_DEFAULT,
  editorFontSize: 14,
  sidebarWidth: SIDEBAR_WIDTH_DEFAULT,
  sidebarCollapsed: false,
  tocCollapsed: false,
}

type PrefListener<K extends PrefKey> = (value: PrefValues[K]) => void

const listeners = new Map<PrefKey, Set<PrefListener<PrefKey>>>()

function readRaw(key: PrefKey): string | null {
  try {
    return localStorage.getItem(STORAGE_KEYS[key])
  } catch {
    return null
  }
}

function writeRaw(key: PrefKey, value: string): boolean {
  try {
    localStorage.setItem(STORAGE_KEYS[key], value)
    return true
  } catch {
    return false
  }
}

function parseSort(raw: string | null): SortPref {
  if (!raw) return { ...DEFAULT_SORT }
  try {
    const parsed = JSON.parse(raw) as Partial<SortPref>
    const field: SortField = SORT_FIELDS.includes(parsed?.field as SortField)
      ? (parsed.field as SortField)
      : DEFAULT_SORT.field
    const order: SortOrder = parsed?.order === 'desc' ? 'desc' : 'asc'
    return { field, order }
  } catch {
    return { ...DEFAULT_SORT }
  }
}

function parsePref<K extends PrefKey>(key: K, raw: string | null): PrefValues[K] {
  switch (key) {
    case 'theme':
      return (THEME_PREFS.includes(raw as ThemePref) ? raw : DEFAULTS.theme) as PrefValues[K]
    case 'lightPalette':
      return (LIGHT_PALETTES.includes(raw as LightPalettePref) ? raw : DEFAULTS.lightPalette) as PrefValues[K]
    case 'darkPalette':
      return (DARK_PALETTES.includes(raw as DarkPalettePref) ? raw : DEFAULTS.darkPalette) as PrefValues[K]
    case 'accent':
      return (ACCENT_PREFS.includes(raw as AccentPref) ? raw : DEFAULTS.accent) as PrefValues[K]
    case 'accentCustom':
      return (raw && /^#[0-9a-fA-F]{6}$/.test(raw) ? raw : DEFAULTS.accentCustom) as PrefValues[K]
    case 'readingWidth': {
      if (raw === 'full') return 'full' as PrefValues[K]
      const n = Number(raw)
      return (READING_WIDTHS.includes(n as ReadingWidthPref) ? n : DEFAULTS.readingWidth) as PrefValues[K]
    }
    case 'readingWidthCustom': {
      if (raw == null || raw === '') return null as PrefValues[K]
      const n = Number(raw)
      return (Number.isFinite(n) && n >= READING_WIDTH_MIN && n <= READING_WIDTH_MAX
        ? Math.round(n)
        : null) as PrefValues[K]
    }
    case 'readingFontSize': {
      const n = Number(raw)
      return (READING_FONT_SIZES.includes(n as ReadingFontSizePref)
        ? n
        : DEFAULTS.readingFontSize) as PrefValues[K]
    }
    case 'readingLineHeight': {
      const n = Number(raw)
      return (READING_LINE_HEIGHTS.includes(n as ReadingLineHeightPref)
        ? n
        : DEFAULTS.readingLineHeight) as PrefValues[K]
    }
    case 'folderView':
      return (FOLDER_VIEWS.includes(raw as FolderViewPref) ? raw : DEFAULTS.folderView) as PrefValues[K]
    case 'masonryColMode':
      return (MASONRY_COL_MODES.includes(raw as MasonryColModePref)
        ? raw
        : DEFAULTS.masonryColMode) as PrefValues[K]
    case 'masonryColSize':
      return (MASONRY_COL_SIZES.includes(raw as MasonryColSizePref)
        ? raw
        : DEFAULTS.masonryColSize) as PrefValues[K]
    case 'masonryColCount': {
      if (raw == null || raw === '') return DEFAULTS.masonryColCount as PrefValues[K]
      const n = Number(raw)
      return (Number.isFinite(n) ? clampMasonryColCount(n) : DEFAULTS.masonryColCount) as PrefValues[K]
    }
    case 'masonryRecurse':
      return (raw === '1') as PrefValues[K]
    case 'masonryImageQuality':
      return (MASONRY_IMAGE_QUALITIES.includes(raw as MasonryImageQualityPref)
        ? raw
        : DEFAULTS.masonryImageQuality) as PrefValues[K]
    case 'masonryLoadConcurrency': {
      if (raw == null || raw === '') return DEFAULTS.masonryLoadConcurrency as PrefValues[K]
      const n = Number(raw)
      return (Number.isFinite(n)
        ? clampMasonryLoadConcurrency(n)
        : DEFAULTS.masonryLoadConcurrency) as PrefValues[K]
    }
    case 'sort':
      return parseSort(raw) as PrefValues[K]
    case 'showHidden':
      return (raw === '1') as PrefValues[K]
    case 'searchMaxDepth': {
      if (raw == null || raw === '') return DEFAULTS.searchMaxDepth as PrefValues[K]
      const n = Number(raw)
      return (Number.isFinite(n)
        ? clampSearchMaxDepth(n)
        : DEFAULTS.searchMaxDepth) as PrefValues[K]
    }
    case 'editorFontSize': {
      const n = Number(raw)
      return (EDITOR_FONT_SIZES.includes(n as EditorFontSizePref)
        ? n
        : DEFAULTS.editorFontSize) as PrefValues[K]
    }
    case 'sidebarWidth': {
      const n = Number(raw)
      return (Number.isFinite(n) && n > 0 ? clampSidebarWidth(n) : DEFAULTS.sidebarWidth) as PrefValues[K]
    }
    case 'sidebarCollapsed':
      return (raw === '1') as PrefValues[K]
    case 'tocCollapsed':
      return (raw === '1') as PrefValues[K]
    default:
      return DEFAULTS[key]
  }
}

function serializePref<K extends PrefKey>(key: K, value: PrefValues[K]): string {
  switch (key) {
    case 'sort':
      return JSON.stringify(value)
    case 'showHidden':
    case 'masonryRecurse':
    case 'sidebarCollapsed':
    case 'tocCollapsed':
      return value ? '1' : '0'
    case 'readingWidthCustom':
      return value === null ? '' : String(value)
    case 'readingWidth':
    case 'masonryColCount':
    case 'masonryLoadConcurrency':
      return String(value)
    default:
      return String(value)
  }
}

export function getPref<K extends PrefKey>(key: K): PrefValues[K] {
  return parsePref(key, readRaw(key))
}

export function setPref<K extends PrefKey>(key: K, value: PrefValues[K]): void {
  let normalized = value
  if (key === 'sidebarWidth') {
    normalized = clampSidebarWidth(value as number) as PrefValues[K]
  }
  if (key === 'masonryColCount') {
    normalized = clampMasonryColCount(value as number) as PrefValues[K]
  }
  if (key === 'masonryLoadConcurrency') {
    normalized = clampMasonryLoadConcurrency(value as number) as PrefValues[K]
  }
  if (key === 'searchMaxDepth') {
    normalized = clampSearchMaxDepth(value as number) as PrefValues[K]
  }
  if (key === 'sort') {
    normalized = parseSort(JSON.stringify(value)) as PrefValues[K]
  }

  const ok = writeRaw(key, serializePref(key, normalized))
  if (!ok) return

  const keyListeners = listeners.get(key)
  if (keyListeners) {
    for (const listener of keyListeners) {
      listener(normalized)
    }
  }
}

export function subscribePref<K extends PrefKey>(
  key: K,
  listener: PrefListener<K>,
): () => void {
  let set = listeners.get(key)
  if (!set) {
    set = new Set()
    listeners.set(key, set)
  }
  set.add(listener as PrefListener<PrefKey>)
  return () => {
    set!.delete(listener as PrefListener<PrefKey>)
    if (set!.size === 0) listeners.delete(key)
  }
}

export function resetLocalPrefs(): void {
  try {
    const keysToRemove: string[] = []
    for (let i = 0; i < localStorage.length; i++) {
      const storageKey = localStorage.key(i)
      if (storageKey?.startsWith('vmd_')) keysToRemove.push(storageKey)
    }
    for (const storageKey of keysToRemove) {
      localStorage.removeItem(storageKey)
    }
  } catch {}
}

// ── 兼容封装（sidebar / sort / hidden files）──────────────

export function getSidebarWidth(): number {
  return getPref('sidebarWidth')
}

/** 写入前会先 clamp 到 [SIDEBAR_WIDTH_MIN, min(50vw, SIDEBAR_WIDTH_MAX)]，返回实际写入的值。 */
export function setSidebarWidth(width: number): number {
  const clamped = clampSidebarWidth(width)
  setPref('sidebarWidth', clamped)
  return clamped
}

export function getSort(): SortPref {
  return getPref('sort')
}

export function setSort(pref: SortPref): void {
  setPref('sort', pref)
}

// 默认隐藏点文件（'0'/未设置 = 隐藏，'1' = 显示）。
export function getShowHidden(): boolean {
  return getPref('showHidden')
}

export function setShowHidden(show: boolean): void {
  setPref('showHidden', show)
}
