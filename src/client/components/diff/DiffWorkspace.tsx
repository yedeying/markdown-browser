import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks'
import type { FunctionalComponent, ComponentChildren } from 'preact'
import { computeLineDiff, splitLines } from '../../../shared/diff/lineDiff.js'
import { parseUnifiedDiff } from '../../../shared/diff/unifiedPatch.js'
import { parseConflictFile, serializeConflictResolution } from '../../../shared/diff/conflictParser.js'
import {
  applyTwoWayHunk,
  computeThreeWayMerge,
  createHistory,
  pushHistory,
  redoHistory,
  serializeThreeWayMerge,
  undoHistory,
} from '../../../shared/diff/mergeEngine.js'
import type {
  ConflictChoice,
  ConflictHunk,
  DiffHunk,
  DiffMultiFileEntry,
  DiffPatchSection,
  DiffSessionItem,
  DiffSessionKind,
  HistoryStack,
  MergeDirection,
  ThreeWayChoice,
  ThreeWayHunk,
  ThreeWayStatus,
} from '../../../shared/diff/types.js'
import { showToast } from '../ui/Toast.js'
import Icon from '../ui/Icon.js'
import DiffFileList from './DiffFileList.js'
import DiffTwoWayView, { ConflictInlineView } from './DiffTwoWayView.js'
import DiffThreeWayView from './DiffThreeWayView.js'
import { detectDiffLang } from './highlightLine.js'

interface TwoWaySnapshot {
  left: string
  right: string
}

export interface DiffWorkspaceProps {
  kind: Exclude<DiffSessionKind, 'folder'>
  initialMode?: 'split' | 'unified'
  hideModeToggle?: boolean
  /** 2-way */
  leftLabel?: string
  rightLabel?: string
  leftPath?: string
  rightPath?: string
  leftContent?: string
  rightContent?: string
  leftWritable?: boolean
  rightWritable?: boolean
  /** multi-2way (git difftool / 目录对) */
  multiFiles?: DiffMultiFileEntry[]
  /** 3-way */
  baseLabel?: string
  baseContent?: string
  outputLabel?: string
  outputContent?: string
  /** patch (.diff / .patch) */
  patchContent?: string
  patchSections?: DiffPatchSection[]
  /** 持久化回调（返回 true 表示写盘成功） */
  onSave?: (side: 'left' | 'right' | 'output', content: string, fileId?: string) => Promise<boolean>
  /** Web 双文件模式互换/关闭/选文件 */
  onSwap?: () => void
  onPickFile?: (side: 'left' | 'right') => void
  onClose?: () => void
  /** CLI / git mergetool 结束回调 */
  onFinish?: (action: 'done' | 'cancel', resolved: boolean) => void
  theme: 'dark' | 'light'
  headerExtra?: ComponentChildren
}

function isEditingFocus(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false
  if (target.closest('.cm-content')) return true
  const tag = target.tagName.toLowerCase()
  if (tag === 'input' || tag === 'textarea' || tag === 'select') return true
  return (target as HTMLElement).isContentEditable === true
}

