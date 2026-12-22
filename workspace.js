import { mkdir, readFile, realpath, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path'
import { getConfigFilesForFramework } from './config.js'
import { computeFolderGroups, discoverProjects, inspectProject } from './project.js'
import { attachF9StartupHints } from './f9-routing.js'
import { groupKey } from './settings.js'

const CACHE_TTL_MS = 30_000

// 只检查已发现工程的配置文件元数据。共享的工作区配置和前端目录每次只查一次。
async function configStamps(projects, root) {
  const stamps = new Map()
  function stamp(path) {
    if (!stamps.has(path)) {
      stamps.set(path, stat(path, { bigint: true }).then(file =>
        [file.mtimeNs, file.ctimeNs, file.size].join(':')).catch(error => error.code))
    }
    return stamps.get(path)
  }
  return new Map(await Promise.all(projects.map(async app => {
    const files = new Set([join(root, '.devflow/local.json'), join(app.directory, '.devflow/local.json')])
    for (const project of [app, app.frontend].filter(Boolean)) {
      for (const { relativePath } of getConfigFilesForFramework(project.framework)) {
        files.add(join(project.directory, relativePath))
      }
      if (project.framework === 'frontend') {
        for (const dir of [root, project.directory, project.installDirectory, project.web?.installDirectory]) {
          if (dir) files.add(join(dir, 'eui.config.json'))
        }
        if (project.web?.viteConfigFile) files.add(join(project.directory, project.web.viteConfigFile))
      } else if (project.framework === 'f10') {
        files.add(join(project.directory, 'build.gradle.kts'))
        files.add(join(project.directory, 'settings.gradle.kts'))
      } else {
        files.add(join(project.directory, 'src/main/webapp/WEB-INF/web.xml'))
      }
    }
    return [app.directory, (await Promise.all([...files].map(stamp))).join('|')]
  })))
}

function uniquePaths(list) {
  const seen = new Set()
  const out = []
  for (const item of Array.isArray(list) ? list : []) {
    if (typeof item !== 'string') continue
    const clean = item.trim().replace(/[\\/]+$/, '')
    const key = groupKey(clean)
    if (!key || seen.has(key)) continue
    seen.add(key)
    out.push(clean)
  }
  return out
}

export function createWorkspaceManager({ ctx, storeFile, settingsStore, listRuns }) {
  const projectCache = new Map()
  let folderStoreCache = null
  const getActiveRuns = () => listRuns().filter(run => run.active)

  async function checkLocation(item) {
    const [root, target] = await Promise.all([realpath(item.workspaceRoot || item.groupPath), realpath(item.directory)])
    const rel = relative(root, target)
    if (rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) {
      throw new Error(item.name + ' 的实际位置超出当前工作区')
    }
    return target
  }

  async function inspect(item) {
    await checkLocation(item)
    return reInspectProject(item)
  }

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
    await mkdir(dirname(storeFile), { recursive: true })
    await writeFile(storeFile, JSON.stringify(normalized, null, 2), 'utf8')
    folderStoreCache = normalized
    invalidateCache()
    return normalized
  }

  function invalidateCache(projectDirectory) {
    if (!projectDirectory) {
      projectCache.clear()
      return
    }
    const targetKey = groupKey(projectDirectory)
    for (const [cwd, entry] of projectCache.entries()) {
      if (groupKey(cwd) === targetKey || entry.projects.some(item => groupKey(item.directory) === targetKey)) {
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
    const extraRoots = item.groupPath && groupKey(item.groupPath) !== groupKey(workspaceRoot) ? [item.groupPath] : []
    return inspectProjectWithEnv(item.directory, { workspaceRoot, extraRoots })
  }

  async function getWorkspaceProjects(cwd, forceRefresh = false) {
    const now = Date.now()
    const cached = projectCache.get(cwd)
    if (!forceRefresh && cached && now - cached.scannedAt < CACHE_TTL_MS) {
      const current = await configStamps(cached.projects, cwd)
      if (cached.projects.every(app => current.get(app.directory) === cached.stamps.get(app.directory))) {
        return cached.projects
      }
    }
    const envContext = await settingsStore.inspect({ forceRefresh })
    const projects = await discoverProjects(cwd, { envContext })
    const { isContainerRoot, byDir } = computeFolderGroups(projects, cwd)
    if (isContainerRoot) {
      const groups = Map.groupBy(projects.filter(app => app.framework === 'f9'), app => byDir.get(app.directory).groupPath)
      await Promise.all([...groups.values()].map(apps => attachF9StartupHints(apps, { unresolvedOnly: true })))
    }
    projectCache.set(cwd, { projects, scannedAt: now, stamps: await configStamps(projects, cwd) })
    return projects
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

  function enrichAndGroupProjects(allItems, { hiddenSet = new Set(), hiddenAppSet = new Set(), activeRuns = getActiveRuns() } = {}) {
    const activeDirs = new Set(activeRuns.map(run => run.directory))
    const groupMap = new Map()
    for (const item of allItems) {
      const gPath = item.groupPath || item.workspaceRoot || dirname(item.directory)
      const gKey = groupKey(gPath)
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
      if (hiddenSet.has(gKey) && !group.apps.some(app => activeDirs.has(app.directory))) {
        hiddenFolders.push({
          path: group.path,
          name: group.name,
          appCount: group.apps.length,
        })
        continue
      }

      const visibleGroupApps = []
      for (const app of group.apps) {
        if (hiddenAppSet.has(groupKey(app.directory)) && !activeDirs.has(app.directory)) {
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
      const enrichedApps = visibleGroupApps.map(app => {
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

      visibleProjects.push(...enrichedApps)
      folders.push({
        id: group.path,
        name: group.name,
        path: group.path,
        source: group.source,
        appDirs: enrichedApps.map(a => a.directory),
      })
    }

    const stamps = visibleProjects.map(app => projectCache.get(app.workspaceRoot)?.stamps.get(app.directory))
    return { projects: visibleProjects, folders, hiddenFolders, hiddenApps, activeRuns, stamps }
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
      const grouped = enrichAndGroupProjects(annotated)
      return { workspaces: [], ...grouped }
    }

    const store = await loadFolderStore()
    const hiddenSet = new Set(store.hiddenFolders.map(groupKey))
    const hiddenAppSet = new Set(store.hiddenApps.map(groupKey))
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
      const grouped = enrichAndGroupProjects(annotated, { hiddenSet, hiddenAppSet })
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

    const activeRuns = getActiveRuns()
    for (const active of activeRuns) {
      if (!byDir.has(active.directory)) {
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

    const grouped = enrichAndGroupProjects([...byDir.values()], { hiddenSet, hiddenAppSet, activeRuns })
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
    const exact = scope.projects.find(app => groupKey(app.directory) === groupKey(target))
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

  async function updateFolders(body) {
    const action = body?.action
    const store = await loadFolderStore()

    if (action === 'add') {
      const rawPath = typeof body?.path === 'string' ? body.path.trim() : ''
      if (!rawPath || !isAbsolute(rawPath)) throw new Error('请输入有效的本地绝对路径')
      const st = await stat(rawPath).catch(() => null)
      if (st && !st.isDirectory()) throw new Error('指定路径不是文件夹')
      const realDir = st && await realpath(rawPath).catch(() => null)
      if (!realDir) throw new Error('文件夹不存在或无法访问：' + rawPath)

      const envContext = await settingsStore.inspect()
      const discovered = await discoverProjects(realDir, { envContext })
      if (!discovered.length) {
        throw new Error('该目录及子目录未识别到 F10、F9 或 Web 前端工程')
      }

      const dirKey = groupKey(realDir)
      const wasHidden = store.hiddenFolders.some(p => groupKey(p) === dirKey)
      const nextHidden = store.hiddenFolders.filter(p => groupKey(p) !== dirKey)
      const discoveredSet = new Set(discovered.map(d => groupKey(d.directory)))
      const nextHiddenApps = store.hiddenApps.filter(p => !discoveredSet.has(groupKey(p)))
      const registeredWorkspaces = ctx.workspaceRegistry.list().map(w => groupKey(w.path))
      const alreadyTracked = registeredWorkspaces.includes(dirKey) || store.customFolders.some(p => groupKey(p) === dirKey)
      const nextCustom = alreadyTracked || wasHidden ? store.customFolders : [realDir, ...store.customFolders]

      await saveFolderStore({ customFolders: nextCustom, hiddenFolders: nextHidden, hiddenApps: nextHiddenApps })
      return {
        folderPath: realDir,
        name: basename(realDir),
        appCount: discovered.length,
        restored: wasHidden,
      }
    }

    if (action === 'remove-app') {
      const rawPaths = Array.isArray(body?.paths)
        ? body.paths
        : (typeof body?.path === 'string' ? [body.path] : [])
      const targetPaths = uniquePaths(rawPaths)
      if (!targetPaths.length) throw new Error('请指定要移出的应用')

      const scope = await resolveScopedProjects(body?.session, body?.workspace, false)
      const scopeProjects = scope.error ? [] : scope.projects
      const removed = []
      const nextHiddenApps = store.hiddenApps.slice()

      for (const p of targetPaths) {
        const key = groupKey(p)
        const app = scopeProjects.find(item => groupKey(item.directory) === key)
        if (app && scope.activeRuns.some(run => run.directory === app.directory)) {
          throw new Error(`请先停止「${app.name}」后再移出列表`)
        }
        if (!nextHiddenApps.some(h => groupKey(h) === key)) {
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
      return { removed }
    }

    if (action === 'restore-app') {
      const target = typeof body?.path === 'string' ? body.path.trim() : ''
      if (!target) throw new Error('请提供要恢复的应用路径')
      const key = groupKey(target)
      await saveFolderStore({
        customFolders: store.customFolders,
        hiddenFolders: store.hiddenFolders,
        hiddenApps: store.hiddenApps.filter(h => groupKey(h) !== key),
      })
      return { restored: true }
    }

    if (action === 'remove') {
      const rawPaths = Array.isArray(body?.paths)
        ? body.paths
        : (typeof body?.path === 'string' ? [body.path] : [])
      const targetPaths = uniquePaths(rawPaths)
      if (!targetPaths.length) throw new Error('请指定要移出的文件夹')

      const scope = await resolveScopedProjects(body?.session, body?.workspace, false)
      const scopeProjects = scope.error ? [] : scope.projects
      const customSet = new Set(store.customFolders.map(groupKey))

      for (const p of targetPaths) {
        const key = groupKey(p)
        const appsInFolder = scopeProjects.filter(item => groupKey(item.groupPath) === key)
        if (appsInFolder.some(app => scope.activeRuns.some(run => run.directory === app.directory))) {
          const label = appsInFolder[0]?.groupName || basename(p)
          throw new Error(`请先停止「${label}」下运行中的服务，再移出列表`)
        }
      }

      const removed = []
      let nextCustom = store.customFolders.slice()
      let nextHidden = store.hiddenFolders.slice()
      for (const p of targetPaths) {
        const key = groupKey(p)
        if (customSet.has(key)) {
          nextCustom = nextCustom.filter(c => groupKey(c) !== key)
          removed.push({ path: p, source: 'custom' })
        } else {
          if (!nextHidden.some(h => groupKey(h) === key)) nextHidden.push(p)
          removed.push({ path: p, source: 'scanned' })
        }
      }

      await saveFolderStore({
        customFolders: nextCustom,
        hiddenFolders: nextHidden,
        hiddenApps: store.hiddenApps,
      })
      return { removed }
    }

    if (action === 'restore') {
      if (body?.all === true) {
        await saveFolderStore({ customFolders: store.customFolders, hiddenFolders: [], hiddenApps: [] })
      } else {
        const target = typeof body?.path === 'string' ? body.path.trim() : ''
        if (!target) throw new Error('请提供要恢复的文件夹路径')
        const key = groupKey(target)
        await saveFolderStore({
          customFolders: store.customFolders,
          hiddenFolders: store.hiddenFolders.filter(h => groupKey(h) !== key),
          hiddenApps: store.hiddenApps,
        })
      }
      return { restored: true }
    }

    throw new Error('不支持的文件夹操作')
  }

  return {
    inspect, checkLocation, reInspectProject, inspectProjectWithEnv, getWorkspaceProjects, invalidateCache,
    resolveScopedProjects, findProjectInScope, resolveRuntimeProject, listRuntimeProjects, updateFolders,
  }
}
