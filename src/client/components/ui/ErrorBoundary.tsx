import { Component, type ComponentChildren } from 'preact'

interface Props {
  /** 切换文件/插件时自动重置错误状态 */
  resetKey?: string | number | null
  /** 展示用模块名称（如插件名） */
  label?: string
  children: ComponentChildren
}

interface State {
  error: Error | null
}

/**
 * 渲染错误边界：隔离外部/内置插件渲染异常，避免单个视图报错拖垮整站 SPA。
 */
export default class ErrorBoundary extends Component<Props, State> {
  override state: State = { error: null }

  static getDerivedStateFromError(error: unknown): State {
    return { error: error instanceof Error ? error : new Error(String(error)) }
  }

  override componentDidCatch(error: unknown): void {
    console.error(`[vmd:ErrorBoundary] ${this.props.label || 'view'} crashed:`, error)
  }

  override componentDidUpdate(prevProps: Props): void {
    if (this.state.error && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ error: null })
    }
  }

  override render() {
    if (this.state.error) {
      return (
        <div
          class="error-boundary-fallback"
          data-testid="error-boundary-fallback"
          style={{
            padding: '24px',
            textAlign: 'center',
            color: 'var(--text-muted)',
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            gap: '10px',
          }}
        >
          <div style={{ fontSize: '14px', color: 'var(--danger)', fontWeight: 600 }}>
            {this.props.label ? `${this.props.label} 渲染失败` : '视图渲染失败'}
          </div>
          <div style={{ fontSize: '12px', maxWidth: '480px', wordBreak: 'break-word' }}>
            {this.state.error.message}
          </div>
          <button
            type="button"
            class="btn"
            onClick={() => this.setState({ error: null })}
          >
            重试
          </button>
        </div>
      )
    }
    return this.props.children
  }
}

/** 稳定的内部包装组件：切勿在 SafePluginSlot 内联定义，否则每次重渲染都会导致插件子树卸载重建、滚动位置归零 */
function SafePluginInner({ render }: { render: () => ComponentChildren }) {
  return <>{render()}</>
}

/** 延迟在 ErrorBoundary 子树内执行 render 回调，同步/子组件抛错均能被安全隔离 */
export function SafePluginSlot({
  resetKey,
  label,
  render,
}: {
  resetKey?: string | number | null
  label?: string
  render: () => ComponentChildren
}) {
  return (
    <ErrorBoundary resetKey={resetKey} label={label}>
      <SafePluginInner render={render} />
    </ErrorBoundary>
  )
}
