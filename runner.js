import { createHash, randomUUID } from 'node:crypto'
import { access, copyFile, mkdir, mkdtemp, readdir, readFile, rename, rmdir, stat, unlink, writeFile } from 'node:fs/promises'
import { request as httpRequest } from 'node:http'
import { createConnection, createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve, win32 } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import { detectJrebelAgent, inspectEffectiveEnvironment } from './settings.js'
import { javaArchitecture, renderRebelXml, resolveJrebelJvmOption, watchJavaChanges, withTomcatRebelClasspath } from './jrebel.js'
import { withF9MavenProfile } from './project.js'
import { jrebelCacheKey, normalizeSkipJars, prepareTomcatConfig } from './f9-speed.js'

export { resolveJrebelJvmOption } from './jrebel.js'

export const LAUNCHER = 'gradle.bat'
export const PNPM_LAUNCHER = 'pnpm.cmd'
export const DEFAULT_DEBUG_PORT = 5005
export const DEFAULT_FRONTEND_PORT = 5173
const LOG_LIMIT = 2000
const MAX_LINE_LENGTH = 4096
const MIB = 1024 ** 2
const UTF8_JAVA_TOOL_OPTIONS = '-Dfile.encoding=UTF-8 -Dstdout.encoding=UTF-8 -Dstderr.encoding=UTF-8'

function javaUtf8Env() {
  const existing = process.env.JAVA_TOOL_OPTIONS ? process.env.JAVA_TOOL_OPTIONS.trim() + ' ' : ''
  return { JAVA_TOOL_OPTIONS: existing + UTF8_JAVA_TOOL_OPTIONS }
}

function portIsBusy(port) {
  return new Promise((resolve, reject) => {
    const socket = createServer()
    socket.once('error', error => {
      if (error.code === 'EADDRINUSE' || error.code === 'EACCES') resolve(true)
      else reject(error)
    })
    socket.listen({ host: '127.0.0.1', port, exclusive: true }, () => socket.close(() => resolve(false)))
  })
}

function applicationIsListening(port) {
  return new Promise(resolve => {
    const socket = createConnection({ host: '127.0.0.1', port, timeout: 500 })
    const finish = value => {
      socket.destroy()
      resolve(value)
    }
    socket.once('connect', () => finish(true))
    socket.once('error', () => finish(false))
    socket.once('timeout', () => finish(false))
  })
}

function applicationHttpReady(targetUrl, port) {
  return new Promise(resolve => {
    let path = '/'
    try {
      if (targetUrl) path = new URL(targetUrl).pathname || '/'
    } catch {
      path = '/'
    }
    const req = httpRequest({
      host: '127.0.0.1',
      port,
      path,
      method: 'HEAD',
      timeout: 1200,
    }, res => {
      res.resume()
      req.destroy()
      resolve(true)
    })
    req.on('timeout', () => {
      req.destroy()
      resolve(false)
    })
    req.on('error', () => {
      resolve(false)
    })
    req.end()
  })
}

async function checkExecutable(command) {
  if (command.includes('\\') || command.includes('/')) {
    await access(command)
    return
  }
  const pathEnv = process.env.PATH || process.env.Path || ''
  for (const dir of pathEnv.split(';').filter(Boolean)) {
    try {
      await access(win32.join(dir, command))
      return
    } catch {
      // continue scanning PATH
    }
  }
  throw new Error('找不到命令 ' + command)
}

function within(promise, ms) {
  let timer
  return Promise.race([
    promise,
    new Promise(resolve => { timer = setTimeout(() => resolve(false), ms) }),
  ]).finally(() => clearTimeout(timer))
}

function message(error) {
  return error instanceof Error ? error.message : String(error)
}

function validPort(value, label) {
  const num = Number(value)
  if (!Number.isInteger(num) || num < 1 || num > 65535) {
    throw new Error(`${label}必须是 1-65535 之间的整数`)
  }
  return num
}

function cmdPrefix() {
  const windowsDirectory = process.env.SystemRoot || process.env.WINDIR
  const command = windowsDirectory ? win32.join(windowsDirectory, 'System32', 'cmd.exe') : 'cmd.exe'
  const codePage = windowsDirectory ? win32.join(windowsDirectory, 'System32', 'chcp.com') : 'chcp.com'
  // Set UTF-8 code page in the spawned console before starting child processes.
  return [command, '/d', '/v:off', '/c', codePage, '65001', '>nul', '&&']
}

function toGroovyString(value) {
  return String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"')
}

async function ensureBootRunInitScript({ debug = false, debugPort = DEFAULT_DEBUG_PORT, debugSuspend = true, hotloadDirs = [] } = {}) {
  const needCustomDebug = debug && (!debugSuspend || debugPort !== DEFAULT_DEBUG_PORT)
  const needHotload = Array.isArray(hotloadDirs) && hotloadDirs.length > 0
  if (!needCustomDebug && !needHotload) return null

  const lines = [
    'allprojects {',
    '  tasks.matching { it.name == "bootRun" }.configureEach {',
  ]
  if (needCustomDebug) {
    lines.push(`    jvmArgs("-agentlib:jdwp=transport=dt_socket,server=y,suspend=${debugSuspend ? 'y' : 'n'},address=127.0.0.1:${debugPort}")`)
  }
  if (needHotload) {
    lines.push('    jvmArgs("-XX:+EnableDynamicAgentLoading")')
    const listExpr = hotloadDirs.map(dir => `"${toGroovyString(dir)}"`).join(', ')
    lines.push(`    def hotDirs = [${listExpr}].collect { new File(it) }`)
    lines.push('    hotDirs.each { if (!it.exists()) it.mkdirs() }')
    lines.push('    classpath = project.files(hotDirs) + classpath')
  }
  lines.push('  }', '}', '')

  const script = lines.join('\n')
  const hash = createHash('sha1').update(script).digest('hex').slice(0, 12)
  const initPath = join(tmpdir(), `dsh-f10-runner-init-${hash}.gradle`)
  await writeFile(initPath, script, 'utf8')
  return initPath
}

export function buildArguments(profile, debug, debugPort = DEFAULT_DEBUG_PORT, initScriptPath = null, debugSuspend = true, launcher = LAUNCHER) {
  const argv = [...cmdPrefix(), launcher, '--console=plain', '--no-daemon', 'bootRun']
  if (profile) argv.push('-PpackageProfile=' + profile)
  if (debug && debugSuspend && debugPort === DEFAULT_DEBUG_PORT) argv.push('--debug-jvm')
  if (initScriptPath) argv.push('--init-script', initScriptPath)
  return argv
}

export function buildCompileArguments(profile = '', tasks = ['classes'], launcher = LAUNCHER) {
  const argv = [...cmdPrefix(), launcher, '--console=plain', ...tasks]
  if (profile) argv.push('-PpackageProfile=' + profile)
  return argv
}

export function buildFrontendArguments(port = DEFAULT_FRONTEND_PORT, launcher = PNPM_LAUNCHER, { script = 'dev', bundler = 'vite' } = {}) {
  const scriptName = script || 'dev'
  const argv = [...cmdPrefix(), launcher, 'run', scriptName]
  if (port && (bundler === 'vite' || bundler === 'vue-cli')) {
    const isNpm = /^npm(?:\.(?:cmd|exe))?$/i.test(basename(launcher))
    if (isNpm) argv.push('--')
    argv.push('--port', String(port))
    if (bundler === 'vite') argv.push('--strictPort')
  }
  return argv
}

export function buildFrontendInstallArguments(launcher = PNPM_LAUNCHER) {
  return [...cmdPrefix(), launcher, 'install']
}

export function buildMavenArguments({
  mavenBin = 'mvn.bat',
  goals = ['tomcat7:run'],
  profile = '',
  settings = '',
  updateSnapshots = false,
  extraArgs = [],
} = {}) {
  const argv = [...cmdPrefix(), mavenBin, '-B']
  if (settings) argv.push('-s', settings)
  if (profile) argv.push('-P' + profile)
  if (updateSnapshots === true) argv.push('-U')
  else if (goals.includes('tomcat7:run') || goals.includes('install')) argv.push('-nsu')
  if (Array.isArray(extraArgs) && extraArgs.length) argv.push(...extraArgs)
  argv.push(...goals)
  return argv
}

