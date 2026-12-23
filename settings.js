import { execFile } from 'node:child_process'
import { access, mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, win32 } from 'node:path'
import { promisify } from 'node:util'
import { findJrebelDll, javaArchitecture } from './jrebel.js'
import { DEFAULT_DEBUG_PORT, validateJvmMemoryOptions } from './maven-env.js'
import { normalizeSkipJars } from './f9-speed.js'
import { resolveRuntime } from './daemon-runtime.js'

const execFileAsync = promisify(execFile)

export const DEFAULT_SETTINGS_FILE = join(homedir(), '.dsh-f10-runner', 'settings.json')
export { DEFAULT_DEBUG_PORT } from './maven-env.js'

const MACHINE_DETECT_TTL_MS = 30_000
const JAVA_PROBE_TTL_MS = 60_000
const REGISTRY_CACHE_TTL_MS = 60_000

const javaVersionCache = new Map()
let machineDetectCache = { scannedAt: 0, envKey: '', value: null }
let registryDetectCache = { scannedAt: 0, dirs: [] }

export function createEmptySettings() {
  return {
    groups: {},
    f10: {
      gradleLauncher: '',
      javaHome: '',
    },
    f9: {
      javaHome: '',
      mavenBin: '',
      mavenSettings: '',
      jrebelJar: '',
    },
    frontend: {
      pnpmBin: '',
      npmBin: '',
      yarnBin: '',
    },
    defaults: {
      debugPort: DEFAULT_DEBUG_PORT,
      keepRunningOnExit: false,
      nodePath: '',
    },
  }
}

function cleanPathInput(value) {
  if (typeof value !== 'string') return ''
  const trimmed = value.trim().replace(/^"(.*)"$/, '$1').trim()
  if (/[\r\n]/.test(trimmed)) {
    throw new Error('路径不能包含换行符')
  }
  return trimmed
}

export function groupKey(value) {
  return cleanPathInput(value).replaceAll('/', '\\').replace(/\\+$/, '').toLowerCase()
}

export function normalizeProbe(value, port) {
  if (value == null) return undefined
  const { path, method, expect, proxyPort } = value
  if (typeof path !== 'string' || path.length > 512 || !/^\/[a-zA-Z0-9_.~/-]*$/.test(path)
    || path.includes('//') || path.split('/').some(part => part === '.' || part === '..')) {
    throw new Error('就绪检查路径应以 / 开头，仅填写当前应用内的路径，不含域名或查询参数')
  }
  if (!['GET', 'POST'].includes(method)) throw new Error('就绪检查仅支持 GET 或 POST')
  if (typeof expect !== 'string' || !expect.trim() || expect.length > 256) throw new Error('请填写 1 到 256 字的成功响应文本')
  if (proxyPort != null && (!Number.isInteger(proxyPort) || proxyPort < 1 || proxyPort > 65535 || proxyPort === port)) {
    throw new Error('代理端口须为与应用端口不同的 1 到 65535 之间的整数')
  }
  return { path, method, expect: expect.trim(), proxyPort }
}

export function normalizeStartupEdges(edges = []) {
  if (!Array.isArray(edges)) throw new Error('启动连线配置无效')
  const result = []
  const outgoing = new Map()
  for (const edge of edges) {
    if (!edge || typeof edge !== 'object' || Array.isArray(edge)) throw new Error('启动连线配置无效')
    const from = cleanPathInput(edge.from)
    const to = cleanPathInput(edge.to)
    const source = groupKey(from)
    const target = groupKey(to)
    if (!source || !target) throw new Error('启动连线配置无效')
    if (source === target) throw new Error('不能将应用连接到自身')
    if (!outgoing.has(source)) outgoing.set(source, new Set())
    const targets = outgoing.get(source)
    if (targets.has(target)) continue
    targets.add(target)
    result.push({ from, to })
  }
  const visiting = new Set()
  const visited = new Set()
  function visit(key) {
    if (visiting.has(key)) throw new Error('启动依赖存在循环')
    if (visited.has(key)) return
    visiting.add(key)
    for (const target of outgoing.get(key) || []) visit(target)
    visiting.delete(key)
    visited.add(key)
  }
  for (const key of outgoing.keys()) visit(key)
  return result
}

function normalizeGroup({ f9 = {}, startup = {} } = {}) {
  const moduleSyncMode = f9.moduleSyncMode ?? ''
  if (!['', 'reactor', 'parallel', 'legacy'].includes(moduleSyncMode)) throw new Error('模块同步模式无效')
  const jvmMemoryOptions = f9.jvmMemoryOptions ?? ''
  if (typeof jvmMemoryOptions !== 'string') throw new Error('JVM 内存参数必须是字符串')
  function directories(items, seen = new Set()) {
    if (!Array.isArray(items)) throw new Error('启动应用目录列表无效')
    return items.map(cleanPathInput).filter(dir => {
      const key = groupKey(dir)
      if (!key || seen.has(key)) return false
      seen.add(key)
      return true
    })
  }
  const seen = new Set()
  const stages = (startup.stages ?? []).map(stage => directories(stage, seen)).filter(stage => stage.length)
  const appOptions = {}
  for (const [dir, entry] of Object.entries(startup.appOptions || {})) {
    const path = cleanPathInput(dir)
    if (!path) continue
    const options = {}
    if (entry.probe != null) options.probe = normalizeProbe(entry.probe)
    if (entry.skipJars !== undefined) options.skipJars = normalizeSkipJars(entry.skipJars)
    Object.defineProperty(appOptions, path, { value: options, enumerable: true, configurable: true })
  }
  return {
    f9: {
      javaHome: cleanPathInput(f9.javaHome),
      mavenBin: cleanPathInput(f9.mavenBin),
      mavenSettings: cleanPathInput(f9.mavenSettings),
      jrebelJar: cleanPathInput(f9.jrebelJar),
      moduleSyncMode, jvmMemoryOptions,
    },
    startup: { edges: normalizeStartupEdges(startup.edges), stages, disabled: directories(startup.disabled ?? []), appOptions },
  }
}

export async function validateGroup({ f9 }, env, { runVersionProbe = true } = {}) {
  if (f9.javaHome) {
    const java = await inspectJavaHome(f9.javaHome, { runVersionProbe })
    if (!java.valid || java.major !== 8 || !await isFile(join(f9.javaHome, 'bin/java.exe'))) throw new Error('项目组请指定有效的 JDK 8 目录')
  }
  if (f9.mavenBin) {
    const command = await resolveCommandCandidate(f9.mavenBin, env)
      || await findExecutableInPath(['.cmd', '.bat', '.exe'].map(ext => f9.mavenBin + ext), [], env)
    if (!await isFile(command)) throw new Error('找不到项目组 Maven 命令：' + f9.mavenBin)
    f9.mavenBin = command
  }
  for (const [file, label] of [[f9.mavenSettings, 'Maven settings.xml'], [f9.jrebelJar, 'JRebel Agent']]) {
    if (file && !await isFile(file)) throw new Error('找不到项目组 ' + label + ' 文件：' + file)
  }
  if (f9.jvmMemoryOptions) {
    validateJvmMemoryOptions(f9.jvmMemoryOptions, f9.javaHome)
  }
}

