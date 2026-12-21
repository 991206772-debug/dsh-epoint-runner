import { request } from 'node:http'
import { setTimeout as delay } from 'node:timers/promises'
import { aborted } from 'node:util'
import { normalizeSkipJars } from './f9-speed.js'
import { verifyF9Route } from './f9-routing.js'

function normalizeProbe(value, port) {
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

// 固定访问本机，无凭据。仅默认首页检查可跟随同端口、同应用的少量跳转。
export async function checkF9Ready(project, probe, signal) {
  const context = project.contextPath.replace(/\/+$/, '')
  const firstPath = probe ? context + probe.path : project.contextPath
  function visit(port, path, redirects = 0) {
    return new Promise(resolve => {
      const req = request({
        host: '127.0.0.1', port, path, method: probe?.method || 'GET',
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(3000)]) : AbortSignal.timeout(3000),
        headers: probe?.method === 'POST' ? { 'content-type': 'application/json' } : {},
      }, res => {
        res.on('error', () => resolve(false))
        const { statusCode: code, headers } = res
        if (!probe && [301, 302, 303, 307, 308].includes(code) && redirects < 2 && headers.location) {
          res.destroy()
          const target = URL.parse(headers.location, 'http://127.0.0.1:' + port + path)
          if (target?.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(target.hostname)
            && !target.username && !target.password && Number(target.port || 80) === port
            && (target.pathname === context || target.pathname.startsWith(context + '/'))) {
            return resolve(visit(port, target.pathname + target.search, redirects + 1))
          }
          return resolve(false)
        }
        const ok = code >= 200 && code < 300
        if (!ok || !probe) {
          res.destroy()
          return resolve(ok)
        }
        let body = ''
        res.setEncoding('utf8')
        res.on('data', chunk => {
          body += chunk
          if (body.length > 65536) {
            resolve(false)
            res.destroy()
          }
        })
        res.on('end', () => resolve(body.includes(probe.expect)))
      })
      req.on('error', () => resolve(false))
      req.end(probe?.method === 'POST' ? '{}' : undefined)
    })
  }
  return await visit(project.port, firstPath) && (!probe?.proxyPort || await visit(probe.proxyPort, firstPath))
}

const workspaceKey = project => String(project.workspaceRoot || project.workspaceId || project.groupPath || '')
  .toLowerCase().replaceAll('/', '\\').replace(/\\+$/, '')

function dependencyOptions(source = {}) {
  if (!source || typeof source !== 'object' || Array.isArray(source)) throw new Error('前置应用启动选项无效')
  const result = { debugSuspend: false }
  for (const key of ['profile', 'javaHome', 'mavenBin', 'mavenSettings', 'jrebelJar', 'jvmMemoryOptions']) {
    if (typeof source[key] === 'string') result[key] = source[key]
  }
  for (const key of ['debug', 'autoDebugPort', 'syncModules', 'jrebel']) {
    if (typeof source[key] === 'boolean') result[key] = source[key]
  }
  if (Number.isInteger(source.debugPort)) result.debugPort = source.debugPort
  if (['reactor', 'parallel', 'legacy'].includes(source.moduleSyncMode)) result.moduleSyncMode = source.moduleSyncMode
  return result
}

// 只信任当前工作区扫描出的应用，端口、上下文和归属都不使用请求传入的值。
function buildGraph({ project, entries, projects, options, restart }) {
  if (!Array.isArray(entries) || !entries.length || entries.length > projects.length) {
    throw new Error('启动依赖为空、重复或超出工作区范围')
  }
  const scope = new Map(projects.map(item => [item.directory, item]))
  const workspace = workspaceKey(scope.get(project.directory) || {})
  const nodes = new Map()
  for (const entry of entries) {
    const app = scope.get(entry?.directory)
    if (!app || app.framework !== 'f9' || !workspace || workspaceKey(app) !== workspace) {
      throw new Error('启动依赖中含有当前工作区以外的应用或非 F9 应用')
    }
    if (nodes.has(app.directory)) throw new Error('启动清单中重复配置了 ' + app.name)
    if (!Array.isArray(entry.dependsOn)) throw new Error('请检查 ' + app.name + ' 的启动依赖')
    const isTarget = app.directory === project.directory
    nodes.set(app.directory, {
      app, entry, restart: isTarget && restart,
      options: isTarget ? { ...options } : dependencyOptions(entry.options),
    })
  }
  const visited = new Set()
  const path = new Set()
  function visit(dir) {
    const node = nodes.get(dir)
    if (!node) throw new Error('启动清单缺少应用，请刷新并重新选择启动依赖')
    if (path.has(dir)) throw new Error('启动依赖存在循环：' + [...path, dir].map(d => nodes.get(d).app.name).join(' → '))
    if (visited.has(dir)) return node
    path.add(dir)
    node.children = [...new Set(node.entry.dependsOn)].map(visit)
    path.delete(dir)
    visited.add(dir)
    return node
  }
  const root = visit(project.directory)
  if (visited.size !== nodes.size) throw new Error('启动清单中包含无关应用')
  return { root, nodes }
}

