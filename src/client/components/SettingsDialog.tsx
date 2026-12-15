import type { FunctionalComponent } from 'preact'
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks'
import { usePref } from '../hooks/usePref.js'
import { useTheme } from '../hooks/useTheme.js'
import { apiFetch } from '../utils/fsApi.js'
import {
  resetLocalPrefs,
  type AccentPref,
  type DarkPalettePref,
  type EditorFontSizePref,
  type FolderViewPref,
  type LightPalettePref,
  type MasonryColModePref,
  type MasonryColSizePref,
  type MasonryImageQualityPref,
  type ReadingFontSizePref,
  type ReadingLineHeightPref,
  type ReadingWidthPref,
  type SortField,
  type SortOrder,
  clampMasonryColCount,
  clampMasonryLoadConcurrency,
  clampSearchMaxDepth,
  MASONRY_COL_COUNT_MAX,
  MASONRY_COL_COUNT_MIN,
  MASONRY_LOAD_CONCURRENCY_MAX,
  MASONRY_LOAD_CONCURRENCY_MIN,
  SEARCH_MAX_DEPTH_MAX,
  SEARCH_MAX_DEPTH_MIN,
} from '../utils/prefs.js'
import type { AdminSettings, StartupMode } from '../../types.js'
import Icon from './ui/Icon.js'
import CustomSelect from './ui/CustomSelect.js'
import { pluginRegistry, usePluginsVersion } from '../plugins/registry.js'
import { usePluginPref } from '../plugins/prefs.js'
import type { PluginSettingDef } from '../plugins/types.js'

const LIGHT_PALETTE_OPTIONS: Array<{
  value: LightPalettePref
  label: string
  bg: string
  ink: string
  border: string
}> = [
  { value: 'paper', label: '纯白', bg: '#ffffff', ink: '#1f2328', border: '#d8dee4' },
  { value: 'warm', label: '暖纸', bg: '#f7f7f4', ink: '#26251e', border: '#dcdad1' },
  { value: 'sepia', label: '羊皮纸', bg: '#f4ecd8', ink: '#33291e', border: '#d8cab0' },
  { value: 'sage', label: '护眼绿', bg: '#eef4ee', ink: '#1e2b22', border: '#c9dacb' },
]

const DARK_PALETTE_OPTIONS: Array<{
  value: DarkPalettePref
  label: string
  bg: string
  ink: string
  border: string
}> = [
  { value: 'dark', label: '深邃黑', bg: '#0d1117', ink: '#f0f6fc', border: '#30363d' },
  { value: 'charcoal', label: '柔灰夜', bg: '#1c1d21', ink: '#eceef2', border: '#3a3e47' },
  { value: 'dusk', label: '暖夜褐', bg: '#1c1917', ink: '#ede6dc', border: '#463e37' },
]

/** 统一步进数字输入控件（替代浏览器原生数字框） */
const SettingsNumberStepper: FunctionalComponent<{
  label: string
  value: number
  min: number
  max: number
  clamp: (n: number) => number
  onChange: (n: number) => void
  testId?: string
}> = ({ label, value, min, max, clamp, onChange, testId }) => (
  <div class="settings-stepper" role="group" aria-label={label}>
    <button
      type="button"
      class="settings-stepper-btn"
      aria-label={`减少${label}`}
      disabled={value <= min}
      onClick={() => onChange(clamp(value - 1))}
    >−</button>
    <input
      type="number"
      class="settings-stepper-input"
      data-testid={testId}
      aria-label={label}
      min={min}
      max={max}
      step={1}
      value={value}
      onChange={(event) => {
        const n = Number(event.currentTarget.value)
        if (!Number.isFinite(n)) return
        onChange(clamp(n))
      }}
    />
    <button
      type="button"
      class="settings-stepper-btn"
      aria-label={`增加${label}`}
      disabled={value >= max}
      onClick={() => onChange(clamp(value + 1))}
    >+</button>
  </div>
)