function parseDebugPort(value, fallback = DEFAULT_DEBUG_PORT) {
  if (value === '' || value === null || value === undefined) return fallback
  const num = Number(value)
  if (!Number.isInteger(num) || num < 1 || num > 65535) {
    throw new Error('默认调试端口必须是 1-65535 之间的整数')
  }
  return num
}

export function normalizeSettings(raw) {
  const base = createEmptySettings()
  const src = raw && typeof raw === 'object' ? raw : {}
  const f10 = src.f10 && typeof src.f10 === 'object' ? src.f10 : {}
  const f9 = src.f9 && typeof src.f9 === 'object' ? src.f9 : {}
  const frontend = src.frontend && typeof src.frontend === 'object' ? src.frontend : {}
  const defaults = src.defaults && typeof src.defaults === 'object' ? src.defaults : {}
  const groups = Object.fromEntries(Object.entries(src.groups || {}).map(([dir, group]) =>
    [groupKey(dir), normalizeGroup(group)]).filter(([key]) => key))

  return {
    groups,
    f10: {
      gradleLauncher: cleanPathInput(f10.gradleLauncher),
      javaHome: cleanPathInput(f10.javaHome),
    },
    f9: {
      javaHome: cleanPathInput(f9.javaHome),
      mavenBin: cleanPathInput(f9.mavenBin),
      mavenSettings: cleanPathInput(f9.mavenSettings),
      jrebelJar: cleanPathInput(f9.jrebelJar),
    },
    frontend: {
      pnpmBin: cleanPathInput(frontend.pnpmBin),
      npmBin: cleanPathInput(frontend.npmBin),
      yarnBin: cleanPathInput(frontend.yarnBin),
    },
    defaults: {
      debugPort: parseDebugPort(defaults.debugPort, base.defaults.debugPort),
      keepRunningOnExit: defaults.keepRunningOnExit === true,
      nodePath: cleanPathInput(defaults.nodePath),
    },
  }
}

export async function pathExists(targetPath) {
  if (!targetPath) return false
  try {
    await access(targetPath)
    return true
  } catch {
    return false
  }
}

async function readTextOptional(targetPath) {
  if (!targetPath) return ''
  return readFile(targetPath, 'utf8').catch(() => '')
}

async function readDirsSafe(dirPath) {
  if (!dirPath) return []
  return readdir(dirPath, { withFileTypes: true }).catch(() => [])
}

export function parseJavaMajorFromVersionString(rawVersion) {
  const text = String(rawVersion || '').trim()
  if (!text) return null
  const legacy = text.match(/^1\.(\d+)(?:[._+-]|$)/)
  if (legacy) return Number(legacy[1])
  const modern = text.match(/^(\d+)(?:[._+-]|$)/)
  return modern ? Number(modern[1]) : null
}

/**
 * 检查 JDK 目录并返回版本及调试工具可用性。
 * 默认只读 release 文件。只有检查用户手工指定的目录时才允许调用 java -version。
 */
export async function inspectJavaHome(javaHomeDir, { runVersionProbe = false } = {}) {
  const dir = cleanPathInput(javaHomeDir)
  if (!dir) {
    return { valid: false, path: '', major: null, version: '', hasJdb: false, hasJstack: false, reason: '未指定 JDK 目录' }
  }
  const javaExe = win32.join(dir, 'bin', 'java.exe')
  if (!(await pathExists(javaExe))) {
    return { valid: false, path: dir, major: null, version: '', hasJdb: false, hasJstack: false, reason: '缺少 bin\\java.exe' }
  }

  const jdbExe = win32.join(dir, 'bin', 'jdb.exe')
  const jstackExe = win32.join(dir, 'bin', 'jstack.exe')
  const [hasJdb, hasJstack, releaseText] = await Promise.all([
    pathExists(jdbExe),
    pathExists(jstackExe),
    readTextOptional(win32.join(dir, 'release')),
  ])

  let version = ''
  let major = null
  const releaseMatch = releaseText.match(/^JAVA_VERSION="([^"]+)"/m)
  if (releaseMatch) {
    version = releaseMatch[1].trim()
    major = parseJavaMajorFromVersionString(version)
  }

  if (major === null && runVersionProbe) {
    const cacheKey = dir.toLowerCase()
    const cached = javaVersionCache.get(cacheKey)
    if (cached && Date.now() - cached.at < JAVA_PROBE_TTL_MS) {
      version = cached.version
      major = cached.major
    } else {
      try {
        const { stdout, stderr } = await execFileAsync(javaExe, ['-version'], {
          timeout: 3000,
          windowsHide: true,
        })
        const out = `${stdout || ''}\n${stderr || ''}`
        const m = out.match(/version\s+"([^"]+)"/i)
        if (m) {
          version = m[1].trim()
          major = parseJavaMajorFromVersionString(version)
        }
      } catch {
        // 测试桩或精简运行时可能无法执行 java -version，保留 major=null
      }
      javaVersionCache.set(cacheKey, { at: Date.now(), version, major })
    }
  }

  return {
    valid: true,
    path: dir,
    major,
    version,
    hasJdb,
    hasJstack,
    reason: '',
  }
}

function pathDirectories(env) {
  return (env.PATH || env.Path || '').split(';').map(cleanPathInput).filter(Boolean)
}

export async function findExecutableInPath(names, extraDirs = [], env = process.env) {
  const dirs = [
    ...extraDirs.filter(Boolean),
    ...pathDirectories(env),
  ]
  const seen = new Set()
  for (const dir of dirs) {
    const key = dir.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    for (const name of names) {
      const full = win32.join(dir, name)
      if (await pathExists(full)) return full
    }
  }
  return ''
}

async function resolveCommandCandidate(candidate, env = process.env) {
  const clean = cleanPathInput(candidate)
  if (!clean) return ''
  if (clean.includes('\\') || clean.includes('/') || isAbsolute(clean)) {
    return (await pathExists(clean)) ? clean : ''
  }
  return findExecutableInPath([clean], [], env)
}

/**
 * 从 gradle21.cmd 等包装脚本中提取内部设置的 JAVA_HOME，支持 %~dp0 展开。
 */
export async function extractJavaHomeFromLauncher(launcherPath) {
  const text = await readTextOptional(launcherPath)
  if (!text) return ''
  const match = text.match(/set\s+"?JAVA_HOME=([^"\r\n]+)"?/i)
  if (!match) return ''
  let resolved = match[1].trim()
  const launcherDir = win32.dirname(launcherPath)
  resolved = resolved.replace(/%~dp0/gi, launcherDir + '\\')
  return resolved
}

function resolveUserHome(env = process.env) {
  if (env === process.env) {
    return cleanPathInput(env.USERPROFILE) || homedir()
  }
  return cleanPathInput(env.USERPROFILE) || cleanPathInput(env.HOME) || ''
}

