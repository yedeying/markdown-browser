import { test, expect, beforeEach, afterEach } from 'bun:test'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { unzipSync } from 'fflate'
import sharp from 'sharp'
import { createDirRouter } from './routes/dir.ts'
import { createSingleRouter } from './routes/single.ts'
import { decodeTextBuffer } from './decodeText.ts'
import { parseBytesRangeStrict } from './http-range.ts'
import { normalizeWidthParam, transformImage } from './image-transform.ts'
import { createDirWatcher } from './watcher.ts'
import { TreeCache } from './tree-cache.ts'
import { treeCache } from './tree-cache.ts'
import { MAX_FILE_SIZE } from './upload-sessions.ts'

let base: string
let distDir: string
let router: ReturnType<typeof createDirRouter>
let app: ReturnType<typeof createDirRouter>['app']

beforeEach(() => {
  treeCache.clear()
  base = mkdtempSync(join(tmpdir(), 'vmd-p1-'))
  distDir = mkdtempSync(join(tmpdir(), 'vmd-p1-dist-'))
  mkdirSync(join(base, 'media'), { recursive: true })
  writeFileSync(join(distDir, 'index.html'), '<!doctype html><html><head></head><body>ok</body></html>')
  writeFileSync(join(base, 'media', 'clip.mp4'), Uint8Array.from([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]))
  writeFileSync(join(base, 'media', 'note.md'), '# hello\n')

  router = createDirRouter(base, distDir, null)
  app = router.app
})

afterEach(() => {
  router.watcher.close()
  treeCache.clear()
  rmSync(base, { recursive: true, force: true })
  rmSync(distDir, { recursive: true, force: true })
})

test('HTTP Range returns 206 for valid ranges and 416 for unsatisfiable ranges across dir/single/share', async () => {
  expect(parseBytesRangeStrict('bytes=999-1000', 10)).toEqual({ kind: 'unsatisfiable' })
  expect(parseBytesRangeStrict(undefined, 10)).toEqual({ kind: 'none' })

  // dir 模式 206 & 416
  const ok206 = await app.request('/api/asset/media/clip.mp4', { headers: { Range: 'bytes=0-3' } })
  expect(ok206.status).toBe(206)
  expect(ok206.headers.get('content-range')).toBe('bytes 0-3/10')
  expect(new Uint8Array(await ok206.arrayBuffer())).toEqual(Uint8Array.from([0, 1, 2, 3]))

  const bad416 = await app.request('/api/asset/media/clip.mp4', { headers: { Range: 'bytes=50-60' } })
  expect(bad416.status).toBe(416)
  expect(bad416.headers.get('content-range')).toBe('bytes */10')

  // single 模式视频 Range 206
  const singleRouter = createSingleRouter(join(base, 'media', 'note.md'), distDir, null)
  try {
    const s206 = await singleRouter.app.request('/api/asset/clip.mp4', { headers: { Range: 'bytes=2-5' } })
    expect(s206.status).toBe(206)
    expect(new Uint8Array(await s206.arrayBuffer())).toEqual(Uint8Array.from([2, 3, 4, 5]))
  } finally {
    singleRouter.watcher.close()
  }

  // share 模式视频 Range 206
  const shareCreate = await app.request('/api/share', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path: 'media', type: 'folder', ttl: null }),
  })
  const { token } = await shareCreate.json() as { token: string }
  const sh206 = await app.request(`/share/${token}/api/asset/clip.mp4`, { headers: { Range: 'bytes=4-7' } })
  expect(sh206.status).toBe(206)
  expect(new Uint8Array(await sh206.arrayBuffer())).toEqual(Uint8Array.from([4, 5, 6, 7]))
})

test('streaming ZIP download packs multiple files and unzips cleanly', async () => {
  const res = await app.request('/api/download/zip', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ paths: ['media'] }),
  })
  expect(res.status).toBe(200)
  const buf = new Uint8Array(await res.arrayBuffer())
  const files = unzipSync(buf)
  expect(Object.keys(files).sort()).toEqual(['media/clip.mp4', 'media/note.md'])
  expect(files['media/clip.mp4']).toEqual(Uint8Array.from([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]))
  expect(new TextDecoder().decode(files['media/note.md'])).toBe('# hello\n')
})