/** 单个插件声明式设置项渲染器 */
const PluginSettingControl: FunctionalComponent<{ pluginId: string; setting: PluginSettingDef }> = ({ pluginId, setting }) => {
  const allowed = setting.options?.map((o) => o.value)
  const [val, setVal] = usePluginPref<string | boolean>(pluginId, setting.key, setting.defaultValue, allowed)

  if (setting.type === 'toggle') {
    return (
      <label class="settings-row settings-toggle">
        <span class="settings-label">{setting.label}</span>
        <input
          type="checkbox"
          data-testid={`settings-plugin-${pluginId}-${setting.key}`}
          checked={Boolean(val)}
          onChange={(e) => setVal(e.currentTarget.checked)}
        />
      </label>
    )
  }

  return (
    <div class="settings-row">
      <span class="settings-label">{setting.label}</span>
      <CustomSelect
        testId={`settings-plugin-${pluginId}-${setting.key}`}
        ariaLabel={setting.label}
        value={String(val)}
        options={(setting.options || []).map(({ value, label }) => ({ value, label }))}
        onChange={(next) => setVal(next)}
      />
    </div>
  )
}

interface Props {
  onClose: () => void
  /** 多挂载模式下当前所在挂载点，用作切回单目录时的默认选择 */
  currentMountAlias?: string
  /**
   * 是否显示启动挂载模式。分享链接的访客没有管理权限，
   * 也不该看到宿主机上的挂载点路径。
   */
  mountConfigurable?: boolean
}

const ACCENTS: Array<{ value: Exclude<AccentPref, 'custom'>; label: string; color: string }> = [
  { value: 'orange', label: '橙', color: '#ff7b47' },
  { value: 'blue', label: '蓝', color: '#58a6ff' },
  { value: 'cyan', label: '青', color: '#39c5cf' },
  { value: 'green', label: '绿', color: '#3fb950' },
  { value: 'purple', label: '紫', color: '#a371f7' },
  { value: 'rose', label: '玫红', color: '#f778ba' },
]

