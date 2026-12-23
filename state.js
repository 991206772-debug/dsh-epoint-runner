import { createHash } from 'node:crypto'
import { getConfigFilesForFramework } from './config.js'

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

function withoutLogs(status) {
  if (!status?.logs) return status
  const { logs, logKeep, logCursor, ...summary } = status
  return summary
}

function collectActivity(projects, folders, summaries) {
  const byDir = new Map(projects.map(app => [app.directory, app]))
  return folders.map(({ path, appDirs }) => {
    const events = []
    let activeCount = 0
    for (const dir of appDirs) {
      const { runtime, frontendRuntime } = summaries[dir]
      if (runtime.active || frontendRuntime?.active) activeCount++
      const app = byDir.get(dir)
      for (const ev of runtime.recentEvents || []) {
        events.push({ ...ev, appDir: dir, appName: app.name, framework: app.framework })
      }
    }
    events.sort((a, b) => String(b.time || '').localeCompare(String(a.time || '')))
    return { path, activeCount, events: events.slice(0, 20) }
  })
}

export function createStateBuilder({
  resolveScopedProjects, settingsStore, appPrefsStore, timingsStore, runner, debuggerManager, systemMonitor,
}) {
  return async function buildState(query) {
    const session = query.get('session') || ''
    const workspace = session ? '' : query.get('workspace') || ''
    const forceRefresh = query.get('refresh') === '1'
    const [scope, envContext] = await Promise.all([
      resolveScopedProjects(session, workspace, forceRefresh),
      settingsStore.inspect({ forceRefresh }),
      timingsStore.load(),
    ])
    if (scope.error) return scope

    const { projects, folders, workspaces, hiddenFolders, hiddenApps, activeRuns } = scope
    const { groups = {}, ...settings } = envContext.settings
    const catalog = {
      workspaces, folders, hiddenFolders, hiddenApps, projects,
      envSummary: buildEnvSummary(envContext, projects),
      groupSettings: groups,
      appPrefs: await appPrefsStore.getScoped(projects),
      configFilesMap: {
        f10: getConfigFilesForFramework('f10'),
        f9: getConfigFilesForFramework('f9'),
        frontend: getConfigFilesForFramework('frontend'),
      },
      background: runner.background?.(),
    }
    const catalogVersion = createHash('sha256').update(JSON.stringify([session, workspace, settings, scope.stamps, catalog]))
      .digest('hex').slice(0, 32)

    const requested = query.get('project')
    const selected = projects.find(app => app.directory === requested) ?? projects[0]
    const pages = selected && await runner.logPages?.(selected.directory, query.get('logCursor'),
      query.get('frontendLogCursor'), !!selected.frontend && selected.framework !== 'frontend')
    const projectSummaries = Object.create(null)
    let runtime = null
    let frontendRuntime = null
    // 仅选中项读取日志，游标属于本次请求，多个面板互不覆盖。
    for (const app of projects) {
      const dir = app.directory
      const includeLogs = app === selected
      const main = runner.status(dir, includeLogs, includeLogs ? query.get('logCursor') : null)
      const front = app.framework !== 'frontend' && app.frontend
        ? runner.statusFrontend(dir, includeLogs, includeLogs ? query.get('frontendLogCursor') : null) : null
      if (includeLogs && pages) {
        if (pages.main.logCursor || pages.main.logs.length) Object.assign(main, pages.main)
        if (front && pages.front) Object.assign(front, pages.front)
      }
      projectSummaries[dir] = { runtime: withoutLogs(main), frontendRuntime: withoutLogs(front) }
      if (includeLogs) {
        runtime = main
        frontendRuntime = front
      }
    }
    const folderActivity = collectActivity(projects, folders, projectSummaries)
    const dynamic = {
      catalogVersion, selected: selected?.directory ?? null, runtime, frontendRuntime,
      debugSummary: selected && selected.framework !== 'frontend' ? debuggerManager.summary(selected.directory) : null,
      activeRuns, systemMetrics: systemMonitor.sampleMetrics(),
    }
    const compact = query.get('mode') === 'compact'
    if (compact && query.get('catalogVersion') === catalogVersion) {
      return { ...dynamic, compact: true, projectSummaries, folderActivity }
    }
    return {
      ...catalog, ...dynamic, ...(compact ? { compact: false } : {}),
      projects: projects.map(app => ({ ...app, ...projectSummaries[app.directory] })),
      folders: folders.map((folder, index) => ({ ...folder, ...folderActivity[index] })),
    }
  }
}