function unescapePropertiesValue(raw) {
  return String(raw || '')
    .trim()
    .replace(/\\([:\\ =!#])/g, '$1')
    .replace(/\\\\/g, '\\')
}

function unescapeJsonString(raw) {
  return String(raw || '').replace(/\\([\\/"bfnrt])/g, (_, ch) => ({
    '\\': '\\',
    '/': '/',
    '"': '"',
    b: '\b',
    f: '\f',
    n: '\n',
    r: '\r',
    t: '\t',
  }[ch] || ch))
}

function normalizeCandidateDir(rawPath, home = '') {
  let text = cleanPathInput(rawPath)
  if (!text) return ''
  if (home) text = text.replace(/\$USER_HOME\$/gi, home).replace(/^~(?=[\\/])/, home)
  if (text.includes('/') && !text.includes('\\') && /^[a-zA-Z]:\//.test(text)) {
    text = text.replace(/\//g, '\\')
  }
  return text
}

async function resolveLauncherFromHome(homeDir) {
  const clean = cleanPathInput(homeDir)
  if (!clean) return ''
  for (const exe of ['gradle.bat', 'gradle.cmd']) {
    const bin = win32.join(clean, 'bin', exe)
    if (await isFile(bin)) return bin
  }
  return ''
}

async function queryWindowsJdkRegistryDirs({ env = process.env, execFileFn = execFileAsync } = {}) {
  const isCustomExec = execFileFn !== execFileAsync
  if (!isCustomExec && (process.platform !== 'win32' || env !== process.env)) return []
  if (!isCustomExec && Date.now() - registryDetectCache.scannedAt < REGISTRY_CACHE_TTL_MS) {
    return registryDetectCache.dirs
  }

  const keys = [
    'HKLM\\SOFTWARE\\JavaSoft\\JDK',
    'HKLM\\SOFTWARE\\Eclipse Adoptium\\JDK',
    'HKLM\\SOFTWARE\\Microsoft\\JDK',
    'HKLM\\SOFTWARE\\Amazon Corretto\\JDK',
    'HKLM\\SOFTWARE\\BellSoft\\Liberica',
  ]
  const found = []
  const results = await Promise.all(keys.map(key => execFileFn('reg', ['query', key, '/s'], {
    timeout: 1500,
    windowsHide: true,
  }).catch(() => null)))

  for (const res of results) {
    const out = `${res?.stdout || ''}`
    if (!out) continue
    for (const line of out.split(/\r?\n/)) {
      const m = line.match(/^\s*(?:JavaHome|Path)\s+REG_(?:SZ|EXPAND_SZ)\s+(.+)$/i)
      if (!m) continue
      const candidate = cleanPathInput(m[1])
      if (candidate) found.push(candidate)
    }
  }
  const deduped = [...new Set(found)]
  if (!isCustomExec) {
    registryDetectCache = { scannedAt: Date.now(), dirs: deduped }
  }
  return deduped
}

async function parseVscodeJavaGradleHints(settingsText, home = '') {
  const gradleLaunchers = []
  const jdkDirs = []
  if (!settingsText) return { gradleLaunchers, jdkDirs }
  for (const m of settingsText.matchAll(/"java\.import\.gradle\.home"\s*:\s*"((?:[^"\\]|\\.)+)"/g)) {
    const gHome = normalizeCandidateDir(unescapeJsonString(m[1]), home)
    const launcher = await resolveLauncherFromHome(gHome)
    if (launcher) gradleLaunchers.push(launcher)
  }
  for (const m of settingsText.matchAll(/"(?:java\.jdt\.ls\.java\.home|java\.home|path)"\s*:\s*"((?:[^"\\]|\\.)+)"/g)) {
    const jDir = normalizeCandidateDir(unescapeJsonString(m[1]), home)
    if (jDir) jdkDirs.push(jDir)
  }
  return { gradleLaunchers, jdkDirs }
}

/**
 * 从项目及所属工作区根目录读取零污染本地工具线索（Wrapper、gradle.properties、.vscode、Eclipse Buildship/JDT）。
 */
export async function collectProjectToolHints(dirs = [], env = process.env) {
  const home = resolveUserHome(env)
  const wrapperLaunchers = []
  const workspaceLaunchers = []
  const jdkDirs = []

  for (const dir of [...new Set(dirs.filter(Boolean))]) {
    for (const wrapper of ['gradlew.bat', 'gradlew.cmd']) {
      const wp = win32.join(dir, wrapper)
      if (await isFile(wp)) {
        wrapperLaunchers.push(wp)
        break
      }
    }

    const propsText = await readTextOptional(win32.join(dir, 'gradle.properties'))
    const propJavaMatch = propsText.match(/^\s*org\.gradle\.java\.home\s*[:=]\s*(.+)$/m)
    if (propJavaMatch) {
      const val = normalizeCandidateDir(unescapePropertiesValue(propJavaMatch[1]), home)
      if (val) jdkDirs.push(val)
    }

    const vscodeText = await readTextOptional(win32.join(dir, '.vscode', 'settings.json'))
    if (vscodeText) {
      const vsHints = await parseVscodeJavaGradleHints(vscodeText, home)
      workspaceLaunchers.push(...vsHints.gradleLaunchers)
      jdkDirs.push(...vsHints.jdkDirs)
    }

    const buildshipText = await readTextOptional(win32.join(dir, '.metadata', '.plugins', 'org.eclipse.core.runtime', '.settings', 'org.eclipse.buildship.core.prefs'))
    const distMatch = buildshipText.match(/^\s*gradle\.distribution\s*=\s*LOCAL_INSTALLATION\((.+)\)\s*$/m)
    if (distMatch) {
      const gHome = normalizeCandidateDir(unescapePropertiesValue(distMatch[1]), home)
      const launcher = await resolveLauncherFromHome(gHome)
      if (launcher) workspaceLaunchers.push(launcher)
    }

    const jdtLibXml = await readTextOptional(win32.join(dir, '.metadata', '.plugins', 'org.eclipse.jdt.launching', 'libraryInfos.xml'))
    for (const m of jdtLibXml.matchAll(/<entry\s+[^>]*path="([^"]+)"/gi)) {
      const jDir = normalizeCandidateDir(m[1], home)
      if (jDir) jdkDirs.push(jDir)
    }
  }

  return {
    wrapperLaunchers: [...new Set(wrapperLaunchers)],
    workspaceLaunchers: [...new Set(workspaceLaunchers)],
    jdkDirs: [...new Set(jdkDirs)],
  }
}

