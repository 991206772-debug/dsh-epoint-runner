import { execFile, spawn } from 'node:child_process'
import { access, readdir, readFile, realpath } from 'node:fs/promises'
import { basename, isAbsolute, join, relative, sep, win32 } from 'node:path'
import { promisify } from 'node:util'
import { parseNetstatListening } from './monitor.js'
import {
  extractJavaHomeFromLauncher,
  inspectEffectiveEnvironment,
  inspectJavaHome,
} from './settings.js'

const MAX_SOURCE_FILES = 400
const MAX_SOURCE_BYTES = 512 * 1024
const CMD_TIMEOUT_MS = 6000
const CONSOLE_LIMIT = 400
const execFileAsync = promisify(execFile)

async function pathExists(targetPath) {
  try {
    await access(targetPath)
    return true
  } catch {
    return false
  }
}

async function resolveF10JavaHome(project, toolchainOverrides = {}, envContext = null) {
  const explicitJavaHome = typeof toolchainOverrides?.javaHome === 'string' ? toolchainOverrides.javaHome.trim() : ''
  if (explicitJavaHome) {
    const info = await inspectJavaHome(explicitJavaHome, { runVersionProbe: false })
    if (info.valid) return info.path
  }

  const projectJavaHome = project?.f10?.toolchain?.javaHome || ''
  if (projectJavaHome) {
    const info = await inspectJavaHome(projectJavaHome, { runVersionProbe: false })
    if (info.valid) return info.path
  }

  const resolvedEnv = envContext?.effective
    ? envContext
    : await inspectEffectiveEnvironment(envContext || {})
  if (resolvedEnv.effective?.f10?.javaHome) {
    return resolvedEnv.effective.f10.javaHome
  }

  const launcher = toolchainOverrides?.gradleLauncher
    || project?.f10?.toolchain?.gradleLauncher
    || resolvedEnv.effective?.f10?.gradleLauncher
  if (launcher) {
    const extracted = await extractJavaHomeFromLauncher(launcher)
    if (extracted) {
      const info = await inspectJavaHome(extracted)
      if (info.valid && (info.major === null || info.major === 21)) return info.path
    }
  }

  // 严禁盲目回退到电脑默认 JAVA_HOME（可能是 JDK 8），仅当版本确认为 21 时采纳
  if (process.env.JAVA21_HOME) {
    const info = await inspectJavaHome(process.env.JAVA21_HOME)
    if (info.valid && (info.major === null || info.major === 21)) return info.path
  }
  if (process.env.JAVA_HOME) {
    const info = await inspectJavaHome(process.env.JAVA_HOME)
    if (info.valid && info.major === 21) return info.path
  }
  return ''
}

export async function resolveDebugTools(project, toolchainOverrides = {}, envContext = null) {
  let javaHome = ''
  if (project?.framework === 'f9') {
    javaHome = (typeof toolchainOverrides?.javaHome === 'string' ? toolchainOverrides.javaHome.trim() : '')
      || project.maven?.toolchain?.javaHome
      || envContext?.effective?.f9?.javaHome
      || ''
  } else {
    javaHome = await resolveF10JavaHome(project, toolchainOverrides, envContext)
  }

  if (!javaHome) {
    return { javaHome: '', jdbExe: '', jstackExe: '' }
  }
  const jdbCandidate = win32.join(javaHome, 'bin', 'jdb.exe')
  const jstackCandidate = win32.join(javaHome, 'bin', 'jstack.exe')
  const [hasJdb, hasJstack] = await Promise.all([pathExists(jdbCandidate), pathExists(jstackCandidate)])
  return {
    javaHome,
    jdbExe: hasJdb ? jdbCandidate : '',
    jstackExe: hasJstack ? jstackCandidate : '',
  }
}

export async function collectSourceRoots(project) {
  if (!project?.directory) return []
  const roots = []
  const seen = new Set()

  async function addJavaRoot(moduleDir, moduleName) {
    const candidate = join(moduleDir, 'src', 'main', 'java')
    if (!(await pathExists(candidate))) return
    let realDir
    try {
      realDir = await realpath(candidate)
    } catch {
      return
    }
    const key = realDir.toLowerCase()
    if (seen.has(key)) return
    seen.add(key)
    roots.push({ moduleName, moduleDir, sourceRoot: realDir })
  }

  await addJavaRoot(project.directory, project.name || basename(project.directory))

  if (project.framework === 'f9') {
    for (const mod of project.maven?.relatedModules || []) {
      if (mod?.directory && !mod.isAggregator) await addJavaRoot(mod.directory, mod.name || mod.artifactId || basename(mod.directory))
    }
  } else {
    for (const build of project.hotload?.includedBuilds || []) {
      if (!build?.directory) continue
      await addJavaRoot(build.directory, build.name || basename(build.directory))
      const subEntries = await readdir(build.directory, { withFileTypes: true }).catch(() => [])
      for (const entry of subEntries) {
        if (!entry.isDirectory() || entry.name.startsWith('.')) continue
        if (['build', 'target', 'node_modules', 'gradle', 'dist', 'logs'].includes(entry.name)) continue
        await addJavaRoot(join(build.directory, entry.name), entry.name)
      }
    }
  }
  return roots
}

