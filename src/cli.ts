import { resolve, basename } from 'path'
import { existsSync, readFileSync, statSync } from 'fs'
import { spawnSync } from 'node:child_process'
import { startServer } from './server/index.js'
import { readStartupConfig, resolveStartupMode } from './server/startup-mode.js'
import { buildGitToolCommands } from './server/routes/diff.js'
import { collectGitRepoDiff } from './server/git-diff.js'
import {
  collectDirPairEntries,
  collectPartialChangesetEntry,
  findGitParentGroupKey,
} from './server/dir-diff.js'
import { hasConflictMarkers } from './shared/diff/conflictParser.js'
import type { DiffServerConfig, MountConfig } from './types.js'

// import.meta.dir 在 Bun 构建产物中返回当前文件所在目录（dist/）
const __dirname: string = ((import.meta as unknown as Record<string, unknown>).dir as string | undefined)
  ?? resolve(new URL(import.meta.url).pathname, '..')

const HELP = `
Markdown Browser

用法:
  vmd <文件或目录>                       预览单文件或目录
  vmd --workspace <工作区目录>           多挂载模式（从 <workspace>/.vmd-config.json 加载配置）
  vmd diff [git目录]                     查看 Git 工作区 diff（默认包含未跟踪新文件）
  vmd diff -                             从 stdin 读取 unified diff / git diff
  vmd diff <left> <right>                双文件对比（自动打开浏览器，支持 Merge & 撤销/保存）
  vmd diff <file.diff|conflict>          预览 .diff/.patch 或解决单文件冲突标记
  vmd diff --merge --base <B> --local <L> --remote <R> --output <M>
  vmd merge <BASE> <LOCAL> <REMOTE> <MERGED>
  vmd diff --setup-git [--global]        一键配置 git difftool / mergetool

选项:
  -h, --help                            显示帮助信息
  -p, --port <n>                        指定端口号（默认 8888；diff 模式默认随机端口 0）
  --host <host>                         绑定主机（默认 0.0.0.0）
  -P, --password <pw>                   访问密码（也可用 VMD_PASSWORD 环境变量）
  --workspace <dir>                     工作区根目录（多挂载模式）
  --mount <alias>:<name>:<subpath>      追加挂载点（可多次使用），仅 --workspace 模式有效
  --plugins <dir>                       外部插件目录（也可用 VMD_PLUGINS_DIR 环境变量）
  --no-open                             diff / merge 模式不自动打开浏览器
  --git                                 显式使用当前目录 Git diff
  --staged, --cached                    查看已暂存（staged）的 Git diff
  --no-untracked                        Git diff 不包含未跟踪的新文件

示例:
  vmd README.md
  vmd ./docs/ --port 9000
  vmd --workspace /workspace -P mypass
  vmd --workspace /workspace --mount work:工作:work --mount notes:笔记:personal-doc
`

interface ParsedArgs {
  path?: string
  workspace?: string
  mounts: MountConfig[]
  port: number
  host: string
  password?: string
  pluginsDir?: string
}

