import type { FunctionalComponent } from 'preact'
import { createPortal } from 'preact/compat'
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks'
import Icon from './Icon.js'

export interface CustomSelectOption {
  value: string
  label: string
}

interface Props {
  value: string
  options: CustomSelectOption[]
  onChange: (value: string) => void
  ariaLabel?: string
  testId?: string
  className?: string
  disabled?: boolean
}

interface MenuPosition {
  left: number
  top: number
  minWidth: number
  maxHeight: number
  openAbove: boolean
}

const VIEWPORT_PAD = 8
const MENU_GAP = 4
const MAX_MENU_HEIGHT = 240

const CustomSelect: FunctionalComponent<Props> = ({
  value,
  options,
  onChange,
  ariaLabel,
  testId,
  className,
  disabled = false,
}) => {
  const [open, setOpen] = useState(false)
  const [activeIdx, setActiveIdx] = useState(0)
  const [pos, setPos] = useState<MenuPosition>({
    left: 0,
    top: 0,
    minWidth: 130,
    maxHeight: MAX_MENU_HEIGHT,
    openAbove: false,
  })

  const triggerRef = useRef<HTMLButtonElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)

  const selectedOption = options.find((o) => o.value === value) ?? options[0]
  const selectedIndex = Math.max(0, options.findIndex((o) => o.value === value))

  const updatePosition = useCallback(() => {
    const el = triggerRef.current
    if (!el) return
    const rect = el.getBoundingClientRect()
    const vw = window.innerWidth || 1024
    const vh = window.innerHeight || 768
    const minWidth = Math.max(Math.round(rect.width), 130)
    const spaceBelow = Math.max(0, vh - rect.bottom - VIEWPORT_PAD - MENU_GAP)
    const spaceAbove = Math.max(0, rect.top - VIEWPORT_PAD - MENU_GAP)
    const openAbove = spaceBelow < 160 && spaceAbove > spaceBelow
    const maxHeight = Math.max(100, Math.min(MAX_MENU_HEIGHT, openAbove ? spaceAbove : spaceBelow))
    const left = Math.max(VIEWPORT_PAD, Math.min(rect.left, vw - minWidth - VIEWPORT_PAD))
    const top = openAbove
      ? Math.max(VIEWPORT_PAD, rect.top - MENU_GAP)
      : Math.min(vh - VIEWPORT_PAD, rect.bottom + MENU_GAP)

    setPos({ left, top, minWidth, maxHeight, openAbove })
  }, [])

  const openMenu = useCallback(() => {
    if (disabled || options.length === 0) return
    setActiveIdx(selectedIndex)
    updatePosition()
    setOpen(true)
  }, [disabled, options.length, selectedIndex, updatePosition])

  const closeMenu = useCallback((refocus = false) => {
    setOpen(false)
    if (refocus) {
      requestAnimationFrame(() => triggerRef.current?.focus())
    }
  }, [])

  const commitOption = useCallback((nextValue: string) => {
    if (nextValue !== value) {
      onChange(nextValue)
    }
    closeMenu(true)
  }, [value, onChange, closeMenu])

  useLayoutEffect(() => {
    if (!open) return
    updatePosition()
  }, [open, options.length, updatePosition])

  useEffect(() => {
    if (!open) return
    const handlePointerDown = (e: MouseEvent) => {
      const target = e.target as Node | null
      if (!target) return
      if (triggerRef.current?.contains(target) || menuRef.current?.contains(target)) return
      setOpen(false)
    }
    const handleScroll = (e: Event) => {
      const target = e.target as Node | null
      if (target && menuRef.current?.contains(target)) return
      updatePosition()
    }
    const handleResize = () => setOpen(false)

    document.addEventListener('mousedown', handlePointerDown, true)
    window.addEventListener('scroll', handleScroll, true)
    window.addEventListener('resize', handleResize)
    return () => {
      document.removeEventListener('mousedown', handlePointerDown, true)
      window.removeEventListener('scroll', handleScroll, true)
      window.removeEventListener('resize', handleResize)
    }
  }, [open, updatePosition])

  useEffect(() => {
    if (!open) return
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        closeMenu(true)
      } else if (e.key === 'ArrowDown') {
        e.preventDefault()
        e.stopPropagation()
        setActiveIdx((i) => (options.length > 0 ? (i + 1) % options.length : 0))
      } else if (e.key === 'ArrowUp') {
        e.preventDefault()
        e.stopPropagation()
        setActiveIdx((i) => (options.length > 0 ? (i - 1 + options.length) % options.length : 0))
      } else if (e.key === 'Home') {
        e.preventDefault()
        setActiveIdx(0)
      } else if (e.key === 'End') {
        e.preventDefault()
        setActiveIdx(Math.max(0, options.length - 1))
      } else if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault()
        e.stopPropagation()
        const opt = options[activeIdx]
        if (opt) commitOption(opt.value)
      } else if (e.key === 'Tab') {
        setOpen(false)
      }
    }
    window.addEventListener('keydown', handleKey, true)
    return () => window.removeEventListener('keydown', handleKey, true)
  }, [open, options, activeIdx, closeMenu, commitOption])

  return (
    <div class={['custom-select', className].filter(Boolean).join(' ')}>
      <button
        ref={triggerRef}
        type="button"
        class={`custom-select-trigger${open ? ' is-open' : ''}`}
        role="combobox"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={ariaLabel}
        data-testid={testId}
        data-value={value}
        disabled={disabled}
        onClick={() => {
          if (open) closeMenu(false)
          else openMenu()
        }}
        onKeyDown={(e) => {
          if (open) return
          if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Enter' || e.key === ' ') {
            e.preventDefault()
            e.stopPropagation()
            openMenu()
          }
        }}
      >
        <span class="custom-select-value">{selectedOption?.label ?? value}</span>
        <Icon name="chevron-down" size={14} class="custom-select-chevron" aria-hidden="true" />
      </button>

      {open && typeof document !== 'undefined' && createPortal(
        <div
          ref={menuRef}
          class={`custom-select-menu${pos.openAbove ? ' is-above' : ''}`}
          role="listbox"
          aria-label={ariaLabel}
          data-testid={testId ? `${testId}-menu` : undefined}
          style={{
            left: `${pos.left}px`,
            top: `${pos.top}px`,
            minWidth: `${pos.minWidth}px`,
            maxHeight: `${pos.maxHeight}px`,
            transform: pos.openAbove ? 'translateY(-100%)' : undefined,
          }}
        >
          {options.map((opt, idx) => {
            const isSelected = opt.value === value
            const isFocused = idx === activeIdx
            return (
              <button
                key={opt.value}
                type="button"
                role="option"
                aria-selected={isSelected}
                data-value={opt.value}
                class={[
                  'custom-select-option',
                  isSelected ? 'is-selected' : '',
                  isFocused ? 'is-active' : '',
                ].filter(Boolean).join(' ')}
                onMouseEnter={() => setActiveIdx(idx)}
                onClick={() => commitOption(opt.value)}
              >
                <span class="custom-select-option-label">{opt.label}</span>
                {isSelected && <Icon name="check" size={13} class="custom-select-option-check" aria-hidden="true" />}
              </button>
            )
          })}
        </div>,
        document.body,
      )}
    </div>
  )
}

export default CustomSelect