export function extractPrimaryFqcn(sourceText, fallbackRelativePath = '') {
  const text = String(sourceText || '')
  const pkgMatch = text.match(/^\s*package\s+([a-zA-Z_][\w.]*)\s*;/m)
  const pkg = pkgMatch ? pkgMatch[1] : ''
  const clean = text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\r\n]*/g, '')
  const pubMatch = clean.match(/\bpublic\s+(?:abstract\s+|final\s+|sealed\s+|non-sealed\s+)*(?:class|interface|enum|record)\s+([A-Za-z_$][\w$]*)/)
  const anyMatch = pubMatch || clean.match(/\b(?:class|interface|enum|record)\s+([A-Za-z_$][\w$]*)/)
  const simpleName = anyMatch?.[1] || basename(fallbackRelativePath, '.java')
  return {
    packageName: pkg,
    className: simpleName,
    fqcn: pkg ? `${pkg}.${simpleName}` : simpleName,
  }
}

export async function listSourceFiles(project, query = '') {
  const roots = await collectSourceRoots(project)
  const needle = String(query || '').trim().toLowerCase()
  const items = []

  async function walk(rootInfo, dir) {
    if (items.length >= MAX_SOURCE_FILES) return
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
    entries.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name))
    for (const entry of entries) {
      if (items.length >= MAX_SOURCE_FILES) return
      if (entry.name.startsWith('.')) continue
      const fullPath = join(dir, entry.name)
      if (entry.isDirectory()) {
        await walk(rootInfo, fullPath)
      } else if (entry.isFile() && entry.name.endsWith('.java')) {
        const relPath = relative(rootInfo.sourceRoot, fullPath).replace(/\\/g, '/')
        const fqcn = relPath.slice(0, -'.java'.length).replace(/\//g, '.')
        const lastDot = fqcn.lastIndexOf('.')
        const packageName = lastDot >= 0 ? fqcn.slice(0, lastDot) : ''
        const className = lastDot >= 0 ? fqcn.slice(lastDot + 1) : fqcn
        if (needle) {
          const hay = `${fqcn} ${relPath} ${rootInfo.moduleName}`.toLowerCase()
          if (!hay.includes(needle)) continue
        }
        items.push({
          id: `${rootInfo.moduleName}::${relPath}`,
          moduleName: rootInfo.moduleName,
          relativePath: relPath,
          packageName,
          className,
          fqcn,
        })
      }
    }
  }

  for (const rootInfo of roots) {
    await walk(rootInfo, rootInfo.sourceRoot)
    if (items.length >= MAX_SOURCE_FILES) break
  }
  return { files: items, truncated: items.length >= MAX_SOURCE_FILES, rootCount: roots.length }
}

async function hasAnyJavaFile(dir) {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue
    const fullPath = join(dir, entry.name)
    if (entry.isFile() && entry.name.endsWith('.java')) return true
    if (entry.isDirectory() && await hasAnyJavaFile(fullPath)) return true
  }
  return false
}

async function collectModulePackages(rootInfo) {
  const pkgMap = new Map()
  let fileCount = 0

  async function walk(dir) {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue
      const fullPath = join(dir, entry.name)
      if (entry.isDirectory()) {
        await walk(fullPath)
      } else if (entry.isFile() && entry.name.endsWith('.java')) {
        const relPath = relative(rootInfo.sourceRoot, fullPath).replace(/\\/g, '/')
        const fqcn = relPath.slice(0, -'.java'.length).replace(/\//g, '.')
        const lastDot = fqcn.lastIndexOf('.')
        const packageName = lastDot >= 0 ? fqcn.slice(0, lastDot) : ''
        const className = lastDot >= 0 ? fqcn.slice(lastDot + 1) : fqcn
        const pkgKey = packageName || '(default)'
        let bucket = pkgMap.get(pkgKey)
        if (!bucket) {
          bucket = []
          pkgMap.set(pkgKey, bucket)
        }
        bucket.push({
          id: `${rootInfo.moduleName}::${relPath}`,
          moduleName: rootInfo.moduleName,
          relativePath: relPath,
          packageName,
          className,
          fqcn,
        })
        fileCount++
      }
    }
  }

  await walk(rootInfo.sourceRoot)
  const packages = [...pkgMap.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([packageName, files]) => ({
      packageName,
      files: files.sort((a, b) => a.className.localeCompare(b.className)),
    }))
  return { moduleName: rootInfo.moduleName, fileCount, packages }
}

export async function listSourceTree(project, moduleName = '') {
  const roots = await collectSourceRoots(project)
  if (moduleName) {
    const target = roots.find(r => r.moduleName === moduleName)
    if (!target) return { moduleName, fileCount: 0, packages: [] }
    return collectModulePackages(target)
  }

  const modules = await Promise.all(roots.map(async rootInfo => ({
    moduleName: rootInfo.moduleName,
    hasFiles: await hasAnyJavaFile(rootInfo.sourceRoot),
  })))

  let initialModule = null
  const firstNonEmpty = roots.find((_, idx) => modules[idx]?.hasFiles)
  if (firstNonEmpty) {
    initialModule = await collectModulePackages(firstNonEmpty)
  }

  return {
    rootCount: roots.length,
    modules,
    initialModule,
  }
}

