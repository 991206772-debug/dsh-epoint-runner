import { setTimeout as delay } from 'node:timers/promises'
import { checkF9Ready, normalizeProbe } from './f9-startup.js'
import { normalizeSkipJars } from './f9-speed.js'
import { validateJvmMemoryOptions } from './maven-env.js'
import { resolveLaunchOptions } from './launch-options.js'
import { groupKey, normalizeStartupEdges } from './settings.js'

function buildStages({ folderPath, projects, stages = [], group = {}, appPrefsMap = {}, defaultDebugPort, restart }, runner) {
  function resolve(app, request) {
    const runtime = runner.status(app.directory)
    return resolveLaunchOptions({
      project: app, action: restart && runtime.active ? 'restart' : 'start', request,
      appPrefs: appPrefsMap[app.directory] ?? appPrefsMap[groupKey(app.directory)], group, runtime, defaultDebugPort,
    })
  }
  const key = groupKey(folderPath)
  const apps = projects.filter(app => key && groupKey(app.groupPath) === key)
  const byDir = new Map(apps.map(app => [groupKey(app.directory), app]))
  const { startup = {} } = group
  const disabled = new Set(startup.disabled?.map(groupKey))
  const defaults = new Map(Object.entries(startup.appOptions || {}).map(([dir, opts]) => [groupKey(dir), opts]))
  if (!Array.isArray(stages)) throw new Error('启动步骤无效')
  if (!stages.length) {
    if (startup.stages?.length) {
      stages = startup.stages.map(stage => stage.map(directory => ({ directory })))
    } else {
      const ports = new Set()
      stages = [false, true].map(frontend => {
        const step = []
        for (const app of apps) {
          if ((app.framework === 'frontend') !== frontend || disabled.has(groupKey(app.directory))) continue
          const port = frontend ? resolve(app).port ?? app.port : app.port
          if (port && ports.has(port)) continue
          ports.add(port)
          step.push({ directory: app.directory })
        }
        return step
      })
    }
    stages = stages.map(stage => stage.filter(item => !disabled.has(groupKey(item.directory))))
  }
  const seen = new Set()
  const steps = stages.map(stage => {
    if (!Array.isArray(stage)) throw new Error('启动步骤无效')
    return stage.map(entry => {
      const dir = groupKey(entry?.directory)
      const app = byDir.get(dir)
      if (!app) throw new Error('启动清单含当前文件夹范围外的应用')
      if (seen.has(dir)) throw new Error('启动清单重复配置了 ' + app.name)
      seen.add(dir)
      if (entry.options != null && (typeof entry.options !== 'object' || Array.isArray(entry.options))) {
        throw new Error(app.name + ' 的启动选项无效')
      }
      const options = resolve(app, entry.options ?? {})
      return { app, options, entry: { ...defaults.get(dir), ...entry } }
    })
  }).filter(stage => stage.length)
  if (!steps.length) throw new Error('当前文件夹没有可启动的应用')
  return steps
}

function attachDependencies(nodes, { edges, stages, group }) {
  const startup = group?.startup
  const saved = edges === undefined
  if (saved && (stages !== undefined || !startup?.edges?.length)) return false
  const disabled = new Set(startup?.disabled?.map(groupKey))
  const explicitStages = Array.isArray(stages) && stages.length > 0
  const byDir = new Map(nodes.map(node => [groupKey(node.app.directory), node]))
  for (const node of nodes) node.deps = []
  for (const { from, to } of normalizeStartupEdges(saved ? startup.edges : edges)) {
    const source = groupKey(from)
    const target = groupKey(to)
    if (!explicitStages && (disabled.has(source) || disabled.has(target))) {
      if (saved) continue
      throw new Error('启动连线包含已禁用的应用')
    }
    const parent = byDir.get(source)
    const child = byDir.get(target)
    if (!parent || !child) throw new Error('启动连线包含未参与本次文件夹启动的应用')
    child.deps.push(parent)
  }
  return true
}

