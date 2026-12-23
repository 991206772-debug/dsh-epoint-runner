import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

// 统一归一化模块键：正斜杠、去首尾斜杠、去 ./、小写；根应用用 '.' 表示。
function normalizeModuleKey(value) {
  const key = String(value ?? '').trim().replace(/\\/g, '/')
    .replace(/^\.\/+/, '').replace(/^\/+|\/+$/g, '').toLowerCase()
  return key || '.'
}

function normalizeAbsolute(value) {
  return String(value ?? '').trim().replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
}

// 计算应用相对工作区根的归一化模块路径，工作区根应用返回 '.'。
export function relativeModuleKey(directory, workspaceRoot) {
  const dir = normalizeAbsolute(directory)
  const root = normalizeAbsolute(workspaceRoot)
  if (root && dir === root) return '.'
  if (root && dir && dir.startsWith(root + '/')) return dir.slice(root.length + 1)
  const parts = dir.split('/').filter(Boolean)
  return parts.length ? parts[parts.length - 1] : '.'
}

// 依据一份已解析的本机配置判定是否允许自动重启；无法判定时返回 undefined 以便继续查看上层配置。
// 优先级：完整相对路径精确匹配 → 末段模块名匹配 → 顶层 local.e2e 回退。
export function resolveAllowAutoRestart(local, { directory, workspaceRoot } = {}) {
  const apps = local?.e2eApps
  if (apps && typeof apps === 'object' && !Array.isArray(apps)) {
    const moduleKey = relativeModuleKey(directory, workspaceRoot)
    const entries = Object.entries(apps).map(([key, value]) => ({ key: normalizeModuleKey(key), value }))
    const exact = entries.find(entry => entry.key === moduleKey)
    if (exact) return exact.value?.allowAutoRestart === true
    if (moduleKey !== '.') {
      if (moduleKey.includes('/')) {
        const segment = moduleKey.split('/').pop()
        const plain = entries.find(entry => !entry.key.includes('/') && entry.key === segment)
        if (plain) return plain.value?.allowAutoRestart === true
      } else {
        const suffixMatches = entries.filter(entry => entry.key.endsWith('/' + moduleKey))
        if (suffixMatches.length === 1) return suffixMatches[0].value?.allowAutoRestart === true
      }
    }
  }
  if (local?.e2e) return local.e2e.allowAutoRestart === true
  return undefined
}

async function readLocal(directory) {
  return readFile(join(directory, '.devflow', 'local.json'), 'utf8')
    .then(raw => JSON.parse(raw.replace(/^\uFEFF/, '')))
    .catch(error => {
      if (error?.code === 'ENOENT') return null
      throw new Error('无法读取项目的本机验收配置。')
    })
}

// 从应用目录与工作区根目录的 .devflow/local.json，以及 DEVFLOW_CONFIG_HOME 的 projects/<projectId>.json
// 依次读取本机配置，返回是否允许自动重启。父级目录（工作区之外）不参与判定。
export async function resolveProjectAllowRestart(project, { env = process.env } = {}) {
  const dirs = [...new Set([project.directory, project.workspaceRoot].filter(Boolean))]
  const scope = { directory: project.directory, workspaceRoot: project.workspaceRoot || project.directory }
  for (const directory of dirs) {
    const decision = resolveAllowAutoRestart(await readLocal(directory), scope)
    if (decision !== undefined) return decision
  }
  const configHome = env.DEVFLOW_CONFIG_HOME?.trim()
  if (configHome) {
    for (const directory of dirs) {
      for (const rel of [['.devflow', 'config.json'], ['devflow.json']]) {
        const cfg = await readFile(join(directory, ...rel), 'utf8')
          .then(raw => JSON.parse(raw.replace(/^\uFEFF/, '')))
          .catch(() => null)
        const projectId = typeof cfg?.projectId === 'string' ? cfg.projectId.trim() : ''
        if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(projectId)) continue
        const local = await readFile(join(configHome, 'projects', `${projectId}.json`), 'utf8')
          .then(raw => JSON.parse(raw.replace(/^\uFEFF/, '')))
          .catch(error => {
            if (error?.code === 'ENOENT') return null
            throw new Error('无法读取项目的本机验收配置。')
          })
        const decision = resolveAllowAutoRestart(local, scope)
        if (decision !== undefined) return decision
      }
    }
  }
  return false
}