async function collectIdeAndBuildToolHints(env = process.env) {
  const home = resolveUserHome(env)
  const appData = cleanPathInput(env.APPDATA) || (home ? win32.join(home, 'AppData', 'Roaming') : '')
  const programData = cleanPathInput(env.ProgramData) || cleanPathInput(env.ALLUSERSPROFILE) || ''
  const gradleLaunchers = []
  const jdkDirs = []

  // 1. Gradle 用户配置：org.gradle.java.home（零环境变量污染）
  const gradleUserDirs = [...new Set([
    cleanPathInput(env.GRADLE_USER_HOME),
    home ? win32.join(home, '.gradle') : '',
  ].filter(Boolean))]
  for (const gDir of gradleUserDirs) {
    const propsText = await readTextOptional(win32.join(gDir, 'gradle.properties'))
    const m = propsText.match(/^\s*org\.gradle\.java\.home\s*[:=]\s*(.+)$/m)
    if (m) {
      const val = normalizeCandidateDir(unescapePropertiesValue(m[1]), home)
      if (val) jdkDirs.push(val)
    }
  }

  // 2. Maven ~/.m2/toolchains.xml 中的 <jdkHome>
  if (home) {
    const tcXml = await readTextOptional(win32.join(home, '.m2', 'toolchains.xml'))
    for (const match of tcXml.matchAll(/<jdkHome>([^<]+)<\/jdkHome>/gi)) {
      const val = normalizeCandidateDir(match[1], home)
      if (val && !val.includes('${')) jdkDirs.push(val)
    }
  }

  // 3. Scoop / Chocolatey 标准安装位置
  if (home) {
    for (const exe of ['gradle.bat', 'gradle.cmd']) {
      const scoopGradle = win32.join(home, 'scoop', 'apps', 'gradle', 'current', 'bin', exe)
      if (await isFile(scoopGradle)) gradleLaunchers.push(scoopGradle)
    }
    const scoopApps = win32.join(home, 'scoop', 'apps')
    for (const entry of await readDirsSafe(scoopApps)) {
      if (entry.isDirectory() && /(?:jdk|temurin|corretto|zulu|sapmachine|graalvm|microsoft)/i.test(entry.name)) {
        jdkDirs.push(win32.join(scoopApps, entry.name, 'current'))
      }
    }
  }
  if (programData) {
    for (const exe of ['gradle.bat', 'gradle.cmd']) {
      const chocoGradle = win32.join(programData, 'chocolatey', 'bin', exe)
      if (await isFile(chocoGradle)) gradleLaunchers.push(chocoGradle)
    }
  }

  // 4. VS Code / Antigravity / Cursor 与 IntelliJ IDEA 全局设置
  if (appData) {
    for (const ideName of ['Code', 'Antigravity', 'Cursor']) {
      const settingsText = await readTextOptional(win32.join(appData, ideName, 'User', 'settings.json'))
      if (!settingsText) continue
      const vsHints = await parseVscodeJavaGradleHints(settingsText, home)
      gradleLaunchers.push(...vsHints.gradleLaunchers)
      jdkDirs.push(...vsHints.jdkDirs)
    }

    const jbDir = win32.join(appData, 'JetBrains')
    for (const entry of await readDirsSafe(jbDir)) {
      if (!entry.isDirectory() || !/^(?:IntelliJIdea|IdeaIC)/i.test(entry.name)) continue
      const optsDir = win32.join(jbDir, entry.name, 'options')
      const jdkTable = await readTextOptional(win32.join(optsDir, 'jdk.table.xml'))
      for (const m of jdkTable.matchAll(/<homePath\s+value="([^"]+)"/gi)) {
        const jDir = normalizeCandidateDir(m[1], home)
        if (jDir) jdkDirs.push(jDir)
      }
      const gradleXml = await readTextOptional(win32.join(optsDir, 'gradle.settings.xml'))
      for (const m of gradleXml.matchAll(/name="gradleHome"\s+value="([^"]+)"/gi)) {
        const gHome = normalizeCandidateDir(m[1], home)
        const launcher = await resolveLauncherFromHome(gHome)
        if (launcher) gradleLaunchers.push(launcher)
      }
    }
  }

  return {
    gradleLaunchers: [...new Set(gradleLaunchers)],
    jdkDirs: [...new Set(jdkDirs)],
  }
}

function getCommonJavaParentDirs(env = process.env) {
  const home = resolveUserHome(env)
  const localAppData = cleanPathInput(env.LOCALAPPDATA) || (home ? win32.join(home, 'AppData', 'Local') : '')
  const vendors = ['Java', 'Eclipse Adoptium', 'Amazon Corretto', 'BellSoft', 'Microsoft']
  const parents = [
    ...new Set([env.ProgramW6432, env.ProgramFiles, env['ProgramFiles(x86)']].filter(Boolean)
      .flatMap(programs => vendors.map(vendor => win32.join(programs, vendor)))),
    cleanPathInput(env.ECLIPSE_HOME),
  ]
  if (localAppData) {
    for (const vendor of vendors) parents.push(win32.join(localAppData, 'Programs', vendor))
    parents.push(win32.join(localAppData, 'Programs'))
  }
  if (home) {
    parents.push(win32.join(home, '.jdks'))
    parents.push(win32.join(home, '.gradle', 'jdks'))
  }
  return [...new Set(parents.filter(Boolean))]
}

export async function findJdkByMajor(expectedMajor, extraCandidates = [], env = process.env, { onlyCandidates = false } = {}) {
  const candidates = []
  const seen = new Set()
  const pushCandidate = dir => {
    const clean = cleanPathInput(dir)
    if (!clean) return
    const key = clean.toLowerCase()
    if (seen.has(key)) return
    seen.add(key)
    candidates.push(clean)
  }

  for (const c of extraCandidates) pushCandidate(c)

  if (!onlyCandidates) {
    if (env.JAVA_HOME) pushCandidate(env.JAVA_HOME)
    for (const bin of pathDirectories(env)) {
      if (win32.basename(bin).toLowerCase() === 'bin') pushCandidate(win32.dirname(bin))
    }

    for (const parentDir of getCommonJavaParentDirs(env)) {
      const entries = await readDirsSafe(parentDir)
      for (const entry of entries) {
        if (!entry.isDirectory()) continue
        pushCandidate(win32.join(parentDir, entry.name))
      }
    }
  }

  for (const dir of candidates) {
    const info = await inspectJavaHome(dir)
    if (info.valid && info.major === expectedMajor) return info
  }
  return null
}

async function detectF10GradleLauncher(env = process.env, extraLaunchers = []) {
  const directCandidates = [
    env.F10_GRADLE_BIN,
    env.GRADLE_HOME ? win32.join(env.GRADLE_HOME, 'bin', 'gradle.bat') : '',
    env.GRADLE_HOME ? win32.join(env.GRADLE_HOME, 'bin', 'gradle.cmd') : '',
  ].filter(Boolean)

  for (const candidate of directCandidates) {
    const resolved = await resolveCommandCandidate(candidate, env)
    if (resolved) return resolved
  }

  const fromPath = await findExecutableInPath(['gradle21.cmd', 'gradle.bat', 'gradle.cmd'], [], env)
  if (fromPath) return fromPath

  for (const candidate of extraLaunchers) {
    if (await isFile(candidate)) return candidate
  }
  return ''
}

async function detectMavenBin(env = process.env) {
  const specified = await resolveCommandCandidate(env.F9_MAVEN_BIN, env)
  if (specified) return specified
  for (const home of [env.MAVEN_HOME, env.M2_HOME].filter(Boolean)) {
    for (const exe of ['mvn.bat', 'mvn.cmd']) {
      const candidate = win32.join(home, 'bin', exe)
      if (await pathExists(candidate)) return candidate
    }
  }

  return findExecutableInPath(['mvn.bat', 'mvn.cmd'], [], env)
}

async function isFile(path) {
  return Boolean(path && (await stat(path).catch(() => null))?.isFile())
}

