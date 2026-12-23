import { Hono } from 'hono'
import { readFileSync, existsSync } from 'fs'
import { join, extname } from 'path'
import type { ServerConfig, AuthConfig, MountConfig } from '../types.js'
import { createDirRouter } from './routes/dir.js'
import { createSingleRouter } from './routes/single.js'
import { createDiffRouter } from './routes/diff.js'
import { createAdminRoutes } from './routes/admin.js'
import { generateSigningKey } from './auth.js'
import { MountManager } from './mount-manager.js'
import { CONFIG_FILENAME } from './reserved-files.js'
import { treeCache } from './tree-cache.js'
import { stripVmdRuntimeScripts } from './runtime-html.js'
import { resolveMasonryRecurseDepth } from './masonry-config.js'
import { registerPluginRoutes } from './plugins.js'
import { resolveExistingInside, safeInlineJson } from './path-safety.js'

async function findAvailablePort(startPort: number, host = '0.0.0.0'): Promise<number> {
  const maxPort = Math.max(startPort + 100, 9000)
  for (let port = startPort; port <= maxPort; port++) {
    try {
      const probe = Bun.serve({ port, hostname: host, fetch: () => new Response('') })
      probe.stop(true)
      return port
    } catch {
      // 端口被占用，继续
    }
  }
  throw new Error(`No available port found between ${startPort} and ${maxPort}`)
}

function openBrowser(url: string) {
  if (process.env.DOCKER_CONTAINER === 'true' || process.env.KUBERNETES_SERVICE_HOST) {
    return
  }
  if ((process.platform === 'linux') && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
    return
  }
  const platform = process.platform
  if (platform === 'darwin') Bun.spawn(['open', url])
  else if (platform === 'linux') Bun.spawn(['xdg-open', url])
  else if (platform === 'win32') Bun.spawn(['cmd', '/c', 'start', url])
}

/**
 * 读取 index.html 模板并注入 multi 模式的运行时变量（不写磁盘）
 */
function renderMultiIndex(distPath: string, payload: {
  mountAlias?: string
  mounts: Array<{ alias: string; name: string }>
}): string | null {
  const indexPath = join(distPath, 'index.html')
  try {
    let html = stripVmdRuntimeScripts(readFileSync(indexPath, 'utf-8'))
    const vars: string[] = [
      `window.__VMD_MODE__="multi"`,
      `window.__VMD_MOUNTS__=${safeInlineJson(payload.mounts)}`,
      `window.__VMD_MASONRY_RECURSE_DEPTH__=${safeInlineJson(resolveMasonryRecurseDepth())}`,
    ]
    if (payload.mountAlias) {
      vars.push(`window.__VMD_CURRENT_MOUNT__=${safeInlineJson(payload.mountAlias)}`)
      const m = payload.mounts.find(x => x.alias === payload.mountAlias)
      if (m) vars.push(`window.__VMD_DIR_NAME__=${safeInlineJson(m.name)}`)
    }
    const script = `<script>${vars.join(';')};</script>`
    return html.replace('</head>', `${script}\n</head>`)
  } catch {
    return null
  }
}

export async function startServer(config: ServerConfig): Promise<number | void> {
  if (config.mode === 'diff') {
    if (!config.diffConfig) throw new Error('diffConfig is required in diff mode')
    return await startDiffServer(config, config.diffConfig)
  }

  const port = await findAvailablePort(config.port, config.host)

  // 访问密码（全局）
  let authConfig: AuthConfig | null = null
  if (config.password) {
    authConfig = {
      password: config.password,
      signingKey: generateSigningKey(),
      maxAge: config.sessionMaxAge ?? 7 * 24 * 3600,
    }
  }

  if (config.mode === 'multi') {
    await startMultiServer(config, authConfig, port)
    return
  }

  // dir / single 模式：沿用旧逻辑
  let router: ReturnType<typeof createDirRouter> | ReturnType<typeof createSingleRouter>
  if (config.mode === 'dir') {
    router = createDirRouter(config.basePath!, config.distPath, authConfig)
  } else {
    router = createSingleRouter(config.basePath!, config.distPath, authConfig)
  }

  // 单目录模式同样要能读写启动挂载设置（否则切到 dir 模式后就没有回到多挂载的入口）。
  // 目录路由最后注册了 SPA fallback（GET /*），直接往它身上加 /api/admin/* 会被 fallback
  // 先接走，所以套一层父 app：先处理管理接口，其余请求原样转交。
  // 单文件模式没有挂载语义，不注册。
  let fetchHandler = router.app.fetch
  const parent = new Hono()
  parent.get('/healthz', (c) => c.json({ ok: true }))
  registerPluginRoutes(parent, config.pluginsDir, authConfig)
  if (config.mode === 'dir') {
    createAdminRoutes(parent, {
      mode: 'dir',
      // 配置可能不在被服务的目录里（根目录来自配置选中的挂载点时），写回必须用 configDir
      configDir: config.configDir ?? config.basePath!,
      basePath: config.basePath!,
    }, authConfig)
  }
  parent.all('*', (c) => router.app.fetch(c.req.raw))
  fetchHandler = parent.fetch

  const server = Bun.serve({
    port,
    hostname: config.host,
    // 禁用默认 10s 空闲超时，防止 SSE 长连接 (/api/watch) 每 10 秒被 Bun 强断重连
    idleTimeout: 0,
    fetch: fetchHandler,
  })

  printBanner(config, authConfig, port)

  process.on('SIGINT', () => {
    console.log('\n\x1b[33m正在停止服务器...\x1b[0m')
    router.watcher.close()
    server.stop()
    console.log('\x1b[32m✓ 服务器已停止\x1b[0m')
    process.exit(0)
  })
  process.on('SIGTERM', () => {
    router.watcher.close()
    server.stop()
    process.exit(0)
  })
}

