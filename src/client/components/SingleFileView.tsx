import { useState, useEffect, useCallback, useRef } from 'preact/hooks'
import type { FunctionalComponent } from 'preact'
import ContentArea from './ContentArea.js'
import { useSSE } from '../hooks/useSSE.js'
import type { WatchEvent } from '../../types.js'
import { apiFetch } from '../utils/fsApi.js'

interface Props {
  theme: 'dark' | 'light'
}

const SELF_SAVE_SUPPRESS_MS = 2000

const SingleFileView: FunctionalComponent<Props> = ({ theme }) => {
  const [content, setContent] = useState<string | null>(null)
  const [fileName, setFileName] = useState('')
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const lastSavedAtRef = useRef(0)
  const fileNameRef = useRef('')
  fileNameRef.current = fileName

  const loadContent = useCallback(async (): Promise<boolean> => {
    try {
      const res = await apiFetch('/api/content')
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const text = await res.text()
      const name = decodeURIComponent(res.headers.get('X-File-Name') || 'document.md')
      setContent(text)
      setFileName(name)
      setError(null)
      return true
    } catch (e) {
      setError(String(e))
      return false
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void loadContent()
  }, [loadContent])

  // 与目录模式一致：通过 vmd:file-reload 交给 ContentArea 统一处理未保存冲突保护
  const handleSSEEvent = useCallback((event: WatchEvent) => {
    if (event.type === 'reload') {
      if (Date.now() - lastSavedAtRef.current < SELF_SAVE_SUPPRESS_MS) return
      const path = fileNameRef.current
      if (path) {
        window.dispatchEvent(new CustomEvent('vmd:file-reload', { detail: { path } }))
      } else {
        void loadContent()
      }
    }
  }, [loadContent])

  const handleSSEReconnect = useCallback(() => {
    const path = fileNameRef.current
    if (path) {
      window.dispatchEvent(new CustomEvent('vmd:file-reload', { detail: { path, reconnect: true } }))
    } else {
      void loadContent()
    }
  }, [loadContent])

  const connected = useSSE('/api/watch', handleSSEEvent, handleSSEReconnect)

  const handleSave = useCallback(async (_path: string, text: string): Promise<boolean> => {
    try {
      const res = await apiFetch('/api/save', {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain' },
        body: text,
      })
      if (res.ok) {
        lastSavedAtRef.current = Date.now()
        setContent(text)
      }
      return res.ok
    } catch {
      return false
    }
  }, [])

  return (
    <div class="app-layout">
      <ContentArea
        filePath={fileName}
        content={content}
        loading={loading}
        error={error}
        theme={theme}
        onSave={handleSave}
        onSilentReload={loadContent}
        watchConnected={connected}
      />
    </div>
  )
}

export default SingleFileView
