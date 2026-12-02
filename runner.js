import { createHash } from 'node:crypto'
import { access, copyFile, mkdir, readdir, rename, writeFile } from 'node:fs/promises'
import { createConnection, createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { basename, join, win32 } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import { detectJrebelAgent, inspectEffectiveEnvironment } from './settings.js'
import { javaArchitecture, resolveJrebelJvmOption } from './jrebel.js'

export { resolveJrebelJvmOption } from './jrebel.js'

export const LAUNCHER = 'gradle.bat'
export const PNPM_LAUNCHER = 'pnpm.cmd'
export const DEFAULT_DEBUG_PORT = 5005
export const DEFAULT_FRONTEND_PORT = 5173
const LOG_LIMIT = 2000
const MAX_LINE_LENGTH = 4096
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
  extraArgs = [],
} = {}) {
  const argv = [...cmdPrefix(), mavenBin, '-B']
  if (settings) argv.push('-s', settings)
  if (profile) argv.push('-P' + profile)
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

export function buildMavenEnv({
  javaHome = '',
  mavenBin = '',
  debug = false,
  debugPort = DEFAULT_DEBUG_PORT,
  debugSuspend = true,
  jrebelJar = '',
  jrebel = Boolean(jrebelJar),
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
  const opts = jvmArguments(process.env.MAVEN_OPTS).filter(argument => !isManagedJvmAgent(argument, configuredAgent))
  const existingOpts = opts.join(' ')
  for (const key of ['JAVA_TOOL_OPTIONS', 'JDK_JAVA_OPTIONS', '_JAVA_OPTIONS']) {
    const inherited = jvmArguments(process.env[key], true)
    const filtered = inherited.filter(argument => !isManagedJvmAgent(argument, configuredAgent, true))
    if (filtered.length !== inherited.length) env[key] = filtered.join(' ')
  }
  if (!/-Dfile\.encoding=/i.test(existingOpts)) opts.push('-Dfile.encoding=UTF-8')
  if (!/-Xmx\d+/i.test(existingOpts)) opts.push('-Xms512m', arch32 ? '-Xmx1024m' : '-Xmx2048m')
  if (debug) {
    opts.push(`-agentlib:jdwp=transport=dt_socket,server=y,suspend=${debugSuspend ? 'y' : 'n'},address=127.0.0.1:${debugPort}`)
  }
  if (jrebel && jrebelJar) opts.push(resolveJrebelJvmOption(jrebelJar, javaHome))
  env.MAVEN_OPTS = opts.join(' ')
  return env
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

export function createRunner({
  spawnTerminal,
  getEnvironment = null,
  checkLauncher,
  checkFrontendLauncher = (launcher = PNPM_LAUNCHER) => checkExecutable(launcher),
  checkMavenLauncher = mavenBin => checkExecutable(mavenBin),
  checkJavaHome = javaHome => access(win32.join(javaHome, 'bin', 'java.exe')),
  checkFileExists = filePath => access(filePath),
  portBusy = portIsBusy,
  listening = applicationIsListening,
  stopGraceMs = 5000,
}) {
  const hasCustomCheckLauncher = typeof checkLauncher === 'function'
  const verifyLauncherBin = hasCustomCheckLauncher
    ? checkLauncher
    : (launcher => checkExecutable(launcher))
  const runs = new Map()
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

  function append(run, text, isBackendRun = true) {
    const line = stripVTControlCharacters(text).replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').trimEnd()
    if (!line) return
    run.logs.push(line.slice(0, MAX_LINE_LENGTH))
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
        void markReady(run)
      } else if (/\bready in \d+/i.test(line) || /\bApp running at:/i.test(line)) {
        run.startMarker = true
        void markReady(run)
      }
      return
    }

    if (run.debug && run.debugPattern.test(line)) {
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
      if (run.status === 'waiting-debugger'
        && (/\bScanning for projects\b/.test(line) || /\bRunning war on\b/i.test(line)
          || (mainClassShort && line.includes('Starting ' + mainClassShort)))) {
        run.status = 'starting'
      }
      if (/\bRunning war on\b/i.test(line)) {
        run.tomcatLoading = true
        void markReady(run)
      }
      if (/Starting ProtocolHandler|开始协议处理句柄/i.test(line)
        || (mainClassShort && line.includes('Started ' + mainClassShort + ' in '))) {
        run.startMarker = true
        void markReady(run)
      }
      if (/JRebel:\s+(?:Directory|Monitoring)/i.test(line)) {
        run.hotloadReady = true
      }
      if (/JRebel:\s+Reloading class/i.test(line)) {
        run.hotloadCount = (run.hotloadCount || 0) + 1
        run.lastHotloadAt = new Date().toISOString()
      }
      return
    }

    if (run.status === 'waiting-debugger' && mainClassShort && line.includes('Starting ' + mainClassShort)) {
      run.status = 'starting'
    }
    if (mainClassShort && line.includes('Started ' + mainClassShort + ' in ')) {
      run.startMarker = true
      void markReady(run)
    }
    if (/ClassFile\s*监控服务已启动|ClassFile\s*\+\s*静态资源\s*监控服务/.test(line)) {
      run.hotloadReady = true
    }
    if (/(?:热加载|热重载|重新加载).*(?:成功|完成)/.test(line)) {
      run.hotloadCount = (run.hotloadCount || 0) + 1
      run.lastHotloadAt = new Date().toISOString()
    }
  }

  async function markReady(run) {
    if (!run.active || (!run.startMarker && !run.tomcatLoading) || run.status === 'stopping' || run.status === 'running') return
    if (await listening(run.port) && run.active && run.status !== 'stopping') {
      run.status = 'running'
      const readyUrl = run.target === 'frontend' ? (run.resolvedUrl || run.url) : run.project.url
      recordEvent(run, 'ok', `已就绪${readyUrl ? '：' + readyUrl : ''}`)
    }
  }

  function formatStatus(run, includeLogs = false, target = 'backend') {
    if (!run) {
      return target === 'frontend'
        ? { status: 'idle', active: false, port: null, url: null, installing: false, installState: null, missingDeps: false, recentEvents: [], ...(includeLogs ? { logs: [] } : {}) }
        : { status: 'idle', active: false, hotloadReady: false, hotloadCount: 0, compiling: false, compileState: null, recentEvents: [], ...(includeLogs ? { logs: [] } : {}) }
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
        exitCode: run.exitCode,
        error: run.error,
        installing: Boolean(run.installing),
        installState: run.installState || null,
        missingDeps: Boolean(run.missingDeps),
        recentEvents,
        ...(includeLogs ? { logs: run.logs.slice() } : {}),
      }
    }
    return {
      framework: run.framework || 'f10',
      status: run.status,
      active: run.active,
      debug: run.debug,
      debugPort: run.debug ? run.debugPort : null,
      debugSuspend: run.debug ? run.debugSuspend !== false : null,
      profile: run.effectiveProfile,
      debugAddress: run.active && run.debug ? '127.0.0.1:' + run.debugPort : null,
      startedAt: run.startedAt,
      exitCode: run.exitCode,
      error: run.error,
      hotloadReady: Boolean(run.hotloadReady),
      hotloadCount: run.hotloadCount || 0,
      lastHotloadAt: run.lastHotloadAt || null,
      compiling: Boolean(run.compiling),
      compileState: run.compileState || null,
      jrebel: Boolean(run.jrebel),
      syncModules: run.syncModules !== false,
      recentEvents,
      ...(includeLogs ? { logs: run.logs.slice() } : {}),
    }
  }

  function status(directory, includeLogs = false) {
    const run = runs.get(directory)
    return formatStatus(run, includeLogs, run?.target || 'backend')
  }

  function statusFrontend(directory, includeLogs = false) {
    const direct = runs.get(directory)
    const run = direct?.target === 'frontend' ? direct : runs.get(frontendKey(directory))
    return formatStatus(run, includeLogs, 'frontend')
  }

  function watch(run, handle) {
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
    const finish = (outcome, error) => {
      flush()
      run.active = false
      run.exitCode = outcome?.exitCode
      const stopped = run.status === 'stopping' || (!error && run.exitCode === 0)
      run.status = stopped ? 'stopped' : 'failed'
      const exitLabel = run.target === 'frontend' ? '前端服务' : (run.framework === 'f9' ? 'Maven / Tomcat' : 'Gradle')
      if (!stopped) run.error = error ? message(error) : `${exitLabel} 已退出，退出码 ` + (run.exitCode ?? '未知')
      recordEvent(run, stopped ? 'info' : 'error', run.error || `已停止（端口 :${run.port} 已释放）`)
      append(run, `${logTag(run)} ` + (run.error ?? '进程已退出。'))
    }
    run.completion = handle.done.then(
      outcome => finish(outcome),
      error => finish(null, error),
    )
  }

  function assertPortsAvailable(requestedPorts) {
    for (const other of runs.values()) {
      if (!other.active) continue
      if (other.ports.some(port => requestedPorts.includes(port))) {
        throw new Error('另一个由插件启动的服务正在使用所需端口')
      }
    }
  }

  function buildF9PrebuildSteps(project, settings, mavenBin) {
    const related = project.maven?.relatedModules || []
    if (!related.length) return []
    const agg = project.maven?.parentAggregator
    if (agg && Array.isArray(agg.moduleArgs) && agg.moduleArgs.length) {
      return [{
        cwd: agg.directory,
        label: agg.name,
        argv: buildMavenArguments({
          mavenBin,
          goals: ['install', '-DskipTests'],
          settings,
          extraArgs: ['-pl', agg.moduleArgs.join(',')],
        }),
      }]
    }
    return related.map(mod => ({
      cwd: mod.directory,
      label: mod.artifactId || mod.name,
      argv: buildMavenArguments({
        mavenBin,
        goals: ['install', '-DskipTests'],
        settings,
        extraArgs: mod.packaging === 'pom' ? ['-N'] : [],
      }),
    }))
  }

  async function runMavenPrebuildSteps(run, steps, env) {
    for (const step of steps) {
      if (run.controller.signal.aborted) return false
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

      const outcome = await handle.done
      flush()
      run.preBuildHandle = null
      if (run.controller.signal.aborted) return false
      const exitCode = outcome?.exitCode ?? 1
      if (exitCode !== 0) {
        throw new Error(`模块 ${step.label} 构建失败（退出码 ${exitCode}）`)
      }
    }
    return true
  }

  async function launch(run, prepareLaunch) {
    try {
      await run.verifyLauncher()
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
      run.error = message(error)
      recordEvent(run, 'error', run.error)
      append(run, `${logTag(run)} ` + run.error)
    } finally {
      if (!run.handle) {
        run.active = false
        if (run.status === 'stopping') run.status = 'stopped'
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
    const fromEnv = envSnap?.effective?.f10?.gradleLauncher || ''
    if (fromEnv) return fromEnv
    const fromProj = project?.f10?.toolchain?.gradleLauncher || ''
    if (fromProj) return fromProj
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
        port: project.port || DEFAULT_FRONTEND_PORT,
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
        port: fe.port || DEFAULT_FRONTEND_PORT,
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
    const prevRun = runs.get(spec.key)
    if (prevRun?.active) throw new Error('前端开发服务器已在运行')
    if (prevRun?.installing) throw new Error('正在安装前端依赖，请稍候')

    const targetPort = validPort(port ?? spec.port ?? DEFAULT_FRONTEND_PORT, '前端端口')
    assertPortsAvailable([targetPort])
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
      ports: [targetPort],
      portChecks: [[targetPort, '前端']],
      verifyLauncher: () => checkFrontendLauncher(spec.launcher).catch(() => {
        throw new Error(`找不到 ${spec.packageManager} 启动命令：${spec.launcher}，请在「环境配置」中维护路径或检查 PATH`)
      }),
      status: 'starting',
      active: true,
      logs: [],
      events: prevRun?.events ? prevRun.events.slice(-10) : [],
      startedAt: new Date().toISOString(),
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
    if (project?.framework === 'frontend') {
      const spec = resolveFrontendSpec(project, envSnap)
      return startFrontendSpec(project, spec, { port: opts.port })
    }

    const {
      profile = '',
      debug = false,
      debugPort = envSnap?.effective?.defaults?.debugPort || DEFAULT_DEBUG_PORT,
      debugSuspend = true,
      syncModules = true,
      jrebel = false,
      gradleLauncher = '',
      javaHome = '',
      mavenBin = '',
      mavenSettings = '',
      jrebelJar = '',
    } = opts
    if (runs.get(project.directory)?.active) throw new Error('该项目已有启动任务')
    const isF9 = project.framework === 'f9'
    if (!project.port || !project.url) {
      throw new Error(isF9 ? '请先检查 pom.xml 中的 Tomcat 端口和上下文路径' : '请先检查 application.properties 中的应用端口和访问路径')
    }
    if (profile && !project.profiles.includes(profile)) throw new Error('该项目没有这个依赖配置')

    const resolvedDebugPort = debug ? validPort(debugPort ?? DEFAULT_DEBUG_PORT, '调试端口') : DEFAULT_DEBUG_PORT
    if (debug && project.port === resolvedDebugPort) {
      throw new Error('应用端口和调试端口同为 ' + resolvedDebugPort)
    }
    const requestedPorts = [project.port, ...(debug ? [resolvedDebugPort] : [])]
    assertPortsAvailable(requestedPorts)

    const prevRun = runs.get(project.directory)
    const effectiveProfile = profile || project.defaultProfile
    const resolvedMainClass = isF9
      ? (project.profileMainClasses?.[effectiveProfile] || project.mainClass || '')
      : project.mainClass

    const toolchain = isF9
      ? resolveF9ToolchainOptions(project, { javaHome, mavenBin, mavenSettings, jrebelJar }, envSnap)
      : null
    const explicitAgent = (typeof jrebelJar === 'string' && jrebelJar.trim()) || envSnap?.settings?.f9?.jrebelJar
    const f10Launcher = isF9 ? '' : resolveF10LauncherPath(project, { gradleLauncher }, envSnap)

    const hotloadDirs = !isF9 && project.hotload?.classfileEnabled ? (project.hotload.classDirs || []) : []
    const run = {
      target: 'backend',
      framework: isF9 ? 'f9' : 'f10',
      project,
      cwd: project.directory,
      port: project.port,
      ports: requestedPorts,
      portChecks: [[project.port, '应用'], ...(debug ? [[resolvedDebugPort, '调试']] : [])],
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
      debugPort: resolvedDebugPort,
      debugSuspend: debug ? debugSuspend !== false : true,
      debugPortAnnounced: false,
      debugPattern: new RegExp('\\bListening for transport dt_socket at address:\\s*(?:[^\\s:]+:)?' + resolvedDebugPort + '\\b'),
      selectedProfile: profile,
      effectiveProfile,
      mainClass: resolvedMainClass,
      syncModules: syncModules !== false,
      jrebel: Boolean(isF9 && jrebel),
      gradleLauncher: f10Launcher,
      toolchainOverrides: isF9 ? { javaHome, mavenBin, mavenSettings, jrebelJar } : (gradleLauncher ? { gradleLauncher } : null),
      tomcatLoading: false,
      startedAt: new Date().toISOString(),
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
      run.launch = launch(run, async () => {
        const startupEnv = buildMavenEnv({
          javaHome: toolchain.javaHome,
          mavenBin: toolchain.mavenBin,
          debug: run.debug,
          debugPort: run.debugPort,
          debugSuspend: run.debugSuspend,
          jrebelJar: toolchain.jrebelJar,
          jrebel: run.jrebel,
        })
        if (run.syncModules && (project.maven?.relatedModules?.length > 0)) {
          recordEvent(run, 'info', `正在同步 ${project.maven.relatedModules.length} 个源码模块…`)
          const steps = buildF9PrebuildSteps(project, toolchain.mavenSettings, toolchain.mavenBin)
          const preEnv = buildMavenEnv({
            javaHome: toolchain.javaHome,
            mavenBin: toolchain.mavenBin,
            jrebelJar: toolchain.jrebelJar,
            jrebel: false,
          })
          const ok = await runMavenPrebuildSteps(run, steps, preEnv)
          if (!ok || run.controller.signal.aborted) return null
        }
        return {
          argv: buildMavenArguments({
            mavenBin: toolchain.mavenBin,
            goals: ['tomcat7:run'],
            profile: run.selectedProfile,
            settings: toolchain.mavenSettings,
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
        ports: [],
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

  async function runCompileStep(run, cwd, argv, label, env = javaUtf8Env(), logPrefix = '[F10 热编译]') {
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
    handle.output.on('error', error => append(run, `${logPrefix} 日志读取失败：` + message(error), false))

    const outcome = await handle.done
    flush()
    run.compileHandle = null
    run.compileController = null
    return outcome?.exitCode ?? 1
  }

  async function hotCompile(project, { mode = 'classes', gradleLauncher = '', javaHome = '', mavenBin = '', mavenSettings = '' } = {}) {
    if (closed) throw new Error('插件正在关闭')
    const envSnap = await readEnvSnapshot()
    const isF9 = project.framework === 'f9'
    let run = runs.get(project.directory)
    if (!run) {
      run = {
        target: 'backend',
        framework: isF9 ? 'f9' : 'f10',
        project,
        cwd: project.directory,
        port: project.port,
        ports: [],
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
    } else {
      run.project = project
    }

    if (run.compiling) throw new Error('正在执行热编译，请稍候')

    if (isF9) {
      const toolchain = resolveF9ToolchainOptions(project, {
        javaHome: javaHome || run.toolchainOverrides?.javaHome || '',
        mavenBin: mavenBin || run.toolchainOverrides?.mavenBin || '',
        mavenSettings: mavenSettings || run.toolchainOverrides?.mavenSettings || '',
        jrebelJar: run.toolchainOverrides?.jrebelJar || '',
      }, envSnap)
      await verifyF9Toolchain(toolchain, { requireJrebel: false })

      const isSyncMode = mode === 'sync' || (!run.jrebel && (project.maven?.relatedModules?.length > 0))
      const logPrefix = isSyncMode ? '[F9 同步]' : '[F9 编译]'
      const startedAtMs = Date.now()
      run.compiling = true
      run.compileState = {
        status: 'running',
        mode: isSyncMode ? 'sync' : 'classes',
        startedAt: new Date(startedAtMs).toISOString(),
        message: isSyncMode ? '正在同步关联源码模块…' : '正在增量编译 class…',
      }

      try {
        const env = buildMavenEnv({
          javaHome: toolchain.javaHome,
          mavenBin: toolchain.mavenBin,
          jrebelJar: toolchain.jrebelJar,
          jrebel: false,
        })
        const related = project.maven?.relatedModules || []
        const agg = project.maven?.parentAggregator
        const steps = []

        if (isSyncMode) {
          steps.push(...buildF9PrebuildSteps(project, toolchain.mavenSettings, toolchain.mavenBin))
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
            goals: ['compile'],
            profile: run.selectedProfile || '',
            settings: toolchain.mavenSettings,
          }),
        })

        for (const step of steps) {
          const exitCode = await runCompileStep(run, step.cwd, step.argv, step.label, env, logPrefix)
          if (exitCode !== 0) {
            throw new Error(`${step.label} ${isSyncMode ? '同步' : '编译'}失败（退出码 ${exitCode}）`)
          }
        }

        const durationMs = Date.now() - startedAtMs
        const sec = (durationMs / 1000).toFixed(1)
        let summary
        if (isSyncMode) {
          summary = run.active && !run.jrebel
            ? `模块同步完成（耗时 ${sec}s），重启后端后生效`
            : `模块同步完成（耗时 ${sec}s）`
        } else {
          summary = run.jrebel
            ? `已热编译 class（耗时 ${sec}s），等待 JRebel 重载`
            : `编译完成（耗时 ${sec}s）`
        }
        run.compileState = {
          status: 'ok',
          mode: isSyncMode ? 'sync' : 'classes',
          finishedAt: new Date().toISOString(),
          durationMs,
          targets: steps.map(s => s.label),
          message: summary,
        }
        recordEvent(run, 'ok', summary)
        append(run, `${logPrefix} ${summary}`, false)
      } catch (error) {
        const durationMs = Date.now() - startedAtMs
        const errMsg = message(error)
        run.compileState = {
          status: 'failed',
          mode: isSyncMode ? 'sync' : 'classes',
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

  async function restart(project, overrides = {}) {
    const run = runs.get(project.directory)
    if (!run?.active || run.status === 'stopping') throw new Error('请先启动项目')
    if (project?.framework === 'frontend' || run.target === 'frontend') {
      await stop(project.directory)
      return start(project, { port: overrides.port ?? run.port })
    }
    const toolchainOverrides = { ...(run.toolchainOverrides || {}) }
    for (const key of ['gradleLauncher', 'javaHome', 'mavenBin', 'mavenSettings', 'jrebelJar']) {
      if (typeof overrides[key] === 'string' && overrides[key]) toolchainOverrides[key] = overrides[key]
    }
    const opts = {
      profile: run.selectedProfile,
      debug: typeof overrides.debug === 'boolean' ? overrides.debug : run.debug,
      debugPort: typeof overrides.debugPort === 'number' ? overrides.debugPort : run.debugPort,
      debugSuspend: typeof overrides.debugSuspend === 'boolean' ? overrides.debugSuspend : run.debugSuspend,
      syncModules: typeof overrides.syncModules === 'boolean' ? overrides.syncModules : run.syncModules,
      jrebel: typeof overrides.jrebel === 'boolean' ? overrides.jrebel : run.jrebel,
      ...toolchainOverrides,
    }
    await stop(project.directory)
    return start(project, opts)
  }

  async function restartFrontend(project) {
    const envSnap = await readEnvSnapshot()
    const spec = resolveFrontendSpec(project, envSnap)
    const key = spec?.key || frontendKey(project.directory)
    const run = runs.get(key)
    if (!run?.active || run.status === 'stopping') throw new Error('请先启动前端')
    await stopKey(key, 'frontend')
    return spec?.isStandalone ? start(project, { port: run.port }) : startFrontend(project, { port: run.port })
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
        debugAddress: run.active && run.debug ? '127.0.0.1:' + run.debugPort : null,
        profile: run.target === 'backend' ? run.effectiveProfile : null,
        startedAt: run.startedAt,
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
