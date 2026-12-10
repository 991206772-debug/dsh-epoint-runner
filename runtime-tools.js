import { randomUUID } from 'node:crypto'

function safeText(value) {
  return String(value ?? '').slice(0, 1600)
    .replace(/((?:authorization|cookie|set-cookie)\s*[:=]\s*).*$/i, '$1[已隐藏]')
    .replace(/((?:password|passwd|pwd|token|secret|密码)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s&,;]+)/gi, '$1[已隐藏]')
    .replace(/(https?:\/\/|jdbc:[\w:]+:\/\/)[^\s/@]+:[^\s/@]+@/gi, '$1[已隐藏]@')
}

const projectDir = { type: 'string', description: '当前 DSH 工作区或其中选定应用的绝对目录。' }
const output = {
  schema: { type: 'object', additionalProperties: true },
  render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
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

export function registerRunnerTools(ctx, { runner, resolveProject, allowRestart, isDebugging = () => false, checkDb }) {
  const jobs = new Map()

  async function target(args, exec, refresh = false) {
    if (!exec.agent?.id) throw new Error('请在有本地工程目录的 DSH 会话中调用。')
    if (typeof args?.projectDir !== 'string' || !args.projectDir.trim()) throw new Error('请提供项目目录。')
    return resolveProject(exec.agent.id, args.projectDir, refresh)
  }

  function snapshot(project, runtime, job) {
    const managed = runner.list().find(run => run.directory === project.directory)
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

  async function prepare(args, exec) {
    if (args.forceRestart !== undefined && typeof args.forceRestart !== 'boolean') {
      throw new Error('forceRestart 必须是布尔值。')
    }
    if (args.profile !== undefined && typeof args.profile !== 'string') throw new Error('profile 必须是文本。')
    const project = await target(args, exec, true)
    if (!project.port || !project.url) throw new Error('请先配置应用端口与访问路径。')
    const before = runner.status(project.directory)
    const canRestart = before.status === 'running' && args.forceRestart !== false && await allowRestart(project)
    const checked = runner.status(project.directory)
    const portBusy = !checked.active && await runner.portInUse(project.port)
    if (exec.signal?.aborted) throw new Error('准备验收的请求已取消。')

    const runtime = runner.status(project.directory)
    const previous = jobs.get(project.directory)
    const result = snapshot(project, runtime, previous)
    if (previous?.pending || runtime.active && runtime.status !== 'running') {
      return { ...result, action: 'waiting', message: '请继续查询同一次启动的状态。' }
    }
    const debugging = Boolean(await isDebugging(project))
    if (runtime.active && (!canRestart || debugging || runtime.compiling)) {
      return {
        ...result, action: 'reused', versionVerified: false,
        message: debugging
          ? '当前调试器已附加，请先断开调试会话或在侧栏手动重启后再验收。'
          : '当前实例尚未确认加载本次改动。请在侧栏核对或重启测试实例后再验收。',
      }
    }
    if (!runtime.active && portBusy) {
      return { ...result, action: 'blocked_external_port', status: 'external', message: '应用端口已由其他进程占用，请在侧栏查看。' }
    }
    if (args.profile && project.framework !== 'frontend' && !project.profiles?.includes(args.profile)) {
      throw new Error('该项目没有指定的依赖配置。')
    }

    const job = { id: randomUUID(), startedAt: new Date().toISOString(), pending: true, error: null }
    jobs.set(project.directory, job)
    const options = { ...(args.profile ? { profile: args.profile } : {}), syncModules: true }
    const start = () => runtime.active ? runner.restart(project, options) : runner.start(project, options)
    void Promise.resolve().then(start).catch(error => { job.error = safeText(error?.message) || '应用启动失败。' })
      .finally(() => { job.pending = false })
    return { ...snapshot(project, runtime, job), action: runtime.active ? 'restarted' : 'started' }
  }

  async function status(args, exec) {
    const tail = args.tailLogs ?? 0
    if (!Number.isInteger(tail) || tail < 0 || tail > 200) throw new Error('tailLogs 必须是 0 到 200 的整数。')
    if (args.checkDb !== undefined && typeof args.checkDb !== 'boolean') throw new Error('checkDb 必须是布尔值。')
    const waitSeconds = args.waitSeconds ?? 0
    if (!Number.isInteger(waitSeconds) || waitSeconds < 0 || waitSeconds > 30) {
      throw new Error('waitSeconds 必须是 0 到 30 的整数。')
    }
    const project = await target(args, exec)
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
          if (exec.signal?.aborted) throw new Error('查询状态已取消。')
          currentJob = jobs.get(project.directory)
          runtime = runner.status(project.directory, false)
          if (!isStarting(runtime, currentJob)) break
          if (initialRunId && currentJob?.id !== initialRunId) break
        }
      }
      if (tail > 0) runtime = runner.status(project.directory, true)
    }
    const result = snapshot(project, runtime, jobs.get(project.directory))
    if (tail) result.logs = (runtime.logs ?? []).slice(-tail).map(safeText)
    if (args.checkDb) {
      if (project.framework === 'frontend') throw new Error('纯前端项目没有本机后端 JDBC 配置。')
      result.dbCheck = await checkDb(project)
    }
    return result
  }

  for (const [name, description, properties, execute] of [
    ['prepare', '准备当前项目的测试实例。启动或重启后立即返回，之后用 epoint_runner_status（可传 waitSeconds）查询。', {
      forceRestart: { type: 'boolean', description: '默认在项目已授权且实例可重启时重新加载应用。' },
      profile: { type: 'string', description: '选用工程中已存在的依赖配置。' },
    }, prepare],
    ['status', '查询当前项目测试实例的启动状态和实际访问地址。可传 waitSeconds 在启动中做有界等待（就绪或失败立即返回），也可按需查看日志尾部或探测数据库端口。', {
      tailLogs: { type: 'integer', minimum: 0, maximum: 200 },
      checkDb: { type: 'boolean' },
      waitSeconds: { type: 'integer', minimum: 0, maximum: 30, description: '实例处于启动中时最多等待的秒数（0 到 30），脱离启动中即刻提前返回。' },
    }, status],
  ]) {
    ctx.effect(() => ctx.tools.register({
      name: 'epoint_runner_' + name, description, output, execute,
      parameters: { type: 'object', required: ['projectDir'], additionalProperties: false, properties: { projectDir, ...properties } },
    }))
  }
}
