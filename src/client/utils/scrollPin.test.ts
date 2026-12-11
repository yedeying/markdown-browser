import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { stickyScrollToEnd } from './scrollPin.js'

/**
 * bun test 无 DOM，这里用最小假对象验证贴底逻辑：
 * 滚动容器 + 一个可派发事件的最小 window。
 */
function fakeWindow() {
  const listeners: Record<string, Array<(e: any) => void>> = {}
  return {
    addEventListener: (type: string, fn: (e: any) => void) => {
      ;(listeners[type] ||= []).push(fn)
    },
    removeEventListener: (type: string, fn: (e: any) => void) => {
      const arr = listeners[type]
      const i = arr ? arr.indexOf(fn) : -1
      if (i >= 0) arr!.splice(i, 1)
    },
    dispatch: (type: string, e: any = {}) => (listeners[type] || []).forEach((fn) => fn(e)),
    count: () => Object.values(listeners).flat().length,
  }
}

function fakeScroller(init: {
  scrollHeight: number
  clientHeight: number
  clientWidth?: number
  scrollbarWidth?: number
  scrollTop?: number
}) {
  const win = fakeWindow()
  const listeners: Record<string, Array<(e: any) => void>> = {}
  const clientWidth = init.clientWidth ?? 600
  const scrollbarWidth = init.scrollbarWidth ?? 15
  let scrollTop = init.scrollTop ?? 0
  const fire = (type: string, e: any = {}) => (listeners[type] || []).forEach((fn) => fn(e))

  const el = {
    scrollHeight: init.scrollHeight,
    clientHeight: init.clientHeight,
    offsetWidth: clientWidth + scrollbarWidth,
    clientWidth,
    ownerDocument: { defaultView: win, addEventListener: () => {}, removeEventListener: () => {} },
    // ResizeObserver 兜底会查找内容元素；bun test 无 ResizeObserver，返回 null 即可
    querySelector: () => null,
    firstElementChild: null,
    get scrollTop() {
      return scrollTop
    },
    set scrollTop(v: number) {
      const max = el.scrollHeight - el.clientHeight
      const next = Math.max(0, Math.min(v, max))
      if (next === scrollTop) return
      scrollTop = next
      fire('scroll')
    },
    getBoundingClientRect: () => ({
      left: 0,
      right: clientWidth + scrollbarWidth,
      top: 0,
      bottom: init.clientHeight,
    }),
    addEventListener: (type: string, fn: (e: any) => void) => {
      ;(listeners[type] ||= []).push(fn)
    },
    removeEventListener: (type: string, fn: (e: any) => void) => {
      const arr = listeners[type]
      const i = arr ? arr.indexOf(fn) : -1
      if (i >= 0) arr!.splice(i, 1)
    },
    fire,
    grow: (px: number) => {
      el.scrollHeight += px
    },
    win,
    listenerCount: () => Object.values(listeners).flat().length + win.count(),
  }
  return el
}

let rafQueue: Array<{ id: number; fn: FrameRequestCallback }> = []
let rafId = 0
const realRaf = globalThis.requestAnimationFrame
const realCaf = globalThis.cancelAnimationFrame

beforeEach(() => {
  rafQueue = []
  rafId = 0
  globalThis.requestAnimationFrame = ((fn: FrameRequestCallback) => {
    rafQueue.push({ id: ++rafId, fn })
    return rafId
  }) as typeof requestAnimationFrame
  globalThis.cancelAnimationFrame = ((id: number) => {
    rafQueue = rafQueue.filter((item) => item.id !== id)
  }) as typeof cancelAnimationFrame
})

afterEach(() => {
  globalThis.requestAnimationFrame = realRaf
  globalThis.cancelAnimationFrame = realCaf
})

/** 连续跑若干帧，执行队列里的回调 */
function flushFrames(n = 60) {
  for (let i = 0; i < n && rafQueue.length; i++) {
    const batch = rafQueue.splice(0)
    batch.forEach(({ fn }) => fn(performance.now()))
  }
}

const asEl = (sc: ReturnType<typeof fakeScroller>) => sc as unknown as HTMLElement

