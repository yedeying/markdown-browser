import { useEffect, useRef, useState } from 'preact/hooks'
import type { WatchEvent } from '../../types.js'

export function useSSE(
  url: string,
  onEvent: (event: WatchEvent) => void,
  onReconnect?: () => void,
) {
  const [connected, setConnected] = useState(false)
  const onEventRef = useRef(onEvent)
  onEventRef.current = onEvent
  const onReconnectRef = useRef(onReconnect)
  onReconnectRef.current = onReconnect

  useEffect(() => {
    let es: EventSource | null = null
    let retryTimer: ReturnType<typeof setTimeout> | undefined
    let disposed = false
    let unloading = false
    let hasConnectedOnce = false

    const isHidden = () =>
      typeof document !== 'undefined' && document.visibilityState === 'hidden'

    function disconnect() {
      if (retryTimer !== undefined) {
        clearTimeout(retryTimer)
        retryTimer = undefined
      }
      if (es) {
        const current = es
        es = null
        current.close()
      }
      setConnected(false)
    }

    function connect() {
      if (disposed || unloading || es || isHidden()) return

      const source = new EventSource(url)
      es = source

      source.onopen = () => {
        if (disposed || es !== source) return
        setConnected(true)
        if (hasConnectedOnce) {
          onReconnectRef.current?.()
        } else {
          hasConnectedOnce = true
        }
      }

      source.onmessage = (e) => {
        try {
          const event = JSON.parse(e.data) as WatchEvent
          onEventRef.current(event)
        } catch {
          // ignore parse errors
        }
      }

      source.onerror = () => {
        if (es !== source) return
        es = null
        source.close()
        setConnected(false)
        // 仅在页面活跃且非卸载阶段重连，避免后台标签或刷新期间占用 HTTP/1.1 连接池
        if (!disposed && !unloading && !isHidden()) {
          retryTimer = setTimeout(connect, 3000)
        }
      }
    }

    const onVisibilityChange = () => {
      if (isHidden()) {
        disconnect()
      } else {
        unloading = false
        connect()
      }
    }

    const onUnload = () => {
      unloading = true
      disconnect()
    }

    const onPageShow = () => {
      unloading = false
      if (!isHidden()) connect()
    }

    document.addEventListener('visibilitychange', onVisibilityChange)
    window.addEventListener('beforeunload', onUnload)
    window.addEventListener('pagehide', onUnload)
    window.addEventListener('pageshow', onPageShow)

    connect()

    return () => {
      disposed = true
      document.removeEventListener('visibilitychange', onVisibilityChange)
      window.removeEventListener('beforeunload', onUnload)
      window.removeEventListener('pagehide', onUnload)
      window.removeEventListener('pageshow', onPageShow)
      disconnect()
    }
  }, [url])

  return connected
}
