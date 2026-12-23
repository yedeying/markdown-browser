import { test, expect, beforeEach, afterEach } from 'bun:test'
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { buildGitToolCommands, createDiffRouter, isLikelyReadOnlyPath } from './diff.js'

let dir: string
let leftFile: string
let rightFile: string
let distDir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'vmd-diff-route-'))
  // macOS tmpdir 是只读临时目录，这里测试时用非 tmp 逻辑单独验证
  distDir = join(dir, 'dist')
  leftFile = join(dir, 'left.txt')
  rightFile = join(dir, 'right.txt')
  writeFileSync(leftFile, 'hello\nold')
  writeFileSync(rightFile, 'hello\nnew')
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

test('isLikelyReadOnlyPath marks /dev/null and temp files read-only', () => {
  expect(isLikelyReadOnlyPath('/dev/null')).toBe(true)
  expect(isLikelyReadOnlyPath(leftFile, false)).toBe(true)
  expect(isLikelyReadOnlyPath(leftFile, true)).toBe(false)
})

test('diff router enforces allowlist, read-only guards, saves output, and reports finish exitCode', async () => {
  let exitCode: number | null = null
  const { app } = createDiffRouter(
    {
      kind: 'file-3way',
      basePath: leftFile,
      leftPath: leftFile,
      rightPath: rightFile,
      outputPath: rightFile,
    },
    distDir,
    (code) => { exitCode = code },
  )

  const sessionRes = await app.request('/api/diff/session')
  expect(sessionRes.status).toBe(200)
  const session = await sessionRes.json() as { kind: string; left: { writable: boolean }; output: { writable: boolean } }
  expect(session.kind).toBe('file-3way')
  expect(session.left.writable).toBe(false)
  expect(session.output.writable).toBe(true)

  // Unregistered side rejected
  const badSide = await app.request('/api/diff/save', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ side: 'left', content: 'hack' }),
  })
  expect(badSide.status).toBe(404)

  // Output side writes cleanly
  const okSave = await app.request('/api/diff/save', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ side: 'output', content: 'hello\nmerged' }),
  })
  expect(okSave.status).toBe(200)
  expect(readFileSync(rightFile, 'utf-8')).toBe('hello\nmerged')

  // Finish reports exit code 0 when resolved
  const fin = await app.request('/api/diff/finish', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'done', resolved: true }),
  })
  expect(fin.status).toBe(200)
  expect((await fin.json() as { exitCode: number }).exitCode).toBe(0)
  await new Promise((r) => setTimeout(r, 100))
  expect(exitCode as number | null).toBe(0)
})

test('buildGitToolCommands generates difftool and mergetool config entries', () => {
  const cmds = buildGitToolCommands('/usr/local/bin/vmd', true)
  const joined = cmds.map((c) => c.args.join(' '))
  expect(joined.some((s) => s.includes('--global diff.tool vmd'))).toBe(true)
  expect(joined.some((s) => s.includes('--global difftool.vmd.cmd') && s.includes('diff "$LOCAL" "$REMOTE"'))).toBe(true)
  expect(joined.some((s) => s.includes('--global merge.tool vmd'))).toBe(true)
  expect(joined.some((s) => s.includes('--global mergetool.vmd.trustExitCode true'))).toBe(true)
})