// ============================================================
// Diff / Merge 临时会话模式（127.0.0.1 随机端口，阻塞至完成/取消）
// ============================================================

async function startDiffServer(config: ServerConfig, diffConfig: NonNullable<ServerConfig['diffConfig']>): Promise<number> {
  return await new Promise<number>((resolveExit) => {
    let settled = false
    let server: ReturnType<typeof Bun.serve> | null = null

    const finish = (code: number) => {
      if (settled) return
      settled = true
      process.removeListener('SIGINT', onSig)
      process.removeListener('SIGTERM', onSig)
      try { server?.stop(true) } catch { /* ignore */ }
      resolveExit(code)
    }

    const onSig = () => {
      console.log('\n\x1b[33m已取消 Diff/Merge 会话\x1b[0m')
      finish(1)
    }
    process.once('SIGINT', onSig)
    process.once('SIGTERM', onSig)

    const { app } = createDiffRouter(diffConfig, config.distPath, finish)
    server = Bun.serve({
      port: config.port > 0 ? config.port : 0,
      hostname: '127.0.0.1',
      idleTimeout: 0,
      fetch: app.fetch,
    })

    const url = `http://127.0.0.1:${server.port}`
    console.log(`\x1b[36m━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\x1b[0m`)
    console.log(`\x1b[32m✓ VMD Diff/Merge 会话已启动\x1b[0m`)
    console.log(`  URL: \x1b[34m${url}\x1b[0m`)
    console.log(`  模式: \x1b[33m${diffConfig.kind}\x1b[0m`)
    console.log(`\x1b[90m  在页面点击「完成 / 取消」或按 Ctrl+C 结束\x1b[0m`)
    console.log(`\x1b[36m━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\x1b[0m`)

    if (diffConfig.openBrowser !== false) {
      openBrowser(url)
    }
  })
}

// ============================================================
// Multi 模式
// ============================================================