export async function readSourceFile(project, moduleName, relativePath) {
  if (typeof relativePath !== 'string' || !relativePath.trim() || !relativePath.endsWith('.java')) {
    throw new Error('仅支持读取工程内的 .java 源码文件')
  }
  const normalizedRel = relativePath.trim().replace(/\\/g, '/')
  if (normalizedRel.startsWith('/') || normalizedRel.includes('..') || /^[A-Za-z]:/.test(normalizedRel)) {
    throw new Error('源码路径不合法')
  }

  const roots = await collectSourceRoots(project)
  const candidates = moduleName ? roots.filter(r => r.moduleName === moduleName) : roots
  for (const rootInfo of candidates) {
    const candidate = join(rootInfo.sourceRoot, normalizedRel)
    const rel = relative(rootInfo.sourceRoot, candidate)
    if (!rel || rel.startsWith('..' + sep) || rel === '..' || isAbsolute(rel)) continue
    if (!(await pathExists(candidate))) continue
    const realTarget = await realpath(candidate)
    const realRel = relative(rootInfo.sourceRoot, realTarget)
    if (!realRel || realRel.startsWith('..' + sep) || realRel === '..' || isAbsolute(realRel)) {
      throw new Error('源码路径超出工程范围')
    }
    const content = await readFile(realTarget, 'utf8')
    if (Buffer.byteLength(content, 'utf8') > MAX_SOURCE_BYTES) {
      throw new Error('源码文件过大，无法在面板打开')
    }
    const meta = extractPrimaryFqcn(content, normalizedRel)
    return {
      id: `${rootInfo.moduleName}::${normalizedRel}`,
      moduleName: rootInfo.moduleName,
      relativePath: normalizedRel,
      packageName: meta.packageName,
      className: meta.className,
      fqcn: meta.fqcn,
      lines: content.split(/\r?\n/),
    }
  }
  throw new Error('工程源码目录中未找到该文件：' + normalizedRel)
}

export async function findSourceForLocation(project, fqcn, fileHint = '') {
  if (!fqcn && !fileHint) return null
  const outerFqcn = String(fqcn || '').split('$')[0]
  const expectedRel = outerFqcn ? outerFqcn.replace(/\./g, '/') + '.java' : ''
  const roots = await collectSourceRoots(project)

  if (expectedRel) {
    for (const rootInfo of roots) {
      const candidate = join(rootInfo.sourceRoot, expectedRel)
      if (await pathExists(candidate)) {
        return {
          id: `${rootInfo.moduleName}::${expectedRel}`,
          moduleName: rootInfo.moduleName,
          relativePath: expectedRel,
          fqcn: outerFqcn,
        }
      }
    }
  }
  if (fileHint) {
    const { files } = await listSourceFiles(project, basename(fileHint, '.java'))
    const exact = files.find(f => f.relativePath.endsWith('/' + fileHint) || f.relativePath === fileHint)
    if (exact) return exact
  }
  return null
}

async function runDumpCommand(command, args, options) {
  try {
    const { stdout, stderr } = await execFileAsync(command, args, { ...options, windowsHide: true })
    return { status: 0, stdout, stderr }
  } catch (error) {
    if (typeof error.code !== 'number') return { error }
    return { status: error.code, stdout: error.stdout, stderr: error.stderr }
  }
}

function describeDumpCommandError(command, error) {
  let reason = error.message
  if (error.code === 'ENOENT') reason = '找不到可执行文件'
  else if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') reason = '输出超过缓冲区上限'
  else if (error.killed || error.code === 'ETIMEDOUT') reason = '运行超时'
  return new Error('执行 ' + command + ' 失败：' + reason, { cause: error })
}

export async function captureThreadDump(project, { port, toolchainOverrides = {}, envContext = null, execSyncFn, runCommand = execSyncFn || runDumpCommand } = {}) {
  const tools = await resolveDebugTools(project, toolchainOverrides, envContext)
  if (!tools.jstackExe) {
    throw new Error('未找到对应 JDK 的 jstack.exe，请在「环境配置」中检查 JDK 目录')
  }
  const targetPort = Number(port || project?.port)
  if (!Number.isInteger(targetPort) || targetPort < 1 || targetPort > 65535) {
    throw new Error('请先提供有效的应用监听端口')
  }

  const pidResult = await runCommand('netstat.exe', ['-ano'], { timeout: 6000, maxBuffer: 2 * 1024 * 1024 })
  if (pidResult.error) throw describeDumpCommandError('netstat.exe', pidResult.error)
  if (pidResult.status !== 0) throw new Error('查询监听端口失败，netstat 退出码 ' + pidResult.status)
  const pid = parseNetstatListening(pidResult.stdout).get(targetPort)?.[0]?.pid
  if (!pid) {
    throw new Error(`未找到监听端口 ${targetPort} 的运行中 Java 进程`)
  }

  const jstackRes = await runCommand(tools.jstackExe, ['-l', String(pid)], {
    timeout: 10_000,
    maxBuffer: 8 * 1024 * 1024,
    env: {
      ...process.env,
      JAVA_TOOL_OPTIONS: '-Duser.language=en -Duser.country=US -Dfile.encoding=UTF-8',
    },
  })
  if (jstackRes.error) {
    throw describeDumpCommandError('jstack.exe', jstackRes.error)
  }
  const output = (jstackRes.stdout || jstackRes.stderr || '').trim()
  if (jstackRes.status !== 0 && !output) {
    throw new Error(`jstack 退出码 ${jstackRes.status}`)
  }
  return {
    pid,
    port: targetPort,
    capturedAt: new Date().toISOString(),
    output: output.split(/\r?\n/).slice(0, 1200).join('\n'),
  }
}

