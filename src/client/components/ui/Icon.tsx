import type { FunctionalComponent } from 'preact'
import {
  Folder,
  FolderOpen,
  File,
  FileText,
  FileCode,
  FileImage,
  FileVideoCamera,
  Sun,
  Moon,
  Home,
  Settings,
  Menu,
  ChevronRight,
  ChevronDown,
  Eye,
  EyeOff,
  Image,
  Book,
  Check,
  Ellipsis,
  TriangleAlert,
  Pencil,
  Copy,
  Scissors,
  ClipboardPaste,
  Link,
  Trash2,
  FolderPlus,
  FilePlus,
  List,
  LayoutGrid,
  Columns3,
  LayoutDashboard,
  Ban,
  Inbox,
  RotateCw,
  Share2,
  SlidersHorizontal,
  X,
  ChevronLeft,
  Download,
  ZoomIn,
  ZoomOut,
  Maximize,
  Maximize2,
  RotateCcw,
  ExternalLink,
  PanelLeftClose,
  PanelLeftOpen,
  PanelRightClose,
  PanelRightOpen,
  ArrowUp,
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowLeftRight,
  GitCompareArrows,
  GitCommitHorizontal,
  GitGraph,
  Upload,
  Undo2,
  Redo2,
  Save,
  Anchor,
  Search,
} from 'lucide-preact'

export type IconName =
  | 'folder'
  | 'folder-open'
  | 'file'
  | 'file-text'
  | 'file-code'
  | 'file-image'
  | 'file-video'
  | 'sun'
  | 'moon'
  | 'home'
  | 'settings'
  | 'menu'
  | 'chevron-right'
  | 'chevron-down'
  | 'eye'
  | 'eye-off'
  | 'image'
  | 'book'
  | 'check'
  | 'more'
  | 'alert'
  | 'pencil'
  | 'copy'
  | 'scissors'
  | 'paste'
  | 'link'
  | 'trash'
  | 'folder-plus'
  | 'file-plus'
  | 'list'
  | 'grid'
  | 'columns'
  | 'masonry'
  | 'ban'
  | 'inbox'
  | 'refresh'
  | 'share'
  | 'sliders'
  | 'x'
  | 'chevron-left'
  | 'download'
  | 'zoom-in'
  | 'zoom-out'
  | 'maximize'
  | 'maximize-2'
  | 'rotate-ccw'
  | 'rotate-cw'
  | 'external-link'
  | 'panel-left-close'
  | 'panel-left-open'
  | 'panel-right-close'
  | 'panel-right-open'
  | 'arrow-up'
  | 'arrow-down'
  | 'arrow-left'
  | 'arrow-right'
  | 'arrow-left-right'
  | 'git-compare'
  | 'git-commit'
  | 'git-graph'
  | 'upload'
  | 'undo'
  | 'redo'
  | 'save'
  | 'anchor'
  | 'search'

const ICONS = {
  folder: Folder,
  'folder-open': FolderOpen,
  file: File,
  'file-text': FileText,
  'file-code': FileCode,
  'file-image': FileImage,
  'file-video': FileVideoCamera,
  sun: Sun,
  moon: Moon,
  home: Home,
  settings: Settings,
  menu: Menu,
  'chevron-right': ChevronRight,
  'chevron-down': ChevronDown,
  eye: Eye,
  'eye-off': EyeOff,
  image: Image,
  book: Book,
  check: Check,
  more: Ellipsis,
  alert: TriangleAlert,
  pencil: Pencil,
  copy: Copy,
  scissors: Scissors,
  paste: ClipboardPaste,
  link: Link,
  trash: Trash2,
  'folder-plus': FolderPlus,
  'file-plus': FilePlus,
  list: List,
  grid: LayoutGrid,
  columns: Columns3,
  masonry: LayoutDashboard,
  ban: Ban,
  inbox: Inbox,
  refresh: RotateCw,
  share: Share2,
  sliders: SlidersHorizontal,
  x: X,
  'chevron-left': ChevronLeft,
  download: Download,
  'zoom-in': ZoomIn,
  'zoom-out': ZoomOut,
  maximize: Maximize,
  'maximize-2': Maximize2,
  'rotate-ccw': RotateCcw,
  'rotate-cw': RotateCw,
  'external-link': ExternalLink,
  'panel-left-close': PanelLeftClose,
  'panel-left-open': PanelLeftOpen,
  'panel-right-close': PanelRightClose,
  'panel-right-open': PanelRightOpen,
  'arrow-up': ArrowUp,
  'arrow-down': ArrowDown,
  'arrow-left': ArrowLeft,
  'arrow-right': ArrowRight,
  'arrow-left-right': ArrowLeftRight,
  'git-compare': GitCompareArrows,
  'git-commit': GitCommitHorizontal,
  'git-graph': GitGraph,
  upload: Upload,
  undo: Undo2,
  redo: Redo2,
  save: Save,
  anchor: Anchor,
  search: Search,
} as const

interface Props {
  name: IconName
  size?: number
  class?: string
  'aria-hidden'?: boolean | 'true' | 'false'
}

const Icon: FunctionalComponent<Props> = ({ name, size = 16, class: className, 'aria-hidden': ariaHidden }) => {
  const LucideIcon = ICONS[name]
  return <LucideIcon size={size} class={className} aria-hidden={ariaHidden} />
}

export default Icon
