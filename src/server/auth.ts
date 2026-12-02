import type { Context, MiddlewareHandler, Next } from 'hono'
import type { Hono } from 'hono'
import { getCookie, setCookie, deleteCookie } from 'hono/cookie'
import type { AuthConfig } from '../types.js'
import { createHmac, timingSafeEqual as nodeTimingSafeEqual } from 'node:crypto'
import { safeInlineJson } from './path-safety.js'

// ============================================================
// 常量
// ============================================================

const COOKIE_NAME = 'vmd_session'
const RATE_LIMIT_MAX = 10
const RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000  // 15 分钟
const MAX_RATE_LIMIT_ENTRIES = 10_000
const RESPONSE_DELAY_MS = 200

// ============================================================
// 暴力破解防护（内存，有界淘汰）
// ============================================================

interface RateLimitEntry {
  count: number
  lockedUntil: number
  lastAttemptAt: number
}

interface PeerEnv {
  requestIP?: (req: Request) => { address: string } | null
}

const rateLimitMap = new Map<string, RateLimitEntry>()

// 每 5 分钟清理已过期或长时间不活跃的条目（含 count > 0 的记录，防内存泄漏）
setInterval(() => {
  const now = Date.now()
  for (const [ip, entry] of rateLimitMap) {
    const unlocked = entry.lockedUntil <= now
    const stale = now - entry.lastAttemptAt > RATE_LIMIT_WINDOW_MS
    if (unlocked && stale) {
      rateLimitMap.delete(ip)
    }
  }
}, 5 * 60 * 1000).unref?.()

function isRateLimited(ip: string): boolean {
  const entry = rateLimitMap.get(ip)
  if (!entry) return false
  const now = Date.now()
  if (entry.lockedUntil > 0 && now < entry.lockedUntil) return true
  if (entry.lockedUntil > 0 && now >= entry.lockedUntil) {
    rateLimitMap.delete(ip)
    return false
  }
  if (now - entry.lastAttemptAt > RATE_LIMIT_WINDOW_MS) {
    rateLimitMap.delete(ip)
    return false
  }
  return false
}

function recordFailure(ip: string): void {
  const now = Date.now()
  if (!rateLimitMap.has(ip) && rateLimitMap.size >= MAX_RATE_LIMIT_ENTRIES) {
    // 淘汰最老的一条，避免攻击者撑爆内存
    const oldestKey = rateLimitMap.keys().next().value
    if (oldestKey !== undefined) rateLimitMap.delete(oldestKey)
  }
  const existing = rateLimitMap.get(ip)
  const entry: RateLimitEntry = existing && (now - existing.lastAttemptAt <= RATE_LIMIT_WINDOW_MS)
    ? existing
    : { count: 0, lockedUntil: 0, lastAttemptAt: now }
  entry.count++
  entry.lastAttemptAt = now
  if (entry.count >= RATE_LIMIT_MAX) {
    entry.lockedUntil = now + RATE_LIMIT_WINDOW_MS
    entry.count = 0
  }
  rateLimitMap.set(ip, entry)
}

function clearFailures(ip: string): void {
  rateLimitMap.delete(ip)
}

/** 仅在测试中清理限流状态 */
export function _resetRateLimitForTest(): void {
  rateLimitMap.clear()
}

function getClientIP(c: Context): string {
  // 仅当显式开启 VMD_TRUST_PROXY=1 时才信任代理头，避免任意客户端伪造 X-Forwarded-For 绕过限流
  if (process.env.VMD_TRUST_PROXY === '1') {
    const xff = c.req.header('x-forwarded-for')
    if (xff) {
      const first = xff.split(',')[0].trim()
      if (first) return first
    }
  }
  const peer = (c.env as PeerEnv | undefined)?.requestIP?.(c.req.raw)?.address
  if (peer) return peer
  return '127.0.0.1'
}

// ============================================================
// 签名密钥 & 常量时间比较
// ============================================================

/**
 * 生成 32 字节随机 HMAC-SHA256 密钥
 * 每次服务器启动时生成，重启后 session 失效
 */
export function generateSigningKey(): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(32))
}

function toBase64url(buf: Uint8Array): string {
  return Buffer.from(buf).toString('base64url')
}