export async function detectJrebelAgent({ env = process.env, javaHome = '', mavenBin = '' } = {}) {
  const specified = cleanPathInput(env.JREBEL_JAR)
  if (await isFile(specified)) return specified

  const architecture = javaArchitecture(javaHome)
  if (!architecture) return ''
  for (const directory of new Set([env.JREBEL_HOME, env.REBEL_HOME].map(cleanPathInput).filter(Boolean))) {
    const dll = findJrebelDll(directory, architecture)
    if (dll) return dll
  }

  const eclipseExe = await findExecutableInPath(['eclipse.exe', 'eclipsec.exe'], [], env)
  const eclipseRoots = [
    cleanPathInput(env.ECLIPSE_HOME),
    eclipseExe && win32.dirname(eclipseExe),
    javaHome && win32.dirname(javaHome),
    mavenBin && win32.dirname(win32.dirname(win32.dirname(mavenBin))),
  ].filter(Boolean)
  for (const eclipseRoot of new Set(eclipseRoots)) {
    const pluginsDir = win32.join(eclipseRoot, 'plugins')
    const pluginEntries = await readDirsSafe(pluginsDir)
    for (const entry of pluginEntries) {
      if (!entry.isDirectory() || !entry.name.startsWith('org.zeroturnaround.eclipse.embedder_')) continue
      const dll = findJrebelDll(win32.join(pluginsDir, entry.name, 'jrebel'), architecture)
      if (dll) return dll
    }
  }
  return ''
}

function getCommonFrontendBinDirs(env = process.env) {
  const home = resolveUserHome(env)
  const appData = cleanPathInput(env.APPDATA) || (home ? win32.join(home, 'AppData', 'Roaming') : '')
  const localAppData = cleanPathInput(env.LOCALAPPDATA) || (home ? win32.join(home, 'AppData', 'Local') : '')
  return [
    env.NVM_SYMLINK,
    env.ProgramFiles && win32.join(env.ProgramFiles, 'nodejs'),
    appData && win32.join(appData, 'npm'),
    localAppData && win32.join(localAppData, 'pnpm'),
  ].filter(Boolean)
}

export async function detectMachineEnvironment({
  forceRefresh = false,
  env = process.env,
  launcherOverride = '',
  execFileFn = execFileAsync,
} = {}) {
  const now = Date.now()
  const isCustomExec = execFileFn !== execFileAsync
  const envKey = [
    env.PATH || '',
    env.Path || '',
    env.JAVA_HOME || '',
    env.JAVA21_HOME || '',
    env.F9_JAVA_HOME || '',
    env.F10_GRADLE_BIN || '',
    env.GRADLE_HOME || '',
    env.GRADLE_USER_HOME || '',
    env.MAVEN_HOME || '',
    env.M2_HOME || '',
    env.F9_MAVEN_BIN || '',
    env.JREBEL_JAR || '',
    env.JREBEL_HOME || '',
    env.REBEL_HOME || '',
    env.ECLIPSE_HOME || '',
    env.ProgramW6432 || '',
    env.ProgramFiles || '',
    env['ProgramFiles(x86)'] || '',
    env.ProgramData || '',
    env.NVM_SYMLINK || '',
    env.USERPROFILE || '',
    env.HOME || '',
    env.APPDATA || '',
    env.LOCALAPPDATA || '',
    launcherOverride || '',
  ].join('|')

  if (!isCustomExec && !forceRefresh && machineDetectCache.value && machineDetectCache.envKey === envKey && now - machineDetectCache.scannedAt < MACHINE_DETECT_TTL_MS) {
    return machineDetectCache.value
  }

  const hints = await collectIdeAndBuildToolHints(env)
  const f10GradleLauncher = await detectF10GradleLauncher(env, hints.gradleLaunchers)
  const effectiveLauncher = launcherOverride || f10GradleLauncher
  const launcherJavaCandidate = effectiveLauncher ? await extractJavaHomeFromLauncher(effectiveLauncher) : ''

  let [f10JavaInfo, f9JavaInfo, f9MavenBin, pnpmBin, npmBin, yarnBin] = await Promise.all([
    findJdkByMajor(21, [launcherJavaCandidate, env.JAVA21_HOME, ...hints.jdkDirs], env),
    findJdkByMajor(8, [env.F9_JAVA_HOME, ...hints.jdkDirs], env),
    detectMavenBin(env),
    findExecutableInPath(['pnpm.cmd', 'pnpm.exe'], getCommonFrontendBinDirs(env), env),
    findExecutableInPath(['npm.cmd', 'npm.exe'], getCommonFrontendBinDirs(env), env),
    findExecutableInPath(['yarn.cmd', 'yarn.exe'], getCommonFrontendBinDirs(env), env),
  ])

  if (!f10JavaInfo || !f9JavaInfo) {
    const regDirs = await queryWindowsJdkRegistryDirs({ env, execFileFn })
    if (regDirs.length) {
      if (!f10JavaInfo) f10JavaInfo = await findJdkByMajor(21, regDirs, env)
      if (!f9JavaInfo) f9JavaInfo = await findJdkByMajor(8, regDirs, env)
    }
  }

  const f9JrebelJar = await detectJrebelAgent({ env, javaHome: f9JavaInfo?.path, mavenBin: f9MavenBin })

  const home = resolveUserHome(env)
  let f9MavenSettings = ''
  if (f9MavenBin) {
    const confSettings = win32.join(win32.dirname(win32.dirname(f9MavenBin)), 'conf', 'settings.xml')
    if (await pathExists(confSettings)) f9MavenSettings = confSettings
  }
  if (!f9MavenSettings && home) {
    const userM2Settings = win32.join(home, '.m2', 'settings.xml')
    if (await pathExists(userM2Settings)) f9MavenSettings = userM2Settings
  }

  const value = {
    f10: {
      gradleLauncher: f10GradleLauncher,
      javaHome: f10JavaInfo?.path || '',
      javaVersion: f10JavaInfo?.version || '',
      javaMajor: f10JavaInfo?.major ?? null,
    },
    f9: {
      javaHome: f9JavaInfo?.path || '',
      javaVersion: f9JavaInfo?.version || '',
      javaMajor: f9JavaInfo?.major ?? null,
      mavenBin: f9MavenBin,
      mavenSettings: f9MavenSettings,
      jrebelJar: f9JrebelJar,
    },
    frontend: {
      pnpmBin,
      npmBin,
      yarnBin,
    },
  }

  if (!isCustomExec) {
    machineDetectCache = { scannedAt: Date.now(), envKey, value }
  }
  return value
}

async function resolveLauncherEntry(manualValue, detectedValue, { label, env = process.env } = {}) {
  if (manualValue) {
    const resolved = await resolveCommandCandidate(manualValue, env)
    if (resolved) {
      return {
        value: resolved,
        manual: manualValue,
        detected: detectedValue,
        source: 'manual',
        valid: true,
        status: 'manual',
        version: '',
        message: '',
      }
    }
    return {
      value: '',
      manual: manualValue,
      detected: detectedValue,
      source: 'manual',
      valid: false,
      status: 'invalid',
      version: '',
      message: `找不到指定的 ${label}：${manualValue}`,
    }
  }
  if (detectedValue) {
    return {
      value: detectedValue,
      manual: '',
      detected: detectedValue,
      source: 'auto',
      valid: true,
      status: 'auto',
      version: '',
      message: '',
    }
  }
  return {
    value: '',
    manual: '',
    detected: '',
    source: 'none',
    valid: false,
    status: 'missing',
    version: '',
    message: `未探测到 ${label}，请手动维护`,
  }
}

