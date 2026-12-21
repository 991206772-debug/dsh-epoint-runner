import { mkdir, readFile, realpath, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path'
import {
  getConfigFilesForFramework,
  readConfigFile,
  readStructuredConfig,
  saveStructuredConfig,
  testJdbcConnection,
  writeConfigFile,
} from './config.js'
import { computeFolderGroups, discoverProjects, inspectProject } from './project.js'
import { createRunner, createTimingsStore, validateJvmMemoryOptions } from './runner.js'
import { withF9Startup } from './f9-startup.js'
import { registerRunnerTools } from './runtime-tools.js'
import { createSystemMonitor } from './monitor.js'
import { createSettingsStore, scanShallowToolCandidates } from './settings.js'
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
const CACHE_TTL_MS = 30_000

function json(body, status = 200) {
  return Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } })
}

function normDirKey(dirPath) {
  return String(dirPath || '').trim().replace(/[\\/]+$/, '').toLowerCase()
}

function uniquePaths(list) {
  const seen = new Set()
  const out = []
  for (const item of Array.isArray(list) ? list : []) {
    if (typeof item !== 'string') continue
    const clean = item.trim().replace(/[\\/]+$/, '')
    const key = normDirKey(clean)
    if (!key || seen.has(key)) continue
    seen.add(key)
    out.push(clean)
  }
  return out
}

