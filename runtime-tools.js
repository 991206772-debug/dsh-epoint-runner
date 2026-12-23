import { randomUUID } from 'node:crypto'
import { resolveLaunchOptions } from './launch-options.js'
import { filterLogs } from './log-filter.js'

const MAX_WAIT_SECONDS = 120
const MAX_ERROR_LOG_BYTES = 16 * 1024

function safeText(value) {
  return String(value ?? '').slice(0, 1600)
    .replace(/((?:authorization|cookie|set-cookie)\s*[:=]\s*).*$/i, '$1[已隐藏]')
    .replace(/((?:password|passwd|pwd|token|secret|密码)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s&,;]+)/gi, '$1[已隐藏]')
    .replace(/(https?:\/\/|jdbc:[\w:]+:\/\/)[^\s/@]+:[^\s/@]+@/gi, '$1[已隐藏]@')
}

// 保留尾部最新行，确保脱敏后的错误日志 JSON 不超过字节上限。
function capLogsByBytes(lines) {
  let kept = lines
  let truncated = false
  while (kept.length > 1 && Buffer.byteLength(JSON.stringify(kept)) > MAX_ERROR_LOG_BYTES) {
    kept = kept.slice(1)
    truncated = true
  }
  return { logs: kept, truncated }
}

const projectDir = { type: 'string', description: '当前 DSH 工作区或其中选定应用的绝对目录。' }
const listProjectDir = { type: 'string', description: '可选的 DSH 工作区或其子目录绝对路径，省略时使用当前会话工作区根目录。' }
const output = {
  schema: { type: 'object', additionalProperties: true },
  render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
}

function normDirKey(dirPath) {
  return String(dirPath || '').trim().replace(/[\\/]+$/, '').toLowerCase()
}

function waitStep(ms, signal) {
  if (signal?.aborted) return Promise.resolve()
  return new Promise(resolve => {
    const onAbort = () => {
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort)
      resolve()
    }, ms)
    timer.unref?.()
    signal?.addEventListener?.('abort', onAbort, { once: true })
  })
}