function parseArgs(argv: string[]): ParsedArgs | null {
  const args = argv.slice(2)

  if (args.length === 0 || args.includes('-h') || args.includes('--help')) {
    console.log(HELP)
    process.exit(args.length === 0 ? 1 : 0)
  }

  let port = 8888
  let host = '0.0.0.0'
  let pathArg: string | undefined
  let workspace: string | undefined
  let pluginsDir: string | undefined = process.env.VMD_PLUGINS_DIR?.trim() || undefined
  const mounts: MountConfig[] = []

  let password: string | undefined = process.env.VMD_PASSWORD !== undefined
    ? process.env.VMD_PASSWORD
    : undefined

  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (a === '-p' || a === '--port') {
      port = parseInt(args[++i] ?? '8888')
    } else if (a === '--host') {
      host = args[++i] ?? '0.0.0.0'
    } else if (a === '-P' || a === '--password') {
      password = args[++i] ?? ''
    } else if (a === '--admin-password') {
      // 向后兼容：参数已弃用，静默忽略
      args[++i]
    } else if (a === '--workspace') {
      workspace = args[++i]
    } else if (a === '--plugins') {
      pluginsDir = args[++i]
    } else if (a === '--mount') {
      // 格式：alias:name:path  （name 可省略，冒号仍需保留：alias::path）
      const spec = args[++i] ?? ''
      const parts = spec.split(':')
      if (parts.length < 2) {
        console.error(`\x1b[31m错误: --mount 格式应为 alias:name:path 或 alias:path\x1b[0m`)
        process.exit(1)
      }
      let alias: string, name: string, mpath: string
      if (parts.length === 2) {
        alias = parts[0]
        name = parts[0]
        mpath = parts[1]
      } else {
        alias = parts[0]
        name = parts[1] || parts[0]
        mpath = parts.slice(2).join(':')
      }
      mounts.push({ alias, name, path: mpath })
    } else if (!a.startsWith('-')) {
      pathArg = a
    }
  }

  if (password !== undefined && password.trim() === '') {
    console.error('\x1b[31m错误: 密码不能为空\x1b[0m')
    process.exit(1)
  }

  if (!pathArg && !workspace) {
    console.error('\x1b[31m错误: 请指定文件/目录，或使用 --workspace 启用多挂载模式\x1b[0m')
    process.exit(1)
  }

  return { path: pathArg, workspace, mounts, port, host, password, pluginsDir }
}

function warn(messages: string[]) {
  for (const m of messages) {
    console.warn(`\x1b[33m⚠ ${m}\x1b[0m`)
  }
}