async function resolveJavaEntry(manualValue, detectedValue, expectedMajor, detectedVersion = '') {
  if (manualValue) {
    const info = await inspectJavaHome(manualValue, { runVersionProbe: true })
    if (!info.valid) {
      return {
        value: '',
        manual: manualValue,
        detected: detectedValue,
        source: 'manual',
        valid: false,
        status: 'invalid',
        version: '',
        major: null,
        message: `JDK ${expectedMajor} 路径无效（${info.reason}）：${manualValue}`,
      }
    }
    if (info.major !== null && info.major !== expectedMajor) {
      return {
        value: '',
        manual: manualValue,
        detected: detectedValue,
        source: 'manual',
        valid: false,
        status: 'invalid',
        version: info.version,
        major: info.major,
        message: `目录版本为 JDK ${info.major}（${info.version}），要求 JDK ${expectedMajor}`,
      }
    }
    return {
      value: info.path,
      manual: manualValue,
      detected: detectedValue,
      source: 'manual',
      valid: true,
      status: 'manual',
      version: info.version,
      major: info.major,
      hasJdb: info.hasJdb,
      hasJstack: info.hasJstack,
      message: '',
    }
  }
  if (detectedValue) {
    const info = await inspectJavaHome(detectedValue, { runVersionProbe: false })
    return {
      value: detectedValue,
      manual: '',
      detected: detectedValue,
      source: 'auto',
      valid: true,
      status: 'auto',
      version: info.version || detectedVersion,
      major: info.major ?? expectedMajor,
      hasJdb: info.hasJdb,
      hasJstack: info.hasJstack,
      message: '',
    }
  }
  return {
    value: '',
    manual: '',
    detected: '',
    source: 'none',
    valid: false,
    status: 'missing',
    version: '',
    major: null,
    message: `未探测到 JDK ${expectedMajor}，请手动维护`,
  }
}

async function resolveOptionalFileEntry(manualValue, detectedValue, label) {
  if (manualValue) {
    const ok = await isFile(manualValue)
    return {
      value: ok ? manualValue : '',
      manual: manualValue,
      detected: detectedValue,
      source: 'manual',
      valid: ok,
      status: ok ? 'manual' : 'invalid',
      version: '',
      message: ok ? '' : `找不到指定的 ${label}：${manualValue}`,
    }
  }
  if (detectedValue) {
    return {
      value: detectedValue,
      manual: '',
      detected: detectedValue,
      source: 'auto',
      valid: true,
      status: 'auto',
      version: '',
      message: '',
    }
  }
  return {
    value: '',
    manual: '',
    detected: '',
    source: 'none',
    valid: true,
    status: 'optional-empty',
    version: '',
    message: '',
  }
}

export async function inspectEffectiveEnvironment(settings, { forceRefresh = false, env = process.env } = {}) {
  const norm = normalizeSettings(settings)
  const detected = await detectMachineEnvironment({
    forceRefresh,
    env,
    launcherOverride: norm.f10.gradleLauncher,
  })

  const [
    f10Gradle,
    f10Java,
    f9Java,
    f9Maven,
    f9Settings,
    fePnpm,
    feNpm,
    feYarn,
  ] = await Promise.all([
    resolveLauncherEntry(norm.f10.gradleLauncher, detected.f10.gradleLauncher, { label: 'F10 Gradle 启动脚本', env }),
    resolveJavaEntry(norm.f10.javaHome, detected.f10.javaHome, 21, detected.f10.javaVersion),
    resolveJavaEntry(norm.f9.javaHome, detected.f9.javaHome, 8, detected.f9.javaVersion),
    resolveLauncherEntry(norm.f9.mavenBin, detected.f9.mavenBin, { label: 'Maven (mvn.bat)', env }),
    resolveOptionalFileEntry(norm.f9.mavenSettings, '', 'Maven settings.xml'),
    resolveLauncherEntry(norm.frontend.pnpmBin, detected.frontend.pnpmBin, { label: 'pnpm.cmd', env }),
    resolveLauncherEntry(norm.frontend.npmBin, detected.frontend.npmBin, { label: 'npm.cmd', env }),
    resolveLauncherEntry(norm.frontend.yarnBin, detected.frontend.yarnBin, { label: 'yarn.cmd', env }),
  ])
  const f9ToolsChanged = f9Java.value !== detected.f9.javaHome || f9Maven.value !== detected.f9.mavenBin
  const detectedJrebel = !norm.f9.jrebelJar && f9ToolsChanged
    ? await detectJrebelAgent({ env, javaHome: f9Java.value, mavenBin: f9Maven.value })
    : detected.f9.jrebelJar
  const f9Jrebel = await resolveOptionalFileEntry(norm.f9.jrebelJar, detectedJrebel, 'JRebel Agent')

  return {
    settings: norm,
    detected,
    resolved: {
      f10: {
        gradleLauncher: f10Gradle,
        javaHome: f10Java,
      },
      f9: {
        javaHome: f9Java,
        mavenBin: f9Maven,
        mavenSettings: f9Settings,
        jrebelJar: f9Jrebel,
      },
      frontend: {
        pnpmBin: fePnpm,
        npmBin: feNpm,
        yarnBin: feYarn,
      },
      defaults: {
        debugPort: norm.defaults.debugPort,
      },
    },
    effective: {
      f10: {
        gradleLauncher: f10Gradle.value,
        javaHome: f10Java.value,
      },
      f9: {
        javaHome: f9Java.value,
        mavenBin: f9Maven.value,
        // Leave user and installation settings merging to Maven unless a file was specified.
        mavenSettings: f9Settings.value,
        jrebelJar: f9Jrebel.value,
      },
      frontend: {
        pnpmBin: fePnpm.value,
        npmBin: feNpm.value,
        yarnBin: feYarn.value,
      },
      defaults: {
        debugPort: norm.defaults.debugPort,
      },
    },
  }
}

export async function validateSettingsBeforeSave(nextSettings, { env = process.env } = {}) {
  const norm = normalizeSettings(nextSettings)
  if (norm.defaults.nodePath) {
    const runtime = await resolveRuntime(norm.defaults.nodePath, env)
    if (!runtime.node) throw new Error(runtime.message)
  }
  const inspected = await inspectEffectiveEnvironment(norm, { env })
  const errors = []
  const checks = [
    inspected.resolved.f10.gradleLauncher,
    inspected.resolved.f10.javaHome,
    inspected.resolved.f9.javaHome,
    inspected.resolved.f9.mavenBin,
    inspected.resolved.f9.mavenSettings,
    inspected.resolved.f9.jrebelJar,
    inspected.resolved.frontend.pnpmBin,
    inspected.resolved.frontend.npmBin,
    inspected.resolved.frontend.yarnBin,
  ]
  for (const item of checks) {
    if (item.status === 'invalid' && item.message) {
      errors.push(item.message)
    }
  }
  if (errors.length) {
    throw new Error(errors[0])
  }
  return norm
}

