import { afterEach, beforeEach, expect, test } from 'bun:test'
import { h, render } from 'preact'
import { act } from 'preact/test-utils'
import { Window } from 'happy-dom'
import { useSSE } from './useSSE.js'

class MockEventSource {
  static instances: MockEventSource[] = []
  url: string
  closed = false
  onopen: ((ev: Event) => void) | null = null
  onmessage: ((ev: MessageEvent) => void) | null = null
  onerror: ((ev: Event) => void) | null = null

  constructor(url: string) {
    this.url = url
    MockEventSource.instances.push(this)
  }

  close() {
    this.closed = true
  }

  triggerOpen() {
    this.onopen?.(new Event('open'))
  }

  triggerError() {
    this.onerror?.(new Event('error'))
  }
}

let dom: Window
let container: HTMLElement
let visibility: DocumentVisibilityState
let latestConnected = false
let reconnectCount = 0
const realEventSource = (globalThis as { EventSource?: typeof EventSource }).EventSource

function setVisibility(next: DocumentVisibilityState) {
  visibility = next
  dom.document.dispatchEvent(new dom.Event('visibilitychange') as unknown as Event)
}

function Harness() {
  latestConnected = useSSE(
    '/api/watch?clientId=test',
    () => {},
    () => {
      reconnectCount++
    },
  )
  return null
}

beforeEach(() => {
  MockEventSource.instances = []
  visibility = 'visible'
  latestConnected = false
  reconnectCount = 0

  dom = new Window()
  Object.defineProperty(dom.document, 'visibilityState', {
    configurable: true,
    get: () => visibility,
  })
  ;(globalThis as unknown as { window: Window }).window = dom
  ;(globalThis as unknown as { document: Document }).document = dom.document as unknown as Document
  ;(globalThis as unknown as { EventSource: typeof MockEventSource }).EventSource = MockEventSource
  container = dom.document.createElement('div') as unknown as HTMLElement
  dom.document.body.appendChild(container)
})

afterEach(() => {
  act(() => render(null, container))
  dom.close()
  if (realEventSource) {
    ;(globalThis as unknown as { EventSource: typeof EventSource }).EventSource = realEventSource
  } else {
    delete (globalThis as Partial<typeof globalThis>).EventSource
  }
  delete (globalThis as Partial<typeof globalThis>).document
  delete (globalThis as Partial<typeof globalThis>).window
})

test('does not open EventSource while tab is hidden, then connects when visible', async () => {
  visibility = 'hidden'
  await act(async () => {
    render(h(Harness, {}), container)
  })
  expect(MockEventSource.instances).toHaveLength(0)
  expect(latestConnected).toBe(false)

  await act(async () => {
    setVisibility('visible')
  })
  expect(MockEventSource.instances).toHaveLength(1)

  await act(async () => {
    MockEventSource.instances[0].triggerOpen()
  })
  expect(latestConnected).toBe(true)
  expect(reconnectCount).toBe(0)
})

test('closes EventSource when tab hides and reconnects with onReconnect when visible again', async () => {
  await act(async () => {
    render(h(Harness, {}), container)
  })
  expect(MockEventSource.instances).toHaveLength(1)
  const first = MockEventSource.instances[0]

  await act(async () => {
    first.triggerOpen()
  })
  expect(latestConnected).toBe(true)

  await act(async () => {
    setVisibility('hidden')
  })
  expect(first.closed).toBe(true)
  expect(latestConnected).toBe(false)

  await act(async () => {
    setVisibility('visible')
  })
  expect(MockEventSource.instances).toHaveLength(2)
  const second = MockEventSource.instances[1]
  expect(second.closed).toBe(false)

  await act(async () => {
    second.triggerOpen()
  })
  expect(latestConnected).toBe(true)
  expect(reconnectCount).toBe(1)
})

test('beforeunload and pagehide close EventSource without retry timer, and pageshow reconnects', async () => {
  const realSetTimeout = globalThis.setTimeout
  const retryDelays: number[] = []
  globalThis.setTimeout = ((fn: TimerHandler, delay?: number, ...args: unknown[]) => {
    if (delay === 3000) retryDelays.push(delay)
    return realSetTimeout(fn, delay, ...args)
  }) as typeof setTimeout

  try {
    await act(async () => {
      render(h(Harness, {}), container)
    })
    expect(MockEventSource.instances).toHaveLength(1)
    const first = MockEventSource.instances[0]
    await act(async () => {
      first.triggerOpen()
    })

    // Simulate browser aborting stream during beforeunload
    await act(async () => {
      dom.dispatchEvent(new dom.Event('beforeunload') as unknown as Event)
      first.triggerError()
    })
    expect(first.closed).toBe(true)
    expect(latestConnected).toBe(false)
    expect(retryDelays).toEqual([])

    // Returning via pageshow (e.g. bfcache / cancelled unload) reconnects
    await act(async () => {
      dom.dispatchEvent(new dom.Event('pageshow') as unknown as Event)
    })
    expect(MockEventSource.instances).toHaveLength(2)
    const second = MockEventSource.instances[1]
    await act(async () => {
      second.triggerOpen()
    })
    expect(latestConnected).toBe(true)

    // pagehide also closes immediately without scheduling a retry
    await act(async () => {
      dom.dispatchEvent(new dom.Event('pagehide') as unknown as Event)
      second.triggerError()
    })
    expect(second.closed).toBe(true)
    expect(latestConnected).toBe(false)
    expect(retryDelays).toEqual([])
  } finally {
    globalThis.setTimeout = realSetTimeout
  }
})
