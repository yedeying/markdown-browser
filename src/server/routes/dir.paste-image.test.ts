import { test, expect, beforeEach, afterEach } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdtempSync, mkdirSync, rmSync, readFileSync, existsSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { createDirRouter } from './dir.ts'
import { treeCache } from '../tree-cache.ts'

let base: string
let app: ReturnType<typeof createDirRouter>['app']
let watcher: ReturnType<typeof createDirRouter>['watcher']

beforeEach(() => {
  treeCache.clear()
  base = mkdtempSync(join(tmpdir(), 'vmd-paste-img-'))
  mkdirSync(join(base, 'docs', 'guide'), { recursive: true })
  const router = createDirRouter(base, join(base, '__dist__'), null)
  app = router.app
  watcher = router.watcher
})

afterEach(() => {
  watcher.close()
  treeCache.clear()
  rmSync(base, { recursive: true, force: true })
})

test('POST /api/fs/paste-image stores hashed image in sibling assets/ subdir and is idempotent', async () => {
  const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4])
  const expectedHash = createHash('sha256').update(pngBytes).digest('hex').slice(0, 16)

  const res = await app.request('/api/fs/paste-image', {
    method: 'POST',
    headers: {
      'Content-Type': 'image/png',
      'X-Vmd-Source-Path': encodeURIComponent('docs/guide/intro.md'),
    },
    body: pngBytes,
  })
  expect(res.status).toBe(200)
  const body = await res.json() as { ok: boolean; path: string; relativePath: string; hash: string }
  expect(body).toEqual({
    ok: true,
    path: `docs/guide/assets/${expectedHash}.png`,
    relativePath: `./assets/${expectedHash}.png`,
    hash: expectedHash,
  })

  const diskPath = join(base, 'docs', 'guide', 'assets', `${expectedHash}.png`)
  expect(existsSync(diskPath)).toBe(true)
  expect(Buffer.from(readFileSync(diskPath))).toEqual(Buffer.from(pngBytes))

  // Pasting identical bytes again deduplicates under the same hash path with 200
  const second = await app.request('/api/fs/paste-image', {
    method: 'POST',
    headers: {
      'Content-Type': 'image/png',
      'X-Vmd-Source-Path': encodeURIComponent('docs/guide/intro.md'),
    },
    body: pngBytes,
  })
  expect(second.status).toBe(200)
  expect(await second.json()).toEqual(body)
})

test('POST /api/fs/paste-image for root markdown writes to top-level assets/ subdir', async () => {
  const jpgBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 9, 8, 7])
  const expectedHash = createHash('sha256').update(jpgBytes).digest('hex').slice(0, 16)

  const res = await app.request('/api/fs/paste-image', {
    method: 'POST',
    headers: {
      'Content-Type': 'image/jpeg',
      'X-Vmd-Source-Path': encodeURIComponent('README.md'),
    },
    body: jpgBytes,
  })
  expect(res.status).toBe(200)
  expect(await res.json()).toEqual({
    ok: true,
    path: `assets/${expectedHash}.jpg`,
    relativePath: `./assets/${expectedHash}.jpg`,
    hash: expectedHash,
  })
  expect(existsSync(join(base, 'assets', `${expectedHash}.jpg`))).toBe(true)
})

test('POST /api/fs/paste-image rejects traversal, non-image MIME, empty body, and readonly mount', async () => {
  const bytes = new Uint8Array([1, 2, 3])

  const traversal = await app.request('/api/fs/paste-image', {
    method: 'POST',
    headers: {
      'Content-Type': 'image/png',
      'X-Vmd-Source-Path': encodeURIComponent('../evil.md'),
    },
    body: bytes,
  })
  expect(traversal.status).toBe(400)

  const badMime = await app.request('/api/fs/paste-image', {
    method: 'POST',
    headers: {
      'Content-Type': 'text/plain',
      'X-Vmd-Source-Path': encodeURIComponent('docs/guide/intro.md'),
    },
    body: bytes,
  })
  expect(badMime.status).toBe(400)

  const empty = await app.request('/api/fs/paste-image', {
    method: 'POST',
    headers: {
      'Content-Type': 'image/png',
      'X-Vmd-Source-Path': encodeURIComponent('docs/guide/intro.md'),
    },
    body: new Uint8Array(0),
  })
  expect(empty.status).toBe(400)

  const roRouter = createDirRouter(base, join(base, '__dist__'), null, { readonly: true })
  try {
    const roRes = await roRouter.app.request('/api/fs/paste-image', {
      method: 'POST',
      headers: {
        'Content-Type': 'image/png',
        'X-Vmd-Source-Path': encodeURIComponent('docs/guide/intro.md'),
      },
      body: bytes,
    })
    expect(roRes.status).toBe(403)
  } finally {
    roRouter.watcher.close()
  }
})
