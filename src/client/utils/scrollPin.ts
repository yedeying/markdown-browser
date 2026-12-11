/**
 * 编辑器「一次性滚到最底」补齐。
 *
 * CodeMirror 6 在 `lineWrapping` 下只真实测量已渲染的行，未渲染区间按「半满
 * 行宽」乐观估算高度。长文档往下滚时这些区间陆续被测量，内容总高度持续
 * 变大（实测 10 万像素级文档多出 ~15%），滚动条底部随之不断下移。于是：
 * 拖滚动条到轨道底、或按 End，看起来到底了，其实还差好几屏，只能反复滚。
 *
 * 处理：用户表达「去末尾」的意图时，逐帧把 scrollTop 贴到当前真实底部，
 * 直到高度收敛：
 * - scroll 事件到达当时的底部（滚轮 / End / PageDown）；
 * - 在滚动条条带上按下、并在轨道底部附近松开（拖到底 / 点轨道底部）。
 * 中途停下、或反向滚动会立即取消贴底，不抢正常滚动。
 */
export interface StickyScrollEndOptions {
  /** 判定「已在底部」的像素容差 */
  tolerancePx?: number
  /** 连续多少帧高度不再变化就收手 */
  stableFrames?: number
  /** 单次贴底最多跑多少帧（兜底） */
  maxFrames?: number
  /** 指针距轨道底边多少像素以内算「拖到底」 */
  pointerEndSlopPx?: number
}