async function runDiffSubcommand(subArgs: string[], isMergeAlias: boolean): Promise<number> {
  const distPath = resolve(__dirname, 'client')
  if (subArgs.includes('-h') || subArgs.includes('--help')) {
    console.log(HELP)
    return 0
  }

  let setupGit = false
  let setupGlobal = false
  let mergeMode = isMergeAlias
  let openBrowser = true
  let gitMode = false
  let staged = false
  let noUntracked = false
  let partialChangeset = false
  let relativePath: string | undefined
  let port = 0
  let basePath: string | undefined
  let localPath: string | undefined
  let remotePath: string | undefined
  let outputPath: string | undefined
  let labelLeft: string | undefined
  let labelRight: string | undefined
  const positional: string[] = []

  for (let i = 0; i < subArgs.length; i++) {
    const a = subArgs[i]
    if (a === '--setup-git') setupGit = true
    else if (a === '--global') setupGlobal = true
    else if (a === '--merge') mergeMode = true
    else if (a === '--no-open') openBrowser = false
    else if (a === '--git') gitMode = true
    else if (a === '--staged' || a === '--cached') staged = true
    else if (a === '--no-untracked') noUntracked = true
    else if (a === '--partial-changeset') partialChangeset = true
    else if (a === '--relative-path') relativePath = subArgs[++i]
    else if (a === '-p' || a === '--port') port = parseInt(subArgs[++i] ?? '0') || 0
    else if (a === '--base') basePath = subArgs[++i]
    else if (a === '--local' || a === '--left') localPath = subArgs[++i]
    else if (a === '--remote' || a === '--right') remotePath = subArgs[++i]
    else if (a === '--output' || a === '--merged') outputPath = subArgs[++i]
    else if (a === '--label-left') labelLeft = subArgs[++i]
    else if (a === '--label-right') labelRight = subArgs[++i]
    else positional.push(a)
  }

  const readStdinText = (): string => {
    try {
      return readFileSync(0, 'utf-8')
    } catch {
      return ''
    }
  }

  if (setupGit) {
    const candidateBin = resolve(__dirname, '..', 'vmd')
    const vmdExec = existsSync(candidateBin) ? candidateBin : process.argv[1] || 'vmd'
    const cmds = buildGitToolCommands(vmdExec, setupGlobal)
    for (const cmd of cmds) {
      const proc = spawnSync('git', cmd.args, { stdio: 'inherit' })
      if (proc.status !== 0) {
        console.error(`\x1b[31m执行失败: git ${cmd.args.join(' ')}\x1b[0m`)
        return proc.status ?? 1
      }
      console.log(`git ${cmd.args.join(' ')}`)
    }
    console.log(`\x1b[32m✓ 已完成 Git difftool / mergetool 配置（${setupGlobal ? 'global' : 'local'}）\x1b[0m`)
    return 0
  }

  if (!existsSync(distPath)) {
    console.error(`\x1b[31m错误: 构建产物不存在 (${distPath})\x1b[0m`)
    console.error('\x1b[33m请先运行: bun run build\x1b[0m')
    return 1
  }

  let diffConfig: DiffServerConfig
  if (mergeMode) {
    const b = basePath ?? positional[0]
    const l = localPath ?? positional[1]
    const r = remotePath ?? positional[2]
    const m = outputPath ?? positional[3]
    if (!b || !l || !r || !m) {
      console.error('\x1b[31m错误: merge 模式需要 base / local / remote / output 四个路径\x1b[0m')
      return 1
    }
    diffConfig = {
      kind: 'file-3way',
      basePath: b === '/dev/null' ? '/dev/null' : resolve(b),
      leftPath: l === '/dev/null' ? '/dev/null' : resolve(l),
      rightPath: r === '/dev/null' ? '/dev/null' : resolve(r),
      outputPath: resolve(m),
      labelBase: 'BASE',
      labelLeft: labelLeft || 'LOCAL',
      labelRight: labelRight || 'REMOTE',
      labelOutput: 'MERGED',
      openBrowser,
    }
  } else if (positional.length >= 2) {
    const leftRaw = positional[0]
    const rightRaw = positional[1]
    const leftAbs = leftRaw === '/dev/null' ? '/dev/null' : resolve(leftRaw)
    const rightAbs = rightRaw === '/dev/null' ? '/dev/null' : resolve(rightRaw)
    const bothDirs =
      leftRaw !== '/dev/null' &&
      rightRaw !== '/dev/null' &&
      existsSync(leftAbs) &&
      existsSync(rightAbs) &&
      statSync(leftAbs).isDirectory() &&
      statSync(rightAbs).isDirectory()

    if (bothDirs) {
      const entries = collectDirPairEntries(leftAbs, rightAbs)
      if (entries.length === 0) {
        console.log('两目录内容完全一致')
        return 0
      }
      diffConfig = {
        kind: 'multi-2way',
        multiFiles: entries,
        title: `Diff: ${basename(leftAbs)} ↔ ${basename(rightAbs)}`,
        openBrowser,
      }
    } else if (partialChangeset) {
      const counter = parseInt(process.env.GIT_DIFF_PATH_COUNTER || '1', 10) || 1
      const total = parseInt(process.env.GIT_DIFF_PATH_TOTAL || '1', 10) || 1
      const groupKey = findGitParentGroupKey(process.cwd())
      const collected = collectPartialChangesetEntry({
        leftPath: leftRaw,
        rightPath: rightRaw,
        relativePath,
        counter,
        total,
        groupKey,
      })
      if (!collected.ready) {
        return 0
      }
      diffConfig = {
        kind: 'multi-2way',
        multiFiles: collected.entries,
        title: `Git Difftool (${collected.entries.length} 个文件)`,
        openBrowser,
      }
    } else {
      diffConfig = {
        kind: 'file-2way',
        leftPath: leftAbs,
        rightPath: rightAbs,
        labelLeft,
        labelRight,
        openBrowser,
      }
    }
  } else if (positional.length === 1) {
    if (positional[0] === '-') {
      const patchContent = readStdinText()
      diffConfig = { kind: 'patch', patchContent, patchTitle: 'Patch: stdin', openBrowser }
    } else {
      const target = resolve(positional[0])
      if (!existsSync(target)) {
        console.error(`\x1b[31m错误: 路径不存在: ${positional[0]}\x1b[0m`)
        return 1
      }
      const st = statSync(target)
      if (st.isDirectory()) {
        const res = collectGitRepoDiff(target, { staged, includeUntracked: !noUntracked })
        if (!res) {
          console.error(`\x1b[31m错误: 目录不是 Git 仓库: ${positional[0]}\x1b[0m`)
          return 1
        }
        if (!res.patchContent.trim()) {
          console.log('工作区暂无变更')
          return 0
        }
        diffConfig = {
          kind: 'patch',
          patchContent: res.patchContent,
          patchSections: res.sections,
          patchTitle: `Git Diff: ${res.repoName}${staged ? ' (staged)' : ''}`,
          openBrowser,
        }
      } else if (st.isFile()) {
        const lower = target.toLowerCase()
        if (lower.endsWith('.diff') || lower.endsWith('.patch')) {
          diffConfig = { kind: 'patch', patchPath: target, openBrowser }
        } else {
          const content = readFileSync(target, 'utf-8')
          if (hasConflictMarkers(content)) {
            diffConfig = { kind: 'conflict-file', outputPath: target, openBrowser }
          } else {
            console.error('\x1b[31m错误: 请提供两个文件进行对比，或传入 Git 目录 / .diff/.patch / 含冲突标记的文件\x1b[0m')
            return 1
          }
        }
      } else {
        console.error(`\x1b[31m错误: 不支持的路径类型: ${positional[0]}\x1b[0m`)
        return 1
      }
    }
  } else {
    if (!gitMode && !process.stdin.isTTY) {
      const patchContent = readStdinText()
      diffConfig = { kind: 'patch', patchContent, patchTitle: 'Patch: stdin', openBrowser }
    } else {
      const res = collectGitRepoDiff(process.cwd(), { staged, includeUntracked: !noUntracked })
      if (!res) {
        console.error('\x1b[31m错误: 当前目录不是 Git 仓库（请传入文件/目录参数或使用 --setup-git）\x1b[0m')
        return 1
      }
      if (!res.patchContent.trim()) {
        console.log('工作区暂无变更')
        return 0
      }
      diffConfig = {
        kind: 'patch',
        patchContent: res.patchContent,
        patchSections: res.sections,
        patchTitle: `Git Diff: ${res.repoName}${staged ? ' (staged)' : ''}`,
        openBrowser,
      }
    }
  }

  const exitCode = await startServer({
    mode: 'diff',
    diffConfig,
    port,
    host: '127.0.0.1',
    distPath,
  })
  return typeof exitCode === 'number' ? exitCode : 0
}

