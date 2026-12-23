import { Hono } from 'hono'
import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'fs'
import { tmpdir } from 'os'
import { basename, dirname, extname, join, resolve } from 'path'
import { randomUUID } from 'crypto'
import type { DiffServerConfig } from '../../types.js'
import type { DiffSessionItem, DiffSessionPayload, DiffSidePayload } from '../../shared/diff/types.js'
import { sameOriginWriteGuard } from '../auth.js'
import { resolveExistingInside, safeInlineJson } from '../path-safety.js'
import { stripVmdRuntimeScripts } from '../runtime-html.js'

const STATIC_MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.map': 'application/json',
  '.ico': 'image/x-icon',
}

function isInsideDir(targetAbs: string, dirAbs: string): boolean {
  const normTarget = resolve(targetAbs)
  const normDir = resolve(dirAbs).replace(/\/+$/, '')
  return normTarget === normDir || normTarget.startsWith(normDir + '/')
}

/**
 * 判定路径是否应视为只读（防止误覆盖 /dev/null 或 Git 生成的临时文件）。
 */
export function isLikelyReadOnlyPath(filePath: string, isOutput = false): boolean {
  if (!filePath || filePath === '/dev/null') return true
  const abs = resolve(filePath)
  if (!isOutput) {
    const sysTmp = tmpdir()
    if (
      isInsideDir(abs, sysTmp) ||
      isInsideDir(abs, '/tmp') ||
      isInsideDir(abs, '/private/tmp') ||
      isInsideDir(abs, '/private/var/folders')
    ) {
      return true
    }
  }
  if (!existsSync(abs)) {
    if (!isOutput) return true
    try {
      accessSync(dirname(abs), constants.W_OK)
      return false
    } catch {
      return true
    }
  }
  try {
    const st = statSync(abs)
    if (st.isDirectory()) return true
    accessSync(abs, constants.W_OK)
    return false
  } catch {
    return true
  }
}

function readSidePayload(
  rawPath: string | undefined,
  labelFallback: string,
  isOutput = false,
): DiffSidePayload | undefined {
  if (!rawPath) return undefined
  if (rawPath === '/dev/null') {
    return {
      path: '/dev/null',
      label: labelFallback || '/dev/null',
      content: '',
      writable: false,
      exists: false,
    }
  }
  const abs = resolve(rawPath)
  const exists = existsSync(abs)
  let content = ''
  if (exists) {
    try {
      content = readFileSync(abs, 'utf-8')
    } catch {
      content = ''
    }
  }
  return {
    path: abs,
    label: labelFallback || basename(abs),
    content,
    writable: !isLikelyReadOnlyPath(abs, isOutput),
    exists,
  }
}

function atomicWriteUtf8(absPath: string, content: string): void {
  mkdirSync(dirname(absPath), { recursive: true })
  const tmpPath = `${absPath}.vmd-diff-${randomUUID().slice(0, 8)}.tmp`
  try {
    writeFileSync(tmpPath, content, 'utf-8')
    renameSync(tmpPath, absPath)
  } catch {
    try { rmSync(tmpPath, { force: true }) } catch { /* ignore */ }
    writeFileSync(absPath, content, 'utf-8')
  }
}

export interface GitToolCommand {
  args: string[]
}