export function withFolderStartup(runner, {
  inspect = app => app, detach = async () => {}, probe = checkF9Ready,
  intervalMs = 1500, timeoutMs = 40 * 60_000,
} = {}) {
  const plans = new Map()
  const pending = new Map()
  const failures = new Map()
  let closed = false

  async function preflight(plan, defaultDebugPort) {
    const ports = new Map()
    function reserve(node, value) {
      const port = Number(value)
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(node.app.name + ' 端口无效')
      if (ports.has(port)) throw new Error(ports.get(port).app.name + ' 与 ' + node.app.name + ' 的端口 ' + port + ' 冲突')
      ports.set(port, node)
      return port
    }
    await Promise.all(plan.nodes.map(async node => {
      const app = await inspect(node.app)
      if (!app || app.directory !== node.app.directory || app.framework !== node.app.framework) {
        throw new Error(node.app.name + ' 的应用配置已变化，请刷新重试')
      }
      node.app = app
    }))
    for (const node of plan.nodes) {
      const { app, options, entry } = node
      const state = runner.status(app.directory)
      const frontend = app.framework === 'frontend'
      if (state.compiling || state.installing || (state.active && state.status !== 'running')) {
        throw new Error(app.name + ' 正在执行其他任务，请稍候')
      }
      if (app.framework === 'f9') {
        node.probe = normalizeProbe(entry.probe, app.port)
        if (entry.skipJars !== undefined || options.skipJars !== undefined) {
          options.skipJars = normalizeSkipJars(entry.skipJars === undefined ? options.skipJars : entry.skipJars)
        }
        validateJvmMemoryOptions(options.jvmMemoryOptions, options.javaHome || app.maven?.toolchain?.javaHome)
      }
      if (!frontend && options.profile && !app.profiles?.includes(options.profile)) throw new Error(app.name + ' 的依赖配置不存在')
      const reuse = state.active && !plan.restart
      const requested = frontend ? options.port ?? (state.active ? state.port : null) ?? app.port : app.port
      node.port = reserve(node, reuse ? state.port ?? requested : requested)
      if (!frontend && (reuse ? state.debug : options.debug ?? state.debug) && (reuse || !options.autoDebugPort)) {
        node.debugPort = reserve(node, reuse ? state.debugPort : options.debugPort ?? state.debugPort ?? defaultDebugPort)
        if (!reuse) options.debugPort = node.debugPort
      }
    }
    await Promise.all([...ports].map(async ([port, { app }]) => {
      if (!runner.status(app.directory).active && await runner.portInUse(port)) {
        throw new Error(app.name + ' 的端口 ' + port + ' 已被占用')
      }
    }))
    plan.controller.signal.throwIfAborted()
    for (const run of list()) {
      if (!run.active) continue
      for (const port of [run.port, run.debugPort]) {
        const owner = ports.get(port)
        if (owner && owner.app.directory !== run.directory) throw new Error(owner.app.name + ' 的端口 ' + port + ' 已由 ' + run.name + ' 占用')
      }
    }
  }

  function finish(plan, message, failed) {
    if (plans.get(plan.key) !== plan) return
    plans.delete(plan.key)
    plan.controller.abort()
    for (const node of plan.nodes) {
      const dir = node.app.directory
      if (pending.get(dir)?.plan !== plan) continue
      pending.delete(dir)
      if (message && (node === failed || node.waiting)) failures.set(dir, message)
    }
  }

  async function launch(plan, node) {
    const { app, options } = node
    const { signal } = plan.controller
    try {
      signal.throwIfAborted()
      node.waiting = false
      const state = runner.status(app.directory)
      const launchOptions = { ...options, signal, f9Probe: node.probe }
      if (!state.active) await runner.start(app, launchOptions)
      else if (plan.restart) {
        if (runner.refresh) launchOptions.beforeStop = () => detach(app.directory)
        else await detach(app.directory)
        signal.throwIfAborted()
        await runner.restart(app, launchOptions)
      }
      const deadline = Date.now() + timeoutMs
      let refreshFailures = 0
      while (true) {
        signal.throwIfAborted()
        if (runner.refresh) {
          try {
            await runner.refresh()
            refreshFailures = 0
          } catch (error) {
            signal.throwIfAborted()
            if (++refreshFailures > 5 || Date.now() >= deadline) throw error
            await delay(intervalMs, undefined, { signal })
            continue
          }
          signal.throwIfAborted()
        }
        const current = runner.status(app.directory)
        if (!current.active || ['failed', 'stopping'].includes(current.status)) throw new Error(current.error || '进程已停止')
        if (current.status === 'running' && (app.framework !== 'f9' || await probe(app, node.probe, signal))) {
          node.ready = true
          return
        }
        if (Date.now() >= deadline) throw new Error('就绪检查超时，请查看启动日志')
        await delay(intervalMs, undefined, { signal })
      }
    } catch (error) {
      if (!signal.aborted) finish(plan, app.name + ' 启动失败：' + error.message + '，已取消后续步骤', node)
    }
  }

  async function executeGraph(plan) {
    const { signal } = plan.controller
    function schedule(node) {
      return node.task ??= run(node)
    }
    async function run(node) {
      if (node.deps.length) await Promise.all(node.deps.map(schedule))
      if (signal.aborted) return
      const stopped = node.deps.find(dep => runner.status(dep.app.directory).status !== 'running')
      if (stopped) return finish(plan, stopped.app.name + ' 已退出，已取消后续步骤', stopped)
      await launch(plan, node)
    }
    await Promise.all(plan.nodes.map(schedule))
    finish(plan)
  }

  async function executeStages(plan) {
    for (const [i, stage] of plan.steps.entries()) {
      if (plan.controller.signal.aborted) return
      plan.message = '等待第 ' + (i + 1) + ' 步完成（' + stage.map(node => node.app.name).join('、') + '）'
      await Promise.all(stage.map(node => launch(plan, node)))
      if (plan.controller.signal.aborted) return
      const stopped = plan.nodes.find(node => node.ready && runner.status(node.app.directory).status !== 'running')
      if (stopped) return finish(plan, stopped.app.name + ' 已退出，已取消后续步骤', stopped)
    }
    finish(plan)
  }

  async function startFolder(params) {
    const key = groupKey(params.folderPath)
    if (closed) throw new Error('插件正在关闭')
    if (plans.has(key)) throw new Error('该文件夹正在启动，请稍候')
    const steps = buildStages(params, runner)
    const plan = { key, steps, nodes: steps.flat(), restart: params.restart, controller: new AbortController() }
    const execute = attachDependencies(plan.nodes, params) ? executeGraph : executeStages
    plans.set(key, plan)
    try {
      await preflight(plan, params.defaultDebugPort ?? 5005)
      plan.controller.signal.throwIfAborted()
      const busy = plan.nodes.find(node => pending.has(node.app.directory))
      if (busy) throw new Error(busy.app.name + ' 正在按其他文件夹启动，请稍候')
      for (const node of plan.nodes) {
        node.waiting = true
        failures.delete(node.app.directory)
        pending.set(node.app.directory, { plan, node })
      }
      void execute(plan).catch(error => finish(plan, error.message))
      return { started: true, folderPath: params.folderPath, stageCount: steps.length, appCount: plan.nodes.length }
    } catch (error) {
      finish(plan)
      throw error
    }
  }

  function status(directory, ...args) {
    const runtime = runner.status(directory, ...args)
    const job = pending.get(directory)
    if (job && !job.node.ready) {
      const waiting = job.node.deps?.filter(dep => !dep.ready)
      const startupMessage = waiting?.length ? '等待前置就绪（' + waiting.map(dep => dep.app.name).join('、') + '）'
        : job.node.waiting ? job.plan.message : '等待 ' + job.node.app.name + ' 就绪'
      return { ...runtime, framework: job.node.app.framework, active: true, status: 'starting', startupMessage, error: null }
    }
    const error = failures.get(directory)
    return error ? { ...runtime, status: 'failed', startupMessage: error, error } : runtime
  }

  function list() {
    const items = runner.list()
    for (const [directory, { node }] of pending) {
      const target = node.app.framework === 'frontend' ? 'frontend' : 'backend'
      const index = items.findIndex(item => item.directory === directory && item.target === target)
      const item = { ...items[index], ...status(directory), directory, target, name: node.app.name,
        port: node.port, url: node.app.url, debugPort: node.debugPort ?? items[index]?.debugPort }
      if (index < 0) items.push(item)
      else items[index] = item
    }
    return items
  }

  function direct(action, project, options) {
    if (pending.has(project.directory)) throw new Error('该应用正在按文件夹启动，请稍候')
    failures.delete(project.directory)
    return runner[action](project, options)
  }

  return {
    ...runner, startFolder, status, list,
    start: (app, opts) => direct('start', app, opts),
    restart: (app, opts) => direct('restart', app, opts),
    hotCompile: (app, opts) => direct('hotCompile', app, opts),
    startPlan(params) {
      for (const entry of Array.isArray(params.entries) ? params.entries : []) {
        if (pending.has(entry?.directory)) throw new Error('该应用正在按文件夹启动，请稍候')
        failures.delete(entry?.directory)
      }
      return runner.startPlan(params)
    },
    clearLogs(directory, target) {
      failures.delete(directory)
      return runner.clearLogs?.(directory, target)
    },
    stop(directory) {
      const job = pending.get(directory)
      if (job) finish(job.plan, job.node.app.name + ' 已停止，已取消后续步骤')
      failures.delete(directory)
      return runner.stop(directory)
    },
    cancelFolder(folderPath) {
      const plan = plans.get(groupKey(folderPath))
      if (plan) finish(plan)
    },
    cancelPlans() {
      closed = true
      for (const plan of plans.values()) finish(plan)
      runner.cancelPlans?.()
    },
    dispose() {
      closed = true
      for (const plan of plans.values()) finish(plan)
      return runner.dispose()
    },
  }
}