async function startMultiServer(config: ServerConfig, authConfig: AuthConfig | null, port: number) {
  const mountManager = new MountManager(config.workspace!, config.mounts || [])

  // 每个挂载点一个子 app 实例（带独立 watcher / shareStore）
  interface MountInstance {
    alias: string
    router: ReturnType<typeof createDirRouter>
  }
  const instances = new Map<string, MountInstance>()

  function rebuildMount(alias: string) {
    // 销毁旧 instance
    const old = instances.get(alias)
    if (old) {
      try { old.router.watcher.close() } catch { /* ignore */ }
      instances.delete(alias)
    }
    const m = mountManager.get(alias)
    if (!m) return
    // 每个 mount 独立路由（复用访问密码，透传只读与挂载前缀供分享链接构造）
    const router = createDirRouter(m.path, config.distPath, authConfig, {
      readonly: !!m.readonly,
      mountPrefix: `/m/${m.alias}`,
    })
    instances.set(alias, { alias, router })
  }

  for (const m of mountManager.list()) rebuildMount(m.alias)

  // 挂载点变更 → 重建 + 失效缓存
  mountManager.onChange((e) => {
    if (e.type === 'add' || e.type === 'update') {
      rebuildMount(e.alias!)
    } else if (e.type === 'delete') {
      const inst = instances.get(e.alias!)
      if (inst) {
        try { inst.router.watcher.close() } catch { /* ignore */ }
        instances.delete(e.alias!)
      }
    } else if (e.type === 'reload') {
      for (const inst of instances.values()) {
        try { inst.router.watcher.close() } catch { /* ignore */ }
      }
      instances.clear()
      for (const m of mountManager.list()) rebuildMount(m.alias)
    }
    treeCache.clear()
  })

  // 主 app
  const app = new Hono()

  app.use('*', async (c, next) => {
    await next()
    c.header('Access-Control-Allow-Origin', '*')
    c.header('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS')
    c.header('Access-Control-Allow-Headers', 'Content-Type')
  })
  app.options('*', (c) => c.body(null, 204))

  // 认证（访问密码）路由
  if (authConfig) {
    const { createAuthRoutes, createAuthMiddleware } = await import('./auth.js')
    createAuthRoutes(app, authConfig)
    // 访问密码白名单：
    // - 公共挂载列表（landing 页需要；即使未登录也能看见挂载点名，但点进去会被拦截）
    // - 挂载点管理状态（未登录仅返回脱敏 mode，不暴露宿主机绝对路径）
    // - 挂载点下的免登录分享链路（/m/<alias>/share/...，由子 app ShareStore 校验 token）
    app.use('*', async (c, next) => {
      const p = c.req.path
      if (
        p === '/api/mounts' ||
        p === '/api/admin/status' ||
        /^\/m\/[^/]+\/share(\/|$)/.test(p)
      ) {
        return next()
      }
      return createAuthMiddleware(authConfig!)(c, next)
    })
  }

  // 公共健康探针（免认证，供 Docker HEALTHCHECK / 反向代理使用）
  app.get('/healthz', (c) => c.json({ ok: true }))

  // 公共挂载点列表
  app.get('/api/mounts', (c) => {
    return c.json({
      mounts: mountManager.list().map(m => ({ alias: m.alias, name: m.name, readonly: !!m.readonly })),
    })
  })

  // 外部插件清单与静态资产（根级托管，各挂载点共享）
  registerPluginRoutes(app, config.pluginsDir)

  // 挂载点管理 API（复用访问密码鉴权；无密码模式下公开）
  createAdminRoutes(app, { mode: 'multi', mountManager }, authConfig)

  /**
   * 判断给定的 (stripped) 路径是否属于子 app 应该处理的 API/资源请求。
   * SPA 页面请求（/, /file/xxx, /folder/xxx 等）必须由主 app 返回注入了
   * __VMD_MODE__=multi 的 index.html，否则前端拿不到当前挂载 alias。
   */
  function isMountApiPath(p: string): boolean {
    return (
      p.startsWith('/api/') ||
      p === '/api' ||
      p.startsWith('/site/') ||          // 文件夹静态站点托管（iframe 网页视图）
      p === '/site' ||
      p.startsWith('/assets/') ||       // 静态资源（其实走主 app 也能出）
      p.startsWith('/share/')            // 分享子路径（由子 app share store 处理）
    )
  }

  function renderMountSpa(mountAlias: string): Response | null {
    const rendered = renderMultiIndex(config.distPath, {
      mountAlias,
      mounts: mountManager.list().map(m => ({ alias: m.alias, name: m.name })),
    })
    if (!rendered) return null
    return new Response(rendered, {
      status: 200,
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
      },
    })
  }

  // /m/:alias/* → API 请求转发到子 app；SPA 页面请求返回注入多挂载配置的 index.html
  app.all('/m/:alias/*', (c) => {
    const alias = c.req.param('alias')
    const inst = instances.get(alias)
    if (!inst) return c.json({ error: `Mount not found: ${alias}` }, 404)

    const url = new URL(c.req.url)
    const strippedPath = url.pathname.replace(new RegExp(`^/m/${alias}`), '') || '/'

    // SPA 页面请求：注入 multi 配置返回 index.html
    if (c.req.method === 'GET' && !isMountApiPath(strippedPath)) {
      const resp = renderMountSpa(alias)
      if (resp) return resp
    }

    // API / 资源请求：转发到子 app
    const newUrl = new URL(strippedPath + url.search, url.origin)
    const newReq = new Request(newUrl, c.req.raw)
    return inst.router.app.fetch(newReq)
  })

  // /m/:alias 无尾部斜杠：统一当作 SPA 入口
  app.all('/m/:alias', (c) => {
    const alias = c.req.param('alias')
    const inst = instances.get(alias)
    if (!inst) return c.json({ error: `Mount not found: ${alias}` }, 404)
    if (c.req.method === 'GET') {
      const resp = renderMountSpa(alias)
      if (resp) return resp
    }
    const url = new URL(c.req.url)
    const newUrl = new URL('/' + url.search, url.origin)
    const newReq = new Request(newUrl, c.req.raw)
    return inst.router.app.fetch(newReq)
  })

  // 静态资源 / landing 页（SPA 入口）
  app.get('/*', (c) => {
    const p = c.req.path === '/' ? '/index.html' : c.req.path
    const filePath = join(config.distPath, p)
    const ext = extname(filePath).toLowerCase()
    const mimeTypes: Record<string, string> = {
      '.html': 'text/html',
      '.js': 'application/javascript',
      '.css': 'text/css',
      '.svg': 'image/svg+xml',
      '.png': 'image/png',
      '.ico': 'image/x-icon',
    }

    // 非 html 静态资源直接返回（校验 distPath 真实路径边界）
    if (ext && ext !== '.html') {
      try {
        const safeStatic = resolveExistingInside(config.distPath, p.replace(/^\/+/, ''), { allowSelf: false })
        if (existsSync(safeStatic)) {
          const content = readFileSync(safeStatic)
          c.header('Content-Type', mimeTypes[ext] || 'application/octet-stream')
          return c.body(content)
        }
      } catch { /* fallthrough */ }
    }

    // SPA fallback：返回注入 multi 配置的 index.html
    const rendered = renderMultiIndex(config.distPath, {
      mounts: mountManager.list().map(m => ({ alias: m.alias, name: m.name })),
    })
    if (rendered) {
      c.header('Content-Type', 'text/html; charset=utf-8')
      c.header('Cache-Control', 'no-store')
      return c.body(rendered)
    }
    return c.text('Not found', 404)
  })

  const server = Bun.serve({
    port,
    hostname: config.host,
    // 禁用默认 10s 空闲超时，防止 SSE 长连接 (/api/watch) 每 10 秒被 Bun 强断重连
    idleTimeout: 0,
    fetch: app.fetch,
  })

  printBanner(config, authConfig, port, mountManager.list())

  const shutdown = () => {
    console.log('\n\x1b[33m正在停止服务器...\x1b[0m')
    for (const inst of instances.values()) {
      try { inst.router.watcher.close() } catch { /* ignore */ }
    }
    server.stop()
    console.log('\x1b[32m✓ 服务器已停止\x1b[0m')
    process.exit(0)
  }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
}