function hmacSign(key: Uint8Array, data: string): string {
  return toBase64url(createHmac('sha256', Buffer.from(key)).update(data).digest())
}

/**
 * 时序安全字符串比较（先经定长 HMAC-SHA256 归一化，彻底消除字节长度不匹配 RangeError 与长度侧信道）
 */
function timingSafeEqualStr(a: string, b: string, key: Uint8Array): boolean {
  const ha = createHmac('sha256', Buffer.from(key)).update(a, 'utf8').digest()
  const hb = createHmac('sha256', Buffer.from(key)).update(b, 'utf8').digest()
  return nodeTimingSafeEqual(ha, hb)
}

/**
 * 生成 Signed Cookie 值
 * 格式：<base64url(payload)>.<hmac-sha256>
 */
function createSessionToken(config: AuthConfig): string {
  const payload = toBase64url(new TextEncoder().encode(JSON.stringify({ ts: Date.now() })))
  const sig = hmacSign(config.signingKey, payload)
  return `${payload}.${sig}`
}

/**
 * 验证 Signed Cookie：签名正确 + 未过期
 */
export function verifySessionToken(token: string, config: AuthConfig): boolean {
  const dotIdx = token.lastIndexOf('.')
  if (dotIdx === -1) return false

  const payload = token.slice(0, dotIdx)
  const sig = token.slice(dotIdx + 1)

  const expectedSig = hmacSign(config.signingKey, payload)
  if (!timingSafeEqualStr(sig, expectedSig, config.signingKey)) return false

  try {
    const json = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { ts: number }
    if (typeof json.ts !== 'number' || !Number.isFinite(json.ts)) return false
    if (Date.now() - json.ts > config.maxAge * 1000) return false
  } catch {
    return false
  }

  return true
}

export function isAuthenticatedRequest(c: Context, config: AuthConfig): boolean {
  const token = getCookie(c, COOKIE_NAME)
  return !!token && verifySessionToken(token, config)
}

// ============================================================
// 安全跳转路径与 CSRF 辅助
// ============================================================

/**
 * 严格校验登录回跳地址：只允许站内相对路径，拦截开放重定向（//evil.com, https://evil.com）与 javascript: XSS。
 */
export function sanitizeReturnTo(raw: unknown, requestOrigin?: string): string {
  if (typeof raw !== 'string') return '/'
  const trimmed = raw.trim()
  if (!trimmed || /[\r\n\0\\]/.test(trimmed)) return '/'

  // 若是完整 URL，仅允许与当前请求同源并提取相对路径
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) {
    if (!requestOrigin) return '/'
    try {
      const parsed = new URL(trimmed)
      if ((parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.origin === requestOrigin) {
        return `${parsed.pathname}${parsed.search}${parsed.hash}` || '/'
      }
    } catch {
      return '/'
    }
    return '/'
  }

  // 必须以单个 '/' 开头，禁止 protocol-relative '//'
  if (!trimmed.startsWith('/') || trimmed.startsWith('//')) return '/'
  return trimmed
}

function isSecureRequest(c: Context): boolean {
  const proto = c.req.header('x-forwarded-proto')
  if (proto) {
    return proto.split(',')[0].trim().toLowerCase() === 'https'
  }
  try {
    return new URL(c.req.url).protocol === 'https:'
  } catch {
    return false
  }
}

/**
 * 跨站写操作防护（CSRF 防护）：
 * - 对非安全方法（POST/PUT/DELETE/PATCH）：
 *   1. 若带 Sec-Fetch-Site 且为 cross-site，直接拒绝；
 *   2. 若带 Origin 且与请求目标 origin 不一致，直接拒绝；
 *   3. 仅在浏览器发出的带 Origin/Sec-Fetch-Site 跨站请求时拦截，不影响同源浏览、curl 或单测。
 */