export function apply(ctx, options = {}) {
  const projectCache = new Map()
  const storeFile = options.storePath || process.env.DSH_F10_RUNNER_STORE || join(homedir(), '.dsh-f10-runner', 'folders.json')
  const settingsFile = options.settingsPath || process.env.DSH_F10_RUNNER_SETTINGS || join(dirname(storeFile), 'settings.json')
  const timingsFile = options.timingsPath || process.env.DSH_F10_RUNNER_TIMINGS || join(dirname(storeFile), 'timings.json')
  const settingsStore = createSettingsStore({ filePath: settingsFile, env: options.env || process.env })
  const timingsStore = createTimingsStore({ filePath: timingsFile })
  const systemMonitor = createSystemMonitor(options.monitorOptions)
  const getEnvironment = () => settingsStore.inspect()
  const runner = withF9Startup(createRunner({
    spawnTerminal: spec => ctx.subprocess.spawnTerminal(spec),
    getEnvironment,
    timingsStore,
  }), {
    async inspect(item) {
      const [root, target] = await Promise.all([realpath(item.workspaceRoot), realpath(item.directory)])
      const rel = relative(root, target)
      if (rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) {
        throw new Error(item.name + ' 的实际位置超出当前工作区')
      }
      return reInspectProject(item)
    },
  })
  const debuggerManager = createDebuggerManager({ getEnvironment })
  const getUpdate = createUpdateChecker({ fetchFn: options.fetchRelease })
  let folderStoreCache = null

  ctx.effect(() => () => {
    void debuggerManager.dispose()
    void runner.dispose()
  })

  async function loadFolderStore() {
    if (folderStoreCache) return folderStoreCache
    try {
      const raw = await readFile(storeFile, 'utf8')
      const parsed = JSON.parse(raw)
      folderStoreCache = {
        customFolders: uniquePaths(parsed?.customFolders),
        hiddenFolders: uniquePaths(parsed?.hiddenFolders),
        hiddenApps: uniquePaths(parsed?.hiddenApps),
      }
    } catch {
      folderStoreCache = { customFolders: [], hiddenFolders: [], hiddenApps: [] }
    }
    return folderStoreCache
  }

  async function saveFolderStore(next) {
    const normalized = {
      customFolders: uniquePaths(next?.customFolders),
      hiddenFolders: uniquePaths(next?.hiddenFolders),
      hiddenApps: uniquePaths(next?.hiddenApps),
    }
    folderStoreCache = normalized
    await mkdir(dirname(storeFile), { recursive: true })
    await writeFile(storeFile, JSON.stringify(normalized, null, 2), 'utf8')
    return normalized
  }

  function invalidateCache(projectDirectory) {
    if (!projectDirectory) {
      projectCache.clear()
      return
    }
    const targetKey = normDirKey(projectDirectory)
    for (const [cwd, entry] of projectCache.entries()) {
      if (normDirKey(cwd) === targetKey || entry.projects.some(item => normDirKey(item.directory) === targetKey)) {
        projectCache.delete(cwd)
      }
    }
  }

  async function inspectProjectWithEnv(directory, opts = {}) {
    const envContext = await settingsStore.inspect()
    return inspectProject(directory, { ...opts, envContext })
  }

  function reInspectProject(item, fallbackRoot = '') {
    const workspaceRoot = item.workspaceRoot || fallbackRoot
    const extraRoots = item.groupPath && normDirKey(item.groupPath) !== normDirKey(workspaceRoot) ? [item.groupPath] : []
    return inspectProjectWithEnv(item.directory, { workspaceRoot, extraRoots })
  }

  function buildEnvSummary(envContext, projects = []) {
    const res = envContext?.resolved || {}
    const eff = envContext?.effective || {}
    const missingMap = new Map()
    const pushMissing = (key, label, message, appName) => {
      let item = missingMap.get(key)
      if (!item) {
        item = { key, label, message, apps: [] }
        missingMap.set(key, item)
      }
      if (appName && !item.apps.includes(appName)) {
        item.apps.push(appName)
      }
    }

    for (const p of projects) {
      const appLabel = p.displayName || p.name
      if (p.framework === 'f10') {
        if (!p.f10?.toolchain?.gradleLauncher && !res.f10?.gradleLauncher?.valid) {
          pushMissing('f10.gradleLauncher', 'F10 Gradle 启动脚本', res.f10?.gradleLauncher?.message || '未探测到 Gradle 启动脚本', appLabel)
        }
        if (!p.f10?.toolchain?.javaHome && !res.f10?.javaHome?.valid) {
          pushMissing('f10.javaHome', 'F10 JDK 21 (调试用)', res.f10?.javaHome?.message || '未探测到 JDK 21 目录', appLabel)
        }
        if (p.frontend) {
          const pm = p.frontend.packageManager || 'pnpm'
          const pmKey = pm + 'Bin'
          if (!res.frontend?.[pmKey]?.valid) {
            pushMissing(`frontend.${pmKey}`, `前端包管理器 (${pm})`, res.frontend?.[pmKey]?.message || `未探测到 ${pm}`, `${appLabel} (${p.frontend.name || 'vue-web'})`)
          }
        }
      } else if (p.framework === 'f9') {
        if (!p.maven?.toolchain?.javaHome) {
          pushMissing('f9.javaHome', 'F9 JDK 8', res.f9?.javaHome?.message || '未探测到 JDK 8 目录', appLabel)
        }
        if (!p.maven?.toolchain?.mavenBin) {
          pushMissing('f9.mavenBin', 'F9 Maven (mvn.bat)', res.f9?.mavenBin?.message || '未探测到 Maven 命令', appLabel)
        }
        if (p.frontend) {
          const pm = p.frontend.packageManager || 'pnpm'
          const pmKey = pm + 'Bin'
          if (!res.frontend?.[pmKey]?.valid) {
            pushMissing(`frontend.${pmKey}`, `前端包管理器 (${pm})`, res.frontend?.[pmKey]?.message || `未探测到 ${pm}`, `${appLabel} (${p.frontend.name || 'vue-web'})`)
          }
        }
      } else if (p.framework === 'frontend') {
        const pm = p.web?.packageManager || 'pnpm'
        const pmKey = pm + 'Bin'
        if (!res.frontend?.[pmKey]?.valid) {
          pushMissing(`frontend.${pmKey}`, `前端包管理器 (${pm})`, res.frontend?.[pmKey]?.message || `未探测到 ${pm}`, appLabel)
        }
      }
    }

    const missingItems = [...missingMap.values()]
    return {
      defaultDebugPort: eff.defaults?.debugPort || 5005,
      f10: {
        gradleOk: Boolean(res.f10?.gradleLauncher?.valid),
        javaOk: Boolean(res.f10?.javaHome?.valid),
        gradleLauncher: eff.f10?.gradleLauncher || '',
        javaHome: eff.f10?.javaHome || '',
      },
      f9: {
        javaOk: Boolean(res.f9?.javaHome?.valid),
        mavenOk: Boolean(res.f9?.mavenBin?.valid),
      },
      frontend: {
        pnpmOk: Boolean(res.frontend?.pnpmBin?.valid),
        npmOk: Boolean(res.frontend?.npmBin?.valid),
        yarnOk: Boolean(res.frontend?.yarnBin?.valid),
      },
      relevantMissingCount: missingItems.length,
      missingItems,
    }
  }

  async function getWorkspaceProjects(cwd, forceRefresh = false) {
    const now = Date.now()
    const cached = projectCache.get(cwd)
    if (!forceRefresh && cached && now - cached.scannedAt < CACHE_TTL_MS) {
      return cached.projects
    }
    const envContext = await settingsStore.inspect({ forceRefresh })
    const projects = await discoverProjects(cwd, { envContext })
    projectCache.set(cwd, { projects, scannedAt: now })
    return projects
  }

  function isProjectActive(project) {
    if (runner.status(project.directory).active) return true
    if (project.frontend && runner.statusFrontend(project.directory).active) return true
    return false
  }

  function annotateGroupMetadata(items, scopeRoot, fallbackTitle, folderSource) {
    const { byDir } = computeFolderGroups(items, scopeRoot, fallbackTitle)
    return items.map(item => {
      const meta = byDir.get(item.directory)
      const groupName = meta?.groupName || fallbackTitle || basename(scopeRoot || dirname(item.directory)) || item.name
      const groupPath = meta?.groupPath || scopeRoot || dirname(item.directory)
      return {
        ...item,
        workspaceRoot: item.workspaceRoot || scopeRoot,
        groupName,
        groupPath,
        subPath: meta?.subPath || '',
        folderSource,
      }
    })
  }

  function enrichAndGroupProjects(allItems, { hiddenSet = new Set(), hiddenAppSet = new Set(), respectHidden = true } = {}) {
    const groupMap = new Map()
    for (const item of allItems) {
      const gPath = item.groupPath || item.workspaceRoot || dirname(item.directory)
      const gKey = normDirKey(gPath)
      let group = groupMap.get(gKey)
      if (!group) {
        group = {
          id: gPath,
          name: item.groupName || basename(gPath) || item.name,
          path: gPath,
          source: item.folderSource === 'custom' ? 'custom' : 'scanned',
          apps: [],
        }
        groupMap.set(gKey, group)
      } else if (item.folderSource === 'custom') {
        group.source = 'custom'
      }
      group.apps.push(item)
    }

    const visibleProjects = []
    const folders = []
    const hiddenFolders = []
    const hiddenApps = []

    for (const [gKey, group] of groupMap.entries()) {
      const groupActiveCount = group.apps.filter(isProjectActive).length
      if (respectHidden && hiddenSet.has(gKey) && groupActiveCount === 0) {
        hiddenFolders.push({
          path: group.path,
          name: group.name,
          appCount: group.apps.length,
        })
        continue
      }

      const visibleGroupApps = []
      for (const app of group.apps) {
        if (respectHidden && hiddenAppSet.has(normDirKey(app.directory)) && !isProjectActive(app)) {
          hiddenApps.push({
            path: app.directory,
            name: app.name,
            subPath: app.subPath || '',
            groupName: group.name,
            groupPath: group.path,
            framework: app.framework,
            port: app.port ?? null,
          })
          continue
        }
        visibleGroupApps.push(app)
      }

      if (!visibleGroupApps.length) continue

      // 计算组内前端的代理一致性与匹配后端端口
      const backends = visibleGroupApps.filter(a => a.framework !== 'frontend' && a.port)
      const events = []
      const enrichedApps = visibleGroupApps.map(app => {
        const rt = runner.status(app.directory)
        for (const ev of rt.recentEvents || []) {
          events.push({ ...ev, appDir: app.directory, appName: app.name, framework: app.framework })
        }
        if (app.framework !== 'frontend' || !app.web) return app

        let matchedBackend = null
        if (backends.length === 1) {
          matchedBackend = backends[0]
        } else if (backends.length > 1 && app.web.backendServerUrl) {
          matchedBackend = backends.find(b => app.web.backendServerUrl.includes(':' + b.port))
            || backends.find(b => b.contextPath && b.contextPath !== '/' && app.web.backendServerUrl.includes(b.contextPath.replace(/\/+$/, '')))
            || null
        }
        const matchedPort = matchedBackend?.port || null
        const proxyMismatch = Boolean(
          app.web.backendServerUrl && matchedPort
          && app.web.backendServerUrl.replace(/\/+$/, '') !== 'http://localhost:' + matchedPort,
        )
        return {
          ...app,
          web: {
            ...app.web,
            matchedBackendPort: matchedPort,
            proxyMismatch,
          },
        }
      })

      events.sort((a, b) => String(b.time || '').localeCompare(String(a.time || '')))
      visibleProjects.push(...enrichedApps)
      folders.push({
        id: group.path,
        name: group.name,
        path: group.path,
        source: group.source,
        appDirs: enrichedApps.map(a => a.directory),
        activeCount: visibleGroupApps.filter(isProjectActive).length,
        events: events.slice(0, 20),
      })
    }

    return { projects: visibleProjects, folders, hiddenFolders, hiddenApps }
  }

  async function resolveScopedProjects(session, workspace, forceRefresh = false) {
    if (typeof session === 'string' && session) {
      const cwd = ctx.sessions.get(session)?.header?.cwd
      if (!cwd) return { error: '打开一个有本地工作目录的 DSH 会话。', status: 404 }
      const rawProjects = await getWorkspaceProjects(cwd, forceRefresh)
      const annotated = annotateGroupMetadata(
        rawProjects.map(item => ({ ...item, workspaceId: '', workspaceTitle: '' })),
        cwd,
        basename(cwd),
        'scanned',
      )
      const grouped = enrichAndGroupProjects(annotated, { respectHidden: false })
      return { workspaces: [], ...grouped }
    }

    const store = await loadFolderStore()
    const hiddenSet = new Set(store.hiddenFolders.map(normDirKey))
    const hiddenAppSet = new Set(store.hiddenApps.map(normDirKey))
    const workspaces = ctx.workspaceRegistry.list().map(item => ({
      id: item.id, title: item.title, path: item.path,
    }))

    if (typeof workspace === 'string' && workspace) {
      const target = ctx.workspaceRegistry.get(workspace)
      if (!target?.path) return { error: '工作区没有本地目录', status: 404 }
      const rawProjects = await getWorkspaceProjects(target.path, forceRefresh)
      const annotated = annotateGroupMetadata(
        rawProjects.map(item => ({ ...item, workspaceId: target.id, workspaceTitle: target.title })),
        target.path,
        target.title,
        'scanned',
      )
      const grouped = enrichAndGroupProjects(annotated, { hiddenSet, hiddenAppSet, respectHidden: true })
      return { workspaces, ...grouped }
    }

    const wsGroups = await Promise.all(workspaces.map(async item => {
      if (!item.path) return []
      const list = await getWorkspaceProjects(item.path, forceRefresh).catch(() => [])
      return annotateGroupMetadata(
        list.map(project => ({ ...project, workspaceId: item.id, workspaceTitle: item.title })),
        item.path,
        item.title,
        'scanned',
      )
    }))

    const customGroups = await Promise.all(store.customFolders.map(async dir => {
      const list = await getWorkspaceProjects(dir, forceRefresh).catch(() => [])
      return annotateGroupMetadata(
        list.map(project => ({ ...project, workspaceId: '', workspaceTitle: basename(dir) })),
        dir,
        basename(dir),
        'custom',
      )
    }))

    const byDir = new Map()
    const moduleDirs = new Set()
    for (const list of [...customGroups, ...wsGroups]) {
      for (const project of list) {
        const previous = byDir.get(project.directory)
        if (!previous || (project.f10Frontend && !previous.f10Frontend)) byDir.set(project.directory, project)
        for (const child of project.f10Frontend?.modules || []) moduleDirs.add(child.directory)
      }
    }
    // A nested workspace can also be registered separately. Keep existing runs recoverable below.
    for (const dir of moduleDirs) byDir.delete(dir)

    for (const active of runner.list()) {
      if (active.active && !byDir.has(active.directory)) {
        const recovered = await inspectProjectWithEnv(active.directory).catch(() => null)
        if (recovered) {
          const parentPath = dirname(recovered.directory)
          byDir.set(recovered.directory, {
            ...recovered,
            workspaceId: '',
            workspaceTitle: '运行中',
            groupName: basename(parentPath) || recovered.name,
            groupPath: parentPath,
            subPath: '',
            folderSource: 'scanned',
          })
        }
      }
    }

    const grouped = enrichAndGroupProjects([...byDir.values()], { hiddenSet, hiddenAppSet, respectHidden: true })
    return { workspaces, ...grouped }
  }

  async function findProjectInScope(session, workspace, projectDir) {
    const scope = await resolveScopedProjects(session, workspace, false)
    if (scope.error) return { error: scope.error, status: scope.status }
    const project = scope.projects.find(item => item.directory === projectDir)
    if (!project) return { error: '工作区中未找到这个工程', status: 404 }
    return { project, projects: scope.projects }
  }

  async function resolveRuntimeProject(session, directory, refresh) {
    const cwd = ctx.sessions.get(session)?.header?.cwd
    if (!cwd || !isAbsolute(directory)) throw new Error('请在当前 DSH 会话中指定本地工程绝对目录。')
    const [workspace, target] = await Promise.all([realpath(cwd), realpath(directory)])
    const within = (root, item) => {
      const rel = relative(root, item)
      return rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel)
    }
    if (!within(workspace, target)) throw new Error('工程目录超出当前 DSH 工作区。')

    const scope = await resolveScopedProjects(session, null, false)
    if (scope.error) throw new Error(scope.error)
    const exact = scope.projects.find(app => normDirKey(app.directory) === normDirKey(target))
    const candidates = scope.projects.filter(app => app.framework !== 'frontend' && within(target, app.directory))
    const selected = exact || (candidates.length === 1 ? candidates[0] : null)
    if (!selected) throw new Error(candidates.length ? '目录下有多个应用，请指定应用目录。' : '工作区中未找到这个应用。')
    if (!within(workspace, await realpath(selected.directory))) throw new Error('应用的实际位置超出当前 DSH 工作区。')
    if (!refresh) return selected
    const workspaceRoot = selected.workspaceRoot || workspace
    const project = await reInspectProject(selected, workspaceRoot)
    if (!project) throw new Error('读取应用启动配置失败。')
    return {
      ...project,
      workspaceRoot,
      ...(selected.groupName ? { groupName: selected.groupName } : {}),
      ...(selected.groupPath ? { groupPath: selected.groupPath } : {}),
      ...(selected.web?.matchedBackendPort && project.web ? {
        web: { ...project.web, matchedBackendPort: selected.web.matchedBackendPort },
      } : {}),
    }
  }

  async function listRuntimeProjects(session, directory) {
    const cwd = ctx.sessions.get(session)?.header?.cwd
    if (!cwd || (directory !== undefined && !isAbsolute(directory))) {
      throw new Error('请在当前 DSH 会话中指定本地工程绝对目录。')
    }
    const requested = directory === undefined ? cwd : directory
    const [workspace, target] = await Promise.all([realpath(cwd), realpath(requested)])
    const within = (root, item) => {
      const rel = relative(root, item)
      return rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel)
    }
    if (!within(workspace, target)) throw new Error('查询目录超出当前 DSH 工作区。')

    const scope = await resolveScopedProjects(session, null, false)
    if (scope.error) throw new Error(scope.error)
    return scope.projects.filter(app => within(target, app.directory))
  }

  const installTools = toolCtx => registerRunnerTools(toolCtx, {
    runner,
    resolveProject: resolveRuntimeProject,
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
          return await fetch(request)
        } catch (error) {
          return json({ error: error.message }, 400)
        }
      },
    }))
  }

  route('/update', 'GET', async () => json({ update: await getUpdate() }))

  route('/settings', ['GET', 'POST'], async request => {
    if (request.method === 'GET') {
      const query = new URL(request.url, 'http://localhost').searchParams
      const forceRefresh = query.get('refresh') === '1'
      const inspected = await settingsStore.inspect({ forceRefresh })
      return json({
        storePath: settingsStore.filePath,
        ...inspected,
      })
    }

    if (request.method === 'POST') {
      if (request.headers.get('X-F10-Action') !== '1') return json({ error: '无效的操作请求' }, 403)
      const body = await request.json()
      await settingsStore.save(body || {}, { validate: true })
      invalidateCache()
      const inspected = await settingsStore.inspect({ forceRefresh: true })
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

  route('/state', 'GET', async request => {
    const query = new URL(request.url, 'http://localhost').searchParams
    const session = query.get('session')
    const workspace = query.get('workspace')
    const forceRefresh = query.get('refresh') === '1'

    const [scope, envContext] = await Promise.all([
      resolveScopedProjects(session, workspace, forceRefresh),
      settingsStore.inspect({ forceRefresh }),
      timingsStore.load(),
    ])
    if (scope.error) return json({ error: scope.error }, scope.status)

    const requested = query.get('project')
    const selected = scope.projects.find(project => project.directory === requested) ?? scope.projects[0]
    const selectedIsFe = selected?.framework === 'frontend'
    return json({
      workspaces: scope.workspaces,
      folders: scope.folders,
      hiddenFolders: scope.hiddenFolders,
      hiddenApps: scope.hiddenApps || [],
      projects: scope.projects.map(project => ({
        ...project,
        runtime: runner.status(project.directory),
        frontendRuntime: project.framework !== 'frontend' && project.frontend
          ? runner.statusFrontend(project.directory) : null,
      })),
      selected: selected?.directory ?? null,
      runtime: selected ? runner.status(selected.directory, true, query.get('logCursor')) : null,
      debugSummary: selected && !selectedIsFe ? debuggerManager.summary(selected.directory) : null,
      frontendRuntime: selected && !selectedIsFe && selected.frontend
        ? runner.statusFrontend(selected.directory, true, query.get('frontendLogCursor')) : null,
      activeRuns: runner.list().filter(item => item.active),
      systemMetrics: systemMonitor.sampleMetrics(),
      envSummary: buildEnvSummary(envContext, scope.projects),
      configFilesMap: {
        f10: getConfigFilesForFramework('f10'),
        f9: getConfigFilesForFramework('f9'),
        frontend: getConfigFilesForFramework('frontend'),
      },
    })
  })

  route('/action', 'POST', async request => {
    if (request.headers.get('X-F10-Action') !== '1') return json({ error: '无效的操作请求' }, 403)
    const body = await request.json()

    if (body?.action === 'stop-folder') {
      const folderPath = typeof body.folderPath === 'string' ? body.folderPath.trim() : ''
      if (!folderPath) return json({ error: '请提供要停止的文件夹路径' }, 400)
      const scope = await resolveScopedProjects(body?.session, body?.workspace, false)
      if (scope.error) return json({ error: scope.error }, scope.status)
      const folderKey = normDirKey(folderPath)
      const targets = scope.projects.filter(item => normDirKey(item.groupPath) === folderKey)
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
      runner.clearLogs(found.project.directory, target)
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
    const launchBackend = (options, restart = false) => planned
      ? runner.startPlan({ project, entries: body.f9Startup, projects: found.projects, options, restart })
      : restart ? runner.restart(project, options) : runner.start(project, options)
    const moduleSyncMode = ['reactor', 'parallel', 'legacy'].includes(body.moduleSyncMode) ? body.moduleSyncMode : undefined
    const updateSnapshots = body.updateSnapshots === true
    const mavenBuild = body.action === 'sync-modules' || body.action === 'clean-modules'

    if (isFirstClassFrontend) {
      if (body.action === 'start') {
        await runner.start(project, { port: body.port })
      } else if (body.action === 'stop') {
        await runner.stop(project.directory)
      } else if (body.action === 'restart') {
        await runner.restart(project, { port: body.port })
      } else if (body.action === 'install') {
        await runner.installFrontendDeps(project)
        invalidateCache(project.directory)
      } else {
        return json({ error: '不支持的前端操作' }, 400)
      }
    } else if (target === 'frontend') {
      if (body.action === 'start') {
        await runner.startFrontend(project, { port: body.port })
      } else if (body.action === 'stop') {
        await runner.stopFrontend(project.directory)
      } else if (body.action === 'restart') {
        await runner.restartFrontend(project, { port: body.port })
      } else if (body.action === 'install') {
        await runner.installFrontendDeps(project)
        invalidateCache(project.directory)
      } else {
        return json({ error: '不支持的前端操作' }, 400)
      }
    } else if (body.action === 'start' || body.action === 'debug') {
      if (typeof body.profile !== 'string') return json({ error: '依赖配置无效' }, 400)
      const wantDebug = body.action === 'debug' || Boolean(body.debug)
      const wantSuspend = typeof body.debugSuspend === 'boolean' ? body.debugSuspend : body.action === 'debug'
      await launchBackend({
        profile: body.profile,
        debug: wantDebug,
        debugPort: body.debugPort,
        autoDebugPort: Boolean(body.autoDebugPort),
        debugSuspend: wantSuspend,
        syncModules: body.syncModules,
        moduleSyncMode,
        updateSnapshots,
        jrebel: Boolean(body.jrebel),
        gradleLauncher: body.gradleLauncher,
        javaHome: body.javaHome,
        mavenBin: body.mavenBin,
        mavenSettings: body.mavenSettings,
        jrebelJar: body.jrebelJar,
        jvmMemoryOptions: body.jvmMemoryOptions,
      })
    } else if (body.action === 'stop') {
      await debuggerManager.detach(project.directory)
      await runner.stop(project.directory)
    } else if (body.action === 'restart') {
      const overrides = {}
      if (typeof body.debug === 'boolean') overrides.debug = body.debug
      if (typeof body.debugSuspend === 'boolean') overrides.debugSuspend = body.debugSuspend
      if (typeof body.debugPort === 'number' && Number.isFinite(body.debugPort)) overrides.debugPort = body.debugPort
      if (typeof body.autoDebugPort === 'boolean') overrides.autoDebugPort = body.autoDebugPort
      if (typeof body.jrebel === 'boolean') overrides.jrebel = body.jrebel
      if (typeof body.syncModules === 'boolean') overrides.syncModules = body.syncModules
      if (moduleSyncMode) overrides.moduleSyncMode = moduleSyncMode
      if (updateSnapshots) overrides.updateSnapshots = true
      for (const key of ['gradleLauncher', 'javaHome', 'mavenBin', 'mavenSettings', 'jrebelJar']) {
        if (typeof body[key] === 'string' && body[key]) overrides[key] = body[key]
      }
      if (project.framework === 'f9' && body.jvmMemoryOptions !== undefined) {
        overrides.jvmMemoryOptions = body.jvmMemoryOptions
      }
      overrides.beforeStop = () => debuggerManager.detach(project.directory)
      await launchBackend(overrides, true)
    } else if (body.action === 'hot-compile') {
      await runner.hotCompile(project, {
        mode: 'classes',
        gradleLauncher: body.gradleLauncher,
        javaHome: body.javaHome,
        mavenBin: body.mavenBin,
        mavenSettings: body.mavenSettings,
      })
    } else if (mavenBuild) {
      if (body.profile !== undefined && typeof body.profile !== 'string') return json({ error: '依赖配置无效' }, 400)
      if (body.action === 'clean-modules' && body.expectedModules !== undefined
        && (!Array.isArray(body.expectedModules) || body.expectedModules.some(directory => typeof directory !== 'string'))) {
        return json({ error: '清理范围无效' }, 400)
      }
      await runner.hotCompile(project, {
        mode: body.action === 'clean-modules' ? 'clean' : 'sync',
        profile: body.profile,
        expectedModules: body.expectedModules,
        moduleSyncMode,
        javaHome: body.javaHome,
        mavenBin: body.mavenBin,
        mavenSettings: body.mavenSettings,
        updateSnapshots,
      })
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
    const body = await request.json()
    const action = body?.action
    const store = await loadFolderStore()

    if (action === 'add') {
      const rawPath = typeof body?.path === 'string' ? body.path.trim() : ''
      if (!rawPath || !isAbsolute(rawPath)) return json({ error: '请输入有效的本地绝对路径' }, 400)
      let realDir
      try {
        const st = await stat(rawPath)
        if (!st.isDirectory()) return json({ error: '指定路径不是文件夹' }, 400)
        realDir = await realpath(rawPath)
      } catch {
        return json({ error: '文件夹不存在或无法访问：' + rawPath }, 400)
      }

      const envContext = await settingsStore.inspect()
      const discovered = await discoverProjects(realDir, { envContext })
      if (!discovered.length) {
        return json({ error: '该目录及子目录未识别到 F10、F9 或 Web 前端工程' }, 400)
      }

      const dirKey = normDirKey(realDir)
      const wasHidden = store.hiddenFolders.some(p => normDirKey(p) === dirKey)
      const nextHidden = store.hiddenFolders.filter(p => normDirKey(p) !== dirKey)
      const discoveredSet = new Set(discovered.map(d => normDirKey(d.directory)))
      const nextHiddenApps = store.hiddenApps.filter(p => !discoveredSet.has(normDirKey(p)))
      const registeredWorkspaces = ctx.workspaceRegistry.list().map(w => normDirKey(w.path))
      const alreadyTracked = registeredWorkspaces.includes(dirKey) || store.customFolders.some(p => normDirKey(p) === dirKey)
      const nextCustom = alreadyTracked || wasHidden ? store.customFolders : [realDir, ...store.customFolders]

      await saveFolderStore({ customFolders: nextCustom, hiddenFolders: nextHidden, hiddenApps: nextHiddenApps })
      invalidateCache()
      return json({
        folderPath: realDir,
        name: basename(realDir),
        appCount: discovered.length,
        restored: wasHidden,
      })
    }

    if (action === 'remove-app') {
      const rawPaths = Array.isArray(body?.paths)
        ? body.paths
        : (typeof body?.path === 'string' ? [body.path] : [])
      const targetPaths = uniquePaths(rawPaths)
      if (!targetPaths.length) return json({ error: '请指定要移出的应用' }, 400)

      const scope = await resolveScopedProjects(body?.session, body?.workspace, false)
      const scopeProjects = scope.error ? [] : scope.projects
      const removed = []
      const nextHiddenApps = store.hiddenApps.slice()

      for (const p of targetPaths) {
        const key = normDirKey(p)
        const app = scopeProjects.find(item => normDirKey(item.directory) === key)
        if (app && isProjectActive(app)) {
          return json({ error: `请先停止「${app.name}」后再移出列表` }, 400)
        }
        if (!nextHiddenApps.some(h => normDirKey(h) === key)) {
          nextHiddenApps.push(app?.directory || p)
        }
        removed.push({
          path: app?.directory || p,
          name: app?.name || basename(p),
          framework: app?.framework || 'f9',
          groupName: app?.groupName || '',
        })
      }

      await saveFolderStore({
        customFolders: store.customFolders,
        hiddenFolders: store.hiddenFolders,
        hiddenApps: nextHiddenApps,
      })
      invalidateCache()
      return json({ removed })
    }

    if (action === 'restore-app') {
      const target = typeof body?.path === 'string' ? body.path.trim() : ''
      if (!target) return json({ error: '请提供要恢复的应用路径' }, 400)
      const key = normDirKey(target)
      await saveFolderStore({
        customFolders: store.customFolders,
        hiddenFolders: store.hiddenFolders,
        hiddenApps: store.hiddenApps.filter(h => normDirKey(h) !== key),
      })
      invalidateCache()
      return json({ restored: true })
    }

    if (action === 'remove') {
      const rawPaths = Array.isArray(body?.paths)
        ? body.paths
        : (typeof body?.path === 'string' ? [body.path] : [])
      const targetPaths = uniquePaths(rawPaths)
      if (!targetPaths.length) return json({ error: '请指定要移出的文件夹' }, 400)

      const scope = await resolveScopedProjects(body?.session, body?.workspace, false)
      const scopeProjects = scope.error ? [] : scope.projects
      const customSet = new Set(store.customFolders.map(normDirKey))

      for (const p of targetPaths) {
        const key = normDirKey(p)
        const appsInFolder = scopeProjects.filter(item => normDirKey(item.groupPath) === key)
        if (appsInFolder.some(isProjectActive)) {
          const label = appsInFolder[0]?.groupName || basename(p)
          return json({ error: `请先停止「${label}」下运行中的服务，再移出列表` }, 400)
        }
      }

      const removed = []
      let nextCustom = store.customFolders.slice()
      let nextHidden = store.hiddenFolders.slice()
      for (const p of targetPaths) {
        const key = normDirKey(p)
        if (customSet.has(key)) {
          nextCustom = nextCustom.filter(c => normDirKey(c) !== key)
          removed.push({ path: p, source: 'custom' })
        } else {
          if (!nextHidden.some(h => normDirKey(h) === key)) nextHidden.push(p)
          removed.push({ path: p, source: 'scanned' })
        }
      }

      await saveFolderStore({
        customFolders: nextCustom,
        hiddenFolders: nextHidden,
        hiddenApps: store.hiddenApps,
      })
      invalidateCache()
      return json({ removed })
    }

    if (action === 'restore') {
      if (body?.all === true) {
        await saveFolderStore({ customFolders: store.customFolders, hiddenFolders: [], hiddenApps: [] })
      } else {
        const target = typeof body?.path === 'string' ? body.path.trim() : ''
        if (!target) return json({ error: '请提供要恢复的文件夹路径' }, 400)
        const key = normDirKey(target)
        await saveFolderStore({
          customFolders: store.customFolders,
          hiddenFolders: store.hiddenFolders.filter(h => normDirKey(h) !== key),
          hiddenApps: store.hiddenApps,
        })
      }
      invalidateCache()
      return json({ restored: true })
    }

    return json({ error: '不支持的文件夹操作' }, 400)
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
        const gKey = normDirKey(found.project.groupPath)
        const siblingFe = !scope.error
          ? scope.projects.find(p => p.framework === 'frontend' && normDirKey(p.groupPath) === gKey && p.web?.hasBackendUrlVar)
          : null
        if (siblingFe) configPayload = { ...body, frontendDirectory: siblingFe.directory }
      }

      await saveStructuredConfig(found.project, configPayload)
      invalidateCache(found.project.directory)
      const updatedProject = (await inspectProjectWithEnv(found.project.directory, { workspaceRoot: found.project.workspaceRoot })) ?? found.project
      return json({ project: updatedProject, config: await readStructuredConfig(updatedProject) })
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