function printBanner(
  config: ServerConfig,
  authConfig: AuthConfig | null,
  port: number,
  mounts?: MountConfig[],
) {
  const url = `http://localhost:${port}`
  console.log(`\x1b[36m━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\x1b[0m`)
  console.log(`\x1b[32m✓ Markdown Browser 已启动\x1b[0m`)
  if (process.env.VMD_DEBUG_PERF === '1' || process.env.VMD_DEBUG_PERF === 'true') {
    console.log(`\x1b[33m  性能日志: VMD_DEBUG_PERF=1（全部 listDir/buildTree）\x1b[0m`)
  } else {
    console.log(`\x1b[90m  性能日志: 慢请求(>80ms)自动打印；全量请设 VMD_DEBUG_PERF=1\x1b[0m`)
  }
  console.log(`\x1b[0m  URL: \x1b[34m${url}\x1b[0m`)
  if (config.mode === 'multi') {
    console.log(`\x1b[0m  工作区: \x1b[33m${config.workspace}\x1b[0m`)
    if (mounts && mounts.length > 0) {
      console.log(`\x1b[0m  挂载点:\x1b[0m`)
      for (const m of mounts) {
        console.log(`    \x1b[36m${m.alias}\x1b[0m → ${m.path}`)
      }
    } else {
      console.log(`\x1b[33m  ⚠ 没有挂载点，登录后在管理面板添加\x1b[0m`)
    }
  } else if (config.mode === 'dir') {
    console.log(`\x1b[0m  目录: \x1b[33m${config.basePath}\x1b[0m`)
    // 根目录来自配置里选中的挂载点时，配置文件并不在根目录下，写回要用它
    if (config.configDir && config.configDir !== config.basePath) {
      console.log(`\x1b[0m  配置: \x1b[33m${join(config.configDir, CONFIG_FILENAME)}\x1b[0m`)
    }
  } else {
    console.log(`\x1b[0m  文件: \x1b[33m${config.basePath}\x1b[0m`)
  }
  if (authConfig) {
    console.log(`\x1b[32m  认证: 已启用（密码保护）\x1b[0m`)
  }
  console.log(`\x1b[33m  提示: 按 Ctrl+C 停止服务器\x1b[0m`)
  console.log(`\x1b[36m━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\x1b[0m`)
}
