import { useEffect, useState, useCallback } from 'preact/hooks'
import type { FunctionalComponent } from 'preact'
import type { DiffSessionPayload } from '../../../shared/diff/types.js'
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

  const handleSave = useCallback(async (side: 'left' | 'right' | 'output', content: string): Promise<boolean> => {
    try {
      const res = await fetch('/api/diff/save', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ side, content }),
      })
      return res.ok
    } catch {
      return false
    }
  }, [])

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
        <span class="cli-diff-title">{session.title}</span>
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