const PROMPT_TAIL_RE = /(?:^|\r?\n)((?:[^\r\n>\[\]]+\[\d+\]|>)\s*)$/

export function parseHitOrStepEvent(line) {
  const match = String(line || '').match(/^(Breakpoint hit|Step completed):\s+"thread=([^"]+)",\s+([^,(]+)\(\),\s+line=(\d+)/)
  if (!match) return null
  const fullMethod = match[3].trim()
  const lastDot = fullMethod.lastIndexOf('.')
  const className = lastDot >= 0 ? fullMethod.slice(0, lastDot) : fullMethod
  const method = lastDot >= 0 ? fullMethod.slice(lastDot + 1) : ''
  return {
    kind: match[1] === 'Breakpoint hit' ? 'breakpoint' : 'step',
    thread: match[2],
    className,
    method,
    line: Number(match[4]),
  }
}

export function parseWhereOutput(text) {
  const frames = []
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const match = rawLine.match(/^\s*\[(\d+)\]\s+([^\s(]+)\s+\(([^)]+)\)\s*$/)
    if (!match) continue
    const index = Number(match[1])
    const target = match[2]
    const loc = match[3]
    const lastDot = target.lastIndexOf('.')
    const className = lastDot >= 0 ? target.slice(0, lastDot) : target
    const method = lastDot >= 0 ? target.slice(lastDot + 1) : ''
    let file = loc
    let line = null
    const fileMatch = loc.match(/^([^:]+):(\d+)$/)
    if (fileMatch) {
      file = fileMatch[1]
      line = Number(fileMatch[2])
    }
    frames.push({ index, className, method, file, line, raw: rawLine.trim() })
  }
  return frames
}

export function parseLocalsOutput(text) {
  const locals = []
  let group = 'local'
  let warning = ''
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const trimmed = rawLine.trim()
    if (!trimmed) continue
    if (/^Method arguments:$/i.test(trimmed)) {
      group = 'arg'
      continue
    }
    if (/^Local variables:$/i.test(trimmed)) {
      group = 'local'
      continue
    }
    if (/Local variable information not available/i.test(trimmed)) {
      warning = '当前类编译未保留局部变量表（-g），仅可查看栈帧和表达式求值'
      continue
    }
    if (/No local variables/i.test(trimmed)) continue
    const eqIdx = trimmed.indexOf('=')
    if (eqIdx > 0) {
      const name = trimmed.slice(0, eqIdx).trim()
      const value = trimmed.slice(eqIdx + 1).trim()
      if (name && !/[\s()[\]]/.test(name)) {
        locals.push({ name, value, group })
      }
    }
  }
  return { locals, warning }
}

export function parseDumpOutput(text, expr = '') {
  const cleanExpr = String(expr || '').trim()
  const raw = String(text || '').replace(/\r\n/g, '\n').trim()
  if (!raw) {
    return { expr: cleanExpr, value: '', summary: '(无输出)', fields: [], truncated: false, error: '' }
  }
  const firstLine = raw.split('\n')[0].trim()
  if (/^(?:Name unknown|Unable to|Invalid|Cannot\b|ParseException|Not found)/i.test(firstLine)
    || /\bParseException\b/i.test(firstLine)) {
    return { expr: cleanExpr, value: '', summary: '', fields: [], truncated: false, error: firstLine }
  }

  let body = raw
  const eqIdx = raw.indexOf('=')
  const nlIdx = raw.indexOf('\n')
  if (eqIdx > 0 && (nlIdx < 0 || eqIdx < nlIdx)) {
    const lhs = raw.slice(0, eqIdx).trim()
    if (!cleanExpr || lhs === cleanExpr || /^[A-Za-z_$\w.[\]()]+$/.test(lhs)) {
      body = raw.slice(eqIdx + 1).trim()
    }
  }

  if (body.startsWith('{') && body.endsWith('}')) {
    const innerLines = body.slice(1, -1).split('\n')
    const fields = []
    let truncated = false
    for (const line of innerLines) {
      const trimmed = line.trim()
      if (!trimmed) continue
      const colonIdx = trimmed.indexOf(':')
      if (colonIdx > 0) {
        const name = trimmed.slice(0, colonIdx).trim()
        const value = trimmed.slice(colonIdx + 1).trim()
        if (fields.length >= 60) {
          truncated = true
          break
        }
        fields.push({ name, value })
      }
    }
    const summary = fields.length > 0 ? `对象 · ${fields.length}${truncated ? '+' : ''} 个字段` : body
    return { expr: cleanExpr, value: body, summary, fields, truncated, error: '' }
  }

  return { expr: cleanExpr, value: body, summary: body, fields: [], truncated: false, error: '' }
}

function breakpointId(className, line) {
  return `${className}:${line}`
}

