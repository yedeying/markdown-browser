export type DiffSessionKind =
  | 'file-2way'
  | 'multi-2way'
  | 'file-3way'
  | 'patch'
  | 'conflict-file'
  | 'folder'

export type DiffItemStatus = 'modified' | 'added' | 'deleted' | 'renamed' | 'conflict'
export type DiffGitStage = 'staged' | 'unstaged' | 'untracked'

export interface DiffPatchSection {
  stage?: DiffGitStage
  content: string
}

export interface DiffSessionItem {
  id: string
  label: string
  status: DiffItemStatus
  stage?: DiffGitStage
  addedLines: number
  removedLines: number
  leftPath?: string
  rightPath?: string
  basePath?: string
  outputPath?: string
}

export interface DiffSidePayload {
  path: string
  label: string
  content: string
  writable: boolean
  exists: boolean
}

export interface DiffMultiFileEntry {
  id: string
  label: string
  status: DiffItemStatus
  stage?: DiffGitStage
  left: DiffSidePayload
  right: DiffSidePayload
  isBinary?: boolean
}

export interface DiffSessionPayload {
  kind: DiffSessionKind
  title: string
  items: DiffSessionItem[]
  left?: DiffSidePayload
  right?: DiffSidePayload
  base?: DiffSidePayload
  output?: DiffSidePayload
  multiFiles?: DiffMultiFileEntry[]
  patchContent?: string
  patchSections?: DiffPatchSection[]
}

export interface InlineSpan {
  text: string
  kind: 'equal' | 'add' | 'remove'
}

export type DiffRowKind = 'equal' | 'add' | 'remove' | 'modify'

export interface DiffLineRow {
  kind: DiffRowKind
  leftNo: number | null
  rightNo: number | null
  leftText: string
  rightText: string
  leftSpans?: InlineSpan[]
  rightSpans?: InlineSpan[]
}

export interface DiffHunk {
  id: string
  kind: 'add' | 'remove' | 'modify'
  /** 0-based start line index in left text */
  leftStart: number
  leftCount: number
  /** 0-based start line index in right text */
  rightStart: number
  rightCount: number
  rows: DiffLineRow[]
}

export type DiffBlock =
  | {
      type: 'context'
      id: string
      lines: DiffLineRow[]
      collapsed: boolean
    }
  | {
      type: 'hunk'
      hunk: DiffHunk
    }

export interface DiffFilePatch {
  id: string
  oldPath: string
  newPath: string
  displayPath: string
  status: DiffItemStatus
  stage?: DiffGitStage
  isBinary: boolean
  addedLines: number
  removedLines: number
  hunks: DiffHunk[]
  blocks: DiffBlock[]
  header?: string
}

export interface ConflictHunk {
  id: string
  leftLabel: string
  rightLabel: string
  baseLabel?: string
  leftLines: string[]
  rightLines: string[]
  baseLines?: string[]
  startLine: number
  endLine: number
}

export type ConflictSegment =
  | { type: 'text'; lines: string[] }
  | { type: 'conflict'; hunk: ConflictHunk }

export type ThreeWayStatus = 'unresolved' | 'local' | 'remote' | 'both' | 'custom'

export interface ThreeWayHunk {
  id: string
  baseStart: number
  baseCount: number
  baseLines: string[]
  localLines: string[]
  remoteLines: string[]
  resolvedLines: string[]
  status: ThreeWayStatus
  isConflict: boolean
}

export type ThreeWaySegment =
  | { type: 'equal'; lines: string[]; baseStart: number }
  | { type: 'hunk'; hunk: ThreeWayHunk }

export interface HistoryStack<T> {
  past: T[]
  present: T
  future: T[]
}

export type MergeDirection = 'left-to-right' | 'right-to-left'
export type ConflictChoice = 'left' | 'right' | 'both' | 'custom'
export type ThreeWayChoice = 'local' | 'remote' | 'both' | 'custom'