export const sameOriginWriteGuard: MiddlewareHandler = async (c, next) => {
  const method = c.req.method.toUpperCase()
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') {
    return next()
  }

  const fetchSite = c.req.header('sec-fetch-site')?.trim().toLowerCase()
  if (fetchSite === 'cross-site') {
    return c.json({ ok: false, error: 'Cross-site write requests are forbidden' }, 403)
  }

  const origin = c.req.header('origin')?.trim()
  if (origin) {
    if (origin === 'null') {
      return c.json({ ok: false, error: 'Cross-origin write requests are forbidden' }, 403)
    }
    try {
      const originHost = new URL(origin).host.toLowerCase()
      const reqHost = (c.req.header('host') || new URL(c.req.url).host).toLowerCase()
      if (originHost !== reqHost) {
        return c.json({ ok: false, error: 'Cross-origin write requests are forbidden' }, 403)
      }
    } catch {
      return c.json({ ok: false, error: 'Invalid Origin header' }, 403)
    }
  }

  return next()
}

// ============================================================
// 工具函数
// ============================================================

function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

// ============================================================
// 认证中间件
// ============================================================

/**
 * 创建认证中间件
 * - API 请求未认证：返回 401 JSON
 * - 页面请求未认证：302 重定向到 /login
 */
export function createAuthMiddleware(config: AuthConfig) {
  return async (c: Context, next: Next) => {
    const path = c.req.path

    // 白名单：健康探针 + 登录相关路由 + 静态资源（JS/CSS/字体等）
    if (
      path === '/healthz' ||
      path === '/login' ||
      path.startsWith('/api/auth/') ||
      path.startsWith('/assets/')
    ) {
      return next()
    }

    if (isAuthenticatedRequest(c, config)) {
      return next()
    }

    const isApi = path.startsWith('/api/') ||
      path.startsWith('/plugins/') ||
      c.req.header('accept')?.includes('application/json')

    if (isApi) {
      return c.json({ error: 'Unauthorized', code: 'AUTH_REQUIRED' }, 401)
    }

    let relReturn = '/'
    try {
      const u = new URL(c.req.url)
      relReturn = sanitizeReturnTo(`${u.pathname}${u.search}`)
    } catch {
      relReturn = '/'
    }
    return c.redirect(`/login?returnTo=${encodeURIComponent(relReturn)}`, 302)
  }
}

// ============================================================
// 认证路由
// ============================================================

/**
 * 注册认证相关路由到 Hono app
 * - GET  /login            登录页
 * - POST /api/auth/login   登录
 * - POST /api/auth/logout  登出
 */
export function createAuthRoutes(app: Hono, config: AuthConfig) {
  // GET /login
  app.get('/login', (c) => {
    let origin: string | undefined
    try { origin = new URL(c.req.url).origin } catch { /* ignore */ }
    const returnTo = sanitizeReturnTo(c.req.query('returnTo'), origin)
    return c.html(renderLoginPage(returnTo))
  })

  // POST /api/auth/login
  app.post('/api/auth/login', async (c) => {
    const ip = getClientIP(c)

    if (isRateLimited(ip)) {
      await delay(RESPONSE_DELAY_MS)
      return c.json({ error: '登录尝试过多，请 15 分钟后重试', code: 'RATE_LIMITED' }, 429)
    }

    let body: Record<string, unknown> = {}
    try { body = await c.req.json() } catch { /* ignore */ }

    const inputPassword = typeof body.password === 'string' ? body.password : ''

    if (!inputPassword) {
      await delay(RESPONSE_DELAY_MS)
      recordFailure(ip)
      return c.json({ error: '请输入密码', code: 'PASSWORD_REQUIRED' }, 400)
    }

    // 时序安全密码比较（经定长 HMAC 归一化，无长度侧信道）
    const isValid = timingSafeEqualStr(inputPassword, config.password, config.signingKey)

    if (!isValid) {
      await delay(RESPONSE_DELAY_MS)
      recordFailure(ip)
      return c.json({ error: '密码错误', code: 'INVALID_PASSWORD' }, 401)
    }

    clearFailures(ip)
    const token = createSessionToken(config)
    setCookie(c, COOKIE_NAME, token, {
      httpOnly: true,
      sameSite: 'Strict',
      secure: isSecureRequest(c),
      path: '/',
      maxAge: config.maxAge,
    })

    let origin: string | undefined
    try { origin = new URL(c.req.url).origin } catch { /* ignore */ }
    const returnTo = sanitizeReturnTo(body.returnTo, origin)
    return c.json({ ok: true, redirect: returnTo })
  })

  // POST /api/auth/logout
  app.post('/api/auth/logout', (c) => {
    deleteCookie(c, COOKIE_NAME, { path: '/' })
    return c.json({ ok: true })
  })
}