function jvmArguments(value, javaEnvironment = false) {
  const pattern = javaEnvironment ? /(?:[^\s"']+|"[^"]*"|'[^']*')+/g : /(?:[^\s"]+|"[^"]*")+/g
  return value?.match(pattern) || []
}

function isManagedJvmAgent(argument, configuredAgent, javaEnvironment = false) {
  const option = javaEnvironment
    ? argument.replace(/"([^"]*)"|'([^']*)'/g, (_, doubleQuoted, singleQuoted) => doubleQuoted ?? singleQuoted)
    : argument.replaceAll('"', '')
  if (/^(?:-agentlib:jdwp(?:=|$)|-Xrunjdwp:|-Xdebug$)/i.test(option)) return true
  const path = /^-(?:javaagent|agentpath):([^=]+)/i.exec(option)?.[1]
  if (!path) return false
  const agent = win32.normalize(path).toLowerCase()
  return agent === configuredAgent || /^(?:lib)?jrebel(?:32|64)?\.(?:jar|dll|so|dylib)$/.test(win32.basename(agent))
}

function jvmSizeBytes(value) {
  const match = /^(\d+)([kmgt]?)$/i.exec(value)
  const units = { '': 1, k: 1024, m: MIB, g: 1024 ** 3, t: 1024 ** 4 }
  return match ? Number(match[1]) * units[match[2].toLowerCase()] : NaN
}

function normalizeJvmMemoryOptions(value = '') {
  const error = 'JVM 内存参数只接受 -Xms、-Xmx 和 -XX:MetaspaceSize=，内存大小须为正整数'
  if (typeof value !== 'string') throw new Error(error)
  const args = value.trim().split(/\s+/).filter(Boolean)
  const sizes = new Map()
  for (const argument of args) {
    const match = /^(-Xms|-Xmx|-XX:MetaspaceSize=)(\d+[kKmMgG]?)$/.exec(argument)
    if (!match) throw new Error(error)
    const [, option, amount] = match
    const bytes = jvmSizeBytes(amount)
    if (bytes <= 0 || !Number.isSafeInteger(bytes)) throw new Error(error)
    if ((option === '-Xms' && bytes <= MIB) || (option === '-Xmx' && bytes <= 2 * MIB)) {
      throw new Error('JVM 内存参数过小。启动时的堆须大于 1 MB，堆上限须大于 2 MB')
    }
    if (option !== '-XX:MetaspaceSize=' && bytes % 1024) throw new Error('JVM 堆大小请使用整数 KB、MB 或 GB')
    if (sizes.has(option)) throw new Error('JVM 内存参数重复填写了 ' + option)
    sizes.set(option, bytes)
  }
  if (sizes.get('-Xms') > sizes.get('-Xmx')) throw new Error('启动时的堆（-Xms）不能大于堆上限（-Xmx）')
  return args.join(' ')
}

function jvmMemoryKey(argument) {
  const option = argument.replace(/^(['"])(.*)\1$/, '$2')
  if (/^(?:-Xms|-XX:(?:InitialHeapSize|MinHeapSize)=)/.test(option)) return '-Xms'
  if (/^(?:-Xmx|-XX:MaxHeapSize=)/.test(option)) return '-Xmx'
  if (option.startsWith('-XX:MetaspaceSize=')) return '-XX:MetaspaceSize='
  if (option.startsWith('-XX:MaxMetaspaceSize=')) return '-XX:MaxMetaspaceSize='
  return ''
}

function mavenJvmOptions(env) {
  // HotSpot 8 reads JAVA_TOOL_OPTIONS before the JVM arguments and _JAVA_OPTIONS after them.
  return [
    ...jvmArguments(env.JAVA_TOOL_OPTIONS ?? process.env.JAVA_TOOL_OPTIONS, true),
    ...jvmArguments(env.MAVEN_OPTS),
    ...jvmArguments(env._JAVA_OPTIONS ?? process.env._JAVA_OPTIONS, true),
  ]
}

function readJvmMemorySizes(args) {
  const sizes = {}
  for (const argument of args) {
    const key = jvmMemoryKey(argument)
    if (!key) continue
    const amount = /(\d+[kmgt]?)(?:['"])?$/i.exec(argument)?.[1]
    const bytes = amount ? jvmSizeBytes(amount) : NaN
    if (Number.isSafeInteger(bytes)) sizes[key] = bytes / MIB
  }
  return sizes
}

export function validateJvmMemoryOptions(value, javaHome) {
  const normalized = normalizeJvmMemoryOptions(value)
  if (normalized) buildMavenEnv({ javaHome, jvmMemoryOptions: normalized })
  return normalized
}

export function buildMavenEnv({
  javaHome = '',
  mavenBin = '',
  debug = false,
  debugPort = DEFAULT_DEBUG_PORT,
  debugSuspend = true,
  jrebelJar = '',
  jrebel = Boolean(jrebelJar),
  jvmMemoryOptions = '',
  observeGc = false,
} = {}) {
  const env = {}
  if (javaHome) {
    env.JAVA_HOME = javaHome
    const javaBin = win32.join(javaHome, 'bin')
    const currentPath = process.env.Path || process.env.PATH || ''
    env.Path = currentPath ? `${javaBin};${currentPath}` : javaBin
    env.PATH = env.Path
  }
  if (mavenBin && /[\\/]bin[\\/]mvn\.(?:bat|cmd)$/i.test(mavenBin)) {
    const mavenHome = win32.dirname(win32.dirname(mavenBin))
    env.M2_HOME = mavenHome
    env.MAVEN_HOME = mavenHome
  }

  const arch32 = javaArchitecture(javaHome) === 'x86'
  const configuredAgent = jrebelJar ? win32.normalize(jrebelJar.trim()).toLowerCase() : ''
  const memoryOptions = normalizeJvmMemoryOptions(jvmMemoryOptions).split(' ').filter(Boolean)
  const overriddenMemory = new Set(memoryOptions.map(jvmMemoryKey))
  const keepArgument = (argument, javaEnvironment = false) =>
    !isManagedJvmAgent(argument, configuredAgent, javaEnvironment) && !overriddenMemory.has(jvmMemoryKey(argument))
  const opts = jvmArguments(process.env.MAVEN_OPTS).filter(argument => keepArgument(argument))
  opts.push(...memoryOptions)
  const existingOpts = opts.join(' ')
  for (const key of ['JAVA_TOOL_OPTIONS', 'JDK_JAVA_OPTIONS', '_JAVA_OPTIONS']) {
    const inherited = jvmArguments(process.env[key], true)
    const filtered = inherited.filter(argument => keepArgument(argument, true))
    if (filtered.length !== inherited.length) env[key] = filtered.join(' ')
  }
  if (!/-Dfile\.encoding=/i.test(existingOpts)) opts.push('-Dfile.encoding=UTF-8')
  if (!/-Xmx\d+/i.test(existingOpts)) {
    if (!overriddenMemory.has('-Xms')) opts.push('-Xms512m')
    opts.push(arch32 ? '-Xmx1024m' : '-Xmx2048m')
  }
  if (debug) {
    opts.push(`-agentlib:jdwp=transport=dt_socket,server=y,suspend=${debugSuspend ? 'y' : 'n'},address=127.0.0.1:${debugPort}`)
  }
  if (jrebel && jrebelJar) opts.push(resolveJrebelJvmOption(jrebelJar, javaHome))
  env.MAVEN_OPTS = opts.join(' ')
  if (memoryOptions.length || observeGc) {
    const effectiveOptions = mavenJvmOptions(env)
    if (memoryOptions.length) {
      const { '-Xms': initialMb, '-Xmx': maxMb } = readJvmMemorySizes(effectiveOptions)
      if (initialMb > maxMb) {
        throw new Error('启动时的堆为 ' + initialMb + ' MB，不能大于堆上限 ' + maxMb + ' MB。请同时检查这两项')
      }
      if (arch32 && (maxMb >= 4096 || initialMb >= 4096)) {
        throw new Error('32 位 JDK 无法使用 4096 MB 或更大的堆，请降低堆大小或选用 64 位 JDK')
      }
    }
    const loggingConfigured = effectiveOptions.some(argument => {
      const option = argument.replace(/^(['"])(.*)\1$/, '$2')
      return /^-Xlog(?:gc)?:/.test(option)
        || ['-verbose:gc', '-XX:+PrintGC', '-XX:-PrintGC', '-XX:+PrintGCDetails'].includes(option)
    })
    if (observeGc && !loggingConfigured) env.MAVEN_OPTS += ' -verbose:gc'
  }
  return env
}

function observeF9Memory(run, line) {
  const memory = run.jvmMemory
  if (!memory) return
  if (/\bOutOfMemoryError:\s*(?:Java heap space|GC overhead limit exceeded)\b/.test(line)) memory.heapOom = true
  if (run.readyAtMs != null) return
  const cause = /\[Full GC \((Metadata GC Threshold|Allocation Failure|Ergonomics)\)/.exec(line)?.[1]
  if (!cause) return
  const seconds = /,\s*(\d+(?:\.\d+)?)\s+secs\]\s*(?:\[Times:.*\])?$/.exec(line)?.[1]
  if (!seconds) return
  const sample = cause === 'Metadata GC Threshold' ? memory.metaspace : memory.heap
  sample.fullGcCount++
  sample.pauseMs += Math.round(Number(seconds) * 1000)
}

function f9MemoryAdvice(run) {
  const memory = run.jvmMemory
  if (!memory || (!memory.heapOom && run.readyAtMs == null && run.status !== 'failed')) return
  const { '-Xms': initialMb, '-Xmx': maxMb, '-XX:MetaspaceSize=': metaspaceMb = 0,
    '-XX:MaxMetaspaceSize=': maxMetaspaceMb = Infinity } = memory.sizes
  const notable = ({ fullGcCount, pauseMs }) => fullGcCount >= 3 && pauseMs >= 5000
  if (memory.heapOom || notable(memory.heap)) {
    const options = {}
    if (maxMb > 0 && maxMb < 4096) options.maxMb = 4096
    if (!memory.heapOom && initialMb < 2048 && (options.maxMb || maxMb >= 2048)) options.initialMb = 2048
    if (Object.keys(options).length) {
      return {
        reason: memory.heapOom ? 'heap-oom' : 'heap-gc',
        ...memory.heap, options, minFreeMb: options.maxMb ? 6144 : 4096,
      }
    }
  }
  if (!memory.heapOom && notable(memory.metaspace) && metaspaceMb < 512 && maxMetaspaceMb >= 512) {
    return { reason: 'metaspace-gc', ...memory.metaspace, options: { metaspaceMb: 512 }, minFreeMb: 2048 }
  }
}

function frontendKey(directory) {
  return directory + '::frontend'
}

async function collectBuiltJars(buildDir) {
  const jars = []
  const candidates = [buildDir]
  const entries = await readdir(buildDir, { withFileTypes: true }).catch(() => [])
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue
    if (['build', 'target', 'node_modules', 'gradle', 'dist', 'logs'].includes(entry.name)) continue
    candidates.push(join(buildDir, entry.name))
  }
  for (const dir of candidates) {
    const libsDir = join(dir, 'build', 'libs')
    const files = await readdir(libsDir, { withFileTypes: true }).catch(() => [])
    for (const file of files) {
      if (!file.isFile() || !file.name.endsWith('.jar')) continue
      if (/-(?:sources|javadoc|plain)\.jar$/i.test(file.name)) continue
      jars.push(join(libsDir, file.name))
    }
  }
  return jars
}

export function createTimingsStore({ filePath = '' } = {}) {
  let loadPromise = null
  let entries = {}
  let writeChain = Promise.resolve()

  function keyOf(directory) {
    return String(directory || '').trim().replace(/[\\/]+$/, '').toLowerCase()
  }

  function ensureLoaded() {
    if (!filePath) return
    loadPromise ??= readFile(filePath, 'utf8').then(raw => {
      const parsed = JSON.parse(raw)
      if (parsed && typeof parsed.projects === 'object' && parsed.projects) {
        entries = parsed.projects
      }
    }).catch(() => {})
    return loadPromise
  }

  function sanitizeStages(stages) {
    return (Array.isArray(stages) ? stages : [])
      .filter(s => s && s.id && s.status === 'ok')
      .map(s => ({
        id: s.id,
        label: s.label,
        durationMs: typeof s.durationMs === 'number' ? s.durationMs : 0,
      }))
  }

  function get(directory) {
    const key = keyOf(directory)
    return key ? (entries[key] || null) : null
  }

  function snapshot() {
    const out = {}
    for (const [k, item] of Object.entries(entries)) {
      if (item?.directory) out[item.directory] = item
    }
    return out
  }

  async function load() {
    await ensureLoaded()
    return snapshot()
  }

  async function record({ directory, framework = 'f10', name = '', durationMs, stages = [] }) {
    if (!directory || !Number.isFinite(durationMs) || durationMs < 0) return null
    await ensureLoaded()
    const key = keyOf(directory)
    if (!key) return null
    const prev = entries[key]
    const cleanDuration = Math.round(durationMs)
    const next = {
      directory,
      framework,
      name,
      lastDurationMs: cleanDuration,
      bestDurationMs: prev && Number.isFinite(prev.bestDurationMs) ? Math.min(prev.bestDurationMs, cleanDuration) : cleanDuration,
      runCount: (prev?.runCount || 0) + 1,
      updatedAt: new Date().toISOString(),
      lastStages: sanitizeStages(stages),
    }
    entries[key] = next
    if (filePath) {
      const payload = JSON.stringify({ version: 1, projects: entries }, null, 2)
      writeChain = writeChain.then(async () => {
        await mkdir(dirname(filePath), { recursive: true })
        await writeFile(filePath, payload, 'utf8')
      }).catch(() => {})
      await writeChain
    }
    return next
  }

  return { load, get, snapshot, record }
}

export function createRunner({
  spawnTerminal,
  getEnvironment = null,
  timingsStore = null,
  checkLauncher,
  checkFrontendLauncher = (launcher = PNPM_LAUNCHER) => checkExecutable(launcher),
  checkMavenLauncher = mavenBin => checkExecutable(mavenBin),
  checkJavaHome = javaHome => access(win32.join(javaHome, 'bin', 'java.exe')),
  checkFileExists = filePath => access(filePath),
  portBusy = portIsBusy,
  listening = applicationIsListening,
  httpReady = applicationHttpReady,
  watchJavaDirectory,
  stopGraceMs = 5000,
}) {
  const effectiveTimingsStore = timingsStore || createTimingsStore()
  const hasCustomCheckLauncher = typeof checkLauncher === 'function'
  const verifyLauncherBin = hasCustomCheckLauncher
    ? checkLauncher
    : (launcher => checkExecutable(launcher))
  const runs = new Map()
  const jrebelCache = new Map()
  let closed = false

  function logTag(run) {
    if (run?.target === 'frontend') return '[前端]'
    return run?.framework === 'f9' ? '[F9]' : '[F10]'
  }

  function recordEvent(run, level, text) {
    if (!run || !text) return
    if (!run.events) run.events = []
    run.events.push({
      id: `${Date.now()}-${Math.random().toString(16).slice(2, 7)}`,
      time: new Date().toISOString(),
      level,
      text: String(text).slice(0, 200),
    })
    if (run.events.length > 20) run.events.shift()
  }

  function buildInitialStages({ target, framework, syncLabel = '' }) {
    const raw = target === 'frontend'
      ? [
          { id: 'pre', label: '环境与端口检查' },
          { id: 'boot', label: '启动开发服务' },
          { id: 'ready', label: '服务启动成功' },
        ]
      : (framework === 'f9'
        ? [
            { id: 'pre', label: '环境与端口检查' },
            ...(syncLabel ? [{ id: 'sync', label: syncLabel }] : []),
            { id: 'boot', label: '启动 Maven / Tomcat' },
            { id: 'ready', label: '服务启动成功' },
          ]
        : [
            { id: 'pre', label: '环境与端口检查' },
            { id: 'gradle', label: 'Gradle 配置编译' },
            { id: 'boot', label: 'Spring Boot 启动' },
            { id: 'ready', label: '服务启动成功' },
          ])
    return raw.map(item => ({
      id: item.id,
      label: item.label,
      status: 'pending',
      startedAtMs: null,
      endedAtMs: null,
      durationMs: null,
      ...(item.id === 'sync' ? { subSteps: [] } : {}),
    }))
  }

  function beginStage(run, id, now = Date.now()) {
    if (!Array.isArray(run?.stages)) return null
    for (const s of run.stages) {
      if (s.id !== id && s.status === 'running') {
        s.status = 'ok'
        s.endedAtMs = now
        s.durationMs = s.startedAtMs ? Math.max(0, now - s.startedAtMs) : 0
      }
    }
    const target = run.stages.find(s => s.id === id)
    if (!target) return null
    if (target.status !== 'running') {
      target.status = 'running'
      target.startedAtMs = now
      target.endedAtMs = null
      target.durationMs = null
    }
    return target
  }

  function finishRunStages(run, outcomeStatus = 'ok', now = Date.now()) {
    if (!Array.isArray(run?.stages)) return
    for (const s of run.stages) {
      if (s.status === 'running') {
        s.status = outcomeStatus
        s.endedAtMs = now
        s.durationMs = s.startedAtMs ? Math.max(0, now - s.startedAtMs) : 0
        if (Array.isArray(s.subSteps)) {
          for (const sub of s.subSteps) {
            if (sub.status === 'running') {
              sub.status = outcomeStatus
              sub.endedAtMs = now
              sub.durationMs = sub.startedAtMs ? Math.max(0, now - sub.startedAtMs) : 0
            }
          }
        }
      } else if (outcomeStatus === 'ok' && s.id === 'ready' && s.status === 'pending') {
        s.status = 'ok'
        s.startedAtMs = now
        s.endedAtMs = now
        s.durationMs = 0
      }
    }
  }

  function formatStages(run) {
    return (run?.stages || []).map(s => ({
      id: s.id,
      label: s.label,
      status: s.status,
      startedAtMs: s.startedAtMs,
      endedAtMs: s.endedAtMs,
      durationMs: s.durationMs,
      ...(Array.isArray(s.subSteps) ? {
        subSteps: s.subSteps.map(sub => ({
          id: sub.id,
          label: sub.label,
          status: sub.status,
          startedAtMs: sub.startedAtMs,
          endedAtMs: sub.endedAtMs,
          durationMs: sub.durationMs,
        })),
      } : {}),
    }))
  }

  function append(run, text, isBackendRun = true) {
    const line = stripVTControlCharacters(text).replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').trimEnd()
    if (!line) return
    run.logs.push(line.slice(0, MAX_LINE_LENGTH))
    run.logEnd = (run.logEnd || 0) + 1
    if (run.logs.length > LOG_LIMIT) run.logs.shift()
    if (!isBackendRun || !run.active || run.status === 'stopping') return

    if (run.target === 'frontend') {
      if (/node_modules missing|'(?:vite|vue-cli-service)' (?:is not recognized|不是内部或外部命令)|Cannot find (?:package|module) '(?:vite|vue-cli-service)'/i.test(line)) {
        run.missingDeps = true
      }
      const localMatch = line.match(/\bLocal:\s+(https?:\/\/[^\s]+)/i)
      if (localMatch) {
        run.resolvedUrl = localMatch[1]
        run.startMarker = true
        void markReady(run, true)
      } else if (/\bready in \d+/i.test(line) || /\bApp running at:/i.test(line)) {
        run.startMarker = true
        void markReady(run, true)
      }
      return
    }

    if (run.debug && run.debugPattern?.test(line)) {
      if (run.debugSuspend === false) {
        if (!run.debugPortAnnounced) {
          run.debugPortAnnounced = true
          recordEvent(run, 'info', `调试端口已就绪 127.0.0.1:${run.debugPort}`)
        }
      } else {
        if (run.status !== 'waiting-debugger') {
          recordEvent(run, 'warn', `调试端口已监听 127.0.0.1:${run.debugPort}`)
        }
        run.status = 'waiting-debugger'
      }
    }

    const mainClassShort = (run.mainClass || run.project.mainClass || '').split('.').at(-1)
    if (run.framework === 'f9') {
      observeF9Memory(run, line)
      if (run.status === 'waiting-debugger'
        && (/\bScanning for projects\b/.test(line) || /\bRunning war on\b/i.test(line)
          || (mainClassShort && line.includes('Starting ' + mainClassShort)))) {
        run.status = 'starting'
      }
      if (/\bRunning war on\b/i.test(line)) {
        run.tomcatLoading = true
        void markReady(run)
      }
      if (/Starting ProtocolHandler|开始协议处理句柄|\bServer startup in\b/i.test(line)
        || (mainClassShort && line.includes('Started ' + mainClassShort + ' in '))) {
        run.startMarker = true
        void markReady(run, true)
      }
      if (/JRebel:\s+(?:Directory|Monitoring)/i.test(line)) {
        run.hotloadReady = true
        const monitored = /JRebel:\s+Directory (['"])(.+?)\1 will be monitored\b/i.exec(line)
        if (monitored) {
          const directory = win32.normalize(monitored[2]).toLowerCase()
          for (const module of run.jrebelModules || []) {
            if (win32.normalize(module.directory).toLowerCase() === directory) module.monitored = true
          }
        }
      }
      const reload = /JRebel:\s+Reloading class\b(?:\s+(['"])(.+?)\1)?/i.exec(line)
      if (reload) {
        run.hotloadCount = (run.hotloadCount || 0) + 1
        run.lastHotloadAt = new Date().toISOString()
        recordF9ClassReload(run, reload[2])
      }
      return
    }

    if (run.status === 'waiting-debugger' && mainClassShort && line.includes('Starting ' + mainClassShort)) {
      run.status = 'starting'
    }
    if (mainClassShort && line.includes('Starting ' + mainClassShort) && run.stages?.some(s => s.id === 'boot' && s.status === 'pending')) {
      beginStage(run, 'boot')
    }
    if (mainClassShort && line.includes('Started ' + mainClassShort + ' in ')) {
      run.startMarker = true
      void markReady(run, true)
    }
    if (/ClassFile\s*监控服务已启动|ClassFile\s*\+\s*静态资源\s*监控服务/.test(line)) {
      run.hotloadReady = true
    }
    if (/(?:热加载|热重载|重新加载).*(?:成功|完成)/.test(line)) {
      run.hotloadCount = (run.hotloadCount || 0) + 1
      run.lastHotloadAt = new Date().toISOString()
    }
  }

  function formatDurationShort(ms) {
    const sec = Math.max(0, ms) / 1000
    if (sec < 60) return `${sec < 10 ? sec.toFixed(1) : Math.round(sec)}s`
    const m = Math.floor(sec / 60)
    const s = Math.floor(sec % 60)
    return `${m}m${String(s).padStart(2, '0')}s`
  }

  async function markReady(run, recheckIfBusy = false) {
    if (!run.active || run.readyAtMs != null || (!run.startMarker && !run.tomcatLoading) || run.status === 'stopping') return
    if (run.checkingReady) {
      if (recheckIfBusy) run.recheckReady = true
      return
    }
    run.checkingReady = true
    try {
      const ready = (run.framework === 'f9' && !run.startMarker && run.tomcatLoading)
        ? await httpReady(run.project?.url, run.port)
        : await listening(run.port)
      if (!ready || !run.active || run.status === 'stopping') return
      const now = Date.now()
      run.status = 'running'
      run.readyAtMs = now
      run.readyDurationMs = run.startedAtMs ? Math.max(0, now - run.startedAtMs) : null
      finishRunStages(run, 'ok', now)
      const durText = typeof run.readyDurationMs === 'number' ? `（耗时 ${formatDurationShort(run.readyDurationMs)}）` : ''
      const readyUrl = run.target === 'frontend' ? (run.resolvedUrl || run.url) : run.project.url
      recordEvent(run, 'ok', `已就绪${durText}${readyUrl ? '：' + readyUrl : ''}`)
      const timingDir = run.timingKey || run.project?.directory
      if (timingDir && typeof run.readyDurationMs === 'number') {
        void effectiveTimingsStore.record({
          directory: timingDir,
          framework: run.framework || run.project.framework || 'f10',
          name: run.target === 'frontend' ? (run.frontendSpec?.name || run.project.name || '') : (run.project.name || ''),
          durationMs: run.readyDurationMs,
          stages: run.stages,
        }).catch(() => {})
      }
    } finally {
      run.checkingReady = false
      if (run.recheckReady && run.active && run.readyAtMs == null && run.status === 'starting') {
        run.recheckReady = false
        void markReady(run)
      }
    }
  }

  function readLogs(run, cursor) {
    if (cursor == null) return { logs: run.logs.slice() }
    run.logStreamId ??= randomUUID()
    const end = run.logEnd || 0
    const start = end - run.logs.length
    const [stream, position] = cursor.split(':')
    const offset = Number(position)
    // Keep only the overlap with the current buffer after rollover or clear.
    const logKeep = stream === run.logStreamId && Number.isSafeInteger(offset) && offset >= start && offset <= end
      ? offset - start : 0
    return { logs: run.logs.slice(logKeep), logKeep, logCursor: run.logStreamId + ':' + end }
  }

  function formatStatus(run, includeLogs = false, target = 'backend', projectDirHint = '', logCursor = null) {
    const fallbackDir = run?.timingKey || run?.project?.directory || projectDirHint
    const lastTiming = fallbackDir ? effectiveTimingsStore.get(fallbackDir) : null
    if (!run) {
      return target === 'frontend'
        ? { status: 'idle', active: false, port: null, url: null, installing: false, installState: null, missingDeps: false, lastTiming, stages: [], recentEvents: [], ...(includeLogs ? { logs: [] } : {}) }
        : { status: 'idle', active: false, hotloadReady: false, hotloadCount: 0, compiling: false, compileState: null, lastTiming, stages: [], recentEvents: [], ...(includeLogs ? { logs: [] } : {}) }
    }
    if ((run.startMarker || run.tomcatLoading) && run.status === 'starting') void markReady(run)
    const recentEvents = (run.events || []).slice(-10).reverse()
    if (run.target === 'frontend') {
      return {
        framework: 'frontend',
        status: run.status,
        active: run.active,
        port: run.port,
        url: run.resolvedUrl || run.url,
        startedAt: run.startedAt,
        startedAtMs: run.startedAtMs || null,
        readyAtMs: run.readyAtMs || null,
        readyDurationMs: run.readyDurationMs ?? null,
        endedAtMs: run.endedAtMs || null,
        stages: formatStages(run),
        lastTiming,
        previousTiming: run.previousTiming || null,
        exitCode: run.exitCode,
        error: run.error,
        installing: Boolean(run.installing),
        installState: run.installState || null,
        missingDeps: Boolean(run.missingDeps),
        recentEvents,
        ...(includeLogs ? readLogs(run, logCursor) : {}),
      }
    }
    const jvmMemoryAdvice = f9MemoryAdvice(run)
    return {
      framework: run.framework || 'f10',
      status: run.status,
      active: run.active,
      debug: run.debug,
      debugPort: run.debug ? run.debugPort : null,
      debugSuspend: run.debug ? run.debugSuspend !== false : null,
      profile: run.effectiveProfile,
      ...(run.framework === 'f9' ? { selectedProfile: run.selectedProfile, port: run.port, url: run.project.url } : {}),
      debugAddress: run.active && run.debug && run.debugPort ? '127.0.0.1:' + run.debugPort : null,
      startedAt: run.startedAt,
      startedAtMs: run.startedAtMs || null,
      readyAtMs: run.readyAtMs || null,
      readyDurationMs: run.readyDurationMs ?? null,
      endedAtMs: run.endedAtMs || null,
      stages: formatStages(run),
      lastTiming,
      previousTiming: run.previousTiming || null,
      exitCode: run.exitCode,
      error: run.error,
      hotloadReady: Boolean(run.hotloadReady),
      hotloadCount: run.hotloadCount || 0,
      lastHotloadAt: run.lastHotloadAt || null,
      compiling: Boolean(run.compiling),
      compileState: run.compileState || null,
      ...(jvmMemoryAdvice ? { jvmMemoryAdvice } : {}),
      jrebel: Boolean(run.jrebel),
      ...(run.javaChanges ? { javaChangesPending: run.javaChanges.pending } : {}),
      ...(run.jrebelModules?.length ? {
        jrebelModules: run.jrebelModules.map(({ name, monitored }) => ({ name, monitored })),
      } : {}),
      syncModules: run.syncModules !== false,
      recentEvents,
      ...(includeLogs ? readLogs(run, logCursor) : {}),
    }
  }

  function status(directory, includeLogs = false, logCursor = null) {
    const run = runs.get(directory)
    return formatStatus(run, includeLogs, run?.target || 'backend', directory, logCursor)
  }

  function statusFrontend(directory, includeLogs = false, logCursor = null) {
    const direct = runs.get(directory)
    const key = direct?.target === 'frontend' ? directory : frontendKey(directory)
    const run = direct?.target === 'frontend' ? direct : runs.get(key)
    return formatStatus(run, includeLogs, 'frontend', run?.timingKey || key, logCursor)
  }

  function watch(run, handle) {
    if (run.framework === 'f9' && run.jrebel) {
      const maven = run.project.maven
      const sources = [maven?.sourceDirectory, ...(maven?.relatedModules || []).map(module => module.sourceDirectory)]
      run.javaChanges = watchJavaChanges(sources, {
        watchDirectory: watchJavaDirectory,
        onError(error, directory) {
          append(run, '[JRebel] 无法监听 Java 源码目录 ' + directory + '。' + message(error), false)
        },
      })
    }
    let tail = ''
    function flush() {
      if (tail) append(run, tail)
      tail = ''
    }
    handle.output.setEncoding('utf8')
    handle.output.on('data', chunk => {
      const lines = (tail + chunk).split(/\r?\n/)
      tail = lines.pop()
      for (const line of lines) append(run, line)
      if (tail.length > MAX_LINE_LENGTH) flush()
    })
    handle.output.once('end', flush)
    handle.output.on('error', error => append(run, `${logTag(run)} 日志读取失败：` + message(error)))
    const finish = async (outcome, error) => {
      flush()
      run.javaChanges?.close()
      run.javaChanges = null
      run.jrebelCompile = null
      run.active = false
      run.endedAtMs = Date.now()
      run.exitCode = outcome?.exitCode
      const stopped = run.status === 'stopping' || (!error && run.exitCode === 0)
      run.status = stopped ? 'stopped' : 'failed'
      finishRunStages(run, stopped ? 'stopped' : 'failed', run.endedAtMs)
      const exitLabel = run.target === 'frontend' ? '前端服务' : (run.framework === 'f9' ? 'Maven / Tomcat' : 'Gradle')
      if (!stopped) run.error = error ? message(error) : `${exitLabel} 已退出，退出码 ` + (run.exitCode ?? '未知')
      recordEvent(run, stopped ? 'info' : 'error', run.error || '进程已退出。')
      append(run, `${logTag(run)} ` + (run.error ?? '进程已退出。'))
      await cleanupF9LaunchFiles(run)
    }
    run.completion = handle.done.then(
      outcome => finish(outcome),
      error => finish(null, error),
    )
  }

  function collectActiveRunPorts() {
    const activePorts = new Map()
    for (const other of runs.values()) {
      if (!other.active) continue
      for (const [port, label] of other.portChecks || []) {
        if (!activePorts.has(port)) {
          activePorts.set(port, {
            ownerName: other.project?.displayName || other.project?.name || other.cwd || '另一个服务',
            label,
          })
        }
      }
    }
    return activePorts
  }

  function assertPortsAvailable(checks) {
    const activePorts = collectActiveRunPorts()
    for (const [port, reqLabel] of checks) {
      const hit = activePorts.get(port)
      if (!hit) continue
      const kindLabel = hit.label || reqLabel || ''
      const kindText = kindLabel ? `${kindLabel}端口` : '端口'
      const hint = kindLabel === '调试'
        ? '（可取消勾选「开启断点调试」或在「项目配置」修改调试端口）'
        : ''
      throw new Error(`服务「${hit.ownerName}」正在使用所需端口 ${port}（${kindText}）${hint}`)
    }
  }

  async function allocateAvailableDebugPort(run) {
    const startPort = run.preferredDebugPort
    const maxPort = Math.min(65535, startPort + 49)
    for (let candidate = startPort; candidate <= maxPort; candidate++) {
      if (collectActiveRunPorts().has(candidate)) continue
      run.portChecks.push([candidate, '调试'])
      let busy = true
      try {
        busy = await portBusy(candidate)
      } catch {
        // 此端口无法验证，尝试下一个候选。
      }
      if (!busy && !run.controller.signal.aborted) return candidate
      run.portChecks.pop()
      if (run.controller.signal.aborted) return null
    }
    throw new Error(`无法找到空闲的调试端口（已检查 ${startPort} 至 ${maxPort}）`)
  }

  function buildF9PrebuildSteps(project, { mavenSettings: settings, mavenBin }, { updateSnapshots, moduleSyncMode, clean = false }) {
    const related = project.maven?.relatedModules || []
    if (!related.length) return []
    const nestedReactor = moduleSyncMode === 'legacy' ? null : project.maven?.syncReactor
    const agg = nestedReactor || project.maven?.parentAggregator
    const normPath = target => (process.platform === 'win32' ? resolve(target).toLowerCase() : resolve(target))
    const sources = related.filter(mod => mod.packaging !== 'pom')
    const sourceDirectories = clean ? new Set(sources.map(mod => normPath(mod.directory))) : null
    const reactorArgs = Array.isArray(agg?.moduleArgs) ? agg.moduleArgs : []
    const moduleArgs = clean ? reactorArgs.filter(arg => sourceDirectories.has(normPath(resolve(agg.directory, arg)))) : reactorArgs
    const pomsFirst = !clean || !sources.length || related.slice(related.indexOf(sources[0])).every(mod => mod.packaging !== 'pom')
    const useReactor = moduleArgs.length > 0 && pomsFirst && (!clean || moduleArgs.length === sources.length)
    const parallel = moduleSyncMode === 'parallel' && useReactor && moduleArgs.length > 1 && sources.length > 1
    // Required parent POMs must be available before Maven reads the reactor's models.
    const individualModules = !useReactor ? related : related.filter(mod =>
      clean || nestedReactor ? mod.packaging === 'pom' : mod.directory === agg.directory)
    const steps = individualModules.map(mod => ({
      cwd: mod.directory,
      label: useReactor && mod.directory === agg.directory && mod.packaging === 'pom'
        ? '安装父 POM' : (mod.artifactId || mod.name),
      argv: buildMavenArguments({
        mavenBin,
        goals: clean && mod.packaging !== 'pom' ? ['clean', 'install', '-DskipTests'] : ['install', '-DskipTests'],
        settings,
        updateSnapshots,
        extraArgs: mod.packaging === 'pom' ? ['-N'] : [],
      }),
    }))
    if (useReactor) {
      const extraArgs = ['-pl', moduleArgs.join(',')]
      if (parallel) extraArgs.push('-T', '2')
      steps.push({
        cwd: agg.directory,
        label: parallel ? `并行构建 ${sources.length} 个源码模块（2 线程）`
          : moduleArgs.length > 1 ? `编译 ${moduleArgs.length} 个源码模块` : (moduleArgs[0] || agg.name),
        argv: buildMavenArguments({
          mavenBin,
          goals: clean ? ['clean', 'install', '-DskipTests'] : ['install', '-DskipTests'],
          settings,
          updateSnapshots,
          extraArgs,
        }),
      })
    }
    return steps
  }

  async function runMavenStartupStep(run, step, env) {
    const displayStart = Math.max(4, step.argv.indexOf('&&') + 1)
    append(run, `[F9 预构建] (${step.label}) ${step.argv.slice(displayStart).join(' ')}`, false)
    const handle = await spawnTerminal({
      argv: step.argv,
      cwd: step.cwd,
      env,
      rows: 40,
      cols: 220,
      terminalType: 'xterm-256color',
      graceMs: stopGraceMs,
      signal: run.controller.signal,
    })
    run.preBuildHandle = handle

    let tail = ''
    const flush = () => {
      if (tail) append(run, tail, false)
      tail = ''
    }
    handle.output.setEncoding('utf8')
    handle.output.on('data', chunk => {
      const lines = (tail + chunk).split(/\r?\n/)
      tail = lines.pop()
      for (const line of lines) append(run, line, false)
      if (tail.length > MAX_LINE_LENGTH) flush()
    })
    handle.output.once('end', flush)
    handle.output.on('error', error => append(run, '[F9 预构建] 日志读取失败：' + message(error), false))
    try {
      return (await handle.done)?.exitCode ?? 1
    } finally {
      flush()
      run.preBuildHandle = null
    }
  }

  async function runMavenPrebuildSteps(run, steps, env) {
    const syncStage = beginStage(run, 'sync')
    if (syncStage) {
      syncStage.subSteps = steps.map((step, idx) => ({
        id: `m-${idx}`,
        label: step.label,
        status: 'pending',
        startedAtMs: null,
        endedAtMs: null,
        durationMs: null,
      }))
    }
    for (let i = 0; i < steps.length; i++) {
      const step = steps[i]
      const sub = syncStage?.subSteps?.[i]
      if (run.controller.signal.aborted) return false
      if (sub) {
        sub.status = 'running'
        sub.startedAtMs = Date.now()
      }
      const exitCode = await runMavenStartupStep(run, step, env)
      const stepNow = Date.now()
      if (run.controller.signal.aborted) {
        if (sub) {
          sub.status = 'stopped'
          sub.endedAtMs = stepNow
          sub.durationMs = sub.startedAtMs ? Math.max(0, stepNow - sub.startedAtMs) : 0
        }
        return false
      }
      if (exitCode !== 0) {
        if (sub) {
          sub.status = 'failed'
          sub.endedAtMs = stepNow
          sub.durationMs = sub.startedAtMs ? Math.max(0, stepNow - sub.startedAtMs) : 0
        }
        throw new Error(`模块 ${step.label} 构建失败（退出码 ${exitCode}）`)
      }
      if (sub) {
        sub.status = 'ok'
        sub.endedAtMs = stepNow
        sub.durationMs = sub.startedAtMs ? Math.max(0, stepNow - sub.startedAtMs) : 0
      }
    }
    return true
  }

  async function cleanupF9JrebelFiles(run) {
    const files = run.jrebelFiles
    if (!files) return
    run.jrebelFiles = null
    const results = await Promise.allSettled(files.paths.map(path => unlink(path).catch(error => {
      if (error.code !== 'ENOENT') throw error
    })))
    const failure = results.find(result => result.status === 'rejected')
    await rmdir(files.directory).catch(error => {
      if (error.code !== 'ENOENT') {
        append(run, '[JRebel] 清理临时启动文件失败。' + message(error), false)
      }
    })
    if (failure) append(run, '[JRebel] 清理临时启动文件失败。' + message(failure.reason), false)
  }

  async function cleanupF9LaunchFiles(run) {
    await cleanupF9JrebelFiles(run)
    if (run.cleanupTomcatConfig) {
      await run.cleanupTomcatConfig().catch(error => append(run, '[F9] 清理临时 Tomcat 配置失败。' + message(error), false))
      run.cleanupTomcatConfig = null
    }
  }

  async function resolveF9Dependencies(run, toolchain, env, updateSnapshots, modules, report) {
    const fingerprint = () => jrebelCacheKey(run, toolchain, mavenJvmOptions(env), modules).catch(() => null)
    const key = await fingerprint()
    const cached = jrebelCache.get(run.cwd)
    if (key && !updateSnapshots && cached?.key === key) {
      append(run, '[JRebel] 运行依赖版本命中缓存，重新生成本次监控配置。', false)
      return cached.dependencies
    }
    jrebelCache.delete(run.cwd)
    if (run.controller.signal.aborted) return new Set()
    const code = await runMavenStartupStep(run, {
      cwd: run.cwd,
      label: '解析 JRebel 模块',
      argv: buildMavenArguments({
        mavenBin: toolchain.mavenBin,
        settings: toolchain.mavenSettings,
        profile: run.selectedProfile,
        updateSnapshots,
        goals: ['dependency:list'],
        extraArgs: [
          ...(updateSnapshots === true ? [] : ['-o']),
          '-DincludeScope=runtime', '-DincludeTypes=jar', '-DoutputFile=' + report,
          '-DincludeArtifactIds=' + [...new Set(modules.map(module => module.artifactId))].join(','),
        ],
      }),
    }, env)
    if (code !== 0) throw new Error('Maven 运行依赖解析失败（退出码 ' + code + '）')
    const dependencies = new Set()
    for (const line of (await readFile(report, 'utf8')).split(/\r?\n/)) {
      const match = /^([^:\s]+):([^:\s]+):jar:([^:\s]+):(?:compile|runtime)$/.exec(line.trim())
      if (match) dependencies.add(match.slice(1).join(':'))
    }
    if (key && !run.controller.signal.aborted && modules.every(module =>
      dependencies.has([module.groupId, module.artifactId, module.version].join(':'))) && key === await fingerprint()) {
      jrebelCache.set(run.cwd, { key, dependencies })
    }
    return dependencies
  }

  async function prepareF9Jrebel(run, toolchain, env, updateSnapshots) {
    const { signal } = run.controller
    const related = run.project.maven?.relatedModules || []
    const javaModules = await Promise.all(related.map(async module => {
      if (module.packaging !== 'jar' || !module.groupId || !module.artifactId || !module.version
        || !module.classesDirectory || !module.sourceDirectory) return null
      const source = await stat(module.sourceDirectory).catch(() => null)
      return source?.isDirectory() ? module : null
    }))
    const modules = javaModules.filter(Boolean)
    if (!modules.length || signal.aborted) return []
    run.jrebelModules = modules.map(module => ({
      name: module.artifactId, directory: module.classesDirectory, monitored: false,
    }))

    try {
      const directory = await mkdtemp(join(tmpdir(), 'dsh-f9-jrebel-'))
      const report = join(directory, 'dependencies.txt')
      const descriptor = join(directory, 'rebel.xml')
      const files = run.jrebelFiles = { directory, paths: [report, descriptor] }
      if (signal.aborted) return []
      const dependencies = await resolveF9Dependencies(run, toolchain, env, updateSnapshots, modules, report)
      if (signal.aborted) return []
      const classDirectories = []
      for (const module of modules) {
        if (!dependencies.has([module.groupId, module.artifactId, module.version].join(':'))) continue
        if ((await stat(module.classesDirectory).catch(() => null))?.isDirectory()) {
          classDirectories.push(module.classesDirectory)
        }
      }
      if (!classDirectories.length) {
        append(run, '[JRebel] 未找到与运行依赖版本一致的本地编译目录。', false)
        await cleanupF9JrebelFiles(run)
        return []
      }
      if (signal.aborted) return []

      const sourcePom = await readFile(join(run.cwd, 'pom.xml'), 'utf8')
      if (sourcePom.includes('\ufffd')) throw new Error('无法按 UTF-8 读取项目 POM')
      const launchPom = '.dsh-f9-' + randomUUID() + '.pom.xml'
      const launchPath = join(run.cwd, launchPom)
      const pom = withTomcatRebelClasspath(sourcePom, directory, run.project.maven?.tomcat7Inherited)
      await writeFile(descriptor, renderRebelXml([...new Set(classDirectories)]))
      files.paths.push(launchPath)
      await writeFile(launchPath, pom, { flag: 'wx' })
      append(run, '[JRebel] 已生成源码模块监控配置，等待 JVM 确认监控目录。', false)
      return ['-f', launchPom]
    } catch (error) {
      await cleanupF9JrebelFiles(run)
      if (!signal.aborted) {
        const warning = '自动映射失败，使用项目原有 JRebel 配置。' + message(error)
        recordEvent(run, 'warn', warning)
        append(run, '[JRebel] ' + warning, false)
      }
      return []
    }
  }

  async function launch(run, prepareLaunch) {
    try {
      beginStage(run, 'pre')
      await run.verifyLauncher()
      if (run.controller.signal.aborted) return
      if (run.debug && run.autoDebugPort) {
        run.debugPort = await allocateAvailableDebugPort(run)
        if (run.controller.signal.aborted) return
        if (run.debugPort !== run.preferredDebugPort) {
          const moved = `调试端口 ${run.preferredDebugPort} 不可用，已顺延至 :${run.debugPort}`
          recordEvent(run, 'info', moved)
          append(run, '[调试] ' + moved)
        }
      }
      if (run.debug) {
        run.debugPattern = new RegExp('\\bListening for transport dt_socket at address:\\s*(?:[^\\s:]+:)?' + run.debugPort + '\\b')
      }
      for (const [port, label] of run.portChecks) {
        if (await portBusy(port)) throw new Error(label + '端口 ' + port + ' 已被占用')
      }
      if (run.controller.signal.aborted) return
      const prepared = await prepareLaunch()
      if (!prepared || run.controller.signal.aborted) return
      const argv = Array.isArray(prepared) ? prepared : prepared.argv
      const env = Array.isArray(prepared)
        ? (run.target === 'backend' ? javaUtf8Env() : undefined)
        : prepared.env
      const displayStart = Math.max(4, argv.indexOf('&&') + 1)
      recordEvent(run, 'info', '开始启动…')
      append(run, `${logTag(run)} 已执行 ` + argv.slice(displayStart).join(' '))
      if (run.stages?.some(s => s.id === 'gradle')) beginStage(run, 'gradle')
      else beginStage(run, 'boot')
      run.handle = await spawnTerminal({
        argv,
        cwd: run.cwd,
        ...(env ? { env } : {}),
        rows: 40,
        cols: 220,
        terminalType: 'xterm-256color',
        graceMs: stopGraceMs,
        signal: run.controller.signal,
      })
      watch(run, run.handle)
    } catch (error) {
      if (run.status === 'stopping') return
      run.status = 'failed'
      run.endedAtMs = Date.now()
      finishRunStages(run, 'failed', run.endedAtMs)
      run.error = message(error)
      recordEvent(run, 'error', run.error)
      append(run, `${logTag(run)} ` + run.error)
    } finally {
      if (!run.handle) {
        run.active = false
        if (run.status === 'stopping') {
          run.status = 'stopped'
          run.endedAtMs = Date.now()
          finishRunStages(run, 'stopped', run.endedAtMs)
        }
        await cleanupF9LaunchFiles(run)
      }
    }
  }

  async function readEnvSnapshot() {
    if (typeof getEnvironment === 'function') {
      return getEnvironment()
    }
    if (hasCustomCheckLauncher) return null
    return inspectEffectiveEnvironment({})
  }

  function resolveF10LauncherPath(project, opts = {}, envSnap = null) {
    const explicit = typeof opts.gradleLauncher === 'string' ? opts.gradleLauncher.trim() : ''
    if (explicit) return explicit
    const projTc = project?.f10?.toolchain || {}
    if (projTc.gradleLauncher && projTc.gradleSource === 'project') {
      return projTc.gradleLauncher
    }
    const fromEnv = envSnap?.effective?.f10?.gradleLauncher || ''
    if (fromEnv && envSnap?.resolved?.f10?.gradleLauncher?.source === 'manual') return fromEnv
    if (projTc.gradleLauncher && ['wrapper', 'workspace'].includes(projTc.gradleSource)) return projTc.gradleLauncher
    if (fromEnv) return fromEnv
    if (projTc.gradleLauncher) return projTc.gradleLauncher
    if (!envSnap && hasCustomCheckLauncher) return LAUNCHER
    return ''
  }

  function resolveF9ToolchainOptions(project, opts = {}, envSnap = null) {
    const detected = project.maven?.toolchain || {}
    const globalF9 = envSnap?.effective?.f9 || {}
    return {
      javaHome: (typeof opts.javaHome === 'string' ? opts.javaHome.trim() : '') || detected.javaHome || globalF9.javaHome || '',
      mavenBin: (typeof opts.mavenBin === 'string' ? opts.mavenBin.trim() : '') || detected.mavenBin || globalF9.mavenBin || '',
      mavenSettings: typeof opts.mavenSettings === 'string' && opts.mavenSettings.trim()
        ? opts.mavenSettings.trim()
        : (detected.mavenSettings || globalF9.mavenSettings || ''),
      jrebelJar: (typeof opts.jrebelJar === 'string' ? opts.jrebelJar.trim() : '') || detected.jrebelJar || globalF9.jrebelJar || '',
    }
  }

  async function verifyF9Toolchain(toolchain, { requireJrebel = false } = {}) {
    if (!toolchain.mavenBin) {
      throw new Error('未找到 Maven（mvn.bat），请在「环境配置」或「项目配置」中指定 Maven 路径')
    }
    await checkMavenLauncher(toolchain.mavenBin).catch(() => {
      throw new Error('找不到 Maven 命令：' + toolchain.mavenBin)
    })
    if (!toolchain.javaHome) {
      throw new Error('未找到 JDK 8（JAVA_HOME），请在「环境配置」或「项目配置」中指定 JDK 8 目录')
    }
    await checkJavaHome(toolchain.javaHome).catch(() => {
      throw new Error('JDK 路径无效（缺少 bin/java.exe）：' + toolchain.javaHome)
    })
    if (toolchain.mavenSettings) {
      await checkFileExists(toolchain.mavenSettings).catch(() => {
        throw new Error('找不到 Maven settings.xml：' + toolchain.mavenSettings)
      })
    }
    if (requireJrebel) {
      if (!toolchain.jrebelJar) {
        throw new Error('已开启 JRebel，请在「环境配置」或「项目配置」选择匹配的 Agent DLL 或发行包中的 jrebel.jar')
      }
      await checkFileExists(toolchain.jrebelJar).catch(() => {
        throw new Error('找不到 JRebel Agent：' + toolchain.jrebelJar)
      })
    }
  }

  function applyFrontendEnvOverride(launcher, packageManager, envSnap) {
    const feEff = envSnap?.effective?.frontend
    if (!feEff) return launcher
    const isBare = !launcher.includes('\\') && !launcher.includes('/')
    if (!isBare) return launcher
    if (packageManager === 'pnpm' && feEff.pnpmBin) return feEff.pnpmBin
    if (packageManager === 'yarn' && feEff.yarnBin) return feEff.yarnBin
    if (packageManager === 'npm' && feEff.npmBin) return feEff.npmBin
    return launcher
  }

  function resolveFrontendSpec(project, envSnap = null) {
    if (project?.framework === 'frontend') {
      const web = project.web || {}
      const pm = web.packageManager || 'pnpm'
      const rawLauncher = web.launcher || (pm === 'yarn' ? 'yarn.cmd' : (pm === 'npm' ? 'npm.cmd' : PNPM_LAUNCHER))
      return {
        key: project.directory,
        directory: project.directory,
        installDirectory: web.installDirectory || project.directory,
        port: project.port === undefined ? DEFAULT_FRONTEND_PORT : project.port,
        portDiagnostic: project.portDiagnostic || null,
        basePath: project.basePath || '/',
        url: project.url || null,
        launcher: applyFrontendEnvOverride(rawLauncher, pm, envSnap),
        packageManager: pm,
        devScript: web.devScript || 'dev',
        bundler: web.bundler || 'vite',
        isStandalone: true,
      }
    }
    if (project?.frontend) {
      const fe = project.frontend
      const pm = fe.packageManager || 'pnpm'
      const rawLauncher = fe.launcher || (pm === 'yarn' ? 'yarn.cmd' : (pm === 'npm' ? 'npm.cmd' : PNPM_LAUNCHER))
      return {
        key: frontendKey(project.directory),
        directory: fe.directory,
        installDirectory: fe.installDirectory || fe.directory,
        port: fe.port === undefined ? DEFAULT_FRONTEND_PORT : fe.port,
        portDiagnostic: fe.portDiagnostic || null,
        basePath: fe.basePath || '/',
        url: fe.url || null,
        launcher: applyFrontendEnvOverride(rawLauncher, pm, envSnap),
        packageManager: pm,
        devScript: fe.devScript || 'dev',
        bundler: fe.bundler || 'vite',
        isStandalone: false,
      }
    }
    return null
  }

  async function startFrontendSpec(project, spec, { port } = {}) {
    if (closed) throw new Error('插件正在关闭')
    const prevRun = runs.get(spec.key)
    if (prevRun?.active) throw new Error('前端开发服务器已在运行')
    if (prevRun?.installing) throw new Error('正在安装前端依赖，请稍候')

    const rawPort = port ?? spec.port
    if (rawPort == null && spec.portDiagnostic) {
      throw new Error(spec.portDiagnostic)
    }
    const targetPort = validPort(rawPort ?? DEFAULT_FRONTEND_PORT, '前端端口')
    assertPortsAvailable([[targetPort, '前端']])
    const basePath = spec.basePath || '/'
    const expectedUrl = 'http://localhost:' + targetPort + basePath

    const run = {
      target: 'frontend',
      framework: 'frontend',
      project,
      cwd: spec.directory,
      port: targetPort,
      url: expectedUrl,
      resolvedUrl: null,
      portChecks: [[targetPort, '前端']],
      verifyLauncher: () => checkFrontendLauncher(spec.launcher).catch(() => {
        throw new Error(`找不到 ${spec.packageManager} 启动命令：${spec.launcher}，请在「环境配置」中维护路径或检查 PATH`)
      }),
      status: 'starting',
      active: true,
      logs: [],
      events: prevRun?.events ? prevRun.events.slice(-10) : [],
      timingKey: spec.key,
      previousTiming: effectiveTimingsStore.get(spec.key) ? { ...effectiveTimingsStore.get(spec.key) } : null,
      startedAt: new Date().toISOString(),
      startedAtMs: Date.now(),
      readyAtMs: null,
      readyDurationMs: null,
      endedAtMs: null,
      stages: buildInitialStages({ target: 'frontend', framework: 'frontend' }),
      controller: new AbortController(),
      installing: false,
      installState: prevRun?.installState || null,
      missingDeps: false,
      frontendSpec: spec,
    }
    runs.set(spec.key, run)
    run.launch = launch(run, async () => buildFrontendArguments(run.port, spec.launcher, {
      script: spec.devScript,
      bundler: spec.bundler,
    }))
    await run.launch
    return formatStatus(run, true, 'frontend')
  }

  async function start(project, opts = {}) {
    if (closed) throw new Error('插件正在关闭')
    const envSnap = await readEnvSnapshot()
    opts.signal?.throwIfAborted()
    if (closed) throw new Error('插件正在关闭')
    if (project?.framework === 'frontend') {
      const spec = resolveFrontendSpec(project, envSnap)
      return startFrontendSpec(project, spec, { port: opts.port })
    }

    const {
      profile = '',
      debug = false,
      debugPort = envSnap?.effective?.defaults?.debugPort || DEFAULT_DEBUG_PORT,
      autoDebugPort = false,
      debugSuspend = true,
      syncModules = true,
      moduleSyncMode = 'reactor',
      updateSnapshots = false,
      jrebel = false,
      gradleLauncher = '',
      javaHome = '',
      mavenBin = '',
      mavenSettings = '',
      jrebelJar = '',
    } = opts
    const isF9 = project.framework === 'f9'
    const prevRun = runs.get(project.directory)
    if (isF9 && prevRun?.compiling) throw new Error('项目正在执行构建，请稍候')
    if (prevRun?.active) throw new Error('该项目已有启动任务')
    if (!project.port || !project.url) {
      throw new Error(isF9 ? '请先检查 pom.xml 中的 Tomcat 端口和上下文路径' : '请先检查 application.properties 中的应用端口和访问路径')
    }
    if (profile && !project.profiles.includes(profile)) throw new Error('该项目没有这个依赖配置')
    if (isF9) project = withF9MavenProfile(project, profile)

    const preferredDebugPort = debug ? validPort(debugPort ?? DEFAULT_DEBUG_PORT, '调试端口') : DEFAULT_DEBUG_PORT
    const fixedDebugPort = debug && !autoDebugPort ? preferredDebugPort : null
    if (fixedDebugPort === project.port) {
      throw new Error('应用端口和调试端口同为 ' + fixedDebugPort)
    }
    const portChecks = [[project.port, '应用'], ...(fixedDebugPort ? [[fixedDebugPort, '调试']] : [])]
    assertPortsAvailable(portChecks)

    const effectiveProfile = profile || project.defaultProfile
    const resolvedMainClass = isF9
      ? (project.profileMainClasses?.[effectiveProfile] || project.mainClass || '')
      : project.mainClass

    const toolchain = isF9
      ? resolveF9ToolchainOptions(project, { javaHome, mavenBin, mavenSettings, jrebelJar }, envSnap)
      : null
    const jvmMemoryOptions = isF9 ? validateJvmMemoryOptions(opts.jvmMemoryOptions, toolchain.javaHome) : ''
    const skipJars = isF9 ? normalizeSkipJars(opts.skipJars) : []
    const explicitAgent = (typeof jrebelJar === 'string' && jrebelJar.trim()) || envSnap?.settings?.f9?.jrebelJar
    const f10Launcher = isF9 ? '' : resolveF10LauncherPath(project, { gradleLauncher }, envSnap)

    const relatedModules = project.maven?.relatedModules || []
    const sourceModuleCount = relatedModules.filter(mod => mod.packaging !== 'pom').length
    const syncLabel = sourceModuleCount ? `同步 ${sourceModuleCount} 个源码模块` : '同步 POM'
    const hotloadDirs = !isF9 && project.hotload?.classfileEnabled ? (project.hotload.classDirs || []) : []
    const run = {
      target: 'backend',
      framework: isF9 ? 'f9' : 'f10',
      project,
      cwd: project.directory,
      port: project.port,
      portChecks,
      verifyLauncher: isF9
        ? async () => {
            const detected = project.maven?.toolchain
            if (jrebel && !explicitAgent && (toolchain.javaHome !== detected?.javaHome || toolchain.mavenBin !== detected?.mavenBin)) {
              toolchain.jrebelJar = await detectJrebelAgent(toolchain) || toolchain.jrebelJar
            }
            return verifyF9Toolchain(toolchain, { requireJrebel: Boolean(jrebel) })
          }
        : async () => {
            if (!f10Launcher) {
              throw new Error('未探测到 F10 Gradle 启动脚本，请在「环境配置」中维护 gradle21.cmd 或 gradle.bat 路径')
            }
            await verifyLauncherBin(f10Launcher).catch(() => {
              throw new Error('找不到 F10 启动脚本：' + f10Launcher)
            })
          },
      status: 'starting',
      active: true,
      logs: [],
      events: prevRun?.events ? prevRun.events.slice(-10) : [],
      debug,
      debugPort: fixedDebugPort,
      preferredDebugPort,
      autoDebugPort: Boolean(autoDebugPort),
      debugSuspend: debug ? debugSuspend !== false : true,
      debugPortAnnounced: false,
      selectedProfile: profile,
      effectiveProfile,
      mainClass: resolvedMainClass,
      syncModules: syncModules !== false,
      moduleSyncMode,
      skipJars,
      jrebel: Boolean(isF9 && jrebel),
      gradleLauncher: f10Launcher,
      toolchainOverrides: isF9 ? { javaHome, mavenBin, mavenSettings, jrebelJar, jvmMemoryOptions }
        : (gradleLauncher ? { gradleLauncher } : null),
      tomcatLoading: false,
      previousTiming: effectiveTimingsStore.get(project.directory) ? { ...effectiveTimingsStore.get(project.directory) } : null,
      startedAt: new Date().toISOString(),
      startedAtMs: Date.now(),
      readyAtMs: null,
      readyDurationMs: null,
      endedAtMs: null,
      stages: buildInitialStages({
        target: 'backend',
        framework: isF9 ? 'f9' : 'f10',
        syncLabel: isF9 && syncModules !== false && relatedModules.length > 0 ? syncLabel : '',
      }),
      controller: new AbortController(),
      preBuildHandle: null,
      hotloadReady: false,
      hotloadCount: 0,
      lastHotloadAt: null,
      compiling: Boolean(prevRun?.compiling),
      compileState: prevRun?.compileState || null,
      compileController: prevRun?.compileController || null,
      compileHandle: prevRun?.compileHandle || null,
    }
    runs.set(project.directory, run)

    if (isF9) {
      if (updateSnapshots) jrebelCache.delete(project.directory)
      run.launch = launch(run, async () => {
        const observeGc = ['x64', 'arm64'].includes(javaArchitecture(toolchain.javaHome))
        const startupEnv = buildMavenEnv({
          javaHome: toolchain.javaHome,
          mavenBin: toolchain.mavenBin,
          debug: run.debug,
          debugPort: run.debugPort,
          debugSuspend: run.debugSuspend,
          jrebelJar: toolchain.jrebelJar,
          jrebel: run.jrebel,
          jvmMemoryOptions,
          observeGc,
        })
        const preEnv = buildMavenEnv({
          javaHome: toolchain.javaHome,
          mavenBin: toolchain.mavenBin,
          jrebelJar: toolchain.jrebelJar,
          jrebel: false,
        })
        if (run.syncModules && relatedModules.length > 0) {
          recordEvent(run, 'info', `正在${syncLabel}…`)
          const steps = buildF9PrebuildSteps(project, toolchain, { updateSnapshots, moduleSyncMode: run.moduleSyncMode })
          const ok = await runMavenPrebuildSteps(run, steps, preEnv)
          if (!ok || run.controller.signal.aborted) return null
        }
        const extraArgs = run.jrebel ? await prepareF9Jrebel(run, toolchain, preEnv, updateSnapshots) : []
        if (skipJars.length && !run.controller.signal.aborted) {
          try {
            const option = await prepareTomcatConfig(run, toolchain, mavenJvmOptions(startupEnv), preEnv)
            startupEnv.MAVEN_OPTS += ' ' + option
            append(run, '[F9] 已配置 Tomcat 注解扫描排除项：' + skipJars.join('、'), false)
          } catch (error) {
            if (run.controller.signal.aborted) return null
            const warning = '未应用 Tomcat 注解扫描排除项，保留原有扫描。' + message(error)
            recordEvent(run, 'warn', warning)
            append(run, '[F9] ' + warning, false)
          }
        }
        if (observeGc) {
          run.jvmMemory = {
            sizes: readJvmMemorySizes(mavenJvmOptions(startupEnv)),
            heap: { fullGcCount: 0, pauseMs: 0 },
            metaspace: { fullGcCount: 0, pauseMs: 0 },
          }
        }
        if (jvmMemoryOptions) append(run, '[F9] 已配置启动 JVM 内存参数 ' + jvmMemoryOptions, false)
        return {
          argv: buildMavenArguments({
            mavenBin: toolchain.mavenBin,
            goals: ['tomcat7:run'],
            profile: run.selectedProfile,
            settings: toolchain.mavenSettings,
            updateSnapshots,
            extraArgs,
          }),
          env: startupEnv,
        }
      })
    } else {
      run.launch = launch(run, async () => {
        const initPath = await ensureBootRunInitScript({
          debug: run.debug,
          debugPort: run.debugPort,
          debugSuspend: run.debugSuspend,
          hotloadDirs,
        })
        return buildArguments(run.selectedProfile, run.debug, run.debugPort, initPath, run.debugSuspend, run.gradleLauncher)
      })
    }

    await run.launch
    return status(project.directory, true)
  }

  async function startFrontend(project, { port } = {}) {
    if (closed) throw new Error('插件正在关闭')
    const envSnap = await readEnvSnapshot()
    const spec = resolveFrontendSpec(project, envSnap)
    if (!spec) throw new Error('该项目未检测到前端工程')
    return startFrontendSpec(project, spec, { port })
  }

  async function installFrontendDeps(project) {
    if (closed) throw new Error('插件正在关闭')
    const envSnap = await readEnvSnapshot()
    const spec = resolveFrontendSpec(project, envSnap)
    if (!spec) throw new Error('该项目未检测到前端工程')
    let run = runs.get(spec.key)
    if (run?.active) throw new Error('请先停止前端开发服务器后再安装依赖')
    if (run?.installing) throw new Error('正在安装前端依赖，请稍候')

    await checkFrontendLauncher(spec.launcher).catch(() => {
      throw new Error(`找不到 ${spec.packageManager} 启动命令：${spec.launcher}，请在「环境配置」中维护路径或检查 PATH`)
    })

    const cwd = spec.installDirectory || spec.directory
    if (!run) {
      run = {
        target: 'frontend',
        framework: 'frontend',
        project,
        cwd: spec.directory,
        port: spec.port || DEFAULT_FRONTEND_PORT,
        url: spec.url || null,
        resolvedUrl: null,
        status: 'idle',
        active: false,
        logs: [],
        events: [],
        installing: false,
        installState: null,
        missingDeps: false,
        frontendSpec: spec,
      }
      runs.set(spec.key, run)
    } else {
      run.project = project
      run.error = undefined
    }

    const startedAtMs = Date.now()
    const controller = new AbortController()
    run.installing = true
    run.installController = controller
    run.installState = {
      status: 'running',
      startedAt: new Date(startedAtMs).toISOString(),
      message: `正在执行 ${spec.packageManager} install…`,
    }
    recordEvent(run, 'info', `开始执行 ${spec.packageManager} install…`)

    try {
      const argv = buildFrontendInstallArguments(spec.launcher)
      const displayStart = Math.max(4, argv.indexOf('&&') + 1)
      append(run, `[前端 依赖] (${cwd}) ${argv.slice(displayStart).join(' ')}`, false)
      const handle = await spawnTerminal({
        argv,
        cwd,
        rows: 40,
        cols: 220,
        terminalType: 'xterm-256color',
        graceMs: stopGraceMs,
        signal: controller.signal,
      })
      run.installHandle = handle

      let tail = ''
      const flush = () => {
        if (tail) append(run, tail, false)
        tail = ''
      }
      handle.output.setEncoding('utf8')
      handle.output.on('data', chunk => {
        const lines = (tail + chunk).split(/\r?\n/)
        tail = lines.pop()
        for (const line of lines) append(run, line, false)
        if (tail.length > MAX_LINE_LENGTH) flush()
      })
      handle.output.once('end', flush)
      handle.output.on('error', error => append(run, '[前端 依赖] 日志读取失败：' + message(error), false))

      const outcome = await handle.done
      flush()
      const exitCode = outcome?.exitCode ?? 1
      const durationMs = Date.now() - startedAtMs
      if (exitCode !== 0) {
        const errMsg = `${spec.packageManager} install 失败（退出码 ${exitCode}）`
        run.installState = { status: 'failed', finishedAt: new Date().toISOString(), durationMs, message: errMsg }
        recordEvent(run, 'error', errMsg)
        append(run, `[前端 依赖] ${errMsg}`, false)
      } else {
        const okMsg = `前端依赖安装完成（耗时 ${(durationMs / 1000).toFixed(1)}s）`
        run.missingDeps = false
        run.installState = { status: 'ok', finishedAt: new Date().toISOString(), durationMs, message: okMsg }
        recordEvent(run, 'ok', okMsg)
        append(run, `[前端 依赖] ${okMsg}`, false)
      }
    } catch (error) {
      const durationMs = Date.now() - startedAtMs
      const errMsg = message(error)
      run.installState = { status: 'failed', finishedAt: new Date().toISOString(), durationMs, message: errMsg }
      recordEvent(run, 'error', errMsg)
      append(run, `[前端 依赖] ${errMsg}`, false)
    } finally {
      run.installing = false
      run.installHandle = null
      run.installController = null
    }
    return formatStatus(run, true, 'frontend')
  }

  async function runCompileStep(run, cwd, argv, label, env = javaUtf8Env(), logPrefix = '[F10 热编译]', onLine) {
    const controller = new AbortController()
    run.compileController = controller
    const displayStart = Math.max(4, argv.indexOf('&&') + 1)
    append(run, `${logPrefix} (${label}) ${argv.slice(displayStart).join(' ')}`, false)
    const handle = await spawnTerminal({
      argv,
      cwd,
      env,
      rows: 40,
      cols: 220,
      terminalType: 'xterm-256color',
      graceMs: stopGraceMs,
      signal: controller.signal,
    })
    run.compileHandle = handle

    const logLine = line => {
      append(run, line, false)
      onLine?.(stripVTControlCharacters(line))
    }
    let tail = ''
    const flush = () => {
      if (tail) logLine(tail)
      tail = ''
    }
    handle.output.setEncoding('utf8')
    handle.output.on('data', chunk => {
      const lines = (tail + chunk).split(/\r?\n/)
      tail = lines.pop()
      for (const line of lines) logLine(line)
      if (tail.length > MAX_LINE_LENGTH) flush()
    })
    handle.output.once('end', flush)
    handle.output.on('error', error => append(run, `${logPrefix} 日志读取失败：` + message(error), false))

    const outcome = await handle.done
    flush()
    run.compileHandle = null
    run.compileController = null
    return outcome?.exitCode ?? 1
  }

  function summarizeF9Reload(run, batch) {
    const { summary, noChanges, reloaded } = batch
    if (noChanges) return { message: summary + '，本次没有新编译的 Java 类' }
    if (reloaded.size) {
      return {
        message: summary + `，JRebel 已确认重载 ${reloaded.size} 个改动文件对应的类`,
        reloadedClasses: [...reloaded.values()],
      }
    }
    const unmonitored = (run.jrebelModules || []).filter(module => !module.monitored)
    return {
      message: summary + (unmonitored.length
        ? `，JRebel 未确认监控 ${unmonitored.map(module => module.name).join('、')}`
        : '，尚未确认类重载，访问相关功能后可在日志核对'),
    }
  }

  function recordF9ClassReload(run, className) {
    const batch = run.jrebelCompile
    const changed = batch?.sources?.changes
    if (!className || !changed?.size) return
    const separator = className.indexOf('$', className.lastIndexOf('.') + 1)
    const source = changed.has(className) || separator === -1 ? className : className.slice(0, separator)
    if (!changed.has(source) || batch.reloaded.has(source)) return
    batch.reloaded.set(source, className)
    if (batch.summary) run.compileState = { ...run.compileState, ...summarizeF9Reload(run, batch) }
  }

  async function hotCompile(project, {
    mode = 'classes', gradleLauncher = '', javaHome = '', mavenBin = '', mavenSettings = '', updateSnapshots = false,
    profile = '', moduleSyncMode, expectedModules,
  } = {}) {
    if (closed) throw new Error('插件正在关闭')
    const envSnap = await readEnvSnapshot()
    const isF9 = project.framework === 'f9'
    const clean = mode === 'clean'
    if (clean && !isF9) throw new Error('清理并重建仅适用于 F9 工程')
    let run = runs.get(project.directory)
    if (clean && (run?.active || run?.status === 'stopping')) throw new Error('请先停止后端服务，再清理并重建')
    if (!run) {
      run = {
        target: 'backend',
        framework: isF9 ? 'f9' : 'f10',
        project,
        cwd: project.directory,
        port: project.port,
        status: 'idle',
        active: false,
        logs: [],
        debug: false,
        debugPort: DEFAULT_DEBUG_PORT,
        selectedProfile: '',
        effectiveProfile: project.defaultProfile,
        mainClass: project.mainClass || '',
        jrebel: false,
        syncModules: true,
        hotloadReady: false,
        hotloadCount: 0,
        lastHotloadAt: null,
        compiling: false,
        compileState: null,
      }
      runs.set(project.directory, run)
    }

    if (run.compiling) throw new Error(isF9 ? '项目正在执行构建，请稍候' : '正在执行热编译，请稍候')

    if (isF9) {
      const toolchain = resolveF9ToolchainOptions(project, {
        javaHome: javaHome || run.toolchainOverrides?.javaHome || '',
        mavenBin: mavenBin || run.toolchainOverrides?.mavenBin || '',
        mavenSettings: mavenSettings || run.toolchainOverrides?.mavenSettings || '',
        jrebelJar: run.toolchainOverrides?.jrebelJar || '',
      }, envSnap)
      await verifyF9Toolchain(toolchain, { requireJrebel: false })
      const current = runs.get(project.directory)
      if (clean && (current?.active || current?.status === 'stopping')) throw new Error('请先停止后端服务，再清理并重建')
      if (current !== run || run.status === 'stopping') throw new Error('项目运行状态已变化，请刷新后重试')
      if (run.compiling) throw new Error('项目正在执行构建，请稍候')
      if (run.active && !run.handle) throw new Error('后端正在准备启动，请稍候再执行构建')
      const selectedProfile = run.active ? run.selectedProfile : profile
      if (selectedProfile && !project.profiles?.includes(selectedProfile)) throw new Error('该项目没有这个依赖配置')
      project = withF9MavenProfile(project, selectedProfile)
      const related = project.maven?.relatedModules || []
      if (clean && expectedModules !== undefined
        && (expectedModules.length !== related.length || related.some((module, index) => module.directory !== expectedModules[index]))) {
        throw new Error('关联模块已变化，请刷新应用并重新确认清理范围')
      }
      run.project = project

      const isSyncMode = clean || mode === 'sync' || (!run.jrebel && (project.maven?.relatedModules?.length > 0))
      if (clean || updateSnapshots) jrebelCache.delete(project.directory)
      const buildMode = clean ? 'clean' : (isSyncMode ? 'sync' : 'classes')
      const operation = clean ? '清理重建' : (isSyncMode ? '同步' : '编译')
      const logPrefix = `[F9 ${operation}]`
      const startedAtMs = Date.now()
      run.compiling = true
      const sources = run.javaChanges?.snapshot()
      const batch = run.jrebel && !isSyncMode ? { sources, reloaded: new Map() } : null
      run.jrebelCompile = batch
      run.compileState = {
        status: 'running',
        mode: buildMode,
        startedAt: new Date(startedAtMs).toISOString(),
        message: clean ? '正在清理并重建…' : (isSyncMode ? '正在同步关联源码模块…' : '正在增量编译 class…'),
      }

      try {
        const env = buildMavenEnv({
          javaHome: toolchain.javaHome,
          mavenBin: toolchain.mavenBin,
          jrebelJar: toolchain.jrebelJar,
          jrebel: false,
        })
        const agg = project.maven?.parentAggregator
        const steps = []

        if (isSyncMode) {
          steps.push(...buildF9PrebuildSteps(project, toolchain, {
            updateSnapshots, moduleSyncMode: moduleSyncMode ?? run.moduleSyncMode, clean,
          }))
        } else if (related.length > 0) {
          if (agg && Array.isArray(agg.moduleArgs) && agg.moduleArgs.length) {
            steps.push({
              cwd: agg.directory,
              label: agg.name,
              argv: buildMavenArguments({
                mavenBin: toolchain.mavenBin,
                goals: ['compile'],
                settings: toolchain.mavenSettings,
                extraArgs: ['-pl', agg.moduleArgs.join(',')],
              }),
            })
          } else {
            for (const mod of related) {
              if (mod.packaging === 'pom') continue
              steps.push({
                cwd: mod.directory,
                label: mod.artifactId || mod.name,
                argv: buildMavenArguments({
                  mavenBin: toolchain.mavenBin,
                  goals: ['compile'],
                  settings: toolchain.mavenSettings,
                }),
              })
            }
          }
        }

        steps.push({
          cwd: project.directory,
          label: project.name,
          argv: buildMavenArguments({
            mavenBin: toolchain.mavenBin,
            goals: clean ? ['clean', 'compile'] : ['compile'],
            profile: selectedProfile,
            settings: toolchain.mavenSettings,
            updateSnapshots: isSyncMode && updateSnapshots,
          }),
        })

        let allStepsReportedNoChanges = true
        for (const step of steps) {
          let reportedNoChanges = false
          let compiledJava = false
          const observe = batch ? line => {
            if (/\b(?:Nothing to compile|No sources to compile|Not compiling main sources)\b/i.test(line)) {
              reportedNoChanges = true
            }
            if (/\bCompiling\s+[1-9]\d*\s+source files?\b/i.test(line)) compiledJava = true
          } : undefined
          const exitCode = await runCompileStep(run, step.cwd, step.argv, step.label, env, logPrefix, observe)
          if (exitCode !== 0) {
            throw new Error(`${step.label} ${operation}失败（退出码 ${exitCode}）`)
          }
          if (batch && (!reportedNoChanges || compiledJava)) allStepsReportedNoChanges = false
        }

        const durationMs = Date.now() - startedAtMs
        const sec = (durationMs / 1000).toFixed(1)
        let summary
        if (clean) {
          summary = `清理并重建完成（耗时 ${sec}s）`
        } else if (isSyncMode) {
          summary = run.active && !run.jrebel
            ? `模块同步完成（耗时 ${sec}s），重启后端后生效`
            : `模块同步完成（耗时 ${sec}s）`
        } else {
          summary = `编译完成（耗时 ${sec}s）`
        }
        if (sources) run.javaChanges?.clearCompiled(sources)
        if (batch) {
          batch.summary = summary
          batch.noChanges = allStepsReportedNoChanges
          if (batch.noChanges || !sources?.changes.size) run.jrebelCompile = null
        }
        run.compileState = {
          status: 'ok',
          mode: buildMode,
          finishedAt: new Date().toISOString(),
          durationMs,
          targets: steps.map(s => s.label),
          message: summary,
          ...(batch ? summarizeF9Reload(run, batch) : {}),
        }
        recordEvent(run, 'ok', run.compileState.message)
        append(run, `${logPrefix} ${run.compileState.message}`, false)
      } catch (error) {
        run.jrebelCompile = null
        const durationMs = Date.now() - startedAtMs
        const errMsg = message(error)
        run.compileState = {
          status: 'failed',
          mode: buildMode,
          finishedAt: new Date().toISOString(),
          durationMs,
          message: errMsg,
        }
        recordEvent(run, 'error', errMsg)
        append(run, `${logPrefix} ${errMsg}`, false)
      } finally {
        run.compiling = false
        run.compileHandle = null
        run.compileController = null
      }
      return status(project.directory, true)
    }

    run.project = project
    const includedBuilds = project.hotload?.includedBuilds || []
    if (mode === 'jar') {
      if (!project.hotload?.jarWatchEnabled || !project.hotload?.jarWatchPath) {
        throw new Error('请先在项目配置中开启 JAR 自动监听并填写监听目录')
      }
      if (!includedBuilds.length) {
        throw new Error('未检测到通过 includeBuilds 引入的同级源码工程')
      }
    }

    const f10Launcher = resolveF10LauncherPath(project, {
      gradleLauncher: gradleLauncher || run.gradleLauncher || run.toolchainOverrides?.gradleLauncher || '',
    }, envSnap)
    if (!f10Launcher) {
      throw new Error('未探测到 F10 Gradle 启动脚本，请在「环境配置」中维护 gradle21.cmd 或 gradle.bat 路径')
    }
    await verifyLauncherBin(f10Launcher).catch(() => {
      throw new Error('找不到 F10 启动脚本：' + f10Launcher)
    })

    const startedAtMs = Date.now()
    run.compiling = true
    run.compileState = {
      status: 'running',
      mode,
      startedAt: new Date(startedAtMs).toISOString(),
      message: mode === 'jar' ? '正在打包并部署 JAR…' : '正在增量编译…',
    }

    try {
      if (mode === 'jar') {
        const watchDir = project.hotload.jarWatchPath
        await mkdir(watchDir, { recursive: true })
        const deployed = []
        for (const build of includedBuilds) {
          const exitCode = await runCompileStep(run, build.directory, buildCompileArguments('', ['jar', '-x', 'test'], f10Launcher), build.name)
          if (exitCode !== 0) {
            throw new Error(`${build.name} 打包失败（退出码 ${exitCode}）`)
          }
          const jars = await collectBuiltJars(build.directory)
          for (const jarPath of jars) {
            const name = basename(jarPath)
            const targetPath = join(watchDir, name)
            const tempPath = targetPath + '.tmp-' + Date.now()
            await copyFile(jarPath, tempPath)
            await rename(tempPath, targetPath)
            deployed.push(name)
          }
        }
        const durationMs = Date.now() - startedAtMs
        const summary = deployed.length
          ? `已部署 ${deployed.length} 个 JAR 到监听目录（${deployed.join(', ')}，耗时 ${(durationMs / 1000).toFixed(1)}s）`
          : `打包完成，但未在 build/libs 找到 JAR（耗时 ${(durationMs / 1000).toFixed(1)}s）`
        run.compileState = {
          status: 'ok',
          mode,
          finishedAt: new Date().toISOString(),
          durationMs,
          targets: includedBuilds.map(b => b.name),
          deployed,
          message: summary,
        }
        recordEvent(run, 'ok', summary)
        append(run, `[F10 热编译] ${summary}`, false)
      } else {
        const targets = [
          { name: project.name, directory: project.directory, profile: run.selectedProfile || '' },
          ...includedBuilds.map(item => ({ name: item.name, directory: item.directory, profile: '' })),
        ]
        for (const target of targets) {
          const exitCode = await runCompileStep(run, target.directory, buildCompileArguments(target.profile, ['classes'], f10Launcher), target.name)
          if (exitCode !== 0) {
            throw new Error(`${target.name} 编译失败（退出码 ${exitCode}）`)
          }
        }
        const durationMs = Date.now() - startedAtMs
        const summary = `热编译完成（${targets.length} 个工程，耗时 ${(durationMs / 1000).toFixed(1)}s）`
        run.compileState = {
          status: 'ok',
          mode,
          finishedAt: new Date().toISOString(),
          durationMs,
          targets: targets.map(t => t.name),
          message: summary,
        }
        recordEvent(run, 'ok', summary)
        append(run, `[F10 热编译] ${summary}`, false)
      }
    } catch (error) {
      const durationMs = Date.now() - startedAtMs
      const errMsg = message(error)
      run.compileState = {
        status: 'failed',
        mode,
        finishedAt: new Date().toISOString(),
        durationMs,
        message: errMsg,
      }
      recordEvent(run, 'error', errMsg)
      append(run, `[F10 热编译] ${errMsg}`, false)
    } finally {
      run.compiling = false
      run.compileHandle = null
      run.compileController = null
    }
    return status(project.directory, true)
  }

  async function terminateActiveHandle(handle) {
    if (!handle) return
    const signalled = await within(handle.signalForeground('SIGINT').then(() => true, () => false), stopGraceMs)
    if (signalled && await within(handle.done.then(() => true), stopGraceMs)) return
    await handle.terminate()
    await within(handle.done.then(() => true), stopGraceMs)
  }

  async function stopKey(key, target = 'backend') {
    const run = runs.get(key)
    if (!run?.active) return formatStatus(run, true, target)
    if (run.stop) return run.stop
    run.status = 'stopping'
    run.error = undefined
    run.controller.abort()
    run.stop = (async () => {
      try {
        if (run.preBuildHandle) {
          append(run, `${logTag(run)} 正在取消预构建进程。`)
          await terminateActiveHandle(run.preBuildHandle)
        }
        await run.launch
        if (!run.handle || !run.active) return
        append(run, `${logTag(run)} 正在停止本次启动的进程。`)
        const signalled = await within(run.handle.signalForeground('SIGINT').then(() => true, () => false), stopGraceMs)
        if (signalled && await within(run.completion.then(() => true), stopGraceMs)) return
        await run.handle.terminate()
        await run.completion
      } catch (error) {
        run.status = 'failed'
        run.error = '停止失败：' + message(error)
        append(run, `${logTag(run)} ` + run.error)
      }
    })()
    try { await run.stop } finally { run.stop = null }
    return formatStatus(run, true, target)
  }

  function stop(directory) {
    const run = runs.get(directory)
    return stopKey(directory, run?.target || 'backend')
  }

  function stopFrontend(directory) {
    const direct = runs.get(directory)
    if (direct?.target === 'frontend') return stopKey(directory, 'frontend')
    return stopKey(frontendKey(directory), 'frontend')
  }

  async function stopForRestart(key, run) {
    await stopKey(key, run.target)
    if (run.error) throw new Error(run.error)
    if (!run.handle) return
    const deadline = Date.now() + 5000
    while (await portBusy(run.port)) {
      const remaining = deadline - Date.now()
      if (remaining <= 0) {
        const error = `端口 :${run.port} 释放超时，等待 5 秒后仍被占用，已取消重启。`
        recordEvent(run, 'error', error)
        throw new Error(error)
      }
      await new Promise(resolve => setTimeout(resolve, Math.min(200, remaining)))
    }
    recordEvent(run, 'info', `已停止（端口 :${run.port} 已释放）`)
  }

  async function restart(project, overrides = {}) {
    const run = runs.get(project.directory)
    if (!run?.active || run.status === 'stopping') throw new Error('请先启动项目')
    if (project.framework === 'f9' && run.compiling) throw new Error('项目正在执行构建，请稍候')
    if (project?.framework === 'frontend' || run.target === 'frontend') {
      await stopForRestart(project.directory, run)
      return start(project, { port: overrides.port ?? run.port })
    }
    const toolchainOverrides = { ...(run.toolchainOverrides || {}) }
    for (const key of ['gradleLauncher', 'javaHome', 'mavenBin', 'mavenSettings', 'jrebelJar']) {
      if (typeof overrides[key] === 'string' && overrides[key]) toolchainOverrides[key] = overrides[key]
    }
    const nextAutoDebug = typeof overrides.autoDebugPort === 'boolean' ? overrides.autoDebugPort : Boolean(run.autoDebugPort)
    const nextDebugPort = typeof overrides.debugPort === 'number'
      ? overrides.debugPort
      : (nextAutoDebug ? run.preferredDebugPort : (run.debugPort ?? run.preferredDebugPort))
    const opts = {
      signal: overrides.signal,
      profile: overrides.profile ?? run.selectedProfile,
      debug: typeof overrides.debug === 'boolean' ? overrides.debug : run.debug,
      debugPort: nextDebugPort,
      autoDebugPort: nextAutoDebug,
      debugSuspend: typeof overrides.debugSuspend === 'boolean' ? overrides.debugSuspend : run.debugSuspend,
      syncModules: typeof overrides.syncModules === 'boolean' ? overrides.syncModules : run.syncModules,
      moduleSyncMode: overrides.moduleSyncMode ?? run.moduleSyncMode,
      updateSnapshots: overrides.updateSnapshots === true,
      jrebel: typeof overrides.jrebel === 'boolean' ? overrides.jrebel : run.jrebel,
      ...toolchainOverrides,
    }
    if (project.framework === 'f9') {
      opts.skipJars = normalizeSkipJars(overrides.skipJars === undefined ? run.skipJars : overrides.skipJars)
      const value = overrides.jvmMemoryOptions !== undefined ? overrides.jvmMemoryOptions : opts.jvmMemoryOptions
      if (value !== undefined && value !== '') {
        const toolchain = resolveF9ToolchainOptions(project, opts, await readEnvSnapshot())
        opts.jvmMemoryOptions = validateJvmMemoryOptions(value, toolchain.javaHome)
      } else {
        opts.jvmMemoryOptions = ''
      }
    }
    opts.signal?.throwIfAborted()
    if (overrides.beforeStop) await overrides.beforeStop()
    opts.signal?.throwIfAborted()
    if (runs.get(project.directory) !== run || !run.active || run.status === 'stopping') {
      throw new Error('项目运行状态已变化，请刷新后重试')
    }
    if (project.framework === 'f9' && run.compiling) throw new Error('项目正在执行构建，请稍候')
    await stopForRestart(project.directory, run)
    return start(project, opts)
  }

  async function restartFrontend(project, overrides = {}) {
    const envSnap = await readEnvSnapshot()
    const spec = resolveFrontendSpec(project, envSnap)
    const key = spec?.key || frontendKey(project.directory)
    const run = runs.get(key)
    if (!run?.active || run.status === 'stopping') throw new Error('请先启动前端')
    await stopForRestart(key, run)
    const nextPort = overrides.port ?? run.port
    return spec?.isStandalone ? start(project, { port: nextPort }) : startFrontend(project, { port: nextPort })
  }

  function clearLogs(directory, target = 'backend') {
    const direct = runs.get(directory)
    const useDirect = target !== 'frontend' || direct?.target === 'frontend'
    const key = useDirect ? directory : frontendKey(directory)
    const run = runs.get(key)
    if (run) run.logs = []
    return formatStatus(run, true, run?.target || target)
  }

  function list() {
    const items = []
    for (const run of runs.values()) {
      items.push({
        directory: run.project.directory,
        framework: run.framework || run.project.framework || 'f10',
        target: run.target,
        name: run.project.name,
        displayName: run.project.displayName || run.project.name,
        status: run.status,
        active: run.active,
        port: run.port,
        url: run.target === 'frontend' ? (run.resolvedUrl || run.url) : run.project.url,
        debug: Boolean(run.debug),
        debugPort: run.debug ? run.debugPort : null,
        debugAddress: run.active && run.debug && run.debugPort ? '127.0.0.1:' + run.debugPort : null,
        profile: run.target === 'backend' ? run.effectiveProfile : null,
        startedAt: run.startedAt,
        startedAtMs: run.startedAtMs || null,
        readyAtMs: run.readyAtMs || null,
        readyDurationMs: run.readyDurationMs ?? null,
        endedAtMs: run.endedAtMs || null,
        stages: formatStages(run),
        lastTiming: (run.timingKey || run.project?.directory) ? effectiveTimingsStore.get(run.timingKey || run.project.directory) : null,
        previousTiming: run.previousTiming || null,
        exitCode: run.exitCode,
        error: run.error,
        compiling: Boolean(run.compiling),
        hotloadReady: Boolean(run.hotloadReady),
        recentEvents: (run.events || []).slice(-10).reverse(),
      })
    }
    return items
  }

  return {
    status,
    appendStartupLog(directory, text) {
      const run = runs.get(directory)
      if (run) append(run, '[F9 依赖] ' + text, false)
    },
    portInUse: portBusy,
    statusFrontend,
    start,
    startFrontend,
    installFrontendDeps,
    stop,
    stopFrontend,
    restart,
    restartFrontend,
    hotCompile,
    clearLogs,
    list,
    async dispose() {
      closed = true
      await Promise.all([...runs.entries()].map(async ([key, run]) => {
        if (run.compileController) run.compileController.abort()
        if (run.compileHandle) {
          await within(run.compileHandle.terminate().catch(() => {}), stopGraceMs)
        }
        if (run.installController) run.installController.abort()
        if (run.installHandle) {
          await within(run.installHandle.terminate().catch(() => {}), stopGraceMs)
        }
        return stopKey(key, run.target)
      }))
    },
  }
}