export function createSettingsStore({ filePath = DEFAULT_SETTINGS_FILE, env = process.env } = {}) {
  let cache = null
  let writes = Promise.resolve()

  function enqueue(operation) {
    const result = writes.then(operation)
    writes = result.catch(() => {})
    return result
  }

  async function load() {
    if (cache) return cache
    try {
      const raw = await readFile(filePath, 'utf8')
      cache = normalizeSettings(JSON.parse(raw))
    } catch {
      cache = createEmptySettings()
    }
    return cache
  }

  async function persist(normalized) {
    await mkdir(dirname(filePath), { recursive: true })
    await writeFile(filePath, JSON.stringify(normalized, null, 2), 'utf8')
    cache = normalized
    return normalized
  }

  async function save(nextSettings, { validate = true } = {}) {
    const previous = await load()
    nextSettings = { ...nextSettings, defaults: {
      keepRunningOnExit: previous.defaults.keepRunningOnExit,
      nodePath: previous.defaults.nodePath,
      ...nextSettings?.defaults,
    } }
    const normalized = validate
      ? await validateSettingsBeforeSave(nextSettings, { env })
      : normalizeSettings(nextSettings)
    if (nextSettings?.groups === undefined) normalized.groups = (await load()).groups
    else if (validate) await Promise.all(Object.values(normalized.groups).map(group => validateGroup(group, env)))
    return persist(normalized)
  }

  async function patchDefaults(patch) {
    const previous = await load()
    const next = {
      ...previous,
      defaults: {
        ...previous.defaults,
        ...(typeof patch?.keepRunningOnExit === 'boolean' ? { keepRunningOnExit: patch.keepRunningOnExit } : {}),
        ...(patch?.nodePath !== undefined ? { nodePath: patch.nodePath } : {}),
        ...(patch?.debugPort !== undefined ? { debugPort: patch.debugPort } : {}),
      },
    }
    const normalized = normalizeSettings(next)
    if (patch?.nodePath !== undefined && normalized.defaults.nodePath) {
      const runtime = await resolveRuntime(normalized.defaults.nodePath, env)
      if (!runtime.node) throw new Error(runtime.message)
    }
    normalized.groups = previous.groups
    return persist(normalized)
  }

  async function saveGroup(folderPath, patch, { validate = true } = {}) {
    const key = groupKey(folderPath)
    if (!key) throw new Error('请提供项目组文件夹路径')
    const settings = await load()
    const current = settings.groups[key]
    const group = normalizeGroup({
      f9: { ...current?.f9, ...patch.f9 },
      startup: { ...current?.startup, ...patch.startup },
    })
    if (validate) await validateGroup(group, env)
    return persist({ ...settings, groups: { ...settings.groups, [key]: group } })
  }

  async function inspect({ forceRefresh = false } = {}) {
    const settings = await load()
    return inspectEffectiveEnvironment(settings, { forceRefresh, env })
  }

  async function inspectGlobal(options) {
    const view = await inspect(options)
    const manual = view.settings.defaults.nodePath
    const runtime = await resolveRuntime(manual, env)
    view.resolved.defaults.nodePath = {
      value: runtime.node || '', version: runtime.version, detected: manual ? '' : runtime.node,
      status: runtime.node ? (manual ? 'manual' : 'auto') : (manual ? 'invalid' : 'missing'),
      message: runtime.message,
    }
    return view
  }

  function clearCache() {
    cache = null
    machineDetectCache = { scannedAt: 0, envKey: '', value: null }
    registryDetectCache = { scannedAt: 0, dirs: [] }
  }

  return {
    filePath,
    load,
    save: (...args) => enqueue(() => save(...args)),
    patchDefaults: (...args) => enqueue(() => patchDefaults(...args)),
    saveGroup: (...args) => enqueue(() => saveGroup(...args)),
    fillF9Defaults: fields => enqueue(async () => {
      const current = await load()
      const f9 = { ...current.f9 }
      let changed = false
      for (const key of Object.keys(f9)) {
        if (f9[key] || !fields[key]) continue
        f9[key] = fields[key]
        changed = true
      }
      if (changed) await persist({ ...current, f9 })
      return changed
    }),
    inspect,
    inspectGlobal,
    clearCache,
  }
}

const SHALLOW_SKIP_DIRS = new Set([
  'windows', 'program files', 'program files (x86)', 'programdata', 'users',
  'recovery', '$recycle.bin', 'system volume information', 'perflogs', 'msocache',
  'config.msi', 'node_modules', 'target', 'build', 'dist', 'logs', 'src', 'web-inf',
  'meta-inf', 'appdata', 'application data', 'onedrive', 'desktop', 'documents',
  'downloads', 'music', 'pictures', 'videos', 'saved games', 'contacts', 'favorites',
  'links', 'searches', 'eclipse-workspace', 'installer', 'installers', 'windowsapps',
])

const SHALLOW_CONTAINER_DIR_RE = /^(?:java|jdk|jdks|gradle|maven|mvn|tools?|dev|develop|jrebel|runtime|sdk|env)$/i
const GRADLE_SCRIPT_FILE_RE = /^gradle(?:[-_]?\d[\w.-]*)?\.(?:cmd|bat)$/i

function shouldSkipShallowDir(name) {
  if (!name || name.startsWith('.') || name.startsWith('$')) return true
  return SHALLOW_SKIP_DIRS.has(name.toLowerCase())
}

async function listFixedDriveRoots({ env = process.env, workspaceRoots = [], listDrivesFn = null } = {}) {
  if (typeof listDrivesFn === 'function') {
    const drives = await listDrivesFn()
    return [...new Set((drives || []).map(cleanPathInput).filter(Boolean))]
  }

  if (process.platform === 'win32') {
    const psScript = "[System.IO.DriveInfo]::GetDrives() | Where-Object { $_.DriveType -eq 'Fixed' -and $_.IsReady } | ForEach-Object { $_.RootDirectory.FullName }"
    for (const shell of ['pwsh', 'powershell.exe']) {
      try {
        const { stdout } = await execFileAsync(shell, ['-NoProfile', '-NonInteractive', '-Command', psScript], {
          timeout: 2000,
          windowsHide: true,
        })
        const drives = `${stdout || ''}`.split(/\r?\n/).map(cleanPathInput).filter(Boolean)
        if (drives.length) return [...new Set(drives)]
      } catch {
        // try next shell or fallback to known roots
      }
    }
  }

  const roots = []
  for (const p of [env.SystemDrive && `${env.SystemDrive}\\`, env.HOMEDRIVE && `${env.HOMEDRIVE}\\`, env.JAVA_HOME, env.MAVEN_HOME, env.ECLIPSE_HOME, ...workspaceRoots]) {
    const clean = cleanPathInput(p)
    if (!clean) continue
    const parsed = win32.parse(clean)
    if (parsed.root) roots.push(parsed.root)
  }
  return [...new Set(roots)]
}

/**
 * 仅在用户主动触发时执行浅层工具目录发现：
 * - 不写死个人目录名、不遍历整块磁盘，仅检查现有本地盘符/指定根下第 1-2 层（工具容器目录可看至第 3 层）；
 * - 用于定位未加入 PATH 或环境变量的绿色解压包（如 gradle21.cmd、JDK 21、Maven、JRebel）。
 */
