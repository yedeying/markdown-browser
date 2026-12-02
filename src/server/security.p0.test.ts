import { test, expect, beforeEach, afterEach } from 'bun:test'
import { Hono } from 'hono'
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  existsSync,
  rmSync,
  symlinkSync,
} from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { createDirRouter } from './routes/dir.ts'
import { createSingleRouter } from './routes/single.ts'
import { registerPluginRoutes } from './plugins.ts'
import {
  createAuthRoutes,
  createAuthMiddleware,
  generateSigningKey,
  sanitizeReturnTo,
  verifySessionToken,
  _resetRateLimitForTest,
} from './auth.ts'
import { treeCache } from './tree-cache.ts'
import type { AuthConfig } from '../types.ts'

let base: string
let sibling: string
let outside: string
let distDir: string
let router: ReturnType<typeof createDirRouter>
let app: ReturnType<typeof createDirRouter>['app']

beforeEach(() => {
  treeCache.clear()
  _resetRateLimitForTest()
  base = mkdtempSync(join(tmpdir(), 'vmd-sec-'))
  sibling = `${base}-private`
  outside = mkdtempSync(join(tmpdir(), 'vmd-sec-out-'))
  distDir = mkdtempSync(join(tmpdir(), 'vmd-sec-dist-'))

  mkdirSync(sibling, { recursive: true })
  mkdirSync(join(base, 'docs'), { recursive: true })
  mkdirSync(join(base, 'site'), { recursive: true })
  writeFileSync(join(distDir, 'index.html'), '<!doctype html><html><head></head><body>ok</body></html>')
  writeFileSync(join(base, 'docs', 'readme.md'), '# hello\n![pic](pic.png)\n')
  writeFileSync(join(base, 'docs', 'pic.png'), Uint8Array.from([137, 80, 78, 71]))
  writeFileSync(join(base, 'docs', '.env'), 'SECRET_TOKEN=top-secret')
  writeFileSync(join(base, 'docs', 'other.json'), '{"secret":true}')
  writeFileSync(join(base, 'xss.svg'), '<svg onload="alert(1)"></svg>')
  writeFileSync(join(base, 'site', 'index.html'), '<h1>site</h1>')
  writeFileSync(join(sibling, 'secret.txt'), 'SIBLING-SECRET')
  writeFileSync(join(outside, 'external.txt'), 'OUTSIDE-SECRET')

  router = createDirRouter(base, distDir, null)
  app = router.app
})

afterEach(() => {
  router.watcher.close()
  treeCache.clear()
  _resetRateLimitForTest()
  rmSync(base, { recursive: true, force: true })
  rmSync(sibling, { recursive: true, force: true })
  rmSync(outside, { recursive: true, force: true })
  rmSync(distDir, { recursive: true, force: true })
})

// ============================================================
// 1. 分片上传安全：uploadId 穿越 & meta.json 篡改 & 不覆盖目录
// ============================================================

test('DELETE /api/fs/upload/session rejects path traversal uploadId without touching outside dirs', async () => {
  const res = await app.request('/api/fs/upload/session', {
    method: 'DELETE',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ uploadId: `../../${outside.split('/').pop()}` }),
  })
  expect(res.status).toBe(400)
  expect(existsSync(join(outside, 'external.txt'))).toBe(true)

  const res2 = await app.request('/api/fs/upload/session', {
    method: 'DELETE',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ uploadId: '../docs' }),
  })
  expect(res2.status).toBe(400)
  expect(existsSync(join(base, 'docs', 'readme.md'))).toBe(true)
})

