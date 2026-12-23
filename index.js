import { execFile } from 'node:child_process'
import { readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  readConfigFile,
  readStructuredConfig,
  replaceJdbcUrlHostPort,
  saveStructuredConfig,
  summarizeJdbcUrl,
  testJdbcConnection,
  writeConfigFile,
} from './config.js'
import { createWorkspaceManager } from './workspace.js'
import { createStateBuilder } from './state.js'
import { createRunner, createTimingsStore } from './runner.js'
import { createDaemonClient } from './daemon-client.js'
import { validateJvmMemoryOptions } from './maven-env.js'
import { normalizeProbe, withF9Startup } from './f9-startup.js'
import { withFolderStartup } from './folder-startup.js'
import { registerRunnerTools } from './runtime-tools.js'
import { createSystemMonitor } from './monitor.js'
import { createAppPrefsStore } from './app-prefs.js'
import { resolveLaunchOptions } from './launch-options.js'
import { createSettingsStore, groupKey, scanShallowToolCandidates } from './settings.js'
import { createUpdateChecker } from './update.js'
import {
  createDebuggerManager,
  findSourceForLocation,
  listSourceFiles,
  listSourceTree,
  readSourceFile,
} from './debugger.js'

export const name = '@local/dsh-f10-runner'
export const inject = ['connection', 'sessions', 'subprocess', 'workspaceRegistry']

const API = '/api/f10-runner'

function json(body, status = 200) {
  return Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } })
}