// ============================================================
// 登录页 HTML（内联样式，无外部依赖）
// ============================================================

function renderLoginPage(returnTo: string): string {
  const safeReturnToJson = safeInlineJson(returnTo)
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>登录 · Markdown Browser</title>
  <style>
    :root {
      --bg: #ffffff;
      --bg-card: #f6f8fa;
      --text: #24292f;
      --text-muted: #57606a;
      --border: #d0d7de;
      --accent: #0969da;
      --danger: #cf222e;
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #0d1117;
        --bg-card: #161b22;
        --text: #c9d1d9;
        --text-muted: #8b949e;
        --border: #30363d;
        --accent: #58a6ff;
        --danger: #f85149;
      }
    }
    *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif;
      background: var(--bg);
      color: var(--text);
      min-height: 100vh;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 20px;
    }
    .card {
      width: 100%;
      max-width: 340px;
      background: var(--bg-card);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 32px 28px;
    }
    .logo {
      font-size: 24px;
      font-weight: 700;
      text-align: center;
      letter-spacing: -0.5px;
      margin-bottom: 6px;
    }
    .subtitle {
      font-size: 13px;
      color: var(--text-muted);
      text-align: center;
      margin-bottom: 24px;
    }
    label {
      display: block;
      font-size: 13px;
      font-weight: 500;
      margin-bottom: 6px;
    }
    input[type="password"] {
      width: 100%;
      padding: 9px 12px;
      font-size: 14px;
      border: 1px solid var(--border);
      border-radius: 6px;
      background: var(--bg);
      color: var(--text);
      outline: none;
      transition: border-color 0.15s, box-shadow 0.15s;
    }
    input[type="password"]:focus {
      border-color: var(--accent);
      box-shadow: 0 0 0 3px color-mix(in srgb, var(--accent) 25%, transparent);
    }
    input[type="password"].err { border-color: var(--danger); }
    .error-msg {
      color: var(--danger);
      font-size: 12px;
      min-height: 18px;
      margin: 6px 0 14px;
    }
    button {
      width: 100%;
      padding: 10px;
      font-size: 14px;
      font-weight: 500;
      border: none;
      border-radius: 6px;
      background: var(--accent);
      color: #fff;
      cursor: pointer;
      transition: opacity 0.15s;
    }
    button:hover:not(:disabled) { opacity: 0.88; }
    button:disabled { opacity: 0.5; cursor: not-allowed; }
  </style>
</head>
<body>
  <div class="card">
    <div class="logo">Markdown Browser</div>
    <div class="subtitle">请输入访问密码</div>
    <form id="form">
      <label for="pw">密码</label>
      <input
        type="password"
        id="pw"
        placeholder="请输入密码"
        autocomplete="current-password"
        autofocus
        required
      >
      <div class="error-msg" id="err"></div>
      <button type="submit" id="btn">登录</button>
    </form>
  </div>
  <script>
    const returnTo = ${safeReturnToJson};
    const form = document.getElementById("form");
    const pw = document.getElementById("pw");
    const err = document.getElementById("err");
    const btn = document.getElementById("btn");

    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      const password = pw.value;
      if (!password) { err.textContent = "请输入密码"; pw.classList.add("err"); return; }

      btn.disabled = true;
      btn.textContent = "登录中…";
      err.textContent = "";
      pw.classList.remove("err");

      try {
        const res = await fetch("/api/auth/login", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ password, returnTo }),
        });
        const data = await res.json();
        if (res.ok && data.ok) {
          const nextUrl = typeof data.redirect === "string" && data.redirect.startsWith("/") && !data.redirect.startsWith("//")
            ? data.redirect
            : "/";
          window.location.href = nextUrl;
        } else {
          err.textContent = data.error || "登录失败";
          pw.classList.add("err");
          pw.focus();
        }
      } catch {
        err.textContent = "网络错误，请重试";
      } finally {
        btn.disabled = false;
        btn.textContent = "登录";
      }
    });

    pw.addEventListener("input", () => { pw.classList.remove("err"); err.textContent = ""; });
  </script>
</body>
</html>`
}