test('completeUploadSession re-validates tampered meta.json path and blocks escape', async () => {
  const payload = new TextEncoder().encode('evil-data')
  const init = await app.request('/api/fs/upload/init', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path: 'docs/ok.txt', size: payload.byteLength }),
  })
  expect(init.status).toBe(200)
  const { uploadId } = await init.json() as { uploadId: string }

  const chunk = await app.request(`/api/fs/upload/chunk?uploadId=${uploadId}&index=0`, {
    method: 'PUT',
    body: payload,
  })
  expect(chunk.status).toBe(200)

  // 模拟磁盘 meta.json 被篡改为越界路径
  const metaFile = join(base, '.vmd-upload', uploadId, 'meta.json')
  const meta = JSON.parse(readFileSync(metaFile, 'utf8'))
  meta.path = '../escaped-pwn.txt'
  writeFileSync(metaFile, JSON.stringify(meta))

  const done = await app.request('/api/fs/upload/complete', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ uploadId }),
  })
  expect(done.status).toBeGreaterThanOrEqual(400)
  expect(existsSync(join(base, '..', 'escaped-pwn.txt'))).toBe(false)
})

test('small upload refuses to overwrite an existing directory even with overwrite=1', async () => {
  const res = await app.request('/api/fs/upload', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/octet-stream',
      'X-Vmd-Upload-Path': encodeURIComponent('docs'),
      'X-Vmd-Upload-Overwrite': '1',
    },
    body: new TextEncoder().encode('overwrite-dir'),
  })
  expect(res.status).toBe(400)
  expect(existsSync(join(base, 'docs', 'readme.md'))).toBe(true)
})

// ============================================================
// 2. 路径安全：兄弟目录前缀、符号链接逃逸、悬空软链、根目录自删、rename ..
// ============================================================

test('sibling prefix directory cannot be accessed via any read/write/asset endpoint', async () => {
  const siblingRel = `../${sibling.split('/').pop()}/secret.txt`
  const encoded = encodeURIComponent(siblingRel)

  expect((await app.request(`/api/files?path=${encodeURIComponent(`../${sibling.split('/').pop()}`)}`)).status).toBe(403)
  expect((await app.request(`/api/stat?path=${encoded}`)).status).toBe(403)
  expect((await app.request(`/api/file/${encoded}`)).status).toBe(403)
  expect((await app.request(`/api/asset/${encoded}`)).status).toBe(403)
  expect((await app.request(`/api/save/${encoded}`, { method: 'POST', body: 'pwn' })).status).toBe(403)
  expect(readFileSync(join(sibling, 'secret.txt'), 'utf8')).toBe('SIBLING-SECRET')

  // single 模式同样防护兄弟目录前缀
  const singleRouter = createSingleRouter(join(base, 'docs', 'readme.md'), distDir, null)
  try {
    const singleSibling = mkdtempSync(join(base, 'docs-extra-'))
    writeFileSync(join(singleSibling, 'leak.png'), 'LEAK')
    const relToSingleSibling = `../${singleSibling.split('/').pop()}/leak.png`
    const sRes = await singleRouter.app.request(`/api/asset/${encodeURIComponent(relToSingleSibling)}`)
    expect(sRes.status).toBe(403)
  } finally {
    singleRouter.watcher.close()
  }
})

test('symlink pointing outside basePath is blocked for read, download, zip, and dangling symlink write', async () => {
  symlinkSync(join(outside, 'external.txt'), join(base, 'link-out.txt'))
  symlinkSync(join(outside, 'new-created-outside.txt'), join(base, 'dangling-out.md'))

  // 循环软链目录
  mkdirSync(join(base, 'loopdir'), { recursive: true })
  writeFileSync(join(base, 'loopdir', 'a.txt'), 'ok')
  symlinkSync(join(base, 'loopdir'), join(base, 'loopdir', 'self'))

  expect((await app.request('/api/file/link-out.txt')).status).toBe(403)
  expect((await app.request('/api/download/link-out.txt')).status).toBe(403)
  expect((await app.request('/api/download/zip', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ paths: ['link-out.txt'] }),
  })).status).toBe(403)

  // 悬空软链写文件必须拒绝且外部不能生成文件
  const writeDangling = await app.request('/api/save/dangling-out.md', {
    method: 'POST',
    body: 'should-not-write-outside',
  })
  expect(writeDangling.status).toBe(403)
  expect(existsSync(join(outside, 'new-created-outside.txt'))).toBe(false)

  // 循环软链打包不会栈溢出
  const loopZip = await app.request('/api/download/zip', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ paths: ['loopdir'] }),
  })
  expect(loopZip.status).toBe(200)
})

