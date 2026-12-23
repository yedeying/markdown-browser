import { useEffect, useState, useCallback, useMemo } from 'preact/hooks'
import type { FunctionalComponent } from 'preact'
import type { DiffSessionPayload } from '../../../shared/diff/types.js'
import { parseUnifiedDiff } from '../../../shared/diff/unifiedPatch.js'
import { computeLineDiff } from '../../../shared/diff/lineDiff.js'
import ThemeToggle from '../ThemeToggle.js'
import DiffWorkspace from './DiffWorkspace.js'

interface Props {
  theme: 'dark' | 'light'
  onThemeToggle: () => void
}

const CliDiffApp: FunctionalComponent<Props> = ({ theme, onThemeToggle }) => {
  const [session, setSession] = useState<DiffSessionPayload | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [finishedState, setFinishedState] = useState<'done' | 'cancel' | null>(null)

  useEffect(() => {
    void (async () => {
      try {
        const res = await fetch('/api/diff/session')
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
        setSession(await res.json() as DiffSessionPayload)
      } catch (e) {
        setError(String(e))
      }
    })()
  }, [])

  const handleSave = useCallback(async (side: 'left' | 'right' | 'output', content: string, fileId?: string): Promise<boolean> => {
    try {
      const res = await fetch('/api/diff/save', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ side, content, fileId }),
      })
      return res.ok
    } catch {
      return false
    }
  }, [])

  const totalStats = useMemo<{ added: number; removed: number; files: number } | null>(() => {
    if (!session) return null
    if (session.kind === 'patch') {
      const files =
        session.patchSections && session.patchSections.length > 0
          ? session.patchSections.flatMap((s) => parseUnifiedDiff(s.content))
          : parseUnifiedDiff(session.patchContent || '')
      return {
        added: files.reduce((s, f) => s + f.addedLines, 0),
        removed: files.reduce((s, f) => s + f.removedLines, 0),
        files: files.length,
      }
    }
    if (session.kind === 'multi-2way') {
      const files = session.multiFiles || []
      let added = 0
      let removed = 0
      for (const f of files) {
        if (f.isBinary) continue
        const res = computeLineDiff(f.left.content, f.right.content)
        added += res.stats.added
        removed += res.stats.removed
      }
      return { added, removed, files: files.length }
    }
    if (session.kind === 'file-2way' && session.left && session.right) {
      const res = computeLineDiff(session.left.content, session.right.content)
      return { added: res.stats.added, removed: res.stats.removed, files: 1 }
    }
    return null
  }, [session])

  const handleFinish = useCallback(async (action: 'done' | 'cancel', resolved: boolean) => {
    try {
      await fetch('/api/diff/finish', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, resolved }),
      })
    } catch { /* ignore */ }
    setFinishedState(action)
  }, [])

  if (finishedState) {
    return (
      <div class="cli-diff-done" data-testid="cli-diff-done">
        <h2>{finishedState === 'done' ? 'Diff / Merge 已完成' : '已取消本次 Diff / Merge'}</h2>
        <p>终端进程已收到退出信号，您可以安全关闭此标签页。</p>
      </div>
    )
  }

  if (error) {
    return (
      <div class="cli-diff-done">
        <h2>加载 Diff 会话失败</h2>
        <p>{error}</p>
      </div>
    )
  }

  if (!session || session.kind === 'folder') {
    return <div class="cli-diff-done"><p>正在加载对比会话…</p></div>
  }

  return (
    <div class="cli-diff-shell">
      <div class="cli-diff-header">
        <div class="cli-diff-title-group">
          <span class="cli-diff-title">{session.title}</span>
          {totalStats && (
            <span
              class="diff-total-stats"
              data-testid="diff-total-stats"
              title={`共 ${totalStats.files} 个文件变更`}
            >
              <span class="diff-stat-add">+{totalStats.added}</span>
              <span class="diff-stat-del">-{totalStats.removed}</span>
            </span>
          )}
        </div>
        <ThemeToggle theme={theme} onToggle={onThemeToggle} />
      </div>
      <div class="cli-diff-content">
        <DiffWorkspace
          kind={session.kind}
          leftLabel={session.left?.label}
          rightLabel={session.right?.label}
          leftPath={session.left?.path}
          rightPath={session.right?.path}
          leftContent={session.left?.content}
          rightContent={session.right?.content}
          leftWritable={!!session.left?.writable}
          rightWritable={!!session.right?.writable}
          multiFiles={session.multiFiles}
          baseLabel={session.base?.label}
          baseContent={session.base?.content}
          outputLabel={session.output?.label}
          outputContent={session.output?.content}
          patchContent={session.patchContent}
          patchSections={session.patchSections}
          onSave={handleSave}
          onFinish={(action, resolved) => void handleFinish(action, resolved)}
          theme={theme}
        />
      </div>
    </div>
  )
}

export default CliDiffApp