test('decodeTextBuffer handles odd-length UTF-16 BE without trailing NUL byte', () => {
  // BOM FE FF + 'A' (00 41) + trailing stray byte 0x99
  const buf = Buffer.from([0xfe, 0xff, 0x00, 0x41, 0x99])
  expect(decodeTextBuffer(buf)).toBe('A')
})

test('upload endpoint rejects oversized declared Content-Length with 413 before buffering', async () => {
  const res = await app.request('/api/fs/upload', {
    method: 'POST',
    headers: {
      'X-Vmd-Upload-Path': encodeURIComponent('media/huge.bin'),
      'Content-Length': String(MAX_FILE_SIZE + 1024),
    },
    body: new Uint8Array([1, 2, 3]),
  })
  expect(res.status).toBe(413)
})

test('image-transform preserves cached dimensions and buckets width param', async () => {
  expect(normalizeWidthParam('333')).toBe(400)
  expect(normalizeWidthParam('800')).toBe(800)

  const png = await sharp({ create: { width: 640, height: 320, channels: 3, background: '#224466' } })
    .png()
    .toBuffer()
  const r1 = await transformImage({ data: png, ext: '.png', fmt: 'webp', maxWidth: 320 })
  const r2 = await transformImage({ data: png, ext: '.png', fmt: 'webp', maxWidth: 320 })
  expect(r1.info.width).toBe(320)
  expect(r1.info.height).toBe(160)
  // 缓存命中同样返回真实尺寸，而不是 0x0
  expect(r2.info.width).toBe(320)
  expect(r2.info.height).toBe(160)
})

test('watcher handles same-clientId reconnect race, async write rejection, orphan sync cleanup, and onClose', async () => {
  mkdirSync(join(base, 'a', 'b'), { recursive: true })
  const w = createDirWatcher(base, { graceMs: 60 })
  let closeCalled = 0
  w.onClose?.(() => { closeCalled++ })

  try {
    const oldWriter = () => {}
    const newWriter = () => {}

    // 模拟刷新重连竞态：新连接先 addClient，旧连接随后 removeClient
    w.addClient(oldWriter, 'tab-1')
    w.syncWatched('tab-1', ['a/b'])
    expect(w.activeCount()).toBe(3)

    w.addClient(newWriter, 'tab-1')
    w.removeClient(oldWriter, 'tab-1')
    await new Promise((r) => setTimeout(r, 100))
    // 新连接仍活着，监听不能被旧连接宽限器误删
    expect(w.activeCount()).toBe(3)

    // 异步写拒绝的 writer 应被自动移除，并在宽限期后清空监听
    const failingWriter = () => Promise.reject(new Error('closed'))
    w.removeClient(newWriter, 'tab-1')
    w.addClient(failingWriter, 'tab-2')
    w.notifyTreeChange('a/b')
    await new Promise((r) => setTimeout(r, 120))
    expect(w.activeCount()).toBe(0)
  } finally {
    w.close()
  }
  expect(closeCalled).toBe(1)
})

test('TreeCache enforces maxTotalNodes bound', () => {
  const tc = new TreeCache(50, 60_000, 10)
  const makeNodes = (prefix: string, count: number) =>
    Array.from({ length: count }, (_, i) => ({
      name: `${prefix}-${i}.md`,
      type: 'file' as const,
      path: `${prefix}-${i}.md`,
    }))

  tc.set('s', 'd1', makeNodes('a', 4))
  tc.set('s', 'd2', makeNodes('b', 4))
  expect(tc.size()).toBe(2)
  // 再写入 4 个节点后总数 12 > 10，应淘汰最老的 d1
  tc.set('s', 'd3', makeNodes('c', 4))
  expect(tc.get('s', 'd1')).toBeNull()
  expect(tc.get('s', 'd2')).not.toBeNull()
  expect(tc.get('s', 'd3')).not.toBeNull()
})
