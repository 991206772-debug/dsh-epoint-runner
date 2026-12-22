import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { DEFAULT_DEBUG_PORT, groupKey, validateGroup } from './settings.js'
import { validateJvmMemoryOptions } from './maven-env.js'

const tools = ['javaHome', 'mavenBin', 'mavenSettings', 'jrebelJar']
const f9 = [...tools, 'jvmMemoryOptions', 'syncModules', 'moduleSyncMode', 'jrebel']
const backend = ['debugEnabled', 'customDebugPort', 'debugPort', 'startupProfile']
const frontend = ['customFrontendPort', 'frontendPort']
const fields = [...backend, ...frontend, ...f9, 'customVisitPath']
const isObject = value => value && typeof value === 'object' && !Array.isArray(value)

function visitPath(text, project) {
  if (!text) return ''
  const origin = URL.parse(project?.url)?.origin
  const url = URL.parse(text, origin || 'http://localhost')
  if (!url || text.includes('\\') || text.startsWith('//') || url.pathname.startsWith('//')
    || !['http:', 'https:'].includes(url.protocol) || url.username || url.password
    || url.origin !== (origin || 'http://localhost') || (!origin && /^[\w+.-]+:/.test(text))
    || [...url.searchParams.keys()].some(key => /password|passwd|token|secret|authorization|^pwd$/i.test(key))) {
    throw new Error('访问入口请填写不含凭据的应用内路径')
  }
  return url.pathname + url.search + url.hash
}

async function normalizeField(key, value, { project, validate, env, javaHome, legacy }) {
  if (value == null) return undefined
  if (project && ((f9.includes(key) && project.framework !== 'f9')
    || (backend.includes(key) && project.framework === 'frontend')
    || (frontend.includes(key) && project.framework !== 'frontend' && !project.frontend))) {
    throw new Error('当前应用不支持 ' + key)
  }
  if (key === 'frontendPort' || key === 'debugPort') {
    if (!Number.isInteger(value) || value < 1 || value > 65535) throw new Error(key + ' 必须是 1 到 65535 的整数')
    return value
  }
  if (['debugEnabled', 'customDebugPort', 'customFrontendPort', 'syncModules', 'jrebel'].includes(key)) {
    if (typeof value !== 'boolean') throw new Error(key + ' 必须是布尔值')
    return value
  }
  if (typeof value !== 'string' || /[\x00-\x1f]/.test(value)) throw new Error(key + ' 必须是不含换行符的文本')
  const text = value.trim()
  if (key === 'startupProfile') {
    if (text && project && !project.profiles?.includes(text)) throw new Error('工程中不存在此 Profile')
    return text
  }
  if (key === 'moduleSyncMode') {
    if (!['reactor', 'parallel', 'legacy'].includes(text)) throw new Error('模块同步模式无效')
    return text
  }
  if (key === 'customVisitPath') return visitPath(text, project)
  if (key === 'jvmMemoryOptions') return validateJvmMemoryOptions(text, javaHome)
  const path = text.replace(/^"(.*)"$/, '$1').trim()
  if (!path) return undefined
  const override = { [key]: path }
  if (validate) await validateGroup({ f9: override }, env, { runVersionProbe: !legacy })
  return override[key]
}

