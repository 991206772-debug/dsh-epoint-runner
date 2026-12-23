import { execFile } from 'node:child_process'
import { access, realpath } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, normalize } from 'node:path'
import { promisify } from 'node:util'

const execute = promisify(execFile)
const launchKeys = ['JAVA_HOME', 'JAVA_HOME_8', 'JAVA21_HOME', 'JDK_HOME', 'JAVA_TOOL_OPTIONS', '_JAVA_OPTIONS',
  'JDK_JAVA_OPTIONS', 'MAVEN_OPTS', 'MAVEN_ARGS', 'MAVEN_CONFIG', 'M2_HOME', 'MAVEN_HOME', 'GRADLE_USER_HOME',
  'GRADLE_OPTS', 'GRADLE_HOME', 'NVM_HOME', 'NVM_SYMLINK', 'PNPM_HOME', 'NODE_OPTIONS', 'NODE_PATH']

export function standaloneEnv(env, node) {
  const clean = { ...env }
  const entries = (env.Path || env.PATH || '').split(';').map(dir => dir.trim().replace(/^"|"$/g, ''))
  for (const key of Object.keys(clean)) {
    if (/^(?:path|electron_.*|dsh_.*|node_channel_.*|node_unique_id)$/i.test(key)) delete clean[key]
  }
  clean.PATH = [...new Set([...entries, node && dirname(node)].filter(dir =>
    dir && isAbsolute(dir) && !/[\\/]resources[\\/]runtime[\\/]bin[\\/]?$/i.test(dir)))].join(';')
  return clean
}

export function launchEnvironment(env, node) {
  const clean = standaloneEnv(env, node)
  return Object.fromEntries(['PATH', ...launchKeys].map(key => [key, clean[key] ?? null]))
}

export function mergeEnvironment(values) {
  const env = standaloneEnv(process.env, process.execPath)
  for (const key of ['PATH', ...launchKeys]) {
    if (values?.[key] === null) delete env[key]
    else if (typeof values?.[key] === 'string') env[key] = values[key]
  }
  return env
}

export async function resolveRuntime(manual, env = process.env) {
  const clean = standaloneEnv(env)
  const dirs = [...clean.PATH.split(';'), env.NVM_SYMLINK,
    env.ProgramFiles && join(env.ProgramFiles, 'nodejs'),
    env.LOCALAPPDATA && join(env.LOCALAPPDATA, 'Programs', 'nodejs')].filter(dir => dir && isAbsolute(dir))
  const candidates = manual ? [manual] : dirs.map(dir => join(dir, 'node.exe'))
  let pwsh
  const alias = env.LOCALAPPDATA && join(env.LOCALAPPDATA, 'Microsoft', 'WindowsApps')
  for (const dir of [alias, ...dirs].filter(Boolean)) {
    const file = join(dir, 'pwsh.exe')
    if (await access(file).then(() => true, () => false)) { pwsh = file; break }
  }
  if (!pwsh) return { message: '未找到 pwsh，请在 PATH 中配置 PowerShell 7。' }
  for (const candidate of new Set(candidates)) {
    if (!isAbsolute(candidate) || basename(candidate).toLowerCase() !== 'node.exe') continue
    try {
      const file = await realpath(candidate)
      if (basename(file).toLowerCase() !== 'node.exe' || normalize(file).toLowerCase() === env.DSH_DESKTOP_NODE_EXECUTABLE?.toLowerCase()) continue
      const { stdout } = await execute(file, ['-p', 'JSON.stringify([process.execPath,process.versions.node,!!process.versions.electron])'], {
        windowsHide: true, timeout: 3000, env: { ...clean, NODE_OPTIONS: '' },
      })
      const [actual, version, electron] = JSON.parse(stdout)
      if (!electron && Number(version.split('.')[0]) >= 22 && (await realpath(actual)).toLowerCase() === file.toLowerCase()) {
        return { node: file, version, pwsh }
      }
    } catch { /* missing, too old or not an independent Node executable */ }
  }
  return { message: '未找到独立 Node.js 22 或更高版本，请在「全局配置 → 通用默认偏好」填写 node.exe 路径。' }
}