async function resolveBreakpointClass(project, bp, javapExe, execFileFn) {
  if (!javapExe) return bp.className
  const packageParts = bp.className.split('.')
  const simpleName = packageParts.pop()
  const outerFile = `${simpleName}.class`
  const sourceFile = typeof bp.relativePath === 'string' ? win32.basename(bp.relativePath) : ''
  const lineEntry = new RegExp(`^[ \\t]+line ${bp.line}:`, 'm')

  const roots = await collectSourceRoots(project)
  for (const { moduleName, moduleDir } of roots) {
    if (bp.moduleName && bp.moduleName !== moduleName) continue
    const classRoot = project.framework === 'f9'
      ? join(moduleDir, 'target', 'classes')
      : join(moduleDir, 'build', 'classes', 'java', 'main')
    const classDir = join(classRoot, ...packageParts)
    const entries = await readdir(classDir, { withFileTypes: true }).catch(() => [])
    const files = entries.filter(entry => entry.isFile()).map(entry => entry.name)
    const nestedFiles = files.filter(name => name.startsWith(`${simpleName}$`) && name.endsWith('.class'))
    if (!files.includes(outerFile) || !nestedFiles.length) continue

    // An anonymous or nested class can own a line in the enclosing Java file.
    const classFiles = [outerFile, ...nestedFiles.sort()]
    const args = ['-J-Duser.language=en', '-l', '-p', '-sysinfo', ...classFiles.map(name => join(classDir, name))]
    const result = await execFileFn(javapExe, args, {
      windowsHide: true,
      timeout: CMD_TIMEOUT_MS,
      env: { ...process.env, JAVA_TOOL_OPTIONS: '', JDK_JAVA_OPTIONS: '', _JAVA_OPTIONS: '' },
    }).catch(() => null)
    if (!result) continue

    const classOutputs = result.stdout.split(/^Classfile [^\r\n]*\r?$/m).slice(1)
    if (classOutputs.length !== classFiles.length) continue
    const owner = classOutputs.findIndex(output => {
      const compiledFrom = output.match(/^\s*Compiled from "([^"\r\n]+)"/m)?.[1]
      return (!sourceFile || !compiledFrom || sourceFile === compiledFrom) && lineEntry.test(output)
    })
    if (owner >= 0) return [...packageParts, basename(classFiles[owner], '.class')].join('.')
  }
  return bp.className
}