function shellQuote(arg: string): string {
  return `'${arg.replace(/'/g, `'\\''`)}'`
}

/**
 * 生成 `vmd diff --setup-git` 要执行的 git config 命令清单（纯函数，便于单测）。
 */
export function buildGitToolCommands(vmdExec: string, global = false): GitToolCommand[] {
  const scope = global ? ['--global'] : ['--local']
  const diffCmd = `${shellQuote(vmdExec)} diff --partial-changeset --relative-path "$MERGED" "$LOCAL" "$REMOTE"`
  const mergeCmd = `${shellQuote(vmdExec)} merge "$BASE" "$LOCAL" "$REMOTE" "$MERGED"`
  return [
    { args: ['config', ...scope, 'diff.tool', 'vmd'] },
    { args: ['config', ...scope, 'difftool.vmd.cmd', diffCmd] },
    { args: ['config', ...scope, 'difftool.prompt', 'false'] },
    { args: ['config', ...scope, 'merge.tool', 'vmd'] },
    { args: ['config', ...scope, 'mergetool.vmd.cmd', mergeCmd] },
    { args: ['config', ...scope, 'mergetool.vmd.trustExitCode', 'true'] },
  ]
}

export function createDiffRouter(
  diffConfig: DiffServerConfig,
  distPath: string,
  onFinish: (exitCode: number) => void,
) {
  const app = new Hono()
  let finished = false

  // 严格白名单：只允许读写启动时显式注册的文件路径
  const registeredSides = new Map<'left' | 'right' | 'output', { absPath: string; writable: boolean }>()
  const registeredMultiSides = new Map<string, { absPath: string; writable: boolean }>()

  const registerSide = (side: 'left' | 'right' | 'output', rawPath: string | undefined, isOutput = false) => {
    if (!rawPath || rawPath === '/dev/null') return
    const abs = resolve(rawPath)
    registeredSides.set(side, {
      absPath: abs,
      writable: !isLikelyReadOnlyPath(abs, isOutput),
    })
  }

  if (diffConfig.kind === 'file-2way') {
    registerSide('left', diffConfig.leftPath, false)
    registerSide('right', diffConfig.rightPath, false)
  } else if (diffConfig.kind === 'multi-2way') {
    for (const f of diffConfig.multiFiles || []) {
      if (f.left.path && f.left.path !== '/dev/null') {
        const abs = resolve(f.left.path)
        registeredMultiSides.set(`${f.id}:left`, {
          absPath: abs,
          writable: Boolean(f.left.writable) && !isLikelyReadOnlyPath(abs, false),
        })
      }
      if (f.right.path && f.right.path !== '/dev/null') {
        const abs = resolve(f.right.path)
        registeredMultiSides.set(`${f.id}:right`, {
          absPath: abs,
          writable: Boolean(f.right.writable) && !isLikelyReadOnlyPath(abs, false),
        })
      }
    }
  } else if (diffConfig.kind === 'file-3way') {
    registerSide('output', diffConfig.outputPath, true)
  } else if (diffConfig.kind === 'conflict-file') {
    registerSide('output', diffConfig.outputPath ?? diffConfig.leftPath, true)
  }

  const buildSessionPayload = (): DiffSessionPayload => {
    const title =
      diffConfig.title ||
      (diffConfig.kind === 'file-3way'
        ? `Merge: ${diffConfig.labelOutput || basename(diffConfig.outputPath || 'merged')}`
        : diffConfig.kind === 'patch'
          ? (diffConfig.patchTitle || `Patch: ${basename(diffConfig.patchPath || 'patch.diff')}`)
          : diffConfig.kind === 'multi-2way'
            ? `Git Diff (${(diffConfig.multiFiles || []).length} 个文件)`
            : diffConfig.kind === 'conflict-file'
              ? `Conflict: ${basename(diffConfig.outputPath || diffConfig.leftPath || 'conflict')}`
              : `Diff: ${diffConfig.labelLeft || basename(diffConfig.leftPath || '')} ↔ ${diffConfig.labelRight || basename(diffConfig.rightPath || '')}`)

    if (diffConfig.kind === 'multi-2way') {
      const multiFiles = diffConfig.multiFiles || []
      const items: DiffSessionItem[] = multiFiles.map((f) => ({
        id: f.id,
        label: f.label,
        status: f.status,
        stage: f.stage,
        addedLines: 0,
        removedLines: 0,
        leftPath: f.left.path,
        rightPath: f.right.path,
      }))
      return { kind: 'multi-2way', title, items, multiFiles }
    }

    if (diffConfig.kind === 'file-3way') {
      const base = readSidePayload(diffConfig.basePath, diffConfig.labelBase || 'BASE', false)
      const left = readSidePayload(diffConfig.leftPath, diffConfig.labelLeft || 'LOCAL', false)
      const right = readSidePayload(diffConfig.rightPath, diffConfig.labelRight || 'REMOTE', false)
      const output = readSidePayload(diffConfig.outputPath, diffConfig.labelOutput || 'MERGED', true)
      const item: DiffSessionItem = {
        id: 'main',
        label: output?.label || 'MERGED',
        status: 'conflict',
        addedLines: 0,
        removedLines: 0,
        basePath: base?.path,
        leftPath: left?.path,
        rightPath: right?.path,
        outputPath: output?.path,
      }
      return { kind: 'file-3way', title, items: [item], base, left, right, output }
    }

    if (diffConfig.kind === 'patch') {
      const patchAbs = diffConfig.patchPath ? resolve(diffConfig.patchPath) : ''
      const patchContent =
        diffConfig.patchContent !== undefined
          ? diffConfig.patchContent
          : (patchAbs && existsSync(patchAbs) ? readFileSync(patchAbs, 'utf-8') : '')
      return {
        kind: 'patch',
        title,
        items: [],
        patchContent,
        patchSections: diffConfig.patchSections,
      }
    }

    if (diffConfig.kind === 'conflict-file') {
      const target = diffConfig.outputPath ?? diffConfig.leftPath
      const output = readSidePayload(target, diffConfig.labelOutput || basename(target || 'file'), true)
      const item: DiffSessionItem = {
        id: 'main',
        label: output?.label || 'file',
        status: 'conflict',
        addedLines: 0,
        removedLines: 0,
        outputPath: output?.path,
      }
      return { kind: 'conflict-file', title, items: [item], output }
    }

    const left = readSidePayload(diffConfig.leftPath, diffConfig.labelLeft || basename(diffConfig.leftPath || ''), false)
    const right = readSidePayload(diffConfig.rightPath, diffConfig.labelRight || basename(diffConfig.rightPath || ''), false)
    const item: DiffSessionItem = {
      id: 'main',
      label: right?.label || left?.label || 'diff',
      status: 'modified',
      addedLines: 0,
      removedLines: 0,
      leftPath: left?.path,
      rightPath: right?.path,
    }
    return { kind: 'file-2way', title, items: [item], left, right }
  }

  app.get('/healthz', (c) => c.json({ ok: true }))
  app.use('/api/*', sameOriginWriteGuard)

  app.get('/api/plugins', (c) => c.json({ plugins: [] }))

  app.get('/api/diff/session', (c) => {
    return c.json(buildSessionPayload())
  })

  app.post('/api/diff/save', async (c) => {
    try {
      const body = await c.req.json() as {
        side?: 'left' | 'right' | 'output'
        fileId?: string
        content?: unknown
      }
      const side = body.side
      if (!side || typeof body.content !== 'string') {
        return c.json({ ok: false, error: '无效的保存参数' }, 400)
      }
      const target =
        diffConfig.kind === 'multi-2way' && body.fileId
          ? registeredMultiSides.get(`${body.fileId}:${side}`)
          : registeredSides.get(side)
      if (!target) {
        return c.json({ ok: false, error: `未知的保存目标: ${body.fileId ? `${body.fileId}:` : ''}${side}` }, 404)
      }
      if (!target.writable) {
        return c.json({ ok: false, error: '该侧为只读或临时文件，禁止写回' }, 403)
      }
      atomicWriteUtf8(target.absPath, body.content)
      return c.json({ ok: true, path: target.absPath })
    } catch (e) {
      return c.json({ ok: false, error: String(e) }, 500)
    }
  })

  app.post('/api/diff/finish', async (c) => {
    const body = await c.req.json().catch(() => ({})) as { action?: 'done' | 'cancel'; resolved?: boolean }
    const okExit = body.action === 'done' && body.resolved !== false
    const code = okExit ? 0 : 1
    if (!finished) {
      finished = true
      setTimeout(() => onFinish(code), 60)
    }
    return c.json({ ok: true, exitCode: code })
  })

  const renderIndexHtml = () => {
    const indexPath = join(distPath, 'index.html')
    const raw = stripVmdRuntimeScripts(readFileSync(indexPath, 'utf-8'))
    const script = `<script>window.__VMD_MODE__="diff";window.__VMD_DIR_NAME__=${safeInlineJson('VMD Diff')};</script>`
    return raw.replace('</head>', `${script}\n</head>`)
  }

  app.get('/assets/*', (c) => {
    const rel = c.req.path.replace(/^\/+/, '')
    try {
      const abs = resolveExistingInside(distPath, rel)
      const ext = extname(abs).toLowerCase()
      return new Response(readFileSync(abs), {
        headers: { 'Content-Type': STATIC_MIME[ext] || 'application/octet-stream' },
      })
    } catch {
      return c.text('Not found', 404)
    }
  })

  app.get('/*', (c) => {
    const p = c.req.path
    if (p.startsWith('/api/')) return c.json({ error: 'Not found' }, 404)
    try {
      return c.html(renderIndexHtml())
    } catch {
      return c.text('vmd client bundle not found. Run: bun run build', 500)
    }
  })

  return { app }
}