const SettingsDialog: FunctionalComponent<Props> = ({ onClose, currentMountAlias, mountConfigurable = true }) => {
  const { selectedTheme, resolvedTheme, setTheme } = useTheme()
  const [lightPalette, setLightPalette] = usePref('lightPalette')
  const [darkPalette, setDarkPalette] = usePref('darkPalette')
  const [accent, setAccent] = usePref('accent')
  const [accentCustom, setAccentCustom] = usePref('accentCustom')
  const [readingWidth, setReadingWidth] = usePref('readingWidth')
  const [readingWidthCustom, setReadingWidthCustom] = usePref('readingWidthCustom')
  const [readingFontSize, setReadingFontSize] = usePref('readingFontSize')
  const [readingLineHeight, setReadingLineHeight] = usePref('readingLineHeight')
  const [folderView, setFolderView] = usePref('folderView')
  const [masonryColMode, setMasonryColMode] = usePref('masonryColMode')
  const [masonryColSize, setMasonryColSize] = usePref('masonryColSize')
  const [masonryColCount, setMasonryColCount] = usePref('masonryColCount')
  const [masonryRecurse, setMasonryRecurse] = usePref('masonryRecurse')
  const [masonryImageQuality, setMasonryImageQuality] = usePref('masonryImageQuality')
  const [masonryLoadConcurrency, setMasonryLoadConcurrency] = usePref('masonryLoadConcurrency')
  const [sort, setSort] = usePref('sort')
  const [showHidden, setShowHidden] = usePref('showHidden')
  const [searchMaxDepth, setSearchMaxDepth] = usePref('searchMaxDepth')
  const [editorFontSize, setEditorFontSize] = usePref('editorFontSize')
  usePluginsVersion()
  const pluginsWithSettings = pluginRegistry.getPluginsWithSettings()
  const [confirmReset, setConfirmReset] = useState(false)
  const settingsDialogRef = useRef<HTMLElement>(null)
  const closeRef = useRef<HTMLButtonElement>(null)
  const resetButtonRef = useRef<HTMLButtonElement>(null)
  const cancelResetRef = useRef<HTMLButtonElement>(null)
  const previousFocusRef = useRef<HTMLElement | null>(null)

  useEffect(() => {
    previousFocusRef.current = document.activeElement as HTMLElement | null
    requestAnimationFrame(() => closeRef.current?.focus())
    return () => previousFocusRef.current?.focus()
  }, [])

  useEffect(() => {
    if (confirmReset) requestAnimationFrame(() => cancelResetRef.current?.focus())
  }, [confirmReset])

  useLayoutEffect(() => {
    const dialog = settingsDialogRef.current
    if (confirmReset) dialog?.setAttribute('inert', '')
    else dialog?.removeAttribute('inert')
  }, [confirmReset])

  const dismissResetConfirmation = () => {
    setConfirmReset(false)
    requestAnimationFrame(() => resetButtonRef.current?.focus())
  }

  useLayoutEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        if (event.defaultPrevented) return
        event.preventDefault()
        if (confirmReset) dismissResetConfirmation()
        else onClose()
        return
      }
      if (event.key !== 'Tab') return

      const dialog = confirmReset
        ? cancelResetRef.current?.closest('[role="alertdialog"]')
        : closeRef.current?.closest('[role="dialog"]')
      const focusable = dialog?.querySelectorAll<HTMLElement>(
        'button:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])',
      )
      if (!focusable?.length) return
      const first = focusable[0]
      const last = focusable[focusable.length - 1]
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault()
        last.focus()
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault()
        first.focus()
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [confirmReset, onClose])

  const handleReset = () => {
    resetLocalPrefs()
    window.location.reload()
  }

  return (
    <div
      class="dialog-overlay settings-overlay"
      onClick={(event) => {
        if (event.target === event.currentTarget && !confirmReset) onClose()
      }}
    >
      <section
        ref={settingsDialogRef}
        class="dialog-box settings-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="settings-title"
        aria-hidden={confirmReset || undefined}
      >
        <div class="dialog-header">
          <h2 class="dialog-title" id="settings-title">设置</h2>
          <button ref={closeRef} class="dialog-close" onClick={onClose} aria-label="关闭设置">
            <Icon name="x" size={18} aria-hidden="true" />
          </button>
        </div>

        <div class="dialog-body settings-body">
          <fieldset class="settings-group">
            <legend>外观</legend>
            <div class="settings-row">
              <span class="settings-label">主题</span>
              <div class="settings-options" role="radiogroup" aria-label="主题">
                {([
                  ['dark', '深色'],
                  ['light', '浅色'],
                  ['system', '跟随系统'],
                ] as const).map(([value, label]) => (
                  <label class={`settings-choice${selectedTheme === value ? ' active' : ''}`} key={value}>
                    <input
                      type="radio"
                      name="settings-theme"
                      value={value}
                      checked={selectedTheme === value}
                      onChange={() => setTheme(value)}
                    />
                    <span>{label}</span>
                  </label>
                ))}
              </div>
            </div>

            <div class="settings-row settings-row-stack">
              <span class="settings-label">阅读配色</span>
              <div class="settings-palette-grid" data-testid="settings-palette-grid">
                {LIGHT_PALETTE_OPTIONS.map((p) => {
                  const isActive = resolvedTheme === 'light' && lightPalette === p.value
                  return (
                    <button
                      type="button"
                      key={p.value}
                      class={`settings-palette-card${isActive ? ' active' : ''}`}
                      data-testid={`palette-${p.value}`}
                      aria-pressed={isActive}
                      onClick={() => {
                        setLightPalette(p.value)
                        if (resolvedTheme !== 'light') setTheme('light')
                      }}
                    >
                      <span
                        class="settings-palette-chip"
                        style={{ background: p.bg, color: p.ink, borderColor: p.border }}
                        aria-hidden="true"
                      >
                        Aa
                      </span>
                      <span class="settings-palette-label">{p.label}</span>
                    </button>
                  )
                })}
                {DARK_PALETTE_OPTIONS.map((p) => {
                  const isActive = resolvedTheme === 'dark' && darkPalette === p.value
                  return (
                    <button
                      type="button"
                      key={p.value}
                      class={`settings-palette-card${isActive ? ' active' : ''}`}
                      data-testid={`palette-${p.value}`}
                      aria-pressed={isActive}
                      onClick={() => {
                        setDarkPalette(p.value)
                        if (resolvedTheme !== 'dark') setTheme('dark')
                      }}
                    >
                      <span
                        class="settings-palette-chip"
                        style={{ background: p.bg, color: p.ink, borderColor: p.border }}
                        aria-hidden="true"
                      >
                        Aa
                      </span>
                      <span class="settings-palette-label">{p.label}</span>
                    </button>
                  )
                })}
              </div>
            </div>

            <div class="settings-row settings-row-stack">
              <span class="settings-label">氛围色</span>
              <div class="settings-swatches">
                {ACCENTS.map(({ value, label, color }) => (
                  <label class={`settings-swatch${accent === value ? ' active' : ''}`} key={value}>
                    <input
                      type="radio"
                      name="settings-accent"
                      value={value}
                      checked={accent === value}
                      onChange={() => setAccent(value)}
                    />
                    <span class="settings-swatch-color" style={{ background: color }} />
                    <span>{label}</span>
                  </label>
                ))}
                <label class={`settings-swatch${accent === 'custom' ? ' active' : ''}`}>
                  <input
                    type="radio"
                    name="settings-accent"
                    value="custom"
                    checked={accent === 'custom'}
                    onChange={() => setAccent('custom')}
                  />
                  <span class="settings-swatch-color settings-swatch-custom" style={{ background: accentCustom }} />
                  <span>自定义</span>
                </label>
                <label class="settings-color-input" title="选择自定义主题色">
                  <input
                    type="color"
                    value={accentCustom}
                    onInput={(event) => {
                      setAccentCustom(event.currentTarget.value)
                      setAccent('custom')
                    }}
                  />
                  <span class="settings-color-hex">{accentCustom.toUpperCase()}</span>
                </label>
              </div>
            </div>
          </fieldset>

          <fieldset class="settings-group">
            <legend>阅读</legend>
            <div class="settings-row">
              <span class="settings-label">内容宽度</span>
              <CustomSelect
                ariaLabel="内容宽度"
                testId="settings-reading-width"
                value={readingWidthCustom !== null ? 'custom' : String(readingWidth)}
                options={[
                  ...(readingWidthCustom !== null
                    ? [{ value: 'custom', label: `自定义 (${readingWidthCustom}px)` }]
                    : []),
                  { value: '720', label: '720px' },
                  { value: '900', label: '900px' },
                  { value: '1140', label: '1140px' },
                  { value: 'full', label: '不限' },
                ]}
                onChange={(v) => {
                  if (v === 'custom') return
                  setReadingWidthCustom(null)
                  setReadingWidth(v === 'full' ? 'full' : Number(v) as ReadingWidthPref)
                }}
              />
            </div>
            <div class="settings-row">
              <span class="settings-label">正文字号</span>
              <CustomSelect
                ariaLabel="正文字号"
                testId="settings-reading-font-size"
                value={String(readingFontSize)}
                options={[14, 15, 16, 17].map((size) => ({ value: String(size), label: `${size}px` }))}
                onChange={(v) => setReadingFontSize(Number(v) as ReadingFontSizePref)}
              />
            </div>
            <div class="settings-row">
              <span class="settings-label">行高</span>
              <CustomSelect
                ariaLabel="行高"
                testId="settings-reading-line-height"
                value={String(readingLineHeight)}
                options={[1.55, 1.7, 1.9].map((height) => ({ value: String(height), label: String(height) }))}
                onChange={(v) => setReadingLineHeight(Number(v) as ReadingLineHeightPref)}
              />
            </div>
          </fieldset>

          {pluginsWithSettings.map((plugin) => (
            <fieldset class="settings-group" key={plugin.id}>
              <legend>{plugin.name}</legend>
              {(plugin.settings || []).map((setting) => (
                <PluginSettingControl key={setting.key} pluginId={plugin.id} setting={setting} />
              ))}
            </fieldset>
          ))}

          <fieldset class="settings-group">
            <legend>文件浏览</legend>
            <div class="settings-row">
              <span class="settings-label">默认视图</span>
              <CustomSelect
                ariaLabel="默认视图"
                testId="settings-folder-view"
                value={folderView}
                options={[
                  { value: 'list', label: '列表' },
                  { value: 'grid', label: '网格' },
                  { value: 'column', label: '分栏' },
                  { value: 'masonry', label: '瀑布流' },
                ]}
                onChange={(v) => setFolderView(v as FolderViewPref)}
              />
            </div>
            <div class="settings-row">
              <span class="settings-label">瀑布流列模式</span>
              <CustomSelect
                ariaLabel="瀑布流列模式"
                testId="settings-masonry-col-mode"
                value={masonryColMode}
                options={[
                  { value: 'auto', label: '自动' },
                  { value: 'size', label: '窄/中/宽' },
                  { value: 'fixed', label: '固定列数' },
                ]}
                onChange={(v) => setMasonryColMode(v as MasonryColModePref)}
              />
            </div>
            {masonryColMode === 'size' && (
              <div class="settings-row">
                <span class="settings-label">瀑布流列宽</span>
                <CustomSelect
                  ariaLabel="瀑布流列宽"
                  testId="settings-masonry-col-size"
                  value={masonryColSize}
                  options={[
                    { value: 'narrow', label: '窄' },
                    { value: 'medium', label: '中' },
                    { value: 'wide', label: '宽' },
                  ]}
                  onChange={(v) => setMasonryColSize(v as MasonryColSizePref)}
                />
              </div>
            )}
            {masonryColMode === 'fixed' && (
              <div class="settings-row">
                <span class="settings-label">瀑布流列数</span>
                <SettingsNumberStepper
                  label="瀑布流列数"
                  value={masonryColCount}
                  min={MASONRY_COL_COUNT_MIN}
                  max={MASONRY_COL_COUNT_MAX}
                  clamp={clampMasonryColCount}
                  onChange={setMasonryColCount}
                />
              </div>
            )}
            <label class="settings-row settings-toggle">
              <span class="settings-label">瀑布流递归子目录</span>
              <input
                type="checkbox"
                checked={masonryRecurse}
                onChange={(event) => setMasonryRecurse(event.currentTarget.checked)}
              />
            </label>
            <div class="settings-row">
              <span class="settings-label">瀑布流图片</span>
              <CustomSelect
                ariaLabel="瀑布流图片"
                testId="settings-masonry-image-quality"
                value={masonryImageQuality}
                options={[
                  { value: 'thumb', label: '缩略图' },
                  { value: 'original', label: '原图' },
                ]}
                onChange={(v) => setMasonryImageQuality(v as MasonryImageQualityPref)}
              />
            </div>
            <div class="settings-row">
              <span class="settings-label">瀑布流加载并发</span>
              <SettingsNumberStepper
                label="瀑布流加载并发"
                value={masonryLoadConcurrency}
                min={MASONRY_LOAD_CONCURRENCY_MIN}
                max={MASONRY_LOAD_CONCURRENCY_MAX}
                clamp={clampMasonryLoadConcurrency}
                onChange={setMasonryLoadConcurrency}
              />
            </div>
            <div class="settings-row">
              <span class="settings-label">文件搜索默认层数</span>
              <SettingsNumberStepper
                label="文件搜索默认层数"
                testId="settings-search-max-depth"
                value={searchMaxDepth}
                min={SEARCH_MAX_DEPTH_MIN}
                max={SEARCH_MAX_DEPTH_MAX}
                clamp={clampSearchMaxDepth}
                onChange={setSearchMaxDepth}
              />
            </div>
            <div class="settings-row">
              <span class="settings-label">默认排序</span>
              <div class="settings-inline-selects">
                <CustomSelect
                  className="custom-select-inline"
                  ariaLabel="排序字段"
                  testId="settings-sort-field"
                  value={sort.field}
                  options={[
                    { value: 'name', label: '名称' },
                    { value: 'type', label: '类型' },
                    { value: 'size', label: '大小' },
                  ]}
                  onChange={(v) => setSort({ ...sort, field: v as SortField })}
                />
                <CustomSelect
                  className="custom-select-inline"
                  ariaLabel="排序方向"
                  testId="settings-sort-order"
                  value={sort.order}
                  options={[
                    { value: 'asc', label: '升序' },
                    { value: 'desc', label: '降序' },
                  ]}
                  onChange={(v) => setSort({ ...sort, order: v as SortOrder })}
                />
              </div>
            </div>
            <label class="settings-row settings-toggle">
              <span class="settings-label">显示隐藏文件</span>
              <input
                type="checkbox"
                checked={showHidden}
                onChange={(event) => setShowHidden(event.currentTarget.checked)}
              />
            </label>
          </fieldset>

          <fieldset class="settings-group">
            <legend>编辑器</legend>
            <div class="settings-row">
              <span class="settings-label">字号</span>
              <CustomSelect
                ariaLabel="编辑器字号"
                testId="settings-editor-font-size"
                value={String(editorFontSize)}
                options={[13, 14, 15].map((size) => ({ value: String(size), label: `${size}px` }))}
                onChange={(v) => setEditorFontSize(Number(v) as EditorFontSizePref)}
              />
            </div>
          </fieldset>

          {mountConfigurable && <MountModeSection currentMountAlias={currentMountAlias} />}

          <div class="settings-footer">
            <button ref={resetButtonRef} class="btn btn-danger" type="button" onClick={() => setConfirmReset(true)}>
              重置本地偏好
            </button>
          </div>
        </div>
      </section>

      {confirmReset && (
        <section
          class="modal-box settings-reset-confirm"
          role="alertdialog"
          aria-modal="true"
          aria-labelledby="settings-reset-title"
          aria-describedby="settings-reset-description"
        >
          <h2 class="modal-title" id="settings-reset-title">确认重置本地偏好</h2>
          <p class="modal-body" id="settings-reset-description">
            这会清除本地外观和浏览偏好并刷新页面，不会更改服务端配置。
          </p>
          <div class="modal-actions">
            <button ref={cancelResetRef} class="btn modal-btn-cancel" onClick={dismissResetConfirmation}>取消</button>
            <button class="btn modal-btn-danger" onClick={handleReset}>确认重置</button>
          </div>
        </section>
      )}
    </div>
  )
}