const DiffWorkspace: FunctionalComponent<DiffWorkspaceProps> = ({
  kind,
  initialMode = 'split',
  hideModeToggle = false,
  leftLabel = '左侧',
  rightLabel = '右侧',
  leftPath,
  rightPath,
  leftContent = '',
  rightContent = '',
  baseContent = '',
  outputLabel = 'MERGED',
  outputContent = '',
  leftWritable = false,
  rightWritable = false,
  multiFiles,
  patchContent = '',
  patchSections,
  onSave,
  onSwap,
  onPickFile,
  onClose,
  onFinish,
  theme,
  headerExtra,
}) => {
  const [viewMode, setViewMode] = useState<'split' | 'unified'>(initialMode)
  useEffect(() => {
    setViewMode(initialMode)
  }, [initialMode])

  const [swapped, setSwapped] = useState(false)
  const [saving, setSaving] = useState(false)
  const [confirmUnresolved, setConfirmUnresolved] = useState(false)

  // ── 2-way 状态（含 Undo/Redo） ──
  const [twoWayHistory, setTwoWayHistory] = useState<HistoryStack<TwoWaySnapshot>>(() =>
    createHistory({ left: leftContent, right: rightContent }),
  )
  const [savedTwoWay, setSavedTwoWay] = useState<TwoWaySnapshot>({
    left: leftContent,
    right: rightContent,
  })
  const [editingSide, setEditingSide] = useState<'left' | 'right' | null>(null)

  useEffect(() => {
    setTwoWayHistory(createHistory({ left: leftContent, right: rightContent }))
    setSavedTwoWay({ left: leftContent, right: rightContent })
    setEditingSide(null)
    setSwapped(false)
  }, [kind, leftPath, rightPath, leftContent, rightContent])

  // ── patch 状态 ──
  const patchFiles = useMemo(() => {
    if (kind !== 'patch') return []
    if (patchSections && patchSections.length > 0) {
      return patchSections.flatMap((sec, secIdx) =>
        parseUnifiedDiff(sec.content).map((file) => ({
          ...file,
          stage: sec.stage,
          id: `patch-${sec.stage ?? 'plain'}-${secIdx}-${file.id}`,
        })),
      )
    }
    return parseUnifiedDiff(patchContent)
  }, [kind, patchContent, patchSections])
  const [activePatchFileId, setActivePatchFileId] = useState<string | null>(null)
  const activePatchFile = useMemo(
    () => patchFiles.find((f) => f.id === activePatchFileId) ?? patchFiles[0] ?? null,
    [patchFiles, activePatchFileId],
  )
  useEffect(() => {
    if (kind === 'patch') {
      setActivePatchFileId(patchFiles[0]?.id ?? null)
    }
  }, [kind, patchContent, patchSections])

  // ── conflict-file 状态 ──
  const parsedConflict = useMemo(
    () => (kind === 'conflict-file' ? parseConflictFile(outputContent) : { segments: [], hunks: [] }),
    [kind, outputContent],
  )
  const [conflictHistory, setConflictHistory] = useState<HistoryStack<Record<string, string[]>>>(() =>
    createHistory({}),
  )
  const [conflictSavedSnap, setConflictSavedSnap] = useState<string>(outputContent)
  useEffect(() => {
    if (kind === 'conflict-file') {
      setConflictHistory(createHistory({}))
      setConflictSavedSnap(outputContent)
    }
  }, [kind, outputContent])

  // ── 3-way 状态 ──
  const parsedThreeWay = useMemo(
    () => (kind === 'file-3way' ? computeThreeWayMerge(baseContent, leftContent, rightContent) : { segments: [], hunks: [] }),
    [kind, baseContent, leftContent, rightContent],
  )
  const [threeWayHistory, setThreeWayHistory] = useState<
    HistoryStack<Record<string, { lines: string[]; status: ThreeWayStatus }>>
  >(() => createHistory({}))
  const [threeWayFullOverride, setThreeWayFullOverride] = useState<string | null>(null)
  const [editingMerged, setEditingMerged] = useState(false)
  const [threeWaySavedSnap, setThreeWaySavedSnap] = useState<string>(outputContent)
  useEffect(() => {
    if (kind === 'file-3way') {
      setThreeWayHistory(createHistory({}))
      setThreeWayFullOverride(null)
      setEditingMerged(false)
      setThreeWaySavedSnap(outputContent)
    }
  }, [kind, baseContent, leftContent, rightContent, outputContent])

  // ── multi-2way 状态（git difftool / 目录对） ──
  const multiList = useMemo(
    () => (kind === 'multi-2way' ? (multiFiles ?? []) : []),
    [kind, multiFiles],
  )
  const [activeMultiFileId, setActiveMultiFileId] = useState<string | null>(null)
  const [multiStateMap, setMultiStateMap] = useState<
    Record<string, { history: HistoryStack<TwoWaySnapshot>; saved: TwoWaySnapshot }>
  >({})
  useEffect(() => {
    if (kind === 'multi-2way') {
      const init: Record<string, { history: HistoryStack<TwoWaySnapshot>; saved: TwoWaySnapshot }> = {}
      for (const f of multiList) {
        const snap = { left: f.left.content, right: f.right.content }
        init[f.id] = { history: createHistory(snap), saved: snap }
      }
      setMultiStateMap(init)
      setActiveMultiFileId(multiList[0]?.id ?? null)
      setEditingSide(null)
      setSwapped(false)
    }
  }, [kind, multiList])

  const activeMultiFile = useMemo(
    () => (kind === 'multi-2way' ? (multiList.find((f) => f.id === activeMultiFileId) ?? multiList[0] ?? null) : null),
    [kind, multiList, activeMultiFileId],
  )
  const activeMultiState = activeMultiFile ? multiStateMap[activeMultiFile.id] : undefined

  const isTwoWayLike = kind === 'file-2way' || kind === 'multi-2way'

  // ── 计算当前显示内容 ──
  const effectiveLeftLabel = kind === 'multi-2way' ? (activeMultiFile?.left.label ?? '') : leftLabel
  const effectiveRightLabel = kind === 'multi-2way' ? (activeMultiFile?.right.label ?? '') : rightLabel
  const effectiveLeftWritable = kind === 'multi-2way' ? Boolean(activeMultiFile?.left.writable) : leftWritable
  const effectiveRightWritable = kind === 'multi-2way' ? Boolean(activeMultiFile?.right.writable) : rightWritable

  const activeHistory = kind === 'multi-2way' ? (activeMultiState?.history ?? twoWayHistory) : twoWayHistory
  const activeSaved = kind === 'multi-2way' ? (activeMultiState?.saved ?? savedTwoWay) : savedTwoWay

  const rawLeft = activeHistory.present.left
  const rawRight = activeHistory.present.right
  const dispLeftText = swapped ? rawRight : rawLeft
  const dispRightText = swapped ? rawLeft : rawRight
  const dispLeftLabel = swapped ? effectiveRightLabel : effectiveLeftLabel
  const dispRightLabel = swapped ? effectiveLeftLabel : effectiveRightLabel
  const dispLeftWritable = swapped ? effectiveRightWritable : effectiveLeftWritable
  const dispRightWritable = swapped ? effectiveLeftWritable : effectiveRightWritable

  const multiDiffs = useMemo(() => {
    if (kind !== 'multi-2way') return new Map<string, ReturnType<typeof computeLineDiff>>()
    const map = new Map<string, ReturnType<typeof computeLineDiff>>()
    for (const f of multiList) {
      if (f.isBinary) continue
      const st = multiStateMap[f.id]
      const l = st ? st.history.present.left : f.left.content
      const r = st ? st.history.present.right : f.right.content
      map.set(f.id, computeLineDiff(l, r))
    }
    return map
  }, [kind, multiList, multiStateMap])

  const twoWayDiff = useMemo(() => {
    if (kind === 'file-2way') return computeLineDiff(dispLeftText, dispRightText)
    if (kind === 'multi-2way') {
      if (!activeMultiFile || activeMultiFile.isBinary) return null
      return swapped ? computeLineDiff(dispLeftText, dispRightText) : (multiDiffs.get(activeMultiFile.id) ?? computeLineDiff(dispLeftText, dispRightText))
    }
    return null
  }, [kind, activeMultiFile, multiDiffs, dispLeftText, dispRightText, swapped])

  const conflictSerialized = useMemo(
    () => (kind === 'conflict-file' ? serializeConflictResolution(parsedConflict.segments, conflictHistory.present) : ''),
    [kind, parsedConflict.segments, conflictHistory.present],
  )
  const threeWaySerialized = useMemo(
    () =>
      kind === 'file-3way'
        ? (threeWayFullOverride ?? serializeThreeWayMerge(parsedThreeWay.segments, threeWayHistory.present))
        : '',
    [kind, threeWayFullOverride, parsedThreeWay.segments, threeWayHistory.present],
  )

  const conflictUnresolvedCount = useMemo(() => {
    if (kind !== 'conflict-file') return 0
    return parsedConflict.hunks.filter((h) => conflictHistory.present[h.id] === undefined).length
  }, [kind, parsedConflict.hunks, conflictHistory.present])

  const threeWayUnresolvedCount = useMemo(() => {
    if (kind !== 'file-3way') return 0
    if (threeWayFullOverride !== null) {
      return (threeWayFullOverride.includes('<<<<<<<') && threeWayFullOverride.includes('>>>>>>>')) ? 1 : 0
    }
    return parsedThreeWay.hunks.filter((h) => {
      if (!h.isConflict) return false
      const st = threeWayHistory.present[h.id]?.status ?? h.status
      return st === 'unresolved'
    }).length
  }, [kind, threeWayFullOverride, parsedThreeWay.hunks, threeWayHistory.present])

  const unresolvedCount = kind === 'conflict-file' ? conflictUnresolvedCount : threeWayUnresolvedCount

  const dirtyLeft = isTwoWayLike && rawLeft !== activeSaved.left
  const dirtyRight = isTwoWayLike && rawRight !== activeSaved.right
  const isDirty =
    kind === 'file-2way'
      ? (dirtyLeft || dirtyRight)
      : kind === 'multi-2way'
        ? multiList.some((f) => {
            const st = multiStateMap[f.id]
            return st && (st.history.present.left !== st.saved.left || st.history.present.right !== st.saved.right)
          })
        : kind === 'conflict-file'
          ? conflictSerialized !== conflictSavedSnap
          : kind === 'file-3way'
            ? threeWaySerialized !== threeWaySavedSnap
            : false

  const canUndo =
    isTwoWayLike
      ? activeHistory.past.length > 0
      : kind === 'conflict-file'
        ? conflictHistory.past.length > 0
        : kind === 'file-3way'
          ? threeWayHistory.past.length > 0
          : false
  const canRedo =
    isTwoWayLike
      ? activeHistory.future.length > 0
      : kind === 'conflict-file'
        ? conflictHistory.future.length > 0
        : kind === 'file-3way'
          ? threeWayHistory.future.length > 0
          : false

  // ── 活跃差异块导航 ──
  const activeHunkIds = useMemo<string[]>(() => {
    if (isTwoWayLike) return twoWayDiff?.hunks.map((h) => h.id) ?? []
    if (kind === 'patch') return activePatchFile?.hunks.map((h) => h.id) ?? []
    if (kind === 'conflict-file') return parsedConflict.hunks.map((h) => h.id)
    return parsedThreeWay.hunks.map((h) => h.id)
  }, [isTwoWayLike, kind, twoWayDiff, activePatchFile, parsedConflict.hunks, parsedThreeWay.hunks])

  const [activeHunkId, setActiveHunkId] = useState<string | null>(null)
  const effectiveActiveHunkId = useMemo(() => {
    if (activeHunkId && activeHunkIds.includes(activeHunkId)) return activeHunkId
    return activeHunkIds[0] ?? null
  }, [activeHunkId, activeHunkIds])
  const activeHunkIndex = effectiveActiveHunkId ? activeHunkIds.indexOf(effectiveActiveHunkId) : -1

  const containerRef = useRef<HTMLDivElement>(null)
  const mainPaneRef = useRef<HTMLDivElement>(null)

  const selectPatchFile = useCallback((id: string) => {
    if (kind === 'multi-2way') {
      setActiveMultiFileId(id)
      setEditingSide(null)
    } else {
      setActivePatchFileId(id)
    }
    setActiveHunkId(null)
    if (mainPaneRef.current) {
      mainPaneRef.current.scrollTop = 0
    }
  }, [kind])

  const stepFile = useCallback((delta: 1 | -1): boolean => {
    if (kind === 'patch') {
      if (patchFiles.length <= 1) return false
      const curIdx = activePatchFile ? patchFiles.findIndex((f) => f.id === activePatchFile.id) : 0
      const safeIdx = curIdx === -1 ? 0 : curIdx
      const nextIdx = (safeIdx + delta + patchFiles.length) % patchFiles.length
      selectPatchFile(patchFiles[nextIdx].id)
      return true
    }
    if (kind === 'multi-2way') {
      if (multiList.length <= 1) return false
      const curIdx = activeMultiFile ? multiList.findIndex((f) => f.id === activeMultiFile.id) : 0
      const safeIdx = curIdx === -1 ? 0 : curIdx
      const nextIdx = (safeIdx + delta + multiList.length) % multiList.length
      selectPatchFile(multiList[nextIdx].id)
      return true
    }
    return false
  }, [kind, patchFiles, activePatchFile, multiList, activeMultiFile, selectPatchFile])

  const scrollToHunk = useCallback((id: string) => {
    setActiveHunkId(id)
    requestAnimationFrame(() => {
      const el = containerRef.current?.querySelector(`[data-hunk-id="${id}"]`)
      if (el && typeof (el as HTMLElement).scrollIntoView === 'function') {
        ;(el as HTMLElement).scrollIntoView({ block: 'nearest' })
      }
    })
  }, [])

  const stepHunk = useCallback((delta: 1 | -1) => {
    if (activeHunkIds.length === 0) return
    const cur = activeHunkIndex === -1 ? 0 : activeHunkIndex
    const next = (cur + delta + activeHunkIds.length) % activeHunkIds.length
    scrollToHunk(activeHunkIds[next])
  }, [activeHunkIds, activeHunkIndex, scrollToHunk])

  // ── 操作函数 ──
  const handleMergeTwoWay = useCallback((hunk: DiffHunk, direction: MergeDirection) => {
    if (!isTwoWayLike) return
    const canWriteTarget = direction === 'left-to-right' ? dispRightWritable : dispLeftWritable
    if (!canWriteTarget) return
    const applied = applyTwoWayHunk(dispLeftText, dispRightText, hunk, direction)
    const nextSnap: TwoWaySnapshot = swapped
      ? { left: applied.rightText, right: applied.leftText }
      : { left: applied.leftText, right: applied.rightText }
    if (kind === 'multi-2way' && activeMultiFile) {
      setMultiStateMap((prev) => {
        const cur = prev[activeMultiFile.id]
        if (!cur) return prev
        return { ...prev, [activeMultiFile.id]: { ...cur, history: pushHistory(cur.history, nextSnap) } }
      })
    } else {
      setTwoWayHistory((prev) => pushHistory(prev, nextSnap))
    }
  }, [isTwoWayLike, kind, activeMultiFile, dispLeftText, dispRightText, dispLeftWritable, dispRightWritable, swapped])

  const handleChangeSideText = useCallback((dispSide: 'left' | 'right', value: string) => {
    const actualSide = swapped ? (dispSide === 'left' ? 'right' : 'left') : dispSide
    if (kind === 'multi-2way' && activeMultiFile) {
      setMultiStateMap((prev) => {
        const cur = prev[activeMultiFile.id]
        if (!cur) return prev
        const next = actualSide === 'left'
          ? { ...cur.history.present, left: value }
          : { ...cur.history.present, right: value }
        return { ...prev, [activeMultiFile.id]: { ...cur, history: pushHistory(cur.history, next) } }
      })
    } else {
      setTwoWayHistory((prev) => {
        const next = actualSide === 'left'
          ? { ...prev.present, left: value }
          : { ...prev.present, right: value }
        return pushHistory(prev, next)
      })
    }
  }, [kind, activeMultiFile, swapped])

  const handleResolveConflict = useCallback((hunk: ConflictHunk, choice: ConflictChoice, customText?: string) => {
    const lines =
      choice === 'left'
        ? [...hunk.leftLines]
        : choice === 'right'
          ? [...hunk.rightLines]
          : choice === 'both'
            ? [...hunk.leftLines, ...hunk.rightLines]
            : splitLines(customText ?? '')
    setConflictHistory((prev) => pushHistory(prev, { ...prev.present, [hunk.id]: lines }))
  }, [])

  const handleResolveThreeWay = useCallback((hunk: ThreeWayHunk, choice: ThreeWayChoice, customText?: string) => {
    const lines =
      choice === 'local'
        ? [...hunk.localLines]
        : choice === 'remote'
          ? [...hunk.remoteLines]
          : choice === 'both'
            ? [...hunk.localLines, ...hunk.remoteLines]
            : splitLines(customText ?? '')
    setThreeWayFullOverride(null)
    setThreeWayHistory((prev) =>
      pushHistory(prev, { ...prev.present, [hunk.id]: { lines, status: choice } }),
    )
  }, [])

  const handleUndo = useCallback(() => {
    if (kind === 'file-2way') setTwoWayHistory((prev) => undoHistory(prev))
    else if (kind === 'multi-2way' && activeMultiFile) {
      setMultiStateMap((prev) => {
        const cur = prev[activeMultiFile.id]
        if (!cur) return prev
        return { ...prev, [activeMultiFile.id]: { ...cur, history: undoHistory(cur.history) } }
      })
    } else if (kind === 'conflict-file') setConflictHistory((prev) => undoHistory(prev))
    else if (kind === 'file-3way') {
      setThreeWayFullOverride(null)
      setThreeWayHistory((prev) => undoHistory(prev))
    }
  }, [kind, activeMultiFile])

  const handleRedo = useCallback(() => {
    if (kind === 'file-2way') setTwoWayHistory((prev) => redoHistory(prev))
    else if (kind === 'multi-2way' && activeMultiFile) {
      setMultiStateMap((prev) => {
        const cur = prev[activeMultiFile.id]
        if (!cur) return prev
        return { ...prev, [activeMultiFile.id]: { ...cur, history: redoHistory(cur.history) } }
      })
    } else if (kind === 'conflict-file') setConflictHistory((prev) => redoHistory(prev))
    else if (kind === 'file-3way') {
      setThreeWayFullOverride(null)
      setThreeWayHistory((prev) => redoHistory(prev))
    }
  }, [kind, activeMultiFile])

  const handleSave = useCallback(async () => {
    if (!onSave || saving) return
    setSaving(true)
    try {
      if (kind === 'file-2way') {
        let okAll = true
        if (dirtyLeft && leftWritable) {
          const ok = await onSave('left', rawLeft)
          if (ok) setSavedTwoWay((p) => ({ ...p, left: rawLeft }))
          else okAll = false
        }
        if (dirtyRight && rightWritable) {
          const ok = await onSave('right', rawRight)
          if (ok) setSavedTwoWay((p) => ({ ...p, right: rawRight }))
          else okAll = false
        }
        showToast(okAll ? '保存成功' : '保存失败', okAll ? 'success' : 'error')
      } else if (kind === 'multi-2way') {
        let okAll = true
        for (const f of multiList) {
          const st = multiStateMap[f.id]
          if (!st) continue
          const curLeft = st.history.present.left
          const curRight = st.history.present.right
          if (curLeft !== st.saved.left && f.left.writable) {
            const ok = await onSave('left', curLeft, f.id)
            if (ok) {
              setMultiStateMap((prev) => prev[f.id] ? { ...prev, [f.id]: { ...prev[f.id], saved: { ...prev[f.id].saved, left: curLeft } } } : prev)
            } else okAll = false
          }
          if (curRight !== st.saved.right && f.right.writable) {
            const ok = await onSave('right', curRight, f.id)
            if (ok) {
              setMultiStateMap((prev) => prev[f.id] ? { ...prev, [f.id]: { ...prev[f.id], saved: { ...prev[f.id].saved, right: curRight } } } : prev)
            } else okAll = false
          }
        }
        showToast(okAll ? '保存成功' : '保存失败', okAll ? 'success' : 'error')
      } else if (kind === 'conflict-file') {
        const ok = await onSave('output', conflictSerialized)
        if (ok) {
          setConflictSavedSnap(conflictSerialized)
          showToast('已保存冲突解决结果', 'success')
        } else {
          showToast('保存失败', 'error')
        }
      } else if (kind === 'file-3way') {
        const ok = await onSave('output', threeWaySerialized)
        if (ok) {
          setThreeWaySavedSnap(threeWaySerialized)
          showToast('已保存合并结果', 'success')
        } else {
          showToast('保存失败', 'error')
        }
      }
    } finally {
      setSaving(false)
    }
  }, [
    onSave,
    saving,
    kind,
    dirtyLeft,
    dirtyRight,
    leftWritable,
    rightWritable,
    rawLeft,
    rawRight,
    conflictSerialized,
    threeWaySerialized,
  ])

  const mergeActiveByDirection = useCallback((direction: MergeDirection) => {
    if (!effectiveActiveHunkId) return
    if (isTwoWayLike) {
      const hunk = twoWayDiff?.hunks.find((h) => h.id === effectiveActiveHunkId)
      if (hunk) handleMergeTwoWay(hunk, direction)
    } else if (kind === 'conflict-file') {
      const hunk = parsedConflict.hunks.find((h) => h.id === effectiveActiveHunkId)
      if (hunk) handleResolveConflict(hunk, direction === 'left-to-right' ? 'left' : 'right')
    } else if (kind === 'file-3way') {
      const hunk = parsedThreeWay.hunks.find((h) => h.id === effectiveActiveHunkId)
      if (hunk) handleResolveThreeWay(hunk, direction === 'left-to-right' ? 'local' : 'remote')
    }
  }, [
    effectiveActiveHunkId,
    kind,
    twoWayDiff,
    parsedConflict.hunks,
    parsedThreeWay.hunks,
    handleMergeTwoWay,
    handleResolveConflict,
    handleResolveThreeWay,
  ])

  // ── 智能分态快捷键 ──
  const mergeActiveRef = useRef(mergeActiveByDirection)
  mergeActiveRef.current = mergeActiveByDirection
  const stepHunkRef = useRef(stepHunk)
  stepHunkRef.current = stepHunk
  const stepFileRef = useRef(stepFile)
  stepFileRef.current = stepFile
  const undoRef = useRef(handleUndo)
  undoRef.current = handleUndo
  const redoRef = useRef(handleRedo)
  redoRef.current = handleRedo
  const saveRef = useRef(handleSave)
  saveRef.current = handleSave
  const isDirtyRef = useRef(isDirty)
  isDirtyRef.current = isDirty

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const mod = e.metaKey || e.ctrlKey
      const editing = isEditingFocus(e.target)

      if (mod && e.key.toLowerCase() === 's') {
        if (onSave) {
          e.preventDefault()
          e.stopPropagation()
          if (isDirtyRef.current) void saveRef.current()
        }
        return
      }

      if (editing) {
        if (e.key === 'Escape') {
          e.preventDefault()
          e.stopPropagation()
          if (e.target instanceof HTMLElement) e.target.blur()
          setEditingSide(null)
          setEditingMerged(false)
          return
        }
        if (mod && e.altKey && (e.key === 'ArrowRight' || e.key === 'ArrowLeft')) {
          e.preventDefault()
          e.stopPropagation()
          mergeActiveRef.current(e.key === 'ArrowRight' ? 'left-to-right' : 'right-to-left')
        }
        return
      }

      // 非编辑态：智能拦截 Cmd/Ctrl+← / → 做 Merge 并阻止浏览器前进后退
      if (mod && !e.altKey && e.key === 'ArrowRight') {
        e.preventDefault()
        e.stopPropagation()
        mergeActiveRef.current('left-to-right')
        return
      }
      if (mod && !e.altKey && e.key === 'ArrowLeft') {
        e.preventDefault()
        e.stopPropagation()
        mergeActiveRef.current('right-to-left')
        return
      }
      if (mod && !e.altKey && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
        if (stepFileRef.current(e.key === 'ArrowDown' ? 1 : -1)) {
          e.preventDefault()
          e.stopPropagation()
        }
        return
      }

      if (mod && !e.altKey && e.key.toLowerCase() === 'z') {
        e.preventDefault()
        e.stopPropagation()
        if (e.shiftKey) redoRef.current()
        else undoRef.current()
        return
      }

      if (!mod && !e.altKey && (e.key === 'j' || e.key === 'ArrowDown')) {
        e.preventDefault()
        stepHunkRef.current(1)
      } else if (!mod && !e.altKey && (e.key === 'k' || e.key === 'ArrowUp')) {
        e.preventDefault()
        stepHunkRef.current(-1)
      } else if (e.altKey && e.key === 'ArrowDown') {
        e.preventDefault()
        stepHunkRef.current(1)
      } else if (e.altKey && e.key === 'ArrowUp') {
        e.preventDefault()
        stepHunkRef.current(-1)
      }
    }

    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [onSave])

  const patchItems: DiffSessionItem[] = useMemo(
    () =>
      patchFiles.map((f) => ({
        id: f.id,
        label: f.displayPath,
        status: f.status,
        stage: f.stage,
        addedLines: f.addedLines,
        removedLines: f.removedLines,
      })),
    [patchFiles],
  )

  const multiItems: DiffSessionItem[] = useMemo(
    () =>
      multiList.map((f) => {
        const res = multiDiffs.get(f.id)
        return {
          id: f.id,
          label: f.label,
          status: f.status,
          stage: f.stage,
          addedLines: res?.stats.added ?? 0,
          removedLines: res?.stats.removed ?? 0,
          leftPath: f.left.path,
          rightPath: f.right.path,
        }
      }),
    [multiList, multiDiffs],
  )

  const lang = useMemo(() => {
    if (kind === 'patch') return detectDiffLang(activePatchFile?.displayPath)
    if (kind === 'multi-2way') return detectDiffLang(activeMultiFile?.label)
    if (kind === 'file-2way') return detectDiffLang(dispRightLabel || dispLeftLabel)
    return detectDiffLang(outputLabel || leftLabel || rightLabel)
  }, [kind, activePatchFile, activeMultiFile, dispRightLabel, dispLeftLabel, outputLabel, leftLabel, rightLabel])

  const stats = useMemo(() => {
    if (isTwoWayLike) return twoWayDiff?.stats ?? { added: 0, removed: 0, hunks: 0 }
    if (kind === 'patch') {
      return {
        added: activePatchFile?.addedLines ?? 0,
        removed: activePatchFile?.removedLines ?? 0,
        hunks: activePatchFile?.hunks.length ?? 0,
      }
    }
    return { added: 0, removed: 0, hunks: activeHunkIds.length }
  }, [isTwoWayLike, kind, twoWayDiff, activePatchFile, activeHunkIds.length])

  const handleFinishClick = async () => {
    if (!onFinish) return
    if (unresolvedCount > 0) {
      setConfirmUnresolved(true)
      return
    }
    if (isDirty && onSave) {
      await handleSave()
    }
    onFinish('done', true)
  }

  return (
    <div class="diff-workspace" ref={containerRef} data-testid="diff-workspace">
      <div class="diff-toolbar">
        <div class="diff-toolbar-group">
          {!hideModeToggle && (isTwoWayLike || kind === 'patch') && (
            <div class="diff-mode-switch" role="group" aria-label="对比视图模式">
              <button
                type="button"
                class={`btn diff-tool-btn${viewMode === 'split' ? ' active' : ''}`}
                data-testid="diff-mode-split"
                onClick={() => setViewMode('split')}
              >
                双栏
              </button>
              <button
                type="button"
                class={`btn diff-tool-btn${viewMode === 'unified' ? ' active' : ''}`}
                data-testid="diff-mode-unified"
                onClick={() => setViewMode('unified')}
              >
                单栏
              </button>
            </div>
          )}

          {activeHunkIds.length > 0 && (
            <div class="diff-nav-group">
              <button
                type="button"
                class="btn diff-tool-btn"
                data-testid="diff-prev-hunk"
                title="上一个差异块 (K / ↑)"
                aria-label="上一个差异块"
                onClick={() => stepHunk(-1)}
              >
                <Icon name="arrow-up" size={14} aria-hidden="true" />
              </button>
              <span class="diff-hunk-counter" data-testid="diff-hunk-counter">
                {activeHunkIndex + 1} / {activeHunkIds.length}
              </span>
              <button
                type="button"
                class="btn diff-tool-btn"
                data-testid="diff-next-hunk"
                title="下一个差异块 (J / ↓)"
                aria-label="下一个差异块"
                onClick={() => stepHunk(1)}
              >
                <Icon name="arrow-down" size={14} aria-hidden="true" />
              </button>
            </div>
          )}

          {(isTwoWayLike || kind === 'patch') && (
            <span class="diff-summary-stats">
              <span class="diff-stat-add">+{stats.added}</span>
              <span class="diff-stat-del">-{stats.removed}</span>
            </span>
          )}

          {(kind === 'conflict-file' || kind === 'file-3way') && (
            <span
              class={`diff-conflict-summary${unresolvedCount > 0 ? ' is-danger' : ' is-ok'}`}
              data-testid="diff-unresolved-count"
            >
              {unresolvedCount > 0 ? `剩余 ${unresolvedCount} 处冲突` : '冲突已全部解决'}
            </span>
          )}
        </div>

        <div class="diff-toolbar-group">
          {isTwoWayLike && (
            <>
              {onPickFile && (
                <>
                  <button
                    type="button"
                    class="btn diff-tool-btn"
                    data-testid="diff-pick-left"
                    onClick={() => onPickFile('left')}
                  >
                    选左文件
                  </button>
                  <button
                    type="button"
                    class="btn diff-tool-btn"
                    data-testid="diff-pick-right"
                    onClick={() => onPickFile('right')}
                  >
                    选右文件
                  </button>
                </>
              )}
              <button
                type="button"
                class="btn diff-tool-btn"
                data-testid="diff-swap"
                title="互换左右"
                onClick={() => {
                  setEditingSide(null)
                  if (onSwap) onSwap()
                  else setSwapped((s) => !s)
                }}
              >
                <Icon name="arrow-left-right" size={14} aria-hidden="true" />
              </button>
              {dispLeftWritable && (
                <button
                  type="button"
                  class={`btn diff-tool-btn${editingSide === 'left' ? ' active' : ''}`}
                  data-testid="diff-edit-left"
                  onClick={() => setEditingSide((s) => (s === 'left' ? null : 'left'))}
                >
                  编左
                </button>
              )}
              {dispRightWritable && (
                <button
                  type="button"
                  class={`btn diff-tool-btn${editingSide === 'right' ? ' active' : ''}`}
                  data-testid="diff-edit-right"
                  onClick={() => setEditingSide((s) => (s === 'right' ? null : 'right'))}
                >
                  编右
                </button>
              )}
            </>
          )}

          {kind === 'file-3way' && (
            <button
              type="button"
              class={`btn diff-tool-btn${editingMerged ? ' active' : ''}`}
              data-testid="diff-edit-merged"
              onClick={() => {
                if (!editingMerged && threeWayFullOverride === null) {
                  setThreeWayFullOverride(threeWaySerialized)
                }
                setEditingMerged((v) => !v)
              }}
            >
              {editingMerged ? '返回对比' : '编辑全文'}
            </button>
          )}

          {kind !== 'patch' && (
            <>
              <button
                type="button"
                class="btn diff-tool-btn"
                data-testid="diff-undo"
                title="撤销 (⌘Z)"
                aria-label="撤销"
                disabled={!canUndo}
                onClick={handleUndo}
              >
                <Icon name="undo" size={14} aria-hidden="true" />
              </button>
              <button
                type="button"
                class="btn diff-tool-btn"
                data-testid="diff-redo"
                title="重做 (⌘⇧Z)"
                aria-label="重做"
                disabled={!canRedo}
                onClick={handleRedo}
              >
                <Icon name="redo" size={14} aria-hidden="true" />
              </button>
            </>
          )}

          {onSave && kind !== 'patch' && (
            <button
              type="button"
              class={`btn diff-tool-btn${isDirty ? ' unsaved' : ''}`}
              data-testid="diff-save"
              disabled={!isDirty || saving}
              onClick={() => void handleSave()}
            >
              <Icon name="save" size={14} aria-hidden="true" />
              <span>{saving ? '保存中...' : '保存'}</span>
            </button>
          )}

          {headerExtra}

          {onClose && (
            <button type="button" class="btn diff-tool-btn" data-testid="diff-close" onClick={onClose}>
              关闭
            </button>
          )}

          {onFinish && (
            <>
              <button
                type="button"
                class="btn diff-tool-btn"
                data-testid="diff-cancel"
                onClick={() => onFinish('cancel', false)}
              >
                取消
              </button>
              <button
                type="button"
                class="btn btn-primary diff-tool-btn"
                data-testid="diff-finish"
                onClick={() => void handleFinishClick()}
              >
                完成
              </button>
            </>
          )}
        </div>
      </div>

      {confirmUnresolved && (
        <div class="diff-confirm-bar" role="alertdialog" data-testid="diff-confirm-unresolved">
          <span>仍有 {unresolvedCount} 处冲突未解决，确定仍以完成状态退出？</span>
          <button
            type="button"
            class="btn diff-inline-btn"
            onClick={() => setConfirmUnresolved(false)}
          >
            继续解决
          </button>
          <button
            type="button"
            class="btn btn-danger diff-inline-btn"
            onClick={() => {
              setConfirmUnresolved(false)
              onFinish?.('done', false)
            }}
          >
            仍要退出 (exit 1)
          </button>
        </div>
      )}

      <div class="diff-body">
        {(kind === 'patch' || kind === 'multi-2way') && (
          <DiffFileList
            items={kind === 'multi-2way' ? multiItems : patchItems}
            activeId={kind === 'multi-2way' ? (activeMultiFile?.id ?? null) : (activePatchFile?.id ?? null)}
            onSelect={selectPatchFile}
          />
        )}

        <div class="diff-main-pane" ref={mainPaneRef}>
          {isTwoWayLike && (
            <DiffTwoWayView
              mode={viewMode}
              blocks={twoWayDiff?.blocks ?? []}
              activeHunkId={effectiveActiveHunkId}
              lang={lang}
              leftLabel={dispLeftLabel}
              rightLabel={dispRightLabel}
              leftWritable={dispLeftWritable}
              rightWritable={dispRightWritable}
              theme={theme}
              leftText={dispLeftText}
              rightText={dispRightText}
              editingSide={editingSide}
              onChangeSideText={handleChangeSideText}
              onSelectHunk={setActiveHunkId}
              onMergeHunk={handleMergeTwoWay}
              isBinary={kind === 'multi-2way' ? activeMultiFile?.isBinary : undefined}
              fileStatus={kind === 'multi-2way' ? activeMultiFile?.status : undefined}
            />
          )}

          {kind === 'patch' && (
            activePatchFile ? (
              <DiffTwoWayView
                mode={viewMode}
                blocks={activePatchFile.blocks}
                activeHunkId={effectiveActiveHunkId}
                lang={lang}
                leftLabel={activePatchFile.status === 'added' ? '（新文件）' : (activePatchFile.oldPath || '/dev/null')}
                rightLabel={activePatchFile.status === 'deleted' ? '（已删除）' : (activePatchFile.newPath || '/dev/null')}
                leftWritable={false}
                rightWritable={false}
                theme={theme}
                editingSide={null}
                onSelectHunk={setActiveHunkId}
                isBinary={activePatchFile.isBinary}
                fileStatus={activePatchFile.status}
                headerNote={(() => {
                  const stageSuffix =
                    activePatchFile.stage === 'staged'
                      ? '（已暂存）'
                      : activePatchFile.stage === 'unstaged' || activePatchFile.stage === 'untracked'
                        ? '（未暂存）'
                        : ''
                  if (activePatchFile.status === 'renamed') {
                    return `重命名${stageSuffix}：${activePatchFile.oldPath} → ${activePatchFile.newPath}`
                  }
                  if (activePatchFile.status === 'added') {
                    return `新增文件${stageSuffix}：${activePatchFile.displayPath}`
                  }
                  if (activePatchFile.status === 'deleted') {
                    return `已删除文件${stageSuffix}：${activePatchFile.displayPath}`
                  }
                  if (activePatchFile.status === 'modified' && activePatchFile.stage === 'staged') {
                    return `已暂存修改：${activePatchFile.displayPath}`
                  }
                  return undefined
                })()}
              />
            ) : (
              <div class="diff-empty-state">补丁文件为空或格式无法识别</div>
            )
          )}

          {kind === 'conflict-file' && (
            <ConflictInlineView
              segments={parsedConflict.segments}
              resolutions={conflictHistory.present}
              activeHunkId={effectiveActiveHunkId}
              lang={lang}
              onSelectHunk={setActiveHunkId}
              onResolve={handleResolveConflict}
            />
          )}

          {kind === 'file-3way' && (
            <DiffThreeWayView
              segments={parsedThreeWay.segments}
              resolvedById={threeWayHistory.present}
              activeHunkId={effectiveActiveHunkId}
              lang={lang}
              theme={theme}
              localLabel={leftLabel || 'LOCAL'}
              mergedLabel={outputLabel || 'MERGED'}
              remoteLabel={rightLabel || 'REMOTE'}
              fullMergedText={threeWaySerialized}
              editingMerged={editingMerged}
              onChangeFullMerged={(text) => setThreeWayFullOverride(text)}
              onSelectHunk={setActiveHunkId}
              onResolveHunk={handleResolveThreeWay}
            />
          )}
        </div>
      </div>

      <div class="diff-statusbar">
        <span>⌘→ 左→右 / 采纳左侧</span>
        <span>⌘← 右→左 / 采纳右侧</span>
        <span>J / K 切换差异块</span>
        {((kind === 'patch' && patchFiles.length > 1) || (kind === 'multi-2way' && multiList.length > 1)) && (
          <span>⌘↑ / ⌘↓ 切换文件</span>
        )}
        <span>⌘Z 撤销 · ⌘S 保存</span>
        <span class="diff-status-hint">编辑态下 ⌘←/→ 保留行首尾跳转（Alt+⌘←/→ 仍可 Merge，Esc 返回）</span>
      </div>
    </div>
  )
}

export default DiffWorkspace