async function main() {
  const rawSub = process.argv[2]
  if (rawSub === 'diff' || rawSub === 'merge') {
    const code = await runDiffSubcommand(process.argv.slice(3), rawSub === 'merge')
    process.exit(code)
  }

  const parsed = parseArgs(process.argv)
  if (!parsed) return

  const { path: inputPath, workspace, mounts, port, host, password, pluginsDir: rawPluginsDir } = parsed
  const distPath = resolve(__dirname, 'client')
  const resolvePluginsDir = (fallbackRoot?: string): string | undefined => {
    if (rawPluginsDir) return resolve(rawPluginsDir)
    if (fallbackRoot) {
      const candidate = resolve(fallbackRoot, '.vmd-plugins')
      if (existsSync(candidate) && statSync(candidate).isDirectory()) return candidate
    }
    return undefined
  }

  if (!existsSync(distPath)) {
    console.error(`\x1b[31m错误: 构建产物不存在 (${distPath})\x1b[0m`)
    console.error('\x1b[33m请先运行: bun run build\x1b[0m')
    process.exit(1)
  }

  // 多挂载模式优先
  if (workspace) {
    const wsAbs = resolve(workspace)
    if (!existsSync(wsAbs)) {
      console.error(`\x1b[31m错误: 工作区不存在: ${wsAbs}\x1b[0m`)
      process.exit(1)
    }
    const st = statSync(wsAbs)
    if (!st.isDirectory()) {
      console.error(`\x1b[31m错误: 工作区不是目录: ${wsAbs}\x1b[0m`)
      process.exit(1)
    }
    const resolved = resolveStartupMode(
      { kind: 'workspace', path: wsAbs, hasExplicitMounts: mounts.length > 0 },
      readStartupConfig(wsAbs),
    )
    warn(resolved.warnings)

    if (resolved.mode === 'dir') {
      console.log(`\x1b[34m📁 目录模式（来自 .vmd-config.json）: ${resolved.basePath}\x1b[0m`)
      await startServer({
        mode: 'dir',
        basePath: resolved.basePath!,
        configDir: resolved.configDir,
        port,
        host,
        distPath,
        pluginsDir: resolvePluginsDir(wsAbs),
        password,
      })
      return
    }

    console.log(`\x1b[34m🗂  多挂载模式: workspace=${wsAbs}\x1b[0m`)
    await startServer({
      mode: 'multi',
      workspace: wsAbs,
      configDir: resolved.configDir,
      mounts,
      port,
      host,
      distPath,
      pluginsDir: resolvePluginsDir(wsAbs),
      password,
    })
    return
  }

  // 单文件 / 单目录模式（向后兼容）
  const absPath = resolve(inputPath!)
  if (!existsSync(absPath)) {
    console.error(`\x1b[31m错误: 路径 '${inputPath}' 不存在\x1b[0m`)
    process.exit(1)
  }
  const stat = statSync(absPath)

  if (stat.isDirectory()) {
    const resolved = resolveStartupMode(
      { kind: 'dir', path: absPath, hasExplicitMounts: mounts.length > 0 },
      readStartupConfig(absPath),
    )
    warn(resolved.warnings)

    if (resolved.mode === 'multi') {
      console.log(`\x1b[34m🗂  多挂载模式（来自 .vmd-config.json）: workspace=${resolved.workspace}\x1b[0m`)
      await startServer({
        mode: 'multi',
        workspace: resolved.workspace!,
        configDir: resolved.configDir,
        mounts,
        port,
        host,
        distPath,
        pluginsDir: resolvePluginsDir(resolved.workspace),
        password,
      })
      return
    }

    const basePath = resolved.basePath!
    if (resolved.source === 'config') {
      console.log(`\x1b[34m📁 目录模式（来自 .vmd-config.json）: ${basePath}\x1b[0m`)
    } else {
      console.log(`\x1b[34m📁 目录模式: ${basePath}\x1b[0m`)
    }
    await startServer({
      mode: 'dir',
      basePath,
      configDir: resolved.configDir,
      port,
      host,
      distPath,
      pluginsDir: resolvePluginsDir(basePath),
      password,
    })
  } else if (stat.isFile()) {
    const ext = absPath.toLowerCase()
    if (!ext.endsWith('.md') && !ext.endsWith('.markdown')) {
      console.error(`\x1b[31m错误: '${inputPath}' 不是 Markdown 文件\x1b[0m`)
      process.exit(1)
    }
    console.log(`\x1b[34m📄 单文件模式: ${absPath}\x1b[0m`)
    await startServer({
      mode: 'single',
      basePath: absPath,
      port,
      host,
      distPath,
      pluginsDir: resolvePluginsDir(),
      password,
    })
  } else {
    console.error(`\x1b[31m错误: '${inputPath}' 不是有效的文件或目录\x1b[0m`)
    process.exit(1)
  }
}

main().catch((e) => {
  console.error('\x1b[31m错误:', e.message, '\x1b[0m')
  process.exit(1)
})
