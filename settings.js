import { execFile } from 'node:child_process'
import { access, mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, win32 } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

export const DEFAULT_SETTINGS_FILE = join(homedir(), '.dsh-f10-runner', 'settings.json')
export const DEFAULT_DEBUG_PORT = 5005

const MACHINE_DETECT_TTL_MS = 30_000
const JAVA_PROBE_TTL_MS = 60_000

const javaVersionCache = new Map()
let machineDetectCache = { scannedAt: 0, envKey: '', value: null }

export function createEmptySettings() {
  return {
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

  return {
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
 * 优先读取 JDK 根目录的 release 文件（无进程开销），缺失时才回退调用 java -version。
 */
export async function inspectJavaHome(javaHomeDir, { runVersionProbe = true } = {}) {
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

export async function findExecutableInPath(names, extraDirs = [], env = process.env) {
  const pathEnv = env.PATH || env.Path || ''
  const dirs = [
    ...extraDirs.filter(Boolean),
    ...pathEnv.split(';').filter(Boolean),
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

function getCommonJavaParentDirs(env = process.env) {
  const home = homedir()
  return [
    'D:\\Develop\\Java',
    'C:\\Program Files\\Java',
    'C:\\Program Files\\Eclipse Adoptium',
    'C:\\Program Files\\Amazon Corretto',
    'C:\\Program Files\\BellSoft',
    'C:\\Program Files\\Microsoft',
    'D:\\Java',
    'C:\\Java',
    'D:\\eclipse4.9',
    env.ProgramFiles ? win32.join(env.ProgramFiles, 'Java') : '',
    join(home, '.jdks'),
  ].filter(Boolean)
}

async function findJdkByMajor(expectedMajor, extraCandidates = [], env = process.env) {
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

  // 优先检查环境变量 JAVA_HOME（仅在确认版本号精确匹配 expectedMajor 时才会采纳，绝不会用 JDK 8 充当 JDK 21）
  if (env.JAVA_HOME) pushCandidate(env.JAVA_HOME)

  for (const parentDir of getCommonJavaParentDirs(env)) {
    const entries = await readDirsSafe(parentDir)
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      pushCandidate(win32.join(parentDir, entry.name))
    }
  }

  const nameHint = expectedMajor === 8 ? /jdk[-_]?1\.8|jdk[-_]?8|jre1\.8/i : new RegExp(`jdk[-_]?${expectedMajor}\\b`, 'i')
  let fallbackByName = ''

  for (const dir of candidates) {
    const info = await inspectJavaHome(dir, { runVersionProbe: false })
    if (!info.valid) continue
    if (info.major === expectedMajor) return info
    if (info.major === null && nameHint.test(win32.basename(dir)) && !fallbackByName) {
      const probed = await inspectJavaHome(dir, { runVersionProbe: true })
      if (probed.major === expectedMajor) return probed
      if (probed.major === null) fallbackByName = dir
    }
  }

  if (fallbackByName) {
    return inspectJavaHome(fallbackByName, { runVersionProbe: false })
  }
  return null
}

async function detectF10GradleLauncher(env = process.env) {
  const directCandidates = [
    env.F10_GRADLE_BIN,
    'D:\\Develop\\gradle21.cmd',
    'D:\\Develop\\gradle.cmd',
    env.GRADLE_HOME ? win32.join(env.GRADLE_HOME, 'bin', 'gradle.bat') : '',
    env.GRADLE_HOME ? win32.join(env.GRADLE_HOME, 'bin', 'gradle.cmd') : '',
  ].filter(Boolean)

  for (const candidate of directCandidates) {
    const resolved = await resolveCommandCandidate(candidate, env)
    if (resolved) return resolved
  }

  for (const rootDir of ['D:\\Develop', 'C:\\Develop', 'D:\\Tools', 'C:\\Gradle']) {
    const entries = await readDirsSafe(rootDir)
    for (const entry of entries) {
      if (entry.isFile() && /^gradle.*21.*\.(?:cmd|bat)$/i.test(entry.name)) {
        return win32.join(rootDir, entry.name)
      }
    }
    for (const entry of entries) {
      if (entry.isDirectory() && /^gradle[-_]?[89]|^gradle$/i.test(entry.name)) {
        for (const exe of ['gradle.bat', 'gradle.cmd']) {
          const bin = win32.join(rootDir, entry.name, 'bin', exe)
          if (await pathExists(bin)) return bin
        }
      }
    }
  }

  return findExecutableInPath(['gradle21.cmd', 'gradle.bat', 'gradle.cmd'], [], env)
}

async function detectMavenBin(env = process.env) {
  for (const home of [env.MAVEN_HOME, env.M2_HOME].filter(Boolean)) {
    for (const exe of ['mvn.bat', 'mvn.cmd']) {
      const candidate = win32.join(home, 'bin', exe)
      if (await pathExists(candidate)) return candidate
    }
  }

  for (const parentDir of ['D:\\eclipse4.9', 'D:\\Develop', 'D:\\Tools', 'C:\\Program Files', 'C:\\Develop']) {
    const entries = await readDirsSafe(parentDir)
    for (const entry of entries) {
      if (!entry.isDirectory() || !/^apache-maven-/i.test(entry.name)) continue
      for (const exe of ['mvn.bat', 'mvn.cmd']) {
        const candidate = win32.join(parentDir, entry.name, 'bin', exe)
        if (await pathExists(candidate)) return candidate
      }
    }
  }

  return findExecutableInPath(['mvn.bat', 'mvn.cmd'], [], env)
}

async function detectJrebelJar(env = process.env) {
  if (env.JREBEL_JAR && await pathExists(env.JREBEL_JAR)) {
    return env.JREBEL_JAR
  }
  const pluginEntries = await readDirsSafe('D:\\eclipse4.9\\plugins')
  for (const entry of pluginEntries) {
    if (!entry.isDirectory() || !entry.name.startsWith('org.zeroturnaround.eclipse.embedder_')) continue
    const candidate = win32.join('D:\\eclipse4.9\\plugins', entry.name, 'jrebel', 'jrebel.jar')
    if (await pathExists(candidate)) return candidate
  }
  return ''
}

function getCommonFrontendBinDirs(env = process.env) {
  const appData = env.APPDATA || join(homedir(), 'AppData', 'Roaming')
  const localAppData = env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local')
  return [
    env.NVM_SYMLINK,
    'C:\\Program Files\\nodejs',
    'D:\\Develop\\nodejs',
    join(appData, 'npm'),
    join(localAppData, 'pnpm'),
  ].filter(Boolean)
}

export async function detectMachineEnvironment({ forceRefresh = false, env = process.env, launcherOverride = '' } = {}) {
  const now = Date.now()
  const envKey = [
    env.PATH || '',
    env.Path || '',
    env.JAVA_HOME || '',
    env.JAVA21_HOME || '',
    env.F10_GRADLE_BIN || '',
    env.GRADLE_HOME || '',
    env.MAVEN_HOME || '',
    env.M2_HOME || '',
    env.JREBEL_JAR || '',
    launcherOverride || '',
  ].join('|')

  if (!forceRefresh && machineDetectCache.value && machineDetectCache.envKey === envKey && now - machineDetectCache.scannedAt < MACHINE_DETECT_TTL_MS) {
    return machineDetectCache.value
  }

  const f10GradleLauncher = await detectF10GradleLauncher(env)
  const effectiveLauncher = launcherOverride || f10GradleLauncher
  const launcherJavaCandidate = effectiveLauncher ? await extractJavaHomeFromLauncher(effectiveLauncher) : ''

  const [f10JavaInfo, f9JavaInfo, f9MavenBin, f9JrebelJar, pnpmBin, npmBin, yarnBin] = await Promise.all([
    findJdkByMajor(21, [launcherJavaCandidate, env.JAVA21_HOME], env),
    findJdkByMajor(8, [env.F9_JAVA_HOME], env),
    detectMavenBin(env),
    detectJrebelJar(env),
    findExecutableInPath(['pnpm.cmd', 'pnpm.exe'], getCommonFrontendBinDirs(env), env),
    findExecutableInPath(['npm.cmd', 'npm.exe'], getCommonFrontendBinDirs(env), env),
    findExecutableInPath(['yarn.cmd', 'yarn.exe'], getCommonFrontendBinDirs(env), env),
  ])

  let f9MavenSettings = ''
  if (f9MavenBin) {
    const confSettings = win32.join(win32.dirname(win32.dirname(f9MavenBin)), 'conf', 'settings.xml')
    if (await pathExists(confSettings)) f9MavenSettings = confSettings
  }
  if (!f9MavenSettings) {
    const userM2Settings = join(homedir(), '.m2', 'settings.xml')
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

  machineDetectCache = { scannedAt: Date.now(), envKey, value }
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
    const info = await inspectJavaHome(manualValue)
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
    const ok = await pathExists(manualValue)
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
    f9Jrebel,
    fePnpm,
    feNpm,
    feYarn,
  ] = await Promise.all([
    resolveLauncherEntry(norm.f10.gradleLauncher, detected.f10.gradleLauncher, { label: 'F10 Gradle 启动脚本', env }),
    resolveJavaEntry(norm.f10.javaHome, detected.f10.javaHome, 21, detected.f10.javaVersion),
    resolveJavaEntry(norm.f9.javaHome, detected.f9.javaHome, 8, detected.f9.javaVersion),
    resolveLauncherEntry(norm.f9.mavenBin, detected.f9.mavenBin, { label: 'Maven (mvn.bat)', env }),
    resolveOptionalFileEntry(norm.f9.mavenSettings, detected.f9.mavenSettings, 'Maven settings.xml'),
    resolveOptionalFileEntry(norm.f9.jrebelJar, detected.f9.jrebelJar, 'jrebel.jar'),
    resolveLauncherEntry(norm.frontend.pnpmBin, detected.frontend.pnpmBin, { label: 'pnpm.cmd', env }),
    resolveLauncherEntry(norm.frontend.npmBin, detected.frontend.npmBin, { label: 'npm.cmd', env }),
    resolveLauncherEntry(norm.frontend.yarnBin, detected.frontend.yarnBin, { label: 'yarn.cmd', env }),
  ])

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

  async function save(nextSettings, { validate = true } = {}) {
    const normalized = validate
      ? await validateSettingsBeforeSave(nextSettings, { env })
      : normalizeSettings(nextSettings)
    cache = normalized
    await mkdir(dirname(filePath), { recursive: true })
    await writeFile(filePath, JSON.stringify(normalized, null, 2), 'utf8')
    return normalized
  }

  async function inspect({ forceRefresh = false } = {}) {
    const settings = await load()
    return inspectEffectiveEnvironment(settings, { forceRefresh, env })
  }

  function clearCache() {
    cache = null
    machineDetectCache = { scannedAt: 0, envKey: '', value: null }
  }

  return {
    filePath,
    load,
    save,
    inspect,
    clearCache,
  }
}