export function stickyScrollToEnd(
  scroller: HTMLElement,
  {
    tolerancePx = 2,
    stableFrames = 10,
    maxFrames = 240,
    pointerEndSlopPx = 12,
  }: StickyScrollEndOptions = {},
): () => void {
  const maxTop = () => Math.max(0, scroller.scrollHeight - scroller.clientHeight)

  let disposed = false
  let raf = 0
  let frames = 0
  let lastMax = -1
  let stable = 0
  let pointerId: number | null = null

  const stop = () => {
    if (raf) cancelAnimationFrame(raf)
    raf = 0
    frames = 0
    lastMax = -1
    stable = 0
  }

  const step = () => {
    raf = 0
    if (disposed) return
    const max = maxTop()
    if (max <= 0) return
    // 注意：不能把「scrollTop 变小」当成用户往回滚 —— CodeMirror 会自己
    // 把 scrollTop 夹回内部高度图的上限，贴底过程中这个值天然会回落。
    // 真正的退出信号只看用户输入（向上滚轮 / 向上翻页键 / 点进正文）。
    if (scroller.scrollTop < max - tolerancePx) scroller.scrollTop = max
    if (max === lastMax) stable++
    else {
      lastMax = max
      stable = 0
    }
    // 高度稳定还不够：CodeMirror 可能把 scrollTop 夹回它自己的高度上限，
    // 必须「既在底部、高度也稳定」才算收敛，否则继续追。
    const atBottom = scroller.scrollTop >= maxTop() - tolerancePx
    if ((stable > stableFrames && atBottom) || ++frames > maxFrames) {
      stop()
      return
    }
    raf = requestAnimationFrame(step)
  }

  const kick = () => {
    if (raf || disposed) return
    frames = 0
    raf = requestAnimationFrame(step)
  }

  /** 指针是否落在右侧滚动条条带上（overlay 滚动条宽度为 0 时贴右边缘判断） */
  const inScrollbarStrip = (e: PointerEvent, rect: DOMRect) => {
    const sbWidth = scroller.offsetWidth - scroller.clientWidth
    return sbWidth > 0
      ? e.clientX >= rect.left + scroller.clientWidth
      : e.clientX >= rect.right - 8
  }

  const onScroll = () => {
    if (userLeftBottom) return
    const max = maxTop()
    if (max > 0 && scroller.scrollTop >= max - tolerancePx) kick()
  }

  // 用户主动「往回看」后，「到底自动补」不再生效，直到再次出现明确的去末尾意图。
  // 否则 ResizeObserver 的兜底会在用户刚离开底部、高度又恰好变化时把视图拽回末尾。
  let userLeftBottom = false

  const onPointerDown = (e: PointerEvent) => {
    const rect = scroller.getBoundingClientRect()
    if (!inScrollbarStrip(e, rect)) {
      // 点在内容区：用户要操作正文，停掉贴底
      if (raf) stop()
      return
    }
    pointerId = e.pointerId
    if (e.clientY >= rect.bottom - pointerEndSlopPx) {
      userLeftBottom = false
      kick()
    }
  }

  const onPointerUp = (e: PointerEvent) => {
    if (pointerId === null || e.pointerId !== pointerId) return
    pointerId = null
    const rect = scroller.getBoundingClientRect()
    // 拖到轨道底松手：原生滚动条在这种「高度持续增长」的情况下到不了真正末尾
    if (e.clientY >= rect.bottom - pointerEndSlopPx && inScrollbarStrip(e, rect)) {
      userLeftBottom = false
      kick()
    }
  }

  const onWheel = (e: WheelEvent) => {
    if (e.deltaY < 0) {
      userLeftBottom = true
      if (raf) stop()
    } else if (e.deltaY > 0) {
      // 向下滚：若用户仍停在旧底部附近，说明是想继续去末尾（保留「滚到底自动补齐」）
      const max = maxTop()
      if (max > 0 && scroller.scrollTop >= max - scroller.clientHeight * 0.5) userLeftBottom = false
    }
  }

  const onKeyDown = (e: KeyboardEvent) => {
    // 只响应当前滚动区内的按键，避免在别处（如设置面板输入框）按 Ctrl+End 被拽到末尾
    const target = e.target
    if (!(target instanceof Node) || !scroller.contains(target)) return
    if (['ArrowUp', 'PageUp', 'Home', 'ArrowLeft'].includes(e.key)) {
      userLeftBottom = true
      if (raf) stop()
      return
    }
    // Ctrl/Cmd+End：明确要去文档末尾
    if (e.key === 'End' && (e.ctrlKey || e.metaKey)) {
      userLeftBottom = false
      kick()
    }
  }

  // 触屏：手指往下拖（内容向上滚）说明用户想往回看
  let touchY = -1
  const onTouchStart = (e: TouchEvent) => {
    touchY = e.touches[0]?.clientY ?? -1
  }
  const onTouchMove = (e: TouchEvent) => {
    const y = e.touches[0]?.clientY ?? -1
    if (touchY >= 0 && y > touchY + 4) {
      userLeftBottom = true
      if (raf) stop()
    }
    touchY = y
  }

  // 指针松开要监听整个窗口：拖动滚动条时指针可能已离开容器
  const doc = scroller.ownerDocument ?? null
  const win = doc?.defaultView ?? null

  // 收敛判定通过后高度仍可能再涨一截（CodeMirror 分帧补测量），
  // scrollHeight 变化不会触发元素自身的 ResizeObserver，这里盯内容元素。
  let ro: ResizeObserver | null = null
  const content = scroller.querySelector('.cm-content') ?? scroller.firstElementChild
  if (content && typeof ResizeObserver !== 'undefined') {
    ro = new ResizeObserver(() => {
      if (disposed || userLeftBottom) return
      const max = maxTop()
      // 仍在底部且高度又变：继续追（用户已往回看时不做兜底，避免被拽回）
      if (max > 0 && scroller.scrollTop >= max - scroller.clientHeight * 0.5) kick()
    })
    ro.observe(content)
  }

  scroller.addEventListener('scroll', onScroll, { passive: true })
  scroller.addEventListener('pointerdown', onPointerDown, { passive: true })
  scroller.addEventListener('wheel', onWheel, { passive: true })
  win?.addEventListener('pointerup', onPointerUp, { passive: true })
  win?.addEventListener('pointercancel', onPointerUp, { passive: true })
  // 按键要挂在文档上（CodeMirror 只在编辑器聚焦时收键，滚动条拖拽时焦点可能在别处）
  ;(doc as Document | null)?.addEventListener?.('keydown', onKeyDown)
  scroller.addEventListener('touchstart', onTouchStart, { passive: true })
  scroller.addEventListener('touchmove', onTouchMove, { passive: true })

  return () => {
    disposed = true
    stop()
    ro?.disconnect()
    scroller.removeEventListener('scroll', onScroll)
    scroller.removeEventListener('pointerdown', onPointerDown)
    scroller.removeEventListener('wheel', onWheel)
    win?.removeEventListener('pointerup', onPointerUp)
    win?.removeEventListener('pointercancel', onPointerUp)
    ;(doc as Document | null)?.removeEventListener?.('keydown', onKeyDown)
    scroller.removeEventListener('touchstart', onTouchStart)
    scroller.removeEventListener('touchmove', onTouchMove)
  }
}
