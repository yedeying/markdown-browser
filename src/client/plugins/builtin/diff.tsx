import { parseUnifiedDiff } from '../../../shared/diff/unifiedPatch.js'
import DiffWorkspace from '../../components/diff/DiffWorkspace.js'
import type { VmdPlugin } from '../types.js'

/** 内置 .diff / .patch 文件预览插件（双栏 / 单栏切换 + 多文件导航 + 源码编辑） */
export const diffPlugin: VmdPlugin<ReturnType<typeof parseUnifiedDiff>> = {
  id: 'builtin.diff',
  name: 'Diff 对比',
  priority: 50,
  target: 'file',
  icon: 'git-compare',
  supportsSource: true,
  modes: [
    { id: 'split', label: '双栏' },
    { id: 'unified', label: '单栏' },
  ],
  defaultMode: 'split',

  matchPath: ({ ext }) => ext === '.diff' || ext === '.patch',

  sniffAndParse({ content }) {
    return parseUnifiedDiff(content)
  },

  renderMain({ content, mode, theme }) {
    return (
      <DiffWorkspace
        kind="patch"
        initialMode={mode === 'unified' ? 'unified' : 'split'}
        hideModeToggle={true}
        patchContent={content}
        theme={theme}
      />
    )
  },

  renderColumnPreview({ content, parsed, theme }) {
    const files = parsed ?? []
    const added = files.reduce((s, f) => s + f.addedLines, 0)
    const removed = files.reduce((s, f) => s + f.removedLines, 0)
    return (
      <div class="col-preview-diff" data-testid="col-preview-diff">
        <div class="col-preview-diff-summary">
          <span>{files.length} 个文件变更</span>
          <span class="diff-stat-add">+{added}</span>
          <span class="diff-stat-del">-{removed}</span>
        </div>
        <DiffWorkspace
          kind="patch"
          initialMode="unified"
          patchContent={content}
          theme={theme ?? 'dark'}
        />
      </div>
    )
  },
}