// 计划只协调顺序，进程生命周期、端口分配、调试和热更新全部交给原 runner。
export function withF9Startup(runner, {
  inspect, verifyRoute = verifyF9Route, probe = checkF9Ready,
  timeoutMs = 40 * 60_000, intervalMs = 1500,
}) {
  const pending = new Map()
  const failures = new Map()
  let closed = false

  function checkInstance(node) {
    const { app } = node
    const run = runner.list().find(item => item.directory === app.directory && item.target === 'backend' && item.active)
    if (!run) return false
    if (run.status === 'stopping') throw new Error(app.name + ' 正在停止，请稍后重试')
    if (run.framework !== 'f9' || run.port !== app.port || run.url !== app.url) {
      throw new Error(app.name + ' 运行端口或上下文与当前配置不一致，请先检查正在运行的实例')
    }
    if (!node.restart && (node.options.profile || app.defaultProfile || '') !== (run.profile || run.selectedProfile || app.defaultProfile || '')) {
      throw new Error(app.name + ' 的运行环境与所选 Maven 配置不一致，请先确认是否需要重启')
    }
    return true
  }

  async function preflight({ nodes }) {
    await Promise.all([...nodes.values()].map(async node => {
      const app = await inspect(node.app)
      if (!app?.port || !app.url || !app.contextPath || app.framework !== 'f9' || app.directory !== node.app.directory) {
        throw new Error(node.app.name + ' 的 F9 端口或上下文不可用，请刷新工程')
      }
      node.app = app
      node.probe = normalizeProbe(node.entry.probe, app.port)
      if (node.entry.skipJars !== undefined) node.options.skipJars = normalizeSkipJars(node.entry.skipJars)
      if (node.options.profile && !app.profiles.includes(node.options.profile)) throw new Error(app.name + ' 的 Maven 配置不存在')
      node.signature = JSON.stringify([app.url, node.options.profile || app.defaultProfile, node.probe,
        node.options.skipJars || [], node.children.map(child => child.app.directory).sort()])
    }))
    const ports = new Map()
    for (const { app, options } of nodes.values()) {
      const reserved = [app.port]
      if (options.debug && !options.autoDebugPort && options.debugPort) reserved.push(options.debugPort)
      for (const port of reserved) {
        if (ports.has(port)) throw new Error(ports.get(port).name + ' 与 ' + app.name + ' 的端口 ' + port + ' 冲突')
        ports.set(port, app)
      }
    }
    await Promise.all([...nodes.values()].map(async node => {
      const { app } = node
      await Promise.all(node.children.map(child => verifyRoute(app, child.app)))
      if (!checkInstance(node) && await runner.portInUse(app.port) && !checkInstance(node)) {
        throw new Error(app.name + ' 端口 ' + app.port + ' 已被其他实例占用，无法确认项目归属')
      }
    }))
    return ports
  }

  function checkAvailable({ root, nodes }, ports) {
    if (closed) throw new Error('插件正在关闭')
    if (root.restart && !checkInstance(root)) throw new Error('请先启动项目')
    // 正在执行预构建的实例可能尚未真正监听，不能只检查 TCP 端口。
    for (const run of list()) {
      if (!run.active) continue
      for (const port of [run.port, run.debugPort]) {
        const owner = ports.get(port)
        if (owner && owner.directory !== run.directory) throw new Error(owner.name + ' 的端口 ' + port + ' 已由 ' + run.name + ' 占用')
      }
    }
    for (const node of nodes.values()) {
      const current = pending.get(node.app.directory)
      if (current && (node.restart || current.node.signature !== node.signature)) {
        throw new Error(node.app.name + ' 正在按其他配置启动，请等待完成或先停止')
      }
      if (runner.status(node.app.directory).compiling) throw new Error(node.app.name + ' 正在执行构建，请稍候')
    }
  }

  async function waitReady(job) {
    const { node, controller: { signal } } = job
    const { app } = node
    // 端口可能比业务接口提前数分钟开放，不能因 runner 进入 running 就缩短等待时间。
    const deadline = Date.now() + timeoutMs
    while (true) {
      signal.throwIfAborted()
      const state = runner.status(app.directory)
      if (!state.active || state.status === 'failed') throw new Error(app.name + ' 启动失败：' + (state.error || '进程已退出'))
      if (state.status === 'running' && checkInstance(node) && await probe(app, node.probe, signal)) return
      if (Date.now() >= deadline) throw new Error(app.name + ' 就绪检查超时，请查看启动日志和访问路径')
      await delay(intervalMs, undefined, { signal })
    }
  }

  function releaseChildren(job) {
    for (const child of job.children) {
      child.owners.delete(job)
      // 取消等待只移除还未开始的独占步骤，已启动的依赖及其他应用共用的步骤继续运行。
      if (!child.owners.size && !child.requested && child.waiting) cancel(child)
    }
    job.children = []
  }

  function cancel(job) {
    if (pending.get(job.node.app.directory) !== job) return
    job.controller.abort()
    pending.delete(job.node.app.directory)
    releaseChildren(job)
  }

  function enqueue(node, owner = null) {
    const { app } = node
    let job = pending.get(app.directory)
    if (!job) {
      failures.delete(app.directory)
      job = {
        node, startedAtMs: Date.now(), controller: new AbortController(), owners: new Set(), children: [],
        waiting: true, message: '准备启动 ' + app.name,
      }
      pending.set(app.directory, job)
      job.children = node.children.map(child => enqueue(child, job))
      job.promise = execute(job)
    }
    if (owner) job.owners.add(owner)
    else job.requested = true
    return job
  }

  async function execute(job) {
    const { node, controller: { signal } } = job
    const { app, options } = node
    try {
      const ready = Promise.all(job.children.map(child => child.promise))
      await Promise.race([ready, aborted(signal, job)])
      signal.throwIfAborted()
      for (const child of node.children) {
        if (!checkInstance(child) || runner.status(child.app.directory).status !== 'running') {
          throw new Error(child.app.name + ' 的运行状态已变化，请检查后重试')
        }
      }
      job.waiting = false
      const existing = checkInstance(node)
      if (node.restart || !existing) {
        job.message = (node.restart ? '正在重启 ' : '正在启动 ') + app.name
        const launchOptions = { ...options, signal }
        await (node.restart ? runner.restart(app, launchOptions) : runner.start(app, launchOptions))
        signal.throwIfAborted()
      }
      job.message = (existing && !node.restart ? '复用 ' : '') + app.name + '，等待就绪检查'
      await waitReady(job)
      signal.throwIfAborted()
      if (job.children.length) runner.appendStartupLog(app.directory, '前置应用已就绪，' + app.name + ' 启动完成')
    } catch (error) {
      if (!signal.aborted) {
        const message = error.message.includes(app.name) ? error.message : app.name + '：' + error.message
        failures.set(app.directory, message)
        runner.appendStartupLog(app.directory, message)
        throw new Error(message, { cause: error })
      }
      throw new Error(app.name + ' 已取消启动')
    } finally {
      if (pending.get(app.directory) === job) pending.delete(app.directory)
      releaseChildren(job)
    }
  }

  function status(directory, includeLogs, logCursor) {
    const runtime = runner.status(directory, includeLogs, logCursor)
    const job = pending.get(directory)
    const error = failures.get(directory)
    if (!job && !error) return runtime
    if (job) {
      const waiting = job.children.filter(child => pending.get(child.node.app.directory) === child)
      const startupMessage = waiting.length ? '等待 ' + waiting.map(child => child.node.app.name).join('、') : job.message
      return {
        ...runtime, framework: 'f9', active: true, status: runtime.status === 'waiting-debugger' ? runtime.status : 'starting', startupMessage, error: null,
        startedAtMs: job.startedAtMs, startedAt: new Date(job.startedAtMs).toISOString(), readyAtMs: null, readyDurationMs: null,
      }
    }
    return {
      ...runtime, status: 'failed', error, startupMessage: error,
      ...(includeLogs && !runtime.active && !runtime.logs?.length && !runtime.logCursor
        ? { logs: ['[F9 依赖] ' + error], logKeep: 0, logCursor: null } : {}),
    }
  }

  async function startPlan(params) {
    const graph = buildGraph(params)
    const ports = await preflight(graph)
    checkAvailable(graph, ports)
    // 同一目录同一配置只建一份任务；面板可以继续轮询进度和取消。
    const job = enqueue(graph.root)
    void job.promise.catch(() => {}) // 错误由 execute 写入面板状态和日志
    return status(params.project.directory, true)
  }

  function direct(action, project, opts) {
    if (pending.has(project.directory)) throw new Error('该项目正在关联启动，请稍候')
    failures.delete(project.directory)
    return runner[action](project, opts)
  }

  function list() {
    const runs = runner.list().map(run => run.target === 'backend' && failures.has(run.directory)
      ? { ...run, ...status(run.directory) } : run)
    for (const [directory, job] of pending) {
      const index = runs.findIndex(run => run.directory === directory && run.target === 'backend')
      const { name, port, url } = job.node.app
      const item = { ...runs[index], ...status(directory), target: 'backend', directory, name, port, url }
      if (index < 0) runs.push(item)
      else runs[index] = item
    }
    return runs
  }

  return {
    ...runner, status, list, startPlan,
    start: (project, opts) => direct('start', project, opts),
    restart: (project, opts) => direct('restart', project, opts),
    hotCompile: (project, opts) => direct('hotCompile', project, opts),
    stop(directory) {
      const job = pending.get(directory)
      if (job) cancel(job)
      failures.delete(directory)
      return runner.stop(directory)
    },
    dispose() {
      closed = true
      for (const job of pending.values()) cancel(job)
      return runner.dispose()
    },
  }
}