test('DELETE /api/fs/delete refuses root self-deletion and rename rejects ".."', async () => {
  for (const dangerous of ['', '.', './']) {
    const res = await app.request('/api/fs/delete', {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ paths: [dangerous] }),
    })
    expect(res.status).toBeGreaterThanOrEqual(400)
    expect(existsSync(join(base, 'docs', 'readme.md'))).toBe(true)
  }

  const renameDotDot = await app.request('/api/fs/rename', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path: 'docs/readme.md', newName: '..' }),
  })
  expect(renameDotDot.status).toBe(400)
  expect(existsSync(join(base, 'docs', 'readme.md'))).toBe(true)

  // 包含保留文件的父目录也禁止删除
  mkdirSync(join(base, 'holder'), { recursive: true })
  writeFileSync(join(base, 'holder', '.vmd-config.json'), '{}')
  const delHolder = await app.request('/api/fs/delete', {
    method: 'DELETE',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ paths: ['holder'] }),
  })
  expect(delHolder.status).toBe(403)
  expect(existsSync(join(base, 'holder', '.vmd-config.json'))).toBe(true)
})

// ============================================================
// 3. 分享边界、原型链绕过、脚本注入与 readonly 挂载
// ============================================================

test('share creation validates path/type, prevents prototype lookup, and restricts single-file asset scope', async () => {
  // 拒绝越界分享
  const badShare = await app.request('/api/share', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path: '../outside', type: 'folder', ttl: null }),
  })
  expect(badShare.status).toBe(403)

  // 原型链键不能绕过
  expect((await app.request('/share/toString')).status).toBe(410)
  expect((await app.request('/share/constructor')).status).toBe(410)

  // 单文件 Markdown 分享：允许相对图片，但严禁读取同目录 .env / json / 其他敏感文件
  const createMd = await app.request('/api/share', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path: 'docs/readme.md', type: 'file', ttl: null }),
  })
  expect(createMd.status).toBe(200)
  const { token: mdToken } = await createMd.json() as { token: string }

  expect((await app.request(`/share/${mdToken}/api/asset/pic.png`)).status).toBe(200)
  expect((await app.request(`/share/${mdToken}/api/asset/.env`)).status).toBe(403)
  expect((await app.request(`/share/${mdToken}/api/asset/other.json`)).status).toBe(403)

  // 单文件非 Markdown 分享：只允许访问自身，拒绝同目录其他文件
  const createJson = await app.request('/api/share', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path: 'docs/other.json', type: 'file', ttl: null }),
  })
  const { token: jsonToken } = await createJson.json() as { token: string }
  expect((await app.request(`/share/${jsonToken}/api/asset/pic.png`)).status).toBe(403)
})

test('multi-mount prefix appears in share URL and readonly mount blocks all mutations', async () => {
  const roRouter = createDirRouter(base, distDir, null, { readonly: true, mountPrefix: '/m/docs' })
  try {
    expect((await roRouter.app.request('/api/save/docs/readme.md', { method: 'POST', body: 'x' })).status).toBe(403)
    expect((await roRouter.app.request('/api/fs/touch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: 'new.md' }),
    })).status).toBe(403)
    expect((await roRouter.app.request('/api/fs/delete', {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ paths: ['docs/readme.md'] }),
    })).status).toBe(403)

    const shareRes = await roRouter.app.request('/api/share', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: 'docs', type: 'folder', ttl: null }),
    })
    expect(shareRes.status).toBe(200)
    const { url } = await shareRes.json() as { url: string }
    expect(url).toContain('/m/docs/share/')
  } finally {
    roRouter.watcher.close()
  }
})

// ============================================================
// 4. 静态资源与 /site 响应头沙箱、grep 选项注入、CSRF、认证与插件鉴权
// ============================================================