export function apply(ctx, options = {}) {
  const storeFile = options.storePath || process.env.DSH_F10_RUNNER_STORE || join(homedir(), '.dsh-f10-runner', 'folders.json')
  const settingsFile = options.settingsPath || process.env.DSH_F10_RUNNER_SETTINGS || join(dirname(storeFile), 'settings.json')
  const timingsFile = options.timingsPath || process.env.DSH_F10_RUNNER_TIMINGS || join(dirname(storeFile), 'timings.json')
  const appPrefsFile = options.appPrefsPath || process.env.DSH_F10_RUNNER_APP_PREFS || join(dirname(storeFile), 'app-prefs.json')
  const settingsStore = createSettingsStore({ filePath: settingsFile, env: options.env || process.env })
  const appPrefsStore = createAppPrefsStore({ filePath: appPrefsFile, settingsStore, env: options.env })
  const timingsStore = createTimingsStore({ filePath: timingsFile })
  const systemMonitor = createSystemMonitor(options.monitorOptions)
  const getEnvironment = () => settingsStore.inspect()
  const debuggerManager = createDebuggerManager({ getEnvironment })

  const {
    inspect, checkLocation, reInspectProject, inspectProjectWithEnv, invalidateCache, updateFolders,
    resolveScopedProjects, findProjectInScope, resolveRuntimeProject, listRuntimeProjects,
  } = createWorkspaceManager({ ctx, storeFile, settingsStore, listRuns: () => runner.list() })
  const local = createRunner({
    spawnTerminal: spec => ctx.subprocess.spawnTerminal(spec),
    getEnvironment,
    timingsStore,
  })
  const engine = (options.runnerFactory || createDaemonClient)({
    local, storeFile, settingsFile, timingsFile, settingsStore, env: options.env,
  })
  const runner = withFolderStartup(withF9Startup(engine, { inspect }), { inspect, detach: dir => debuggerManager.detach(dir) })
  const getUpdate = createUpdateChecker({ fetchFn: options.fetchRelease })
  const buildState = createStateBuilder({
    resolveScopedProjects, settingsStore, appPrefsStore, timingsStore, runner, debuggerManager, systemMonitor,
  })

  ctx.effect(() => async () => {
    const bounded = async (work, ms) => {
      let timer
      const task = Promise.resolve(work)
      task.catch(() => {})
      try {
        await Promise.race([task, new Promise(resolve => {
          timer = setTimeout(resolve, ms)
          timer.unref?.()
        })])
      } finally { clearTimeout(timer) }
    }
    runner.cancelPlans()
    try { await bounded(debuggerManager.dispose(), 2500) }
    finally { await bounded(runner.dispose(), 6000) }
  })

  async function launchContext(project) {
    const [settings, appPrefs] = await Promise.all([settingsStore.load(), appPrefsStore.get(project.directory)])
    return { appPrefs, group: settings.groups[groupKey(project.groupPath)], defaultDebugPort: settings.defaults.debugPort }
  }

  const installTools = toolCtx => registerRunnerTools(toolCtx, {
    runner,
    resolveProject: resolveRuntimeProject,
    launchContext,
    listProjects: listRuntimeProjects,
    async allowRestart(project) {
      const dirs = [...new Set([project.directory, project.workspaceRoot].filter(Boolean))]
      for (const directory of dirs) {
        const local = await readFile(join(directory, '.devflow', 'local.json'), 'utf8')
          .then(raw => JSON.parse(raw.replace(/^\uFEFF/, '')))
          .catch(error => {
            if (error?.code === 'ENOENT') return null
            throw new Error('无法读取项目的本机验收配置。')
          })
        if (local?.e2e) return local.e2e.allowAutoRestart === true
      }
      const configHome = process.env.DEVFLOW_CONFIG_HOME?.trim()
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
            if (local?.e2e) return local.e2e.allowAutoRestart === true
          }
        }
      }
      return false
    },
    async checkDb(project) {
      const config = await readStructuredConfig(project)
      const result = await testJdbcConnection(config.jdbc?.url || '')
      return { ok: result.ok, type: result.type, latencyMs: result.latencyMs }
    },
    isDebugging(project) {
      const dbg = debuggerManager.summary(project.directory)
      return Boolean(dbg?.connected || dbg?.attaching || dbg?.paused)
    },
  })
  if (typeof ctx.inject === 'function') ctx.inject(['tools'], installTools)
  else if (ctx.tools?.register) installTools(ctx)

  function route(path, methods, fetch) {
    ctx.effect(() => ctx.connection.fetch.register({
      path: API + path,
      methods: Array.isArray(methods) ? methods : [methods],
      requestBody: 'buffered',
      async fetch(request) {
        try {
          if (['/state', '/action', '/folders', '/debug/state', '/debug/action', '/system/ports', '/system/kill-port'].includes(path)) {
            await runner.refresh?.()
          }
          return await fetch(request)
        } catch (error) {
          return json({ error: error.message }, error.status === 409 ? 409 : 400)
        }
      },
    }))
  }

  route('/update', 'GET', async () => json({ update: await getUpdate() }))

  route('/settings', ['GET', 'POST'], async request => {
    if (request.method === 'GET') {
      const query = new URL(request.url, 'http://localhost').searchParams
      const forceRefresh = query.get('refresh') === '1'
      const inspected = await settingsStore.inspectGlobal({ forceRefresh })
      return json({
        storePath: settingsStore.filePath,
        ...inspected,
      })
    }

    if (request.method === 'POST') {
      if (request.headers.get('X-F10-Action') !== '1') return json({ error: '无效的操作请求' }, 403)
      const body = await request.json()
      if (body?.patchDefaults && typeof body.patchDefaults === 'object') {
        await settingsStore.patchDefaults(body.patchDefaults)
      } else {
        await settingsStore.save(body || {}, { validate: true })
      }
      await runner.settingsChanged?.()
      invalidateCache()
      const inspected = await settingsStore.inspectGlobal({ forceRefresh: true })
      return json({
        storePath: settingsStore.filePath,
        ...inspected,
      })
    }

    return json({ error: '不支持的请求方法' }, 405)
  })

  route('/settings/scan', 'POST', async request => {
    if (request.headers.get('X-F10-Action') !== '1') return json({ error: '无效的操作请求' }, 403)
    const scope = await resolveScopedProjects(null, null, false).catch(() => ({ workspaces: [] }))
    const workspaceRoots = (scope?.workspaces || []).map(w => w.path).filter(Boolean)
    const result = await scanShallowToolCandidates({
      roots: Array.isArray(options.scanRoots) ? options.scanRoots : null,
      workspaceRoots,
      env: options.env || process.env,
    })
    return json(result)
  })

  route('/group-settings', 'POST', async request => {
    if (request.headers.get('X-F10-Action') !== '1') return json({ error: '无效的操作请求' }, 403)
    const body = await request.json()
    const key = groupKey(body?.folderPath)
    if (!key) throw new Error('请提供项目组文件夹路径')
    const probes = Object.entries(body.startup?.appOptions || {}).filter(([, entry]) => entry?.probe?.proxyPort != null)
    if (probes.length) {
      const scope = await resolveScopedProjects(body.session, body.workspace)
      if (scope.error) return json({ error: scope.error }, scope.status)
      for (const [dir, entry] of probes) {
        const app = scope.projects.find(item => groupKey(item.groupPath) === key && groupKey(item.directory) === groupKey(dir))
        normalizeProbe(entry.probe, app?.port)
      }
    }
    await settingsStore.saveGroup(body.folderPath, body)
    invalidateCache()
    const { settings, resolved } = await settingsStore.inspect()
    return json({ groupKey: key, groupSettings: settings.groups[key], settings, resolved })
  })

  route('/open-dir', 'POST', async request => {
    if (request.headers.get('X-F10-Action') !== '1') return json({ error: '无效的操作请求' }, 403)
    const body = await request.json()
    const scope = await resolveScopedProjects(body?.session, body?.workspace)
    if (scope.error) return json({ error: scope.error }, scope.status)
    const app = scope.projects.find(item => item.directory === body.path)
    const folder = scope.folders.find(item => item.path === body.path)
    if (!app && !folder) throw new Error('只能打开当前工作区列出的文件夹或应用目录')
    const owner = app || scope.projects.find(item => item.groupPath === folder.path)
    const realDir = await checkLocation({ ...owner, directory: body.path })
    if (!(await stat(realDir)).isDirectory()) throw new Error('目标不是目录')
    if (options.openDirFn) await options.openDirFn(realDir)
    else {
      if (process.platform !== 'win32') throw new Error('仅支持 Windows 资源管理器')
      await new Promise((resolve, reject) => {
        execFile('explorer.exe', [realDir], { windowsHide: true }).once('error', reject).once('spawn', resolve)
      })
    }
    return json({ opened: true, path: realDir })
  })

  async function groupSummary(projects) {
    return Promise.all(projects.map(async app => {
      const { directory, name, framework, port, contextPath, url } = app
      const config = await readStructuredConfig(app)
      const jdbcUrl = config.jdbc?.url || ''
      return {
        directory, name, framework, port: port ?? null, contextPath: contextPath || app.basePath || '', url: url || '',
        jdbcUrl, jdbcSummary: summarizeJdbcUrl(jdbcUrl), redisSetting: config.frame?.redisSetting || '',
        backendServerUrl: config.frontend?.backendServerUrl || '',
      }
    }))
  }

  route('/group-config', ['GET', 'POST'], async request => {
    const post = request.method === 'POST'
    if (post && request.headers.get('X-F10-Action') !== '1') return json({ error: '无效的操作请求' }, 403)
    const body = post ? await request.json() : Object.fromEntries(new URL(request.url, 'http://localhost').searchParams)
    const { session, workspace, folderPath, directories } = body
    const key = groupKey(folderPath)
    if (!key) throw new Error('请提供项目组文件夹路径')
    const scope = await resolveScopedProjects(session, workspace)
    if (scope.error) return json({ error: scope.error }, scope.status)
    const projects = scope.projects.filter(item => groupKey(item.groupPath) === key)
    if (!projects.length) throw new Error('当前工作区未找到该文件夹')
    await Promise.all(projects.map(checkLocation))
    if (!post) return json({ folderPath, apps: await groupSummary(projects) })

    if (body.mode === 'replace-db-host') {
      if (directories !== undefined && (!Array.isArray(directories)
        || directories.some(dir => !projects.some(app => app.directory === dir)))) {
        throw new Error('所选应用不在当前文件夹范围内')
      }
      const { fromHostPort, toHostPort } = body
      replaceJdbcUrlHostPort('', fromHostPort, toHostPort)
      const selected = projects.filter(app => app.framework !== 'frontend' && (!directories || directories.includes(app.directory)))
      const updated = []
      for (const app of selected) {
        const { directory, name } = app
        const oldUrl = (await readStructuredConfig(app)).jdbc.url
        const newUrl = replaceJdbcUrlHostPort(oldUrl, fromHostPort, toHostPort)
        if (oldUrl === newUrl) continue
        const { writtenFiles } = await saveStructuredConfig(app, { jdbc: { url: newUrl } })
        if (writtenFiles.length) {
          updated.push({ directory, name, oldUrl, newUrl })
          invalidateCache(directory)
        }
      }
      return json({ updated, apps: await groupSummary(projects) })
    }
    if (body.mode !== 'update-app') throw new Error('不支持的项目组配置操作')
    const index = projects.findIndex(item => item.directory === body.project)
    if (index < 0) throw new Error('所选应用不在当前文件夹范围内')
    const app = projects[index]
    const payload = { application: {} }
    for (const field of ['port', 'contextPath']) {
      if (body[field] !== undefined) payload.application[field] = body[field]
    }
    if (body.jdbcUrl !== undefined) payload.jdbc = { url: body.jdbcUrl }
    if (body.redisSetting !== undefined) payload.frame = { redisSetting: body.redisSetting }
    if (body.backendServerUrl !== undefined) payload.frontend = { backendServerUrl: body.backendServerUrl }
    const { writtenFiles } = await saveStructuredConfig(app, payload)
    if (writtenFiles.length) {
      invalidateCache(app.directory)
      projects[index] = await reInspectProject(app) || app
    }
    return json({ updated: true, writtenFiles, apps: await groupSummary(projects) })
  })

  route('/app-prefs', 'POST', async request => {
    if (request.headers.get('X-F10-Action') !== '1') return json({ error: '无效的操作请求' }, 403)
    const { session, workspace, directory, project, patch, prefs, expectedRevision, revision } = await request.json()
    const found = await findProjectInScope(session, workspace, directory ?? project)
    if (found.error) return json({ error: found.error }, found.status)
    await checkLocation(found.project)
    const saved = await appPrefsStore.patch(found.project.directory, patch ?? prefs, {
      project: found.project, expectedRevision: expectedRevision ?? revision,
    })
    return json({ directory: found.project.directory, prefs: saved, revision: saved.revision })
  })

  route('/app-prefs/import', 'POST', async request => {
    if (request.headers.get('X-F10-Action') !== '1') return json({ error: '无效的操作请求' }, 403)
    const body = await request.json()
    const scope = await resolveScopedProjects(body.session, body.workspace)
    if (scope.error) return json({ error: scope.error }, scope.status)
    const { defaults } = await settingsStore.load()
    const report = await appPrefsStore.importLegacy(body, {
      projects: scope.projects, checkLocation, defaultDebugPort: defaults.debugPort, onSettingsChanged: invalidateCache,
    })
    return json({ ...report, appPrefs: await appPrefsStore.getScoped(scope.projects) })
  })

  route('/state', 'GET', async request => {
    const query = new URL(request.url, 'http://localhost').searchParams
    const state = await buildState(query)
    return state.error ? json({ error: state.error }, state.status) : json(state)
  })

  route('/action', 'POST', async request => {
    if (request.headers.get('X-F10-Action') !== '1') return json({ error: '无效的操作请求' }, 403)
    const body = await request.json()

    if (['start-folder', 'restart-folder', 'stop-folder'].includes(body?.action)) {
      const folderPath = typeof body.folderPath === 'string' ? body.folderPath.trim() : ''
      if (!folderPath) return json({ error: '请提供项目组文件夹路径' }, 400)
      const scope = await resolveScopedProjects(body?.session, body?.workspace, false)
      if (scope.error) return json({ error: scope.error }, scope.status)
      const folderKey = groupKey(folderPath)
      const targets = scope.projects.filter(item => groupKey(item.groupPath) === folderKey)
      if (body.action !== 'stop-folder') {
        if (process.platform !== 'win32') return json({ error: '当前启动脚本适用于 Windows' }, 400)
        const settings = await settingsStore.load()
        return json(await runner.startFolder({
          folderPath, projects: targets, stages: body.stages, edges: body.edges, restart: body.action === 'restart-folder',
          appPrefsMap: await appPrefsStore.getScoped(targets),
          group: settings.groups[folderKey], defaultDebugPort: settings.defaults.debugPort,
        }))
      }
      if (targets.length) runner.cancelFolder(folderPath)
      let stoppedCount = 0
      for (const item of targets) {
        if (runner.status(item.directory).active) {
          await debuggerManager.detach(item.directory)
          await runner.stop(item.directory)
          stoppedCount++
        }
        if (item.framework !== 'frontend' && item.frontend && runner.statusFrontend(item.directory).active) {
          await runner.stopFrontend(item.directory)
          stoppedCount++
        }
      }
      return json({ stoppedCount })
    }

    const found = await findProjectInScope(body?.session, body?.workspace, body?.project)
    if (found.error) return json({ error: found.error }, found.status)

    const isFirstClassFrontend = found.project.framework === 'frontend'
    const target = isFirstClassFrontend ? 'frontend' : (body.target === 'frontend' ? 'frontend' : 'backend')
    if (body.action === 'clear-logs') {
      await runner.clearLogs(found.project.directory, target)
      return json({
        runtime: runner.status(found.project.directory, true),
        frontendRuntime: !isFirstClassFrontend && found.project.frontend
          ? runner.statusFrontend(found.project.directory, true) : null,
      })
    }

    if (process.platform !== 'win32') return json({ error: '当前启动脚本适用于 Windows' }, 400)
    const planned = body.f9Startup !== undefined && ['start', 'debug', 'restart'].includes(body.action)
    if (planned && (target !== 'backend' || found.project.framework !== 'f9')) return json({ error: '启动依赖仅支持 F9 应用' }, 400)
    const project = planned ? found.project : (await reInspectProject(found.project)) ?? found.project
    const mavenBuild = body.action === 'sync-modules' || body.action === 'clean-modules'
    const updateSnapshots = body.updateSnapshots === true
    if (body.profile !== undefined && typeof body.profile !== 'string') return json({ error: '依赖配置无效' }, 400)
    const launch = ['start', 'debug', 'restart', 'hot-compile', 'sync-modules', 'clean-modules'].includes(body.action)
      ? resolveLaunchOptions({
          ...await launchContext(found.project), project, action: body.action, request: body,
          runtime: runner.status(project.directory),
        }) : {}
    const launchBackend = async (restart = false) => {
      if (restart) launch.beforeStop = () => debuggerManager.detach(project.directory)
      if (!planned) return restart ? runner.restart(project, launch) : runner.start(project, launch)
      const settings = await settingsStore.load()
      return runner.startPlan({
        project, entries: body.f9Startup, projects: found.projects, options: launch, restart,
        appPrefsMap: await appPrefsStore.getScoped(found.projects), groups: settings.groups,
        defaultDebugPort: settings.defaults.debugPort,
      })
    }

    if (isFirstClassFrontend) {
      if (body.action === 'start') {
        await runner.start(project, launch)
      } else if (body.action === 'stop') {
        await runner.stop(project.directory)
      } else if (body.action === 'restart') {
        await runner.restart(project, launch)
      } else if (body.action === 'install') {
        await runner.installFrontendDeps(project)
        invalidateCache(project.directory)
      } else {
        return json({ error: '不支持的前端操作' }, 400)
      }
    } else if (target === 'frontend') {
      if (body.action === 'start') {
        await runner.startFrontend(project, launch)
      } else if (body.action === 'stop') {
        await runner.stopFrontend(project.directory)
      } else if (body.action === 'restart') {
        await runner.restartFrontend(project, launch)
      } else if (body.action === 'install') {
        await runner.installFrontendDeps(project)
        invalidateCache(project.directory)
      } else {
        return json({ error: '不支持的前端操作' }, 400)
      }
    } else if (body.action === 'start' || body.action === 'debug') {
      await launchBackend()
    } else if (body.action === 'stop') {
      await debuggerManager.detach(project.directory)
      await runner.stop(project.directory)
    } else if (body.action === 'restart') {
      await launchBackend(true)
    } else if (body.action === 'hot-compile') {
      await runner.hotCompile(project, { ...launch, mode: 'classes' })
    } else if (mavenBuild) {
      if (body.action === 'clean-modules' && body.expectedModules !== undefined
        && (!Array.isArray(body.expectedModules) || body.expectedModules.some(directory => typeof directory !== 'string'))) {
        return json({ error: '清理范围无效' }, 400)
      }
      await runner.hotCompile(project, { ...launch, mode: body.action === 'clean-modules' ? 'clean' : 'sync' })
    } else if (body.action === 'hot-deploy-jar') {
      await runner.hotCompile(project, { mode: 'jar', gradleLauncher: body.gradleLauncher })
    } else {
      return json({ error: '不支持的操作' }, 400)
    }

    const latestProject = body.action === 'install'
      ? ((await inspectProjectWithEnv(project.directory, { workspaceRoot: found.project.workspaceRoot })) ?? project)
      : project
    const runtime = runner.status(latestProject.directory, true)
    // Keep the older response field for callers; the panel uses the runtime and build results.
    const updateSnapshotsApplied = target === 'backend' && project.framework === 'f9'
      && (mavenBuild ? runtime.compileState?.status === 'ok'
        : ['start', 'debug', 'restart'].includes(body.action) && runtime.active)
    return json({
      project: body.action === 'install' ? latestProject : undefined,
      updateSnapshotsApplied: updateSnapshots ? updateSnapshotsApplied : undefined,
      runtime,
      frontendRuntime: !isFirstClassFrontend && latestProject.frontend
        ? runner.statusFrontend(latestProject.directory, true) : null,
    })
  })

  route('/folders', 'POST', async request => {
    if (request.headers.get('X-F10-Action') !== '1') return json({ error: '无效的操作请求' }, 403)
    return json(await updateFolders(await request.json()))
  })

  route('/config', ['GET', 'POST'], async request => {
    if (request.method === 'GET') {
      const query = new URL(request.url, 'http://localhost').searchParams
      const found = await findProjectInScope(query.get('session'), query.get('workspace'), query.get('project'))
      if (found.error) return json({ error: found.error }, found.status)

      const fileId = query.get('file')
      if (fileId) {
        return json(await readConfigFile(found.project, fileId))
      }
      return json(await readStructuredConfig(found.project))
    }

    if (request.method === 'POST') {
      if (request.headers.get('X-F10-Action') !== '1') return json({ error: '无效的操作请求' }, 403)
      const body = await request.json()
      const found = await findProjectInScope(body?.session, body?.workspace, body?.project)
      if (found.error) return json({ error: found.error }, found.status)

      if (body.mode === 'raw') {
        const saved = await writeConfigFile(found.project, body.file, body.content)
        invalidateCache(found.project.directory)
        const updatedProject = (await reInspectProject(found.project)) ?? found.project
        return json({ project: updatedProject, file: saved.file, content: saved.content })
      }

      if (found.project.framework === 'f9') {
        const javaHome = typeof body.javaHome === 'string' && body.javaHome.trim()
        validateJvmMemoryOptions(body.jvmMemoryOptions, javaHome || found.project.maven?.toolchain?.javaHome)
      }
      let configPayload = body
      if (body?.syncFrontendProxy === true && !body?.frontendDirectory && !found.project.frontend?.directory) {
        const scope = await resolveScopedProjects(body?.session, body?.workspace, false)
        const gKey = groupKey(found.project.groupPath)
        const siblingFe = !scope.error
          ? scope.projects.find(p => p.framework === 'frontend' && groupKey(p.groupPath) === gKey && p.web?.hasBackendUrlVar)
          : null
        if (siblingFe) configPayload = { ...body, frontendDirectory: siblingFe.directory }
      }

      const { writtenFiles } = await saveStructuredConfig(found.project, configPayload)
      invalidateCache(found.project.directory)
      const updatedProject = (await inspectProjectWithEnv(found.project.directory, { workspaceRoot: found.project.workspaceRoot })) ?? found.project
      return json({ project: updatedProject, config: await readStructuredConfig(updatedProject), writtenFiles })
    }

    return json({ error: '不支持的请求方法' }, 405)
  })

  route('/check-db', 'POST', async request => {
    if (request.headers.get('X-F10-Action') !== '1') return json({ error: '无效的操作请求' }, 403)
    const body = await request.json()
    const found = await findProjectInScope(body?.session, body?.workspace, body?.project)
    if (found.error) return json({ error: found.error }, found.status)

    let targetUrl = typeof body.url === 'string' ? body.url.trim() : ''
    if (!targetUrl) {
      const structured = await readStructuredConfig(found.project)
      targetUrl = structured.jdbc?.url || ''
    }
    return json(await testJdbcConnection(targetUrl))
  })

  route('/debug/state', 'GET', async request => {
    const query = new URL(request.url, 'http://localhost').searchParams
    const found = await findProjectInScope(query.get('session'), query.get('workspace'), query.get('project'))
    if (found.error) return json({ error: found.error }, found.status)
    return json({
      runtime: runner.status(found.project.directory),
      debug: debuggerManager.state(found.project.directory),
    })
  })

  route('/debug/sources', 'GET', async request => {
    const query = new URL(request.url, 'http://localhost').searchParams
    const found = await findProjectInScope(query.get('session'), query.get('workspace'), query.get('project'))
    if (found.error) return json({ error: found.error }, found.status)
    if (found.project.framework === 'frontend') return json({ error: '纯前端项目不支持 Java 源码浏览' }, 400)

    const fqcn = query.get('fqcn')
    const file = query.get('file')
    const moduleName = query.get('module') || ''
    if (fqcn) {
      const loc = await findSourceForLocation(found.project, fqcn, file || '')
      if (!loc) return json({ notFound: true, fqcn, file: file || '' })
      return json(await readSourceFile(found.project, loc.moduleName, loc.relativePath))
    }
    if (file) {
      return json(await readSourceFile(found.project, moduleName, file))
    }
    if (query.get('mode') === 'tree') {
      return json(await listSourceTree(found.project, moduleName))
    }
    return json(await listSourceFiles(found.project, query.get('q') || ''))
  })

  route('/debug/action', 'POST', async request => {
    if (request.headers.get('X-F10-Action') !== '1') return json({ error: '无效的操作请求' }, 403)
    const body = await request.json()
    const found = await findProjectInScope(body?.session, body?.workspace, body?.project)
    if (found.error) return json({ error: found.error }, found.status)
    const project = (await inspectProjectWithEnv(found.project.directory, { workspaceRoot: found.project.workspaceRoot })) ?? found.project
    if (project.framework === 'frontend') return json({ error: '纯前端项目不支持 Java 断点调试' }, 400)

    const envContext = await settingsStore.inspect()
    const defaultDbgPort = envContext.effective?.defaults?.debugPort || 5005
    const runtime = runner.status(project.directory)
    const toolchainOverrides = {}
    if (typeof body?.javaHome === 'string' && body.javaHome) toolchainOverrides.javaHome = body.javaHome
    if (typeof body?.gradleLauncher === 'string' && body.gradleLauncher) toolchainOverrides.gradleLauncher = body.gradleLauncher

    if ((body?.action === 'attach' || body?.action === 'thread-dump') && runtime.active && runtime.debug && !runtime.debugPort) {
      return json({ error: '调试端口正在分配，请稍后再试' }, 400)
    }
    if (body?.action === 'attach') {
      if (!runtime.active) return json({ error: '请先启动后端服务，再连接内置调试器' }, 400)
      if (!runtime.debug) return json({ error: '当前运行未开启断点调试端口，请点击「以调试模式重启」' }, 400)
      const state = await debuggerManager.attach(project, {
        debugPort: body.port || runtime.debugPort || defaultDbgPort,
        toolchainOverrides,
      })
      return json({ debug: state })
    }
    if (body?.action === 'detach') {
      return json({ debug: await debuggerManager.detach(project.directory) })
    }
    if (body?.action === 'set-breakpoint') {
      const state = await debuggerManager.setBreakpoint(project, {
        className: body.className,
        line: body.line,
        relativePath: body.relativePath || '',
        moduleName: body.moduleName || '',
      })
      return json({ debug: state })
    }
    if (body?.action === 'remove-breakpoint') {
      const state = await debuggerManager.removeBreakpoint(project, {
        id: body.id,
        className: body.className,
        line: body.line,
      })
      return json({ debug: state })
    }
    if (body?.action === 'clear-breakpoints') {
      return json({ debug: await debuggerManager.clearBreakpoints(project) })
    }
    if (['cont', 'next', 'step', 'step-up'].includes(body?.action)) {
      return json({ debug: await debuggerManager.step(project.directory, body.action) })
    }
    if (body?.action === 'eval') {
      const res = await debuggerManager.evalExpr(project.directory, body.expr)
      return json({ expr: res.expr, result: res.result, debug: res.state })
    }
    if (body?.action === 'inspect') {
      const res = await debuggerManager.inspectExpr(project.directory, body.expr)
      return json({
        expr: res.expr,
        value: res.value,
        summary: res.summary,
        fields: res.fields,
        truncated: res.truncated,
        error: res.error,
        debug: res.state,
      })
    }
    if (body?.action === 'select-frame') {
      const state = await debuggerManager.selectFrame(project.directory, body.frameIndex)
      return json({ debug: state })
    }
    if (body?.action === 'thread-dump') {
      const res = await debuggerManager.threadDump(project, {
        port: body.port || runtime.debugPort || defaultDbgPort,
        toolchainOverrides,
      })
      return json({ dump: res.dump, debug: res.state })
    }
    if (body?.action === 'clear-console') {
      return json({ debug: debuggerManager.clearConsole(project.directory) })
    }
    return json({ error: '不支持的调试操作' }, 400)
  })

  route('/system/metrics', 'GET', async request => {
    const force = new URL(request.url, 'http://localhost').searchParams.get('force') === '1'
    return json(systemMonitor.sampleMetrics({ force }))
  })

  route('/system/ports', 'GET', async request => {
    const query = new URL(request.url, 'http://localhost').searchParams
    const scope = await resolveScopedProjects(query.get('session'), query.get('workspace'), false)
    if (scope.error) return json({ error: scope.error }, scope.status)
    const force = query.get('refresh') === '1'
    const envContext = await settingsStore.inspect()
    const defaultDbgPort = envContext.effective?.defaults?.debugPort || 5005
    const extraPorts = scope.projects
      .filter(p => p.framework !== 'frontend' && !runner.status(p.directory).active)
      .map(p => ({
        port: defaultDbgPort,
        role: 'debug',
        projectDirectory: p.directory,
        projectName: p.name || p.displayName || '',
        framework: p.framework || 'f10',
      }))
    return json(await systemMonitor.scanPorts({
      projects: scope.projects,
      activeRuns: runner.list(),
      extraPorts,
      force,
    }))
  })

  route('/system/kill-port', 'POST', async request => {
    if (request.headers.get('X-F10-Action') !== '1') return json({ error: '无效的操作请求' }, 403)
    const body = await request.json()
    const res = await systemMonitor.killPortProcess({
      pid: body?.pid,
      port: body?.port,
      activeRuns: runner.list(),
    })
    return json(res)
  })
}