describe('stickyScrollToEnd', () => {
  test('滚到当时的底部后，内容继续变高也保持贴底直到收敛', () => {
    const sc = fakeScroller({ scrollHeight: 10_000, clientHeight: 500 })
    const cleanup = stickyScrollToEnd(asEl(sc), { stableFrames: 2 })
    sc.scrollTop = 9500 // 用户滚到当时的底部
    flushFrames(2)
    expect(sc.scrollTop).toBe(9500)

    sc.grow(4000) // CodeMirror 测量补齐：max 变为 13500
    flushFrames(4)
    expect(sc.scrollTop).toBe(13_500)
    cleanup()
  })

  test('中途停下不吸附', () => {
    const sc = fakeScroller({ scrollHeight: 10_000, clientHeight: 500 })
    const cleanup = stickyScrollToEnd(asEl(sc), { stableFrames: 2 })
    sc.scrollTop = 4000
    flushFrames(6)
    sc.grow(3000)
    flushFrames(6)
    expect(sc.scrollTop).toBe(4000)
    cleanup()
  })

  test('贴底后用户往回滚，立即停止吸附', () => {
    const sc = fakeScroller({ scrollHeight: 10_000, clientHeight: 500 })
    const cleanup = stickyScrollToEnd(asEl(sc), { stableFrames: 8, maxFrames: 500 })
    sc.scrollTop = 9500
    flushFrames(2)
    sc.fire('wheel', { deltaY: -120 }) // 用户向上滚轮
    sc.scrollTop = 6000
    flushFrames(6)
    sc.grow(3000)
    flushFrames(6)
    expect(sc.scrollTop).toBe(6000)
    cleanup()
  })

  test('向上滚轮会停止贴底', () => {
    const sc = fakeScroller({ scrollHeight: 10_000, clientHeight: 500 })
    const cleanup = stickyScrollToEnd(asEl(sc), { stableFrames: 8, maxFrames: 500 })
    sc.scrollTop = 9500
    flushFrames(1)
    sc.fire('wheel', { deltaY: -120 })
    sc.scrollTop = 7000
    flushFrames(6)
    sc.grow(3000)
    flushFrames(6)
    expect(sc.scrollTop).toBe(7000)
    cleanup()
  })

  test('到底后向上滚一点、随后高度变化也不被拽回末尾', () => {
    const sc = fakeScroller({ scrollHeight: 10_000, clientHeight: 500 })
    const cleanup = stickyScrollToEnd(asEl(sc), { stableFrames: 2, maxFrames: 500 })
    sc.scrollTop = 9500 // 到底
    flushFrames(3)
    expect(sc.scrollTop).toBe(9500)

    sc.fire('wheel', { deltaY: -120 }) // 用户向上滚
    sc.scrollTop = 9000
    flushFrames(2)
    sc.grow(3000) // CodeMirror 继续测量，高度又变
    flushFrames(6)
    expect(sc.scrollTop).toBe(9000)
    cleanup()
  })

  test('在滚动条轨道底部松手会补到真实末尾', () => {
    const sc = fakeScroller({ scrollHeight: 12_000, clientHeight: 500 })
    const cleanup = stickyScrollToEnd(asEl(sc), { stableFrames: 2 })
    sc.scrollTop = 9500 // 原生拖动停在旧上限附近

    const rect = sc.getBoundingClientRect()
    const stripX = rect.right - 3
    sc.fire('pointerdown', { clientX: stripX, clientY: 20, pointerId: 1 })
    sc.win.dispatch('pointerup', { clientX: stripX, clientY: rect.bottom - 1, pointerId: 1 })
    flushFrames(4)
    expect(sc.scrollTop).toBe(11_500)
    cleanup()
  })

  test('在滚动条条带中部松手不补底', () => {
    const sc = fakeScroller({ scrollHeight: 12_000, clientHeight: 500 })
    const cleanup = stickyScrollToEnd(asEl(sc), { stableFrames: 2 })
    sc.scrollTop = 9500
    const rect = sc.getBoundingClientRect()
    const stripX = rect.right - 3
    sc.fire('pointerdown', { clientX: stripX, clientY: 20, pointerId: 1 })
    sc.win.dispatch('pointerup', { clientX: stripX, clientY: rect.bottom - 100, pointerId: 1 })
    flushFrames(4)
    expect(sc.scrollTop).toBe(9500)
    cleanup()
  })

  test('清理后不再修改滚动位置并解绑监听', () => {
    const sc = fakeScroller({ scrollHeight: 10_000, clientHeight: 500 })
    const cleanup = stickyScrollToEnd(asEl(sc), { stableFrames: 2 })
    sc.scrollTop = 9500
    flushFrames(2)
    cleanup()
    expect(sc.listenerCount()).toBe(0)
    sc.grow(4000)
    flushFrames(6)
    expect(sc.scrollTop).toBe(9500)
  })
})
