import { execFile } from 'node:child_process'
import { readFile, readdir } from 'node:fs/promises'
import { join, parse } from 'node:path'
import { promisify } from 'node:util'
import { parseProperties } from './config.js'

// 只根据明确指向本机服务的地址给出候选。表单、回调和 SDK 的普通业务链接可能指向下游。
async function localServices(project) {
  const dir = join(project.directory, 'src', 'main', 'resources')
  const result = []
  for (const file of ['epointframe.properties', 'application.properties', 'EpointSSOClient.properties']) {
    const props = parseProperties(await readFile(join(dir, file), 'utf8').catch(() => ''))
    for (const [key, value] of Object.entries(props)) {
      if (file === 'epointframe.properties' && key !== 'SOAAddress') continue
      if (file === 'application.properties' && !/service$/i.test(key)) continue
      const sso = file === 'EpointSSOClient.properties'
      if (sso && (!/(?:sso|server)/i.test(key) || /(?:client|local|callback|redirect|return|logout)/i.test(key)
        || !/^http:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?=[:/?#]|$)/i.test(value))) continue
      if (!URL.canParse(value)) continue
      const url = new URL(value)
      if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) || url.protocol !== 'http:') continue
      if (url.username || url.password) continue
      result.push({ key: sso ? 'EpointSSOClient:' + key : key, path: url.pathname, port: Number(url.port || 80) })
    }
  }
  return result
}

async function nginxFolders(parent) {
  const entries = await readdir(parent, { withFileTypes: true }).catch(() => [])
  return entries.filter(item => item.isDirectory() && /^nginx(?:[-_. ]|$)/i.test(item.name))
    .slice(0, 8).map(item => join(parent, item.name))
}

// 环境变量优先。便携版只在工作区所在盘根的 nginx 目录及其同名子目录查找，并校验正在运行的主进程。
async function localProxyConfig(directory) {
  const read = path => readFile(path, 'utf8').catch(() => '')
  if (process.env.NGINX_CONF) return read(process.env.NGINX_CONF)
  if (process.env.NGINX_HOME) return read(join(process.env.NGINX_HOME, 'conf', 'nginx.conf'))
  if (process.platform !== 'win32') return ''
  const roots = await nginxFolders(parse(directory).root)
  const dirs = roots.concat((await Promise.all(roots.map(nginxFolders))).flat())
  const candidates = await Promise.all(dirs.map(async dir => ({
    dir, pid: (await read(join(dir, 'logs', 'nginx.pid'))).trim(),
  })))
  if (!candidates.some(item => /^\d+$/.test(item.pid))) return ''
  const running = await promisify(execFile)('tasklist.exe', ['/FI', 'IMAGENAME eq nginx.exe', '/FO', 'CSV', '/NH'],
    { windowsHide: true, timeout: 2500 }).catch(() => null)
  const pids = new Set(Array.from(running?.stdout.matchAll(/^"nginx\.exe","(\d+)"/gim) || [], m => m[1]))
  const active = candidates.filter(item => pids.has(item.pid))
  return active.length === 1 ? read(join(active[0].dir, 'conf', 'nginx.conf')) : ''
}

// 只认能唯一定位的普通本地反代。动态 proxy_pass、正则路由等仍须依赖接口探测。
function forwardedPort(config, service) {
  const text = config.replace(/#[^\r\n]*/g, '')
  const ports = new Set()
  for (const block of text.matchAll(/\bserver\s*\{((?:[^{}]|\{[^{}]*\})*)\}/g)) {
    const listens = [...block[1].matchAll(/\blisten\s+(?:[\w.]+:)?(\d+)\b/g)]
    if (!(listens.length ? listens.some(m => Number(m[1]) === service.port) : service.port === 80)) continue
    const routes = [...block[1].matchAll(/\blocation\s+(?:\^~\s+)?(\/[^\s{]*)\s*\{([^{}]*)\}/g)]
      .filter(m => service.path.startsWith(m[1])).sort((a, b) => b[1].length - a[1].length)
    const target = routes[0]?.[2].match(/\bproxy_pass\s+http:\/\/([\w.:-]+)(?=\/|;)/i)?.[1]
    if (!target) continue
    const upstream = [...text.matchAll(/\bupstream\s+([\w.-]+)\s*\{([^{}]*)\}/g)].find(m => m[1] === target)
    const backends = upstream ? [...upstream[2].matchAll(/\bserver\s+([^\s;]+)/g)].map(m => m[1]) : [target]
    for (const backend of backends) {
      const port = backend.match(/^(?:localhost|127\.0\.0\.1):(\d+)$/i)?.[1]
      if (!port) return null
      ports.add(Number(port))
    }
  }
  return ports.size === 1 ? [...ports][0] : null
}

function refersTo(service, app) {
  const path = app.contextPath?.replace(/\/$/, '')
  return path && (service.path === path || service.path.startsWith(path + '/'))
}

function mismatch(service, app, config) {
  if (service.port === app.port) return ''
  const port = forwardedPort(config, service)
  return port && port !== app.port ? '本机代理转到 ' + port + '，应用端口为 ' + app.port : ''
}

// 扫描时先保留有歧义的引用，等工作区分组确定后再匹配，不向面板返回地址。
const ambiguousRefs = new WeakMap()

export async function attachF9StartupHints(projects, { config, unresolvedOnly = false } = {}) {
  if (projects.length < 2) return
  const refs = unresolvedOnly ? projects.map(app => ambiguousRefs.get(app) || []) : await Promise.all(projects.map(localServices))
  for (const [i, consumer] of projects.entries()) {
    const hints = new Map(unresolvedOnly ? consumer.startupHints?.map(hint => [hint.directory, hint]) : [])
    const ambiguous = []
    for (const ref of refs[i]) {
      const matches = projects.filter(app => refersTo(ref, app))
      if (matches.length > 1 && new Set(matches.map(app => app.contextPath.replace(/\/$/, ''))).size === 1) {
        ambiguous.push(ref)
      }
      if (matches.length !== 1 || matches[0] === consumer) continue
      const app = matches[0]
      if (ref.port !== app.port) config ??= await localProxyConfig(consumer.directory)
      const warning = mismatch(ref, app, config)
      if (warning || !hints.has(app.directory)) hints.set(app.directory, {
        directory: app.directory, reason: ref.key, ...(warning ? { warning } : {}),
      })
    }
    if (!unresolvedOnly) ambiguousRefs.set(consumer, ambiguous)
    if (hints.size) consumer.startupHints = [...hints.values()]
  }
}

export async function verifyF9Route(consumer, dependency, { config } = {}) {
  for (const ref of await localServices(consumer)) {
    if (!refersTo(ref, dependency) || ref.port === dependency.port) continue
    config ??= await localProxyConfig(consumer.directory)
    const warning = mismatch(ref, dependency, config)
    if (warning) throw new Error(consumer.name + ' 访问 ' + dependency.name + ' 时' + warning +
      '。请核对 nginx.conf 的 ' + dependency.contextPath + ' 转发端口或项目配置后重试。')
  }
}
