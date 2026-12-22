import { DEFAULT_DEBUG_PORT } from './settings.js'

const validPort = value => Number.isInteger(value) && value >= 1 && value <= 65535
const syncModes = ['reactor', 'parallel', 'legacy']

// 仅产生 runner 的覆盖参数。工程与 .devflow、本机设置、自动探测仍由 project 和 runner 解析。
export function resolveLaunchOptions({ project, action, request = {}, appPrefs = {}, group, runtime,
  defaultDebugPort = DEFAULT_DEBUG_PORT, source }) {
  const mcp = action === 'mcp-prepare' || source === 'mcp'
  const restart = action === 'restart' && !mcp
  const prefs = restart ? {} : appPrefs
  const options = {}
  if (project.framework === 'frontend' || request.target === 'frontend') {
    if (request.port != null) options.port = request.port
    else {
      const port = request.frontendPort ?? prefs.frontendPort
      const locked = request.customFrontendPort ?? (request.frontendPort != null || prefs.customFrontendPort)
      if (locked && validPort(port)) options.port = port
    }
    return options
  }

  const build = ['hot-compile', 'sync-modules', 'clean-modules'].includes(action)
  const savedProfile = project.profiles?.includes(prefs.startupProfile) ? prefs.startupProfile : undefined
  const runningProfile = build && runtime?.active ? runtime.selectedProfile ?? runtime.profile : undefined
  const profile = request.profile ?? runningProfile ?? savedProfile
  if (profile !== undefined) options.profile = profile
  if (request.gradleLauncher) options.gradleLauncher = request.gradleLauncher
  if (!build) {
    const debug = action === 'debug' ? true : request.debug ?? request.debugEnabled ?? prefs.debugEnabled
    if (typeof debug === 'boolean') options.debug = debug
    if (!restart || typeof request.debugSuspend === 'boolean') {
      options.debugSuspend = mcp ? false : request.debugSuspend ?? (action === 'debug')
    }
    if (request.debugPort != null || request.customDebugPort != null || (!restart && (debug || prefs.customDebugPort != null))) {
      const port = request.debugPort ?? prefs.debugPort
      const locked = request.customDebugPort ?? (request.debugPort != null || prefs.customDebugPort)
      options.debugPort = locked && validPort(port) ? port : defaultDebugPort
      options.autoDebugPort = request.autoDebugPort ?? !(locked && validPort(port))
      if (request.debugPort != null && request.customDebugPort !== false) options.debugPort = request.debugPort
    } else if (typeof request.autoDebugPort === 'boolean') options.autoDebugPort = request.autoDebugPort
  }
  if (project.framework === 'f9') {
    const defaults = restart ? {} : group?.f9 || {}
    for (const key of ['javaHome', 'mavenBin', 'mavenSettings', 'jrebelJar']) {
      const value = [request[key], prefs[key], defaults[key]].find(item => typeof item === 'string' && item.trim())
      if (value) options[key] = value
    }
    const memory = request.jvmMemoryOptions ?? prefs.jvmMemoryOptions ?? (defaults.jvmMemoryOptions || undefined)
    if (memory !== undefined) options.jvmMemoryOptions = memory
    const mode = [request.moduleSyncMode, prefs.moduleSyncMode, defaults.moduleSyncMode].find(item => syncModes.includes(item))
    if (mode) options.moduleSyncMode = mode
    for (const key of ['syncModules', 'jrebel']) {
      const value = request[key] ?? prefs[key] ?? defaults[key]
      if (typeof value === 'boolean') options[key] = value
    }
    if (request.updateSnapshots === true) options.updateSnapshots = true
    if (request.skipJars !== undefined) options.skipJars = request.skipJars
    if (action === 'clean-modules') options.expectedModules = request.expectedModules
  }
  if (mcp) options.syncModules ??= true
  return options
}