// ============================================================
// 启动挂载模式（服务端配置，保存后需重启）
// ============================================================

const MODE_LABEL: Record<StartupMode, string> = { dir: '单目录', multi: '多挂载' }

/** 默认选中的启动挂载点：已保存的目标 → 当前所在挂载点 → 第一个 */
function defaultAlias(settings: AdminSettings, currentMountAlias?: string): string {
  const has = (a?: string) => !!a && settings.mounts.some(m => m.alias === a)
  if (has(settings.singleMountAlias)) return settings.singleMountAlias!
  if (has(currentMountAlias)) return currentMountAlias!
  return settings.mounts[0]?.alias ?? ''
}

const MountModeSection: FunctionalComponent<{ currentMountAlias?: string }> = ({ currentMountAlias }) => {
  const [settings, setSettings] = useState<AdminSettings | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [targetMode, setTargetMode] = useState<StartupMode>('dir')
  const [alias, setAlias] = useState('')
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)
  const [savedMode, setSavedMode] = useState<StartupMode | null>(null)

  const adopt = useCallback((data: AdminSettings) => {
    setSettings(data)
    setTargetMode(data.startupMode)
    setAlias(defaultAlias(data, currentMountAlias))
  }, [currentMountAlias])

  const load = useCallback(async () => {
    setLoading(true)
    setLoadError(null)
    try {
      const res = await apiFetch('/api/admin/settings')
      if (res.status === 401) {
        setLoadError('需要登录后才能查看启动挂载模式')
        return
      }
      if (!res.ok) {
        setLoadError(`读取启动挂载模式失败（${res.status}）`)
        return
      }
      adopt(await res.json() as AdminSettings)
    } catch {
      setLoadError('读取启动挂载模式失败，请检查服务连接')
    } finally {
      setLoading(false)
    }
  }, [adopt])

  // 打开对话框时读取一次。读接口不会创建或修改配置文件。
  useEffect(() => { void load() }, [])

  const handleSave = async () => {
    setSaving(true)
    setSaveError(null)
    setSavedMode(null)
    try {
      const res = await apiFetch('/api/admin/mount-mode', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          startupMode: targetMode,
          ...(targetMode === 'dir' ? { singleMountAlias: alias } : {}),
        }),
      })
      const data = await res.json().catch(() => null) as { ok?: boolean; error?: string } | null
      if (res.status === 401) {
        setSaveError('需要登录后才能修改启动挂载模式')
        return
      }
      if (!res.ok || !data?.ok) {
        setSaveError(data?.error || `保存失败（${res.status}）`)
        return
      }
      setSavedMode(targetMode)
      // 读回服务端实际写下的内容（新登记的挂载点、被沿用的 alias）
      try {
        const fresh = await apiFetch('/api/admin/settings')
        if (fresh.ok) adopt(await fresh.json() as AdminSettings)
      } catch { /* 保存已成功，刷新失败不影响结论 */ }
    } catch {
      setSaveError('保存失败，请检查服务连接')
    } finally {
      setSaving(false)
    }
  }

  const clearFeedback = () => {
    setSavedMode(null)
    setSaveError(null)
  }

  if (loading || loadError || !settings) {
    return (
      <fieldset class="settings-group settings-mount">
        <legend>挂载</legend>
        {loading
          ? <p class="settings-note" data-testid="mount-mode-loading">读取启动挂载模式…</p>
          : (
            <p class="settings-note settings-note-error" role="alert" data-testid="mount-mode-error">
              {loadError}
              <button class="btn settings-note-action" type="button" onClick={() => void load()}>重试</button>
            </p>
          )}
      </fieldset>
    )
  }

  const noMounts = settings.mounts.length === 0
  const canSave = !saving && (targetMode === 'multi' || !!alias)

  return (
    <fieldset class="settings-group settings-mount">
      <legend>挂载</legend>

      <div class="settings-row">
        <span class="settings-label">当前运行</span>
        <span data-testid="mount-mode-current">{MODE_LABEL[settings.mode]}模式</span>
      </div>

      <div class="settings-row">
        <span class="settings-label">启动模式</span>
        <div class="settings-options" role="radiogroup" aria-label="启动模式">
          {(['dir', 'multi'] as const).map((value) => (
            <label class={`settings-choice${targetMode === value ? ' active' : ''}`} key={value}>
              <input
                type="radio"
                name="settings-startup-mode"
                value={value}
                checked={targetMode === value}
                onChange={() => { setTargetMode(value); clearFeedback() }}
              />
              <span>{MODE_LABEL[value]}</span>
            </label>
          ))}
        </div>
      </div>

      {targetMode === 'dir' && (
        noMounts ? (
          <p class="settings-note" data-testid="mount-mode-no-mounts">
            还没有可用的挂载点。先切换到多挂载模式并重启服务，添加挂载点后才能指定单目录启动。
          </p>
        ) : (
          <div class="settings-row">
            <span class="settings-label">启动挂载点</span>
            <CustomSelect
              testId="mount-mode-alias"
              ariaLabel="启动挂载点"
              value={alias}
              options={settings.mounts.map((m) => ({ value: m.alias, label: `${m.name}（${m.alias}）` }))}
              onChange={(next) => { setAlias(next); clearFeedback() }}
            />
          </div>
        )
      )}

      {targetMode === 'multi' && settings.mode === 'dir' && (
        <p class="settings-note" data-testid="mount-mode-promote-hint">
          当前目录 <code>{settings.root}</code> 会被登记为首个挂载点。
        </p>
      )}

      {!settings.startupModePersisted && (
        <p class="settings-note settings-note-dim">
          配置里还没有启动模式，当前形态来自命令行参数。
        </p>
      )}
      <p class="settings-note settings-note-dim">配置文件：<code>{settings.configPath}</code></p>

      <div class="settings-actions">
        <button
          class="btn btn-primary"
          type="button"
          data-testid="mount-mode-save"
          disabled={!canSave}
          onClick={() => void handleSave()}
        >
          {saving ? '保存中…' : '保存挂载模式'}
        </button>
      </div>

      {saveError && (
        <p class="settings-note settings-note-error" role="alert" data-testid="mount-mode-error">{saveError}</p>
      )}
      {savedMode && (
        <p class="settings-note settings-note-ok" role="status" data-testid="mount-mode-saved">
          已保存为{MODE_LABEL[savedMode]}模式，重启服务后生效。
        </p>
      )}
    </fieldset>
  )
}

export default SettingsDialog
