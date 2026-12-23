import { win32 } from 'node:path'
import { javaArchitecture, resolveJrebelJvmOption } from './jrebel.js'

export const DEFAULT_DEBUG_PORT = 5005
const MIB = 1024 ** 2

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

export function mavenJvmOptions(env, baseEnv = process.env) {
  // HotSpot 8 reads JAVA_TOOL_OPTIONS before the JVM arguments and _JAVA_OPTIONS after them.
  return [
    ...jvmArguments(env.JAVA_TOOL_OPTIONS ?? baseEnv.JAVA_TOOL_OPTIONS, true),
    ...jvmArguments(env.MAVEN_OPTS),
    ...jvmArguments(env._JAVA_OPTIONS ?? baseEnv._JAVA_OPTIONS, true),
  ]
}

export function readJvmMemorySizes(args) {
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

export function validateJvmMemoryOptions(value, javaHome, baseEnv) {
  const normalized = normalizeJvmMemoryOptions(value)
  if (normalized) buildMavenEnv({ javaHome, jvmMemoryOptions: normalized, baseEnv })
  return normalized
}

export function buildMavenEnv({
  baseEnv = process.env,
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
    const currentPath = baseEnv.Path || baseEnv.PATH || ''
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
  const opts = jvmArguments(baseEnv.MAVEN_OPTS).filter(argument => keepArgument(argument))
  opts.push(...memoryOptions)
  const existingOpts = opts.join(' ')
  for (const key of ['JAVA_TOOL_OPTIONS', 'JDK_JAVA_OPTIONS', '_JAVA_OPTIONS']) {
    const inherited = jvmArguments(baseEnv[key], true)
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
    const effectiveOptions = mavenJvmOptions(env, baseEnv)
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