export function createDebuggerManager({
  spawnProcess = (cmd, args, opts) => spawn(cmd, args, opts),
  execFileFn = execFileAsync,
  execSyncFn,
  getEnvironment = null,
} = {}) {
  const sessions = new Map()
  let closed = false

  function getOrCreate(directory) {
    let session = sessions.get(directory)
    if (!session) {
      session = {
        directory,
        project: null,
        connected: false,
        attaching: false,
        paused: false,
        debugPort: null,
        thread: '',
        location: null,
        activeFrameIndex: 0,
        frames: [],
        locals: [],
        localsWarning: '',
        breakpoints: new Map(),
        consoleLines: [],
        lastThreadDump: null,
        error: '',
        proc: null,
        javapExe: '',
        queue: Promise.resolve(),
        pendingWaiter: null,
        pendingPause: null,
        stdoutRemainder: '',
      }
      sessions.set(directory, session)
    }
    return session
  }

  function pushConsole(session, text) {
    for (const rawLine of String(text || '').split(/\r?\n/)) {
      const clean = rawLine.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').trimEnd()
      if (!clean) continue
      session.consoleLines.push(clean)
      if (session.consoleLines.length > CONSOLE_LIMIT) session.consoleLines.shift()
    }
  }

  function formatState(session) {
    if (!session) {
      return {
        connected: false,
        attaching: false,
        paused: false,
        debugPort: null,
        thread: '',
        location: null,
        activeFrameIndex: 0,
        frames: [],
        locals: [],
        localsWarning: '',
        breakpoints: [],
        consoleLines: [],
        lastThreadDump: null,
        error: '',
      }
    }
    return {
      connected: session.connected,
      attaching: session.attaching,
      paused: session.paused,
      debugPort: session.debugPort,
      thread: session.thread,
      location: session.location,
      activeFrameIndex: session.activeFrameIndex || 0,
      frames: session.frames,
      locals: session.locals,
      localsWarning: session.localsWarning,
      breakpoints: [...session.breakpoints.values()].map(({ targetClassName, ...bp }) => bp),
      consoleLines: session.consoleLines.slice(),
      lastThreadDump: session.lastThreadDump,
      error: session.error,
    }
  }

  function state(directory) {
    return formatState(sessions.get(directory))
  }

  function summary(directory) {
    const s = sessions.get(directory)
    if (!s) return { connected: false, attaching: false, paused: false, breakpointCount: 0, location: null }
    return {
      connected: s.connected,
      attaching: s.attaching,
      paused: s.paused,
      breakpointCount: s.breakpoints.size,
      location: s.location,
    }
  }

  function sendCommand(session, command, timeoutMs = CMD_TIMEOUT_MS) {
    const job = session.queue.then(() => new Promise((resolve, reject) => {
      if (!session.proc || (!session.connected && !session.attaching)) {
        reject(new Error('调试器未连接'))
        return
      }
      let settled = false
      let collected = ''
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        if (session.pendingWaiter === waiter) session.pendingWaiter = null
        resolve(collected)
      }, timeoutMs)

      const waiter = {
        onChunk(chunk) {
          collected += chunk
          const match = collected.match(PROMPT_TAIL_RE)
          if (match) {
            settled = true
            clearTimeout(timer)
            session.pendingWaiter = null
            resolve(collected.slice(0, match.index))
          }
        },
        abort(errMsg) {
          if (settled) return
          settled = true
          clearTimeout(timer)
          session.pendingWaiter = null
          reject(new Error(errMsg || '调试器连接已断开'))
        },
      }
      session.pendingWaiter = waiter
      session.proc.stdin.write(command + '\n')
    }))
    session.queue = job.catch(() => {})
    return job
  }

  function findBreakpointForTarget(session, className, line) {
    return [...session.breakpoints.values()].find(bp => bp.targetClassName === className && bp.line === Number(line))
  }

  function inspectBreakpointLine(session, line) {
    const status = line.match(/^(Set(?: deferred)?|Deferring)\s+breakpoint\s+([^:\s]+):(\d+)/)
    if (status) {
      const bp = findBreakpointForTarget(session, status[2], status[3])
      if (!bp) return
      bp.deferred = status[1] === 'Deferring'
      bp.verified = !bp.deferred
      bp.error = ''
      return
    }
    const error = line.match(/^(?:Unable to set|Invalid line number|No code at line|Not found).*?([^:\s]+):(\d+)/i)
    if (error) {
      const bp = findBreakpointForTarget(session, error[1], error[2])
      if (!bp) return
      bp.verified = false
      bp.deferred = false
      bp.error = line
    }
  }

  async function refreshPausedContext(session) {
    if (!session.connected || !session.paused) return
    try {
      session.activeFrameIndex = 0
      const whereOut = await sendCommand(session, 'where')
      session.frames = parseWhereOutput(whereOut)
      if (!session.location?.sourceFile && session.project) {
        const firstFrame = session.frames[0]
        const found = await findSourceForLocation(
          session.project,
          session.location?.className || firstFrame?.className,
          firstFrame?.file,
        ).catch(() => null)
        if (found && session.location) {
          session.location.sourceFile = found
        }
      }
      const localsOut = await sendCommand(session, 'locals')
      const parsedLocals = parseLocalsOutput(localsOut)
      session.locals = parsedLocals.locals
      session.localsWarning = parsedLocals.warning
    } catch {
      // ignore if detached mid-inspection
    }
  }

  function handleAsyncStream(session, chunk) {
    const lines = (session.stdoutRemainder + chunk).split(/\r?\n/)
    const tail = lines.pop()
    const hasPrompt = PROMPT_TAIL_RE.test(tail)
    session.stdoutRemainder = hasPrompt ? '' : tail
    let appExited = false

    for (const line of lines) {
      const clean = line.replace(/^(?:[^\r\n>\[\]]+\[\d+\]|>)\s*/, '').trim()
      inspectBreakpointLine(session, clean)
      const hit = parseHitOrStepEvent(clean)
      if (hit) session.pendingPause = hit
      if (/^The application exited\b|^VM Disconnected\b/i.test(clean)) appExited = true
    }

    if (appExited) {
      session.connected = false
      session.attaching = false
      session.paused = false
      session.pendingPause = null
      session.location = null
      session.activeFrameIndex = 0
      session.frames = []
      session.locals = []
    } else if (hasPrompt && session.pendingPause) {
      // jdb can write a hit and its prompt separately. Wait before issuing where/locals.
      const hit = session.pendingPause
      session.pendingPause = null
      session.paused = true
      session.thread = hit.thread
      session.location = {
        kind: hit.kind,
        className: hit.className,
        method: hit.method,
        line: hit.line,
        sourceFile: null,
      }
      void refreshPausedContext(session)
    }
  }

  async function applyBreakpointOnJdb(session, bp) {
    const proc = session.proc
    const targetClassName = await resolveBreakpointClass(session.project, bp, session.javapExe, execFileFn)
    if (!session.connected || session.proc !== proc || session.breakpoints.get(bp.id) !== bp) return
    Object.assign(bp, { targetClassName, verified: false, deferred: false, error: '' })

    const out = await sendCommand(session, `stop at ${targetClassName}:${bp.line}`)
    if (!bp.verified && !bp.deferred && !bp.error && /Unable|Invalid|No code|cannot/i.test(out)) {
      bp.error = out.trim().split(/\r?\n/)[0] || '断点设置失败'
    }
  }

  async function clearBreakpointOnJdb(session, bp) {
    if (session.connected && bp.targetClassName) {
      await sendCommand(session, `clear ${bp.targetClassName}:${bp.line}`).catch(() => {})
    }
  }

  async function attach(project, { debugPort = 5005, toolchainOverrides = {} } = {}) {
    if (closed) throw new Error('插件正在关闭')
    if (!project?.directory) throw new Error('无效的工程目录')
    const port = Number(debugPort || 5005)
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('调试端口无效')

    const session = getOrCreate(project.directory)
    session.project = project
    if (session.connected && session.debugPort === port) {
      return formatState(session)
    }
    if (session.proc) {
      await detach(project.directory)
    }

    const envContext = typeof getEnvironment === 'function' ? await getEnvironment() : null
    const tools = await resolveDebugTools(project, toolchainOverrides, envContext)
    if (!tools.jdbExe) {
      throw new Error('未找到对应 JDK 的 jdb.exe，请在「环境配置」中维护 JDK 目录')
    }
    const javapExe = win32.join(tools.javaHome, 'bin', 'javap.exe')
    session.javapExe = await pathExists(javapExe) ? javapExe : ''

    session.attaching = true
    session.connected = false
    session.paused = false
    session.debugPort = port
    session.error = ''
    session.thread = ''
    session.location = null
    session.activeFrameIndex = 0
    session.frames = []
    session.locals = []
    session.localsWarning = ''
    session.consoleLines = []
    session.pendingPause = null
    session.stdoutRemainder = ''
    session.queue = Promise.resolve()

    const proc = spawnProcess(tools.jdbExe, [
      '-connect',
      `com.sun.jdi.SocketAttach:hostname=127.0.0.1,port=${port}`,
    ], {
      cwd: project.directory,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        ...process.env,
        JAVA_TOOL_OPTIONS: '-Duser.language=en -Duser.country=US -Dfile.encoding=UTF-8',
      },
    })
    session.proc = proc

    await new Promise((resolve, reject) => {
      let settled = false
      let initBuf = ''
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        session.attaching = false
        session.error = `连接调试端口 127.0.0.1:${port} 超时`
        try { proc.kill() } catch { /* ignore */ }
        reject(new Error(session.error))
      }, 8000)

      const onData = chunk => {
        const text = chunk.toString('utf8')
        pushConsole(session, text)

        if (!settled) {
          initBuf += text
          if (/Unable to attach|Connection refused|handshake failed|java\.io\.IOException/i.test(initBuf)) {
            settled = true
            clearTimeout(timer)
            session.attaching = false
            session.error = `无法连接到调试端口 127.0.0.1:${port}，请确认服务已开启调试端口并启动`
            try { proc.kill() } catch { /* ignore */ }
            reject(new Error(session.error))
            return
          }
          if (/Initializing jdb/i.test(initBuf) && PROMPT_TAIL_RE.test(initBuf)) {
            settled = true
            clearTimeout(timer)
            session.attaching = false
            session.connected = true
            session.stdoutRemainder = ''
            resolve()
            return
          }
        }

        if (session.pendingWaiter) {
          session.pendingWaiter.onChunk(text)
        }
        handleAsyncStream(session, text)
      }

      proc.stdout.on('data', onData)
      proc.stderr.on('data', chunk => {
        const text = chunk.toString('utf8')
        if (/^Picked up JAVA_TOOL_OPTIONS:/i.test(text.trim())) return
        pushConsole(session, '[stderr] ' + text)
        if (!settled && /Unable to attach|Connection refused|IOException/i.test(text)) {
          settled = true
          clearTimeout(timer)
          session.attaching = false
          session.error = `无法连接到调试端口 127.0.0.1:${port}`
          try { proc.kill() } catch { /* ignore */ }
          reject(new Error(session.error))
        }
      })
      proc.once('error', error => {
        if (!settled) {
          settled = true
          clearTimeout(timer)
          session.attaching = false
          session.error = error.message
          reject(error)
        }
      })
      proc.once('exit', code => {
        session.proc = null
        session.connected = false
        session.attaching = false
        session.paused = false
        if (session.pendingWaiter) session.pendingWaiter.abort('调试器已退出')
        if (!settled) {
          settled = true
          clearTimeout(timer)
          session.error = `jdb 连接失败（退出码 ${code ?? '未知'}）`
          reject(new Error(session.error))
        }
      })
    })

    for (const bp of [...session.breakpoints.values()]) {
      await applyBreakpointOnJdb(session, bp)
    }

    return formatState(session)
  }

  async function detach(directory) {
    const session = sessions.get(directory)
    if (!session) return formatState(null)
    const proc = session.proc
    if (proc) {
      try {
        if (session.connected && session.paused) {
          await Promise.race([
            sendCommand(session, 'cont', 1500).catch(() => {}),
            new Promise(resolve => setTimeout(resolve, 1500)),
          ])
        }
        if (proc.stdin?.writable) {
          proc.stdin.write('exit\n')
        }
      } catch {
        // ignore write errors during detach
      }
      await new Promise(resolve => setTimeout(resolve, 120))
      try { proc.kill() } catch { /* ignore */ }
    }
    session.proc = null
    session.connected = false
    session.attaching = false
    session.paused = false
    session.pendingPause = null
    session.thread = ''
    session.location = null
    session.activeFrameIndex = 0
    session.frames = []
    session.locals = []
    session.localsWarning = ''
    if (session.pendingWaiter) session.pendingWaiter.abort('调试器已断开')
    for (const bp of session.breakpoints.values()) {
      bp.targetClassName = ''
      bp.verified = false
      bp.deferred = false
      bp.error = ''
    }
    return formatState(session)
  }

  async function setBreakpoint(project, { className, line, relativePath = '', moduleName = '' }) {
    const cleanClass = String(className || '').trim()
    const lineNum = Number(line)
    if (!cleanClass || !/^[a-zA-Z_$][\w.$]*$/.test(cleanClass)) {
      throw new Error('无效的类名')
    }
    if (!Number.isInteger(lineNum) || lineNum < 1) {
      throw new Error('无效的行号')
    }

    const session = getOrCreate(project.directory)
    session.project = project
    const id = breakpointId(cleanClass, lineNum)
    const bp = {
      id,
      className: cleanClass,
      line: lineNum,
      relativePath,
      moduleName,
      targetClassName: '',
      verified: false,
      deferred: false,
      error: '',
    }
    session.breakpoints.set(id, bp)

    if (session.connected) {
      await applyBreakpointOnJdb(session, bp)
    }
    return formatState(session)
  }

  async function removeBreakpoint(project, { id, className, line }) {
    const session = getOrCreate(project.directory)
    session.project = project
    const key = id || (className && line ? breakpointId(String(className).trim(), Number(line)) : '')
    const bp = session.breakpoints.get(key)
    if (!bp) return formatState(session)
    session.breakpoints.delete(key)
    await clearBreakpointOnJdb(session, bp)
    return formatState(session)
  }

  async function clearBreakpoints(project) {
    const session = getOrCreate(project.directory)
    session.project = project
    const list = [...session.breakpoints.values()]
    session.breakpoints.clear()
    for (const bp of list) {
      await clearBreakpointOnJdb(session, bp)
    }
    return formatState(session)
  }

  async function step(directory, kind) {
    const session = sessions.get(directory)
    if (!session?.connected) throw new Error('调试器尚未连接')
    if (!session.paused) throw new Error('当前没有暂停在断点上')

    const cmdMap = {
      cont: 'cont',
      next: 'next',
      step: 'step',
      'step-up': 'step up',
    }
    const cmd = cmdMap[kind]
    if (!cmd) throw new Error('不支持的单步指令')

    session.paused = false
    session.activeFrameIndex = 0
    if (kind === 'cont') {
      session.thread = ''
      session.location = null
      session.activeFrameIndex = 0
      session.frames = []
      session.locals = []
      session.localsWarning = ''
    }
    await sendCommand(session, cmd)
    if (kind !== 'cont') {
      // 若 step 事件稍后一行才到达，给一个短窗口等待刷新
      if (!session.paused) {
        await new Promise(resolve => setTimeout(resolve, 120))
      }
      if (session.paused) {
        await refreshPausedContext(session)
      }
    }
    return formatState(session)
  }

  function normalizeInspectExpr(expr) {
    const cleanExpr = String(expr || '').trim()
    if (!cleanExpr || /[\r\n;]/.test(cleanExpr) || /^[!]/.test(cleanExpr)) {
      throw new Error('表达式格式无效')
    }
    if (cleanExpr.length > 300) throw new Error('表达式过长')
    return cleanExpr
  }

  async function evalExpr(directory, expr) {
    const session = sessions.get(directory)
    if (!session?.connected) throw new Error('调试器尚未连接')
    if (!session.paused) throw new Error('请先在断点命中暂停后再求值')
    const cleanExpr = normalizeInspectExpr(expr)

    const out = await sendCommand(session, `print ${cleanExpr}`)
    const cleaned = out.trim()
    return {
      expr: cleanExpr,
      result: cleaned || '(无输出)',
      state: formatState(session),
    }
  }

  async function inspectExpr(directory, expr) {
    const session = sessions.get(directory)
    if (!session?.connected) throw new Error('调试器尚未连接')
    if (!session.paused) throw new Error('请先在断点命中暂停后再检视')
    const cleanExpr = normalizeInspectExpr(expr)

    const out = await sendCommand(session, `dump ${cleanExpr}`)
    let parsed = parseDumpOutput(out, cleanExpr)
    if (parsed.error && /dump|primitive|array|method|Cannot|Unable/i.test(parsed.error)) {
      const printOut = await sendCommand(session, `print ${cleanExpr}`)
      const printParsed = parseDumpOutput(printOut, cleanExpr)
      if (!printParsed.error) parsed = printParsed
    }
    return {
      ...parsed,
      state: formatState(session),
    }
  }

  async function selectFrame(directory, frameIndex) {
    const session = sessions.get(directory)
    if (!session?.connected) throw new Error('调试器尚未连接')
    if (!session.paused) throw new Error('当前没有暂停在断点上')
    const idx = Number(frameIndex)
    if (!Number.isInteger(idx) || idx < 0 || idx >= session.frames.length) {
      throw new Error('栈帧索引无效')
    }
    const cur = session.activeFrameIndex || 0
    const delta = idx - cur
    if (delta > 0) await sendCommand(session, `up ${delta}`)
    else if (delta < 0) await sendCommand(session, `down ${-delta}`)
    session.activeFrameIndex = idx
    const localsOut = await sendCommand(session, 'locals')
    const parsedLocals = parseLocalsOutput(localsOut)
    session.locals = parsedLocals.locals
    session.localsWarning = parsedLocals.warning
    return formatState(session)
  }

  async function threadDump(project, { port, toolchainOverrides = {} } = {}) {
    const session = getOrCreate(project.directory)
    session.project = project
    const envContext = typeof getEnvironment === 'function' ? await getEnvironment() : null
    const dump = await captureThreadDump(project, { port, toolchainOverrides, envContext, runCommand: execSyncFn })
    session.lastThreadDump = dump
    return { dump, state: formatState(session) }
  }

  function clearConsole(directory) {
    const session = sessions.get(directory)
    if (session) session.consoleLines = []
    return formatState(session)
  }

  return {
    state,
    summary,
    attach,
    detach,
    setBreakpoint,
    removeBreakpoint,
    clearBreakpoints,
    step,
    evalExpr,
    inspectExpr,
    selectFrame,
    threadDump,
    clearConsole,
    async dispose() {
      closed = true
      await Promise.all([...sessions.keys()].map(dir => detach(dir)))
    },
  }
}