test('SVG assets and /site HTML enforce sandbox CSP and nosniff headers', async () => {
  const svgRes = await app.request('/api/asset/xss.svg')
  expect(svgRes.status).toBe(200)
  expect(svgRes.headers.get('x-content-type-options')).toBe('nosniff')
  expect(svgRes.headers.get('content-security-policy')).toContain('sandbox')

  const siteRes = await app.request('/site/site/index.html')
  expect(siteRes.status).toBe(200)
  expect(siteRes.headers.get('x-content-type-options')).toBe('nosniff')
  const csp = siteRes.headers.get('content-security-policy') || ''
  expect(csp).toContain('sandbox')
  expect(csp).toContain('allow-scripts')
  expect(csp).not.toContain('allow-same-origin')
})

test('grep content search prevents argument injection for dash-prefixed queries', async () => {
  const res = await app.request('/api/search?type=content&q=-f/etc/passwd')
  expect(res.status).toBe(200)
  expect(await res.json()).toEqual([])

  const shareCreate = await app.request('/api/share', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path: 'docs', type: 'folder', ttl: null }),
  })
  const { token } = await shareCreate.json() as { token: string }
  const shareSearch = await app.request(`/share/${token}/api/search?type=content&q=--help`)
  expect(shareSearch.status).toBe(200)
  expect(await shareSearch.json()).toEqual([])
})

test('cross-origin write requests are blocked by sameOriginWriteGuard', async () => {
  const res = await app.request('/api/fs/touch', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Origin: 'https://evil.example',
    },
    body: JSON.stringify({ path: 'csrf.md' }),
  })
  expect(res.status).toBe(403)
  expect(existsSync(join(base, 'csrf.md'))).toBe(false)

  const res2 = await app.request('/api/save/docs/readme.md', {
    method: 'POST',
    headers: { 'Sec-Fetch-Site': 'cross-site' },
    body: 'hijacked',
  })
  expect(res2.status).toBe(403)
})

test('auth: multibyte forged cookie never 500s, returnTo rejects open redirect/XSS, and plugins require auth', async () => {
  const authConfig: AuthConfig = {
    password: 's3cr3t-password',
    signingKey: generateSigningKey(),
    maxAge: 3600,
  }

  expect(sanitizeReturnTo('https://evil.com/phish')).toBe('/')
  expect(sanitizeReturnTo('//evil.com/phish')).toBe('/')
  expect(sanitizeReturnTo('javascript:alert(1)')).toBe('/')
  expect(sanitizeReturnTo('/docs/a%20b.md?x=1')).toBe('/docs/a%20b.md?x=1')

  const authApp = new Hono()
  createAuthRoutes(authApp, authConfig)
  registerPluginRoutes(authApp, base, authConfig)
  authApp.use('*', createAuthMiddleware(authConfig))
  authApp.get('/api/ping', (c) => c.json({ ok: true }))

  // 多字节字符签名伪造不得引发 RangeError 500
  expect(verifySessionToken('eyJ0cyI6MTIzfQ.中文签名测试中文签名测试中文签名测试中文签名测试中', authConfig)).toBe(false)
  const forged = await authApp.request('/api/ping', {
    headers: { Cookie: 'vmd_session=eyJ0cyI6MTIzfQ.invalid-signature-value-1234567890' },
  })
  expect(forged.status).toBe(401)

  // 插件接口在启用密码后需要登录
  expect((await authApp.request('/api/plugins')).status).toBe(401)

  // 登录页安全注入 returnTo，不含 decodeURIComponent 且过滤恶意 redirect
  const loginPage = await authApp.request('/login?returnTo=javascript:alert(1)')
  const loginHtml = await loginPage.text()
  expect(loginHtml).not.toContain('javascript:alert(1)')
  expect(loginHtml).not.toContain('decodeURIComponent')

  // 登录后返回安全 redirect
  const loginOk = await authApp.request('/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: 's3cr3t-password', returnTo: 'https://evil.com' }),
  })
  expect(loginOk.status).toBe(200)
  const loginBody = await loginOk.json() as { ok: boolean; redirect: string }
  expect(loginBody.redirect).toBe('/')
})