export function registerRunnerTools(ctx, { runner, resolveProject, listProjects, launchContext, allowRestart, isDebugging = () => false, checkDb }) {
  const jobs = new Map()

  async function target(args, exec, refresh = false) {
    if (!exec.agent?.id) throw new Error('请在有本地工程目录的 DSH 会话中调用。')
    if (typeof args?.projectDir !== 'string' || !args.projectDir.trim()) throw new Error('请提供项目目录。')
    return resolveProject(exec.agent.id, args.projectDir, refresh)
  }

  function snapshot(project, runtime, job) {
    const managed = job?.pending ? job : runner.list().find(run => run.active && run.directory === project.directory)
    return {
      framework: project.framework, name: project.name, directory: project.directory,
      status: job?.pending ? 'starting' : job?.error && !runtime.active ? 'failed' : runtime.status,
      active: runtime.active || Boolean(job?.pending),
      port: managed?.port ?? project.port ?? null, url: managed?.url ?? project.url ?? null,
      startedAt: job?.pending ? job.startedAt : runtime.startedAt ?? job?.startedAt ?? null,
      readyAtMs: job?.pending ? null : runtime.readyAtMs ?? null,
      runId: job?.id ?? null,
      stages: runtime.stages ?? [],
      recentEvents: (runtime.recentEvents ?? []).map(event => ({ ...event, text: safeText(event.text) })),
      error: job?.pending ? null : safeText(job?.error || runtime.error) || null,
    }
  }

  function runtimeOf(app) {
    const rt = app.framework === 'frontend' && typeof runner.statusFrontend === 'function'
      ? runner.statusFrontend(app.directory)
      : runner.status(app.directory)
    const job = jobs.get(app.directory)
    return {
      ...rt,
      status: job?.pending ? 'starting' : rt.status ?? 'idle',
      active: Boolean(rt.active || job?.pending),
    }
  }

  async function companionSnapshot(project, exec) {
    if (typeof listProjects !== 'function' || !exec.agent?.id) return null
    let apps
    try {
      apps = await listProjects(exec.agent.id)
    } catch {
      return null
    }
    if (!Array.isArray(apps) || !apps.length) return null

    const currentDir = normDirKey(project.directory)
    const groupPath = normDirKey(project.groupPath)
    const workspaceRoot = normDirKey(project.workspaceRoot)
    const sameGroup = apps.filter(app => {
      if (!app?.directory || normDirKey(app.directory) === currentDir) return false
      if (groupPath) return normDirKey(app.groupPath) === groupPath
      return Boolean(workspaceRoot && normDirKey(app.workspaceRoot) === workspaceRoot)
    })
    if (!sameGroup.length) return null

    const companionApps = sameGroup.map(app => {
      const runtime = runtimeOf(app)
      return {
        directory: app.directory, name: app.name, framework: app.framework,
        port: runtime.port ?? app.port ?? null, url: runtime.url ?? app.url ?? null,
        status: runtime.status ?? 'idle', active: Boolean(runtime.active),
      }
    })
    const frontends = companionApps.filter(app => app.framework === 'frontend')
    const backends = companionApps.filter(app => app.framework !== 'frontend')
    let hint = ''
    if (project.framework !== 'frontend') {
      if (frontends.some(app => !app.active)) {
        hint = '同组前端应用尚未启动。若测试地址指向前端开发服，请以该前端应用的 directory 另行调用 epoint_runner_prepare 启动。'
      }
    } else {
      const matchedPort = project.web?.matchedBackendPort
      const matched = matchedPort ? backends.find(app => app.port === matchedPort) : null
      const backendInactive = matched ? !matched.active : backends.length > 0 && backends.every(app => !app.active)
      if (backendInactive) hint = '配套后端应用尚未启动，请先启动同组后端应用后再验收前端。'
    }
    return { companionApps, ...(hint ? { hint } : {}) }
  }

  async function withCompanions(result, project, exec) {
    const companions = await companionSnapshot(project, exec)
    return companions ? { ...result, ...companions } : result
  }

  async function prepare(args, exec) {
    if (args.forceRestart !== undefined && typeof args.forceRestart !== 'boolean') {
      throw new Error('forceRestart 必须是布尔值。')
    }
    if (args.profile !== undefined && typeof args.profile !== 'string') throw new Error('profile 必须是文本。')
    if (runner.refresh) await runner.refresh()
    const project = await target(args, exec, true)
    const initialJob = jobs.get(project.directory)
    const context = await launchContext?.(project)
    const options = resolveLaunchOptions({ ...context, project, action: 'mcp-prepare', request: { profile: args.profile } })
    const port = options.port ?? project.port
    const url = options.port ? 'http://localhost:' + port + (project.basePath || '/') : project.url
    if (!port || !url) throw new Error(project.portDiagnostic || '请先配置应用端口与访问路径。')
    const before = runner.status(project.directory)
    const canRestart = before.status === 'running' && args.forceRestart !== false && await allowRestart(project)
    const checked = runner.status(project.directory)
    const portBusy = !checked.active && await runner.portInUse(port)
    const debugging = Boolean(await isDebugging(project))
    if (exec.signal?.aborted) throw new Error('准备验收的请求已取消。')

    // Keep the final checks and jobs.set synchronous so concurrent calls share one launch.
    const runtime = runner.status(project.directory)
    const previous = jobs.get(project.directory)
    const result = snapshot({ ...project, port, url }, runtime, previous)
    if (previous !== initialJob || previous?.pending || runtime.active && runtime.status !== 'running') {
      return withCompanions({ ...result, action: 'waiting', message: '请继续查询同一次启动的状态。' }, project, exec)
    }
    if (runtime.active && (!canRestart || debugging || runtime.compiling)) {
      let message
      if (debugging) {
        message = '当前调试器已附加，请先断开调试会话或在侧栏手动重启后再验收。'
      } else if (runtime.compiling) {
        message = '应用正在编译，请等待编译完成后再验收。'
      } else if (args.forceRestart === false) {
        message = '你已传入 forceRestart: false，本次不重启实例。请确认改动后改为 forceRestart: true，或手动重启测试实例后再验收。'
      } else {
        message = '当前项目未开启自动重启授权，实例尚未确认加载本次改动。请在侧栏手动重启或在 DevFlow 项目配置中开启自动重启授权，严禁手工强杀进程或翻查插件目录。'
      }
      return withCompanions({ ...result, action: 'reused', versionVerified: false, message }, project, exec)
    }
    if (!runtime.active && portBusy) {
      return withCompanions({
        ...result, action: 'blocked_external_port', status: 'external', message: '应用端口已由其他进程占用，请在侧栏查看。',
      }, project, exec)
    }
    if (args.profile && project.framework !== 'frontend' && !project.profiles?.includes(args.profile)) {
      throw new Error('该项目没有指定的依赖配置。')
    }

    const job = { port, url, id: randomUUID(), startedAt: new Date().toISOString(), pending: true, error: null }
    jobs.set(project.directory, job)
    const start = () => runtime.active ? runner.restart(project, options) : runner.start(project, options)
    void Promise.resolve().then(start).catch(error => { job.error = safeText(error?.message) || '应用启动失败。' })
      .finally(() => { job.pending = false })
    return withCompanions({ ...snapshot(project, runtime, job), action: runtime.active ? 'restarted' : 'started' }, project, exec)
  }

  async function status(args, exec) {
    if (args.errorOnly !== undefined && typeof args.errorOnly !== 'boolean') throw new Error('errorOnly 必须是布尔值。')
    const errorOnly = args.errorOnly === true
    const tail = args.tailLogs ?? (errorOnly ? 80 : 0)
    if (!Number.isInteger(tail) || tail < 0 || tail > 200) throw new Error('tailLogs 必须是 0 到 200 的整数。')
    if (args.checkDb !== undefined && typeof args.checkDb !== 'boolean') throw new Error('checkDb 必须是布尔值。')
    const waitSeconds = args.waitSeconds ?? 0
    if (!Number.isInteger(waitSeconds) || waitSeconds < 0 || waitSeconds > MAX_WAIT_SECONDS) {
      throw new Error(`waitSeconds 必须是 0 到 ${MAX_WAIT_SECONDS} 的整数。`)
    }
    const project = await target(args, exec)
    if (runner.refresh) await runner.refresh(tail && !waitSeconds ? project.directory : undefined)
    let currentJob = jobs.get(project.directory)
    const initialRunId = currentJob?.id ?? null
    let runtime = runner.status(project.directory, tail > 0 && waitSeconds === 0)
    const isStarting = (rt, job) => Boolean(job?.pending) || rt.status === 'starting'
    if (waitSeconds > 0) {
      if (isStarting(runtime, currentJob)) {
        const deadline = Date.now() + waitSeconds * 1000
        while (Date.now() < deadline) {
          if (exec.signal?.aborted) throw new Error('查询状态已取消。')
          const remaining = deadline - Date.now()
          if (remaining <= 0) break
          await waitStep(Math.min(200, remaining), exec.signal)
          if (runner.refresh) await runner.refresh()
          if (exec.signal?.aborted) throw new Error('查询状态已取消。')
          currentJob = jobs.get(project.directory)
          runtime = runner.status(project.directory, false)
          if (!isStarting(runtime, currentJob)) break
          if (initialRunId && currentJob?.id !== initialRunId) break
        }
      }
      if (tail > 0) {
        if (runner.refresh) await runner.refresh(project.directory)
        runtime = runner.status(project.directory, true)
      }
    }
    const result = snapshot(project, runtime, jobs.get(project.directory))
    if (errorOnly) {
      if (tail > 0) {
        const matched = filterLogs(runtime.logs ?? [], 'all', true, '').lines.slice(-tail).map(safeText)
        const capped = capLogsByBytes(matched)
        result.logs = capped.logs
        if (capped.truncated) result.logsTruncated = true
      }
    } else if (tail) {
      result.logs = (runtime.logs ?? []).slice(-tail).map(safeText)
    }
    if (args.checkDb) {
      if (project.framework === 'frontend') throw new Error('纯前端项目没有本机后端 JDBC 配置。')
      result.dbCheck = await checkDb(project)
    }
    return withCompanions(result, project, exec)
  }

  async function hotCompile(args, exec) {
    if (args.profile !== undefined && typeof args.profile !== 'string') throw new Error('profile 必须是文本。')
    if (runner.refresh) await runner.refresh()
    const project = await target(args, exec, true)
    const runtime = runner.status(project.directory)
    if (project.framework === 'frontend') throw new Error('纯前端项目不支持热编译，请在终端执行构建。')
    if (!runtime.active || runtime.status !== 'running') throw new Error('应用尚未运行或正在启动，请先启动完成后再编译。')
    if (runtime.compiling) throw new Error('应用正在编译，请稍候再试。')
    const runningProfile = runtime.selectedProfile ?? runtime.profile
    if (args.profile !== undefined) {
      if (runningProfile && args.profile !== runningProfile) {
        throw new Error('运行中的应用使用的依赖配置是 ' + runningProfile + '，暂不支持切换到 ' + args.profile + '。')
      }
      if (!project.profiles?.includes(args.profile)) throw new Error('该项目没有指定的依赖配置。')
    }
    if (project.framework === 'f9') {
      if (!runtime.jrebel) throw new Error('当前 F9 应用未启用 JRebel，热编译无法热加载，请开启 JRebel 后重启。')
      if (!runtime.hotloadReady) throw new Error('JRebel 已开启但热加载监控尚未就绪，请等待启动完成后再编译。')
    }
    const context = await launchContext?.(project)
    const options = resolveLaunchOptions({ ...context, project, action: 'hot-compile', request: { profile: args.profile }, runtime })
    let compiled
    try {
      compiled = await runner.hotCompile(project, { ...options, mode: 'classes' })
    } catch (error) {
      throw new Error(safeText(error?.message) || '热编译失败。')
    }
    const state = compiled?.compileState ?? {}
    const compileState = {
      status: state.status ?? 'failed',
      mode: state.mode ?? 'classes',
      ...(typeof state.durationMs === 'number' ? { durationMs: state.durationMs } : {}),
      message: safeText(state.message),
    }
    const hint = compileState.status === 'ok' && !runtime.hotloadReady
      ? '未确认应用热加载监控已就绪，编译结果仅供参考，请在应用日志中核对是否已热加载。'
      : ''
    return { ok: compileState.status === 'ok', compileState, ...(hint ? { hint } : {}) }
  }

  async function list(args, exec) {
    if (typeof listProjects !== 'function') throw new Error('当前运行器不支持列出应用目录。')
    if (!exec.agent?.id) throw new Error('请在有本地工程目录的 DSH 会话中调用。')
    if (args?.projectDir !== undefined && (typeof args.projectDir !== 'string' || !args.projectDir.trim())) {
      throw new Error('projectDir 必须是工作区或应用目录的绝对路径。')
    }
    if (runner.refresh) await runner.refresh()
    const apps = await listProjects(exec.agent.id, args?.projectDir?.trim() || undefined)
    const rows = (Array.isArray(apps) ? apps : []).map(app => {
      const runtime = runtimeOf(app)
      const primaryFrontend = app.f10Frontend?.primary
      const matchedBackendPort = app.web?.matchedBackendPort
      return {
        directory: app.directory, name: app.name, framework: app.framework, groupPath: app.groupPath,
        port: runtime.port ?? app.port ?? null, url: runtime.url ?? app.url ?? null,
        status: runtime.status ?? 'idle', active: Boolean(runtime.active),
        ...(primaryFrontend !== undefined ? { primaryFrontend } : {}),
        ...(matchedBackendPort ? { matchedBackendPort } : {}),
      }
    })
    const hasBackend = rows.some(app => app.framework !== 'frontend')
    const hasFrontend = rows.some(app => app.framework === 'frontend')
    const hint = hasBackend && hasFrontend
      ? '检测到后端与前端应用。请分别传入各自应用的 directory 调用 epoint_runner_prepare 启动。'
      : ''
    return { apps: rows, ...(hint ? { hint } : {}) }
  }

  for (const [name, description, properties, execute] of [
    ['prepare', '准备当前后端或前端应用的测试实例。前后端分离工程传入工作区根目录时默认选中后端；启停前端请传入前端应用目录（可先调用 epoint_runner_list 获取目录）。启动或重启后立即返回，之后用 epoint_runner_status（可传 waitSeconds）查询。', {
      forceRestart: { type: 'boolean', description: '默认在项目已授权且实例可重启时重新加载应用。' },
      profile: { type: 'string', description: '选用工程中已存在的依赖配置。' },
    }, prepare],
    ['status', '查询当前后端或前端应用测试实例的启动状态和实际访问地址。前后端分离工程传入工作区根目录时默认查询后端；查询前端请传入前端应用目录（可先调用 epoint_runner_list 获取目录）。可传 waitSeconds 在启动中做有界等待（就绪或失败立即返回），也可按需查看日志尾部或探测数据库端口。', {
      tailLogs: { type: 'integer', minimum: 0, maximum: 200 },
      checkDb: { type: 'boolean' },
      waitSeconds: { type: 'integer', minimum: 0, maximum: MAX_WAIT_SECONDS, description: `实例处于启动中时最多等待的秒数（0 到 ${MAX_WAIT_SECONDS}），脱离启动中即刻提前返回。` },
      errorOnly: { type: 'boolean', description: '只看错误日志并保留 Java 异常栈；省略 tailLogs 时默认最多返回 80 行。' },
    }, status],
    ['hot_compile', '对正在运行的后端应用执行增量热编译（F9 需已开启 JRebel 且热加载监控就绪）。返回脱敏后的精简编译结果。', {
      profile: { type: 'string', description: '可选的依赖配置，须与运行中应用一致。' },
    }, hotCompile],
  ]) {
    ctx.effect(() => ctx.tools.register({
      name: 'epoint_runner_' + name, description, output, execute,
      parameters: { type: 'object', required: ['projectDir'], additionalProperties: false, properties: { projectDir, ...properties } },
    }))
  }

  ctx.effect(() => ctx.tools.register({
    name: 'epoint_runner_list',
    description: '列出当前 DSH 工作区（或指定目录）下可由运行器管理的所有后端与前端应用目录、端口、访问地址及当前状态。F10 前后端分离工程请分别以对应应用目录调用 epoint_runner_prepare。',
    output,
    execute: list,
    parameters: { type: 'object', required: [], additionalProperties: false, properties: { projectDir: listProjectDir } },
  }))
}