export async function scanShallowToolCandidates({
  roots = null,
  workspaceRoots = [],
  env = process.env,
  listDrivesFn = null,
} = {}) {
  const startedAt = Date.now()
  let scanRoots = []
  if (Array.isArray(roots)) {
    scanRoots = [...new Set(roots.map(cleanPathInput).filter(Boolean))]
  } else {
    const drives = await listFixedDriveRoots({ env, workspaceRoots, listDrivesFn })
    const home = resolveUserHome(env)
    scanRoots = [...new Set([...drives, home].filter(Boolean))]
  }

  const gradleMap = new Map()
  const jdkMap = new Map()
  const mavenMap = new Map()
  const jrebelMap = new Map()

  const addGradle = (filePath, hint = '') => {
    const key = filePath.toLowerCase()
    if (!gradleMap.has(key)) {
      gradleMap.set(key, {
        path: filePath,
        name: win32.basename(filePath),
        sourceHint: hint,
        deducedJavaHome: '',
        deducedJavaVersion: '',
      })
    }
  }
  const addJdk = info => {
    if (!info?.valid || (info.major !== 21 && info.major !== 8)) return
    const key = info.path.toLowerCase()
    if (!jdkMap.has(key)) jdkMap.set(key, info)
  }
  const addMaven = (filePath, hint = '') => {
    const key = filePath.toLowerCase()
    if (!mavenMap.has(key)) mavenMap.set(key, { path: filePath, sourceHint: hint })
  }
  const addJrebel = (filePath, hint = '') => {
    const key = filePath.toLowerCase()
    if (!jrebelMap.has(key)) jrebelMap.set(key, { path: filePath, sourceHint: hint })
  }

  async function inspectToolDir(dirPath, entries = null, { allowLooseScripts = false } = {}) {
    const items = entries || await readDirsSafe(dirPath)
    if (!items.length) return

    const fileNames = new Set(items.filter(e => e.isFile()).map(e => e.name.toLowerCase()))
    const dirNames = new Set(items.filter(e => e.isDirectory()).map(e => e.name.toLowerCase()))

    if (allowLooseScripts) {
      for (const entry of items) {
        if (entry.isFile() && GRADLE_SCRIPT_FILE_RE.test(entry.name)) {
          addGradle(win32.join(dirPath, entry.name), '启动脚本')
        }
      }
    }

    if (dirNames.has('bin')) {
      const binDir = win32.join(dirPath, 'bin')
      if (await isFile(win32.join(binDir, 'java.exe'))) {
        addJdk(await inspectJavaHome(dirPath, { runVersionProbe: false }))
      }
      for (const gExe of ['gradle.bat', 'gradle.cmd']) {
        const gp = win32.join(binDir, gExe)
        if (await isFile(gp)) {
          addGradle(gp, 'Gradle 安装目录')
          break
        }
      }
      for (const mExe of ['mvn.bat', 'mvn.cmd']) {
        const mp = win32.join(binDir, mExe)
        if (await isFile(mp)) {
          addMaven(mp, 'Maven 安装目录')
          break
        }
      }
    }

    if (fileNames.has('jrebel.jar') || dirNames.has('lib')) {
      for (const dll of ['jrebel64.dll', 'jrebel32.dll']) {
        const dp = win32.join(dirPath, 'lib', dll)
        if (await isFile(dp)) addJrebel(dp, 'JRebel 原生库')
      }
      if (fileNames.has('jrebel.jar')) {
        const jp = win32.join(dirPath, 'jrebel.jar')
        if (await isFile(win32.join(dirPath, 'legacy', 'jrebel.jar'))) {
          addJrebel(win32.join(dirPath, 'legacy', 'jrebel.jar'), 'JRebel legacy JAR')
        } else {
          addJrebel(jp, 'JRebel 发行包')
        }
      }
    }

    if (dirNames.has('plugins')) {
      const pluginsDir = win32.join(dirPath, 'plugins')
      for (const pEntry of await readDirsSafe(pluginsDir)) {
        if (!pEntry.isDirectory() || !pEntry.name.startsWith('org.zeroturnaround.eclipse.embedder_')) continue
        const jrDir = win32.join(pluginsDir, pEntry.name, 'jrebel')
        for (const dll of ['jrebel64.dll', 'jrebel32.dll']) {
          const dp = win32.join(jrDir, 'lib', dll)
          if (await isFile(dp)) addJrebel(dp, 'Eclipse 内嵌 JRebel')
        }
      }
    }
  }

  for (const root of scanRoots) {
    const rootEntries = await readDirsSafe(root)
    await inspectToolDir(root, rootEntries, { allowLooseScripts: true })
    const level1 = rootEntries
      .filter(e => e.isDirectory() && !shouldSkipShallowDir(e.name))
      .slice(0, 200)

    const batchSize = 12
    for (let i = 0; i < level1.length; i += batchSize) {
      await Promise.all(level1.slice(i, i + batchSize).map(async entry1 => {
        const dir1 = win32.join(root, entry1.name)
        const sub1 = await readDirsSafe(dir1)
        await inspectToolDir(dir1, sub1, { allowLooseScripts: true })

        const level2 = sub1
          .filter(e => e.isDirectory() && !shouldSkipShallowDir(e.name))
          .slice(0, 100)
        for (const entry2 of level2) {
          const dir2 = win32.join(dir1, entry2.name)
          const sub2 = await readDirsSafe(dir2)
          await inspectToolDir(dir2, sub2, { allowLooseScripts: true })

          if (SHALLOW_CONTAINER_DIR_RE.test(entry2.name)) {
            const level3 = sub2
              .filter(e => e.isDirectory() && !shouldSkipShallowDir(e.name))
              .slice(0, 80)
            for (const entry3 of level3) {
              await inspectToolDir(win32.join(dir2, entry3.name), null, { allowLooseScripts: false })
            }
          }
        }
      }))
    }
  }

  for (const item of gradleMap.values()) {
    const deduced = await extractJavaHomeFromLauncher(item.path)
    if (!deduced) continue
    const info = await inspectJavaHome(deduced, { runVersionProbe: false })
    if (info.valid && info.major === 21) {
      item.deducedJavaHome = info.path
      item.deducedJavaVersion = info.version || '21'
      addJdk(info)
    }
  }

  const gradleScore = item => {
    let score = 0
    if (item.deducedJavaHome) score += 4
    if (/21/.test(item.name)) score += 3
    if (item.sourceHint === '启动脚本') score += 2
    return score
  }

  const jdks = [...jdkMap.values()]
  const f9Java8List = jdks
    .filter(j => j.major === 8)
    .sort((a, b) => a.path.localeCompare(b.path))
    .map(j => ({ path: j.path, version: j.version, major: j.major }))
  const f9Arch = javaArchitecture(f9Java8List[0]?.path || '')
  const jrebelScore = item => {
    const low = item.path.toLowerCase()
    if (f9Arch === 'x64' && low.endsWith('jrebel64.dll')) return 4
    if (f9Arch === 'x86' && low.endsWith('jrebel32.dll')) return 4
    if (low.endsWith('jrebel64.dll')) return 3
    if (low.endsWith('.dll')) return 2
    return 1
  }

  return {
    scannedRoots: scanRoots,
    durationMs: Date.now() - startedAt,
    f10Gradle: [...gradleMap.values()].sort((a, b) => gradleScore(b) - gradleScore(a) || a.path.localeCompare(b.path)),
    f10Java21: jdks
      .filter(j => j.major === 21)
      .sort((a, b) => Number(Boolean(b.hasJdb)) - Number(Boolean(a.hasJdb)) || a.path.localeCompare(b.path))
      .map(j => ({ path: j.path, version: j.version, major: j.major, hasJdb: j.hasJdb })),
    f9Java8: f9Java8List,
    f9Maven: [...mavenMap.values()].sort((a, b) => a.path.localeCompare(b.path)),
    f9Jrebel: [...jrebelMap.values()].sort((a, b) => jrebelScore(b) - jrebelScore(a) || a.path.localeCompare(b.path)),
  }
}