export function createAppPrefsStore({ filePath, env = process.env, validate = true, settingsStore } = {}) {
  let snapshot
  let loading
  let writes = Promise.resolve()

  function load() {
    if (snapshot) return Promise.resolve(snapshot)
    loading ??= readFile(filePath, 'utf8').then(raw => {
      const data = JSON.parse(raw)
      if (data?.version !== 1 || !isObject(data.apps)) throw new Error('应用偏好文件格式无效')
      const apps = {}
      for (const [key, record] of Object.entries(data.apps)) {
        if (!record?.directory || groupKey(record.directory) !== key || !Number.isSafeInteger(record.revision)) {
          throw new Error('应用偏好记录无效')
        }
        const prefs = Object.fromEntries(fields.filter(field => Object.hasOwn(record, field)).map(field => [field, record[field]]))
        apps[key] = Object.freeze({ directory: record.directory, revision: record.revision, ...prefs })
      }
      return apps
    }).catch(error => {
      if (error.code !== 'ENOENT') throw error
      return {}
    }).then(apps => snapshot = Object.freeze({ version: 1, apps: Object.freeze(apps) }))
      .finally(() => { loading = null })
    return loading
  }

  async function get(directory) {
    return (await load()).apps[groupKey(directory)]
  }

  async function getScoped(projects) {
    const { apps } = await load()
    return Object.fromEntries(projects.map(({ directory }) => [directory, apps[groupKey(directory)]]).filter(([, value]) => value))
  }

  // 读取最新版本、合并和替换文件在同一队列内，失败不发布草稿，也不阻断后续写入。
  function enqueue(operation) {
    const result = writes.then(async () => {
      const { apps } = await load()
      const next = { ...apps }
      const value = await operation(next)
      if (Object.keys(next).some(key => next[key] !== apps[key])) {
        const data = Object.freeze({ version: 1, apps: Object.freeze(next) })
        const temp = filePath + '.' + randomUUID() + '.tmp'
        await mkdir(dirname(filePath), { recursive: true })
        try {
          await writeFile(temp, JSON.stringify(data, null, 2), { flag: 'wx', mode: 0o600 })
          await rename(temp, filePath)
          snapshot = data
        } catch (error) {
          await unlink(temp).catch(() => {})
          throw error
        }
      }
      return value
    })
    writes = result.catch(() => {})
    return result
  }

  async function merge(apps, directory, patch, options, errors) {
    const key = groupKey(directory)
    if (!key || !isObject(patch)) throw new Error('应用目录或偏好内容无效')
    if (Object.hasOwn(patch, 'profile') && !Object.hasOwn(patch, 'startupProfile')) {
      patch = { ...patch, startupProfile: patch.profile }
    }
    const current = apps[key]
    const revision = current?.revision ?? 0
    const expected = options.expectedRevision ?? options.revision
    if (expected !== undefined && (!Number.isSafeInteger(expected) || expected < 0)) throw new Error('应用偏好版本无效')
    if (expected !== undefined && expected !== revision) {
      throw Object.assign(new Error('应用偏好已被其他面板修改，请刷新后再保存'), { status: 409 })
    }
    const next = { directory, revision, ...current }
    let changed = false
    for (const field of fields) {
      if (!Object.hasOwn(patch, field) || (errors && Object.hasOwn(next, field))) continue
      let value = patch[field]
      if (errors && value === '' && field !== 'jvmMemoryOptions') continue
      try {
        value = await normalizeField(field, value, { project: options.project, validate: options.validate ?? validate,
          env, javaHome: next.javaHome || options.project?.maven?.toolchain?.javaHome, legacy: Boolean(errors) })
        if (value === next[field]) continue
        if (value === undefined) delete next[field]
        else next[field] = value
        changed = true
      } catch (error) {
        if (!errors) throw error
        errors.push({ directory, field, message: error.message })
      }
    }
    if (!changed) return current || next
    next.revision++
    apps[key] = Object.freeze(next)
    return next
  }

  // 省略字段保持原值。null 和显式 undefined 清除覆盖，空 JVM 字符串则覆盖组内存参数。
  function patch(directory, fields, options = {}) {
    return enqueue(apps => merge(apps, directory, fields, options))
  }

  function importLegacy({ projectPrefs = {}, f9Defaults = {} }, options = {}) {
    return enqueue(async apps => {
      const imported = [], skipped = [], errors = []
      const scope = new Map((options.projects || []).map(project => [groupKey(project.directory), project]))
      for (const [dir, source] of Object.entries(projectPrefs)) {
        let project
        try {
          project = scope.get(groupKey(dir))
          if (project) await options.checkLocation?.(project)
        } catch {
          project = null
        }
        if (!project) {
          skipped.push(dir)
          continue
        }
        const { directory } = project
        if (!isObject(source)) {
          errors.push({ directory, message: '应用偏好内容无效' })
          continue
        }
        const prefs = { ...source }
        for (const [port, lock, fallback] of [['debugPort', 'customDebugPort', options.defaultDebugPort ?? DEFAULT_DEBUG_PORT],
          ['frontendPort', 'customFrontendPort', project.port]]) {
          if (typeof prefs[port] === 'string' && /^\d+$/.test(prefs[port])) prefs[port] = Number(prefs[port])
          if (Number.isInteger(prefs[port]) && prefs[port] > 0 && prefs[port] <= 65535 && prefs[lock] === undefined) {
            prefs[lock] = prefs[port] !== fallback
          }
        }
        const key = groupKey(directory)
        const before = apps[key]
        await merge(apps, directory, prefs, { project, validate: options.validate }, errors)
        if (before !== apps[key]) imported.push(directory)
        else skipped.push(directory)
      }
      if (settingsStore && isObject(f9Defaults)) {
        const current = await settingsStore.load()
        const defaults = {}
        for (const field of tools) {
          if (current.f9[field] || !f9Defaults[field]) continue
          try {
            defaults[field] = await normalizeField(field, f9Defaults[field], { env, validate: true, legacy: true })
          } catch (error) {
            errors.push({ field, message: error.message })
          }
        }
        if (await settingsStore.fillF9Defaults(defaults)) options.onSettingsChanged?.()
      }
      return { imported, skipped, errors }
    })
  }

  return { load, get, getScoped, patch, importLegacy }
}
