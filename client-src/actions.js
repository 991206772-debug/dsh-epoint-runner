    function useRunActions({ runtimeStore, project, pendingSelection, selectApp, editorRef, startupPreview,
      setPendingPrereqLaunch, triggerRefresh, refreshPorts, showToast }) {
      const { sessionId, workspace } = runtimeStore
      const data = runtimeStore.catalog.getSnapshot()
      const envSummary = data?.envSummary || null
      const globalDefaultDebugPort = envSummary?.defaultDebugPort || 5005
      const projects = data?.projects || []
      const groupSettingsMap = data?.groupSettings || {}
      const [busy, setBusy] = useState(false)
      const [actionError, setActionError] = useState('')
      const [pendingF9BuildModes, setPendingF9BuildModes] = useState({})
      const pendingF9BuildRef = useRef(new Set())
      const manualDetachedRef = useRef(new Map())

      function savePreference(directory, patch) {
        const editor = editorRef.current?.launch
        return runtimeStore.savePreference(directory, patch).then(result => {
          // 只衔接本面板刚刚成功提交的版本。轮询收到的外部修改不能推进已有草稿的版本。
          if (result && editor?.directory === directory && editor.baseline.current.revision === result.expectedRevision) {
            editor.baseline.current.revision = result.revision
          }
        }).catch(error => {
          setActionError(error.message)
          triggerRefresh()
        })
      }

      async function copyText(text, label = '内容') {
        if (!text) return
        try {
          await navigator.clipboard.writeText(text)
          showToast({ type: 'ok', title: `已复制${label}`, message: text }, 2600)
        } catch {
          setActionError(`无法复制${label}，请手动选中复制。`)
        }
      }

      async function openInExplorer(targetPath) {
        if (!targetPath) return
        try {
          await json('/open-dir', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-F10-Action': '1' },
            body: JSON.stringify({ session: sessionId, workspace, path: targetPath }),
          })
        } catch (error) {
          showToast({ type: 'error', title: '无法打开目录', message: error.message }, 4500)
        }
      }

      function getEffectiveGroupStartup(folderObj, groupDraft = startupPreview.getSnapshot()) {
        if (!folderObj) return { canvasDirs: [], edges: [], stages: [], disabled: [], appOptions: {}, source: 'default' }
        if (groupDraft && normKey(groupDraft.folderPath) === normKey(folderObj.path)) {
          return groupDraft.startup
        }
        const saved = getGroupSetting(groupSettingsMap, folderObj.path)
        return deriveGroupStartup(folderObj.apps, saved?.startup, readProjectPrefs())
      }

      function buildFolderActionStages(folderObj, startupObj, { subsetDirs = null, subsetEdges = null, primaryOverride = null } = {}) {
        const appByDir = new Map(folderObj.apps.map(a => [a.directory, a]))
        const allDirs = folderObj.apps.map(a => a.directory)
        const baseEnabled = Array.isArray(startupObj.canvasDirs)
          ? startupObj.canvasDirs.filter(d => appByDir.has(d))
          : allDirs.filter(d => !(startupObj.disabled || []).includes(d))
        const enabledDirs = Array.isArray(subsetDirs)
          ? [...new Set(subsetDirs.filter(d => appByDir.has(d)))]
          : baseEnabled
        const enabledSet = new Set(enabledDirs)
        const cleanEdges = normalizeDagEdgeList(subsetEdges !== null ? subsetEdges : (startupObj.edges || []), enabledSet)
        const derivedStages = deriveStagesFromEdges(enabledDirs, cleanEdges, appByDir)
        const skippedDeps = []
        const stages = []
        for (const rawStage of derivedStages) {
          const items = []
          for (const dir of rawStage) {
            const app = appByDir.get(dir)
            if (!app) continue
            const isFe = app.framework === 'frontend'
            if (isFe && (!app.web?.depsInstalled || app.runtime?.missingDeps)) {
              skippedDeps.push(app.name)
            }
            const isPrimary = primaryOverride && primaryOverride.directory === dir
            const target = isFe ? 'frontend' : (isPrimary ? (primaryOverride.target || 'backend') : 'backend')
            const launchAction = isPrimary ? (primaryOverride.action || 'start') : 'start'
            const built = isPrimary
              ? buildStartActionPayload(launchAction, app, target, primaryOverride.opts || {})
              : buildStartActionPayload('start', app, target, { useForm: false, asDependency: true })
            if (built.error) return { error: built.error }
            const { action: _a, target: _t, workspace: _w, project: _p, session: _s, ...options } = built.payload
            const rawOpt = startupObj.appOptions?.[dir]
            const optCheck = rawOpt ? validateProbeAndSkipJars(app.name, app.port, rawOpt) : { value: {} }
            if (optCheck.error) return { error: optCheck.error }
            items.push({
              directory: dir,
              options,
              ...(optCheck.value.probe ? { probe: optCheck.value.probe } : {}),
              ...(Array.isArray(optCheck.value.skipJars) ? { skipJars: optCheck.value.skipJars } : {}),
            })
          }
          if (items.length) stages.push(items)
        }
        return { stages, edges: cleanEdges, skippedDeps }
      }

      function findAppPrerequisites(targetProject) {
        if (!targetProject?.directory) return null
        const { assembledFolders } = runtimeStore.getTree()
        const ownerFolder = assembledFolders.find(f => normKey(f.path) === normKey(targetProject.groupPath))
          || assembledFolders.find(f => f.apps.some(a => a.directory === targetProject.directory))
        if (!ownerFolder) return null
        const startupObj = getEffectiveGroupStartup(ownerFolder)
        const byDir = new Map(ownerFolder.apps.map(a => [a.directory, a]))
        const canvasSet = new Set(startupObj.canvasDirs || [])
        if (!canvasSet.has(targetProject.directory)) return null
        const confirmedEdges = normalizeDagEdgeList(startupObj.edges || [], canvasSet)
        if (!confirmedEdges.length) return null
        const ancestorDirs = collectPrereqAncestors(confirmedEdges, targetProject.directory)
          .filter(d => byDir.has(d))
        if (!ancestorDirs.length) return null
        const ancestorApps = ancestorDirs.map(d => byDir.get(d)).filter(Boolean)
        const unreadyApps = ancestorApps.filter(app => {
          const rt = runtimeStore.runtime(app.directory).getSnapshot() || app.runtime || { status: 'idle' }
          return rt.status !== 'running'
        })
        const subSet = new Set([...ancestorDirs, targetProject.directory])
        const subDirs = ownerFolder.apps.map(a => a.directory).filter(d => subSet.has(d))
        const subEdges = confirmedEdges.filter(e => subSet.has(e.from) && subSet.has(e.to))
        return { folder: ownerFolder, startupObj, ancestorApps, unreadyApps, subDirs, subEdges }
      }

      async function runFolderSubset(folderObj, { subDirs, subEdges, targetProject, action = 'start', opts = {} }) {
        if (!folderObj || busy) return
        const startupObj = getEffectiveGroupStartup(folderObj)
        const isFe = targetProject?.framework === 'frontend'
        const target = isFe ? 'frontend' : (opts.target || 'backend')
        const built = buildFolderActionStages(folderObj, startupObj, {
          subsetDirs: subDirs,
          subsetEdges: subEdges,
          primaryOverride: targetProject ? { directory: targetProject.directory, action, target, opts } : null,
        })
        if (built.error) {
          setActionError(built.error)
          return
        }
        if (!built.stages.length) return
        if (opts.openLogs && targetProject) selectApp(targetProject, 'logs')
        setBusy(true)
        setActionError('')
        try {
          const res = await json('/action', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-F10-Action': '1' },
            body: JSON.stringify({
              action: 'start-folder',
              folderPath: folderObj.path,
              session: sessionId,
              workspace,
              stages: built.stages,
              edges: built.edges,
            }),
          })
          const appCnt = res?.appCount ?? built.stages.reduce((acc, s) => acc + s.length, 0)
          showToast({
            type: 'ok',
            title: `正在按序联启「${targetProject?.name || folderObj.name}」`,
            message: `含前置依赖共 ${appCnt} 个应用，前置就绪后自动继续`,
          })
          triggerRefresh()
        } catch (error) {
          setActionError(error.message)
        } finally {
          setBusy(false)
        }
      }

      async function runFolderSequence(folderObj, actionType) {
        if (!folderObj || busy) return
        const startupObj = getEffectiveGroupStartup(folderObj)
        const built = buildFolderActionStages(folderObj, startupObj)
        if (built.error) {
          setActionError(built.error)
          return
        }
        if (!built.stages.length) {
          setActionError('当前项目组尚未编排联启应用，请先在「运行与联启」画布中将需要联启的应用加入画布。')
          return
        }
        setBusy(true)
        setActionError('')
        try {
          const res = await json('/action', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-F10-Action': '1' },
            body: JSON.stringify({
              action: actionType,
              folderPath: folderObj.path,
              session: sessionId,
              workspace,
              stages: built.stages,
              edges: built.edges,
            }),
          })
          const stageCnt = res?.stageCount ?? built.stages.length
          const appCnt = res?.appCount ?? built.stages.reduce((acc, s) => acc + s.length, 0)
          const hasEdges = built.edges.length > 0
          const canvasSet = new Set(startupObj.canvasDirs || [])
          const hasPartial = folderObj.apps.some(a => canvasSet.has(a.directory) && a.runtime?.active)
          const title = actionType === 'restart-folder'
            ? (hasEdges ? `正在联动重启「${folderObj.name}」` : `正在重启联启清单「${folderObj.name}」`)
            : (hasPartial ? `正在补启「${folderObj.name}」剩余联启应用` : (hasEdges ? `正在按序联启「${folderObj.name}」` : `正在并行联启「${folderObj.name}」`))
          const extra = built.skippedDeps.length ? `（注意：${built.skippedDeps.join('、')} 尚未安装依赖）` : ''
          showToast({
            type: 'ok',
            title,
            message: hasEdges ? `共 ${stageCnt} 步 · ${appCnt} 个联启应用${extra}` : `${appCnt} 个联启应用并行启动${extra}`,
          })
          triggerRefresh()
        } catch (error) {
          setActionError(error.message)
        } finally {
          setBusy(false)
        }
      }

      function buildStartActionPayload(action, targetProject, target, opts = {}) {
        const { assembledFolders } = runtimeStore.getTree()
        const form = editorRef.current?.launch
        const { profile, debugEnabledInput, debugPortInput, syncModulesInput, jrebelInput, javaHomeInput,
          mavenBinInput, mavenSettingsInput, jrebelJarInput, frontendPortInput, mavenProfile } = form || {}
        const useForm = form?.directory === targetProject.directory && (opts.useForm ?? !opts.project)
        const payload = {
          action,
          target,
          session: sessionId,
          workspace,
          project: targetProject.directory,
        }
        if (target === 'backend' && (action === 'start' || action === 'debug')) {
          const savedProfile = !useForm && readProjectPref(runtimeStore, targetProject.directory).startupProfile
          payload.profile = opts.profile ?? (useForm ? profile : savedProfile && targetProject.profiles?.includes(savedProfile) ? savedProfile : '')
          const dbgPref = resolveProjectDebugPref(runtimeStore, targetProject.directory, globalDefaultDebugPort)
          const wantDebug = action === 'debug'
            || (typeof opts.debug === 'boolean' ? opts.debug : (useForm ? debugEnabledInput : dbgPref.debugEnabled))
          payload.debug = Boolean(wantDebug)
          payload.debugSuspend = typeof opts.debugSuspend === 'boolean' ? opts.debugSuspend : (action === 'debug')
          if (payload.debug) {
            const typedPort = useForm && String(debugPortInput || '').trim() ? Number(debugPortInput) : null
            const validTyped = Number.isInteger(typedPort) && typedPort >= 1 && typedPort <= 65535 ? typedPort : null
            const chosenPort = opts.debugPort ?? (useForm ? (validTyped || globalDefaultDebugPort) : dbgPref.preferredPort)
            payload.debugPort = Number(chosenPort)
            payload.autoDebugPort = typeof opts.autoDebugPort === 'boolean'
              ? opts.autoDebugPort
              : (useForm
                ? (!dbgPref.locked && (!validTyped || validTyped === globalDefaultDebugPort))
                : !dbgPref.locked)
          }
        }
        if (target === 'backend' && action === 'restart') {
          if (typeof opts.debug === 'boolean') payload.debug = opts.debug
          if (typeof opts.debugSuspend === 'boolean') payload.debugSuspend = opts.debugSuspend
          if (typeof opts.debugPort === 'number' && Number.isInteger(opts.debugPort)) payload.debugPort = opts.debugPort
          if (typeof opts.autoDebugPort === 'boolean') payload.autoDebugPort = opts.autoDebugPort
        }
        if (target === 'backend' && targetProject.framework === 'f9'
          && ['start', 'debug', 'restart', 'hot-compile', 'sync-modules', 'clean-modules'].includes(action)) {
          const savedF9Prefs = readF9Prefs(runtimeStore, targetProject.directory, targetProject)
          const f9Opts = useForm
            ? {
                syncModules: syncModulesInput,
                jrebel: jrebelInput,
                javaHome: javaHomeInput.trim(),
                mavenBin: mavenBinInput.trim(),
                mavenSettings: mavenSettingsInput.trim(),
                jrebelJar: jrebelJarInput.trim(),
              }
            : savedF9Prefs
          payload.syncModules = f9Opts.syncModules
          if (action !== 'hot-compile' && savedF9Prefs.hasCustomModuleSyncMode) {
            payload.moduleSyncMode = savedF9Prefs.moduleSyncMode
          }
          payload.jrebel = f9Opts.jrebel
          if (f9Opts.javaHome) payload.javaHome = f9Opts.javaHome
          if (f9Opts.mavenBin) payload.mavenBin = f9Opts.mavenBin
          if (f9Opts.mavenSettings) payload.mavenSettings = f9Opts.mavenSettings
          if (f9Opts.jrebelJar) payload.jrebelJar = f9Opts.jrebelJar
          if (action === 'start' || action === 'debug' || action === 'restart') {
            if (savedF9Prefs.hasCustomMemory) payload.jvmMemoryOptions = savedF9Prefs.jvmMemoryOptions
          }
          if (action === 'sync-modules' || action === 'clean-modules') payload.profile = opts.profile ?? (useForm ? mavenProfile : undefined)
          if (action === 'clean-modules') payload.expectedModules = opts.expectedModules
          if (opts.updateSnapshots === true && action !== 'hot-compile') payload.updateSnapshots = true
          if (!opts.asDependency && ['start', 'debug', 'restart'].includes(action)) {
            const ownerFolder = assembledFolders.find(f => f.apps.some(a => a.directory === targetProject.directory))
            const savedGroupStartup = ownerFolder ? getGroupSetting(groupSettingsMap, ownerFolder.path)?.startup : null
            const hasGroupStartup = Boolean(savedGroupStartup && (Array.isArray(savedGroupStartup.edges) || savedGroupStartup.stages?.length))
            if (!hasGroupStartup) {
              const plan = f9StartupPlan(targetProject, projects)
              if (plan.error) return { error: plan.error }
              if (plan.nodes.some(n => n.dependsOn.length || n.probe || n.skipJars?.length || (action === 'restart' && n.skipJars))) {
                payload.f9Startup = plan.nodes.map(node => {
                  const app = plan.apps.get(node.directory)
                  const savedProfile = readProjectPref(runtimeStore, node.directory).startupProfile
                  const source = app.directory === targetProject.directory ? payload
                    : buildStartActionPayload('start', app, 'backend', {
                        useForm: false, asDependency: true, profile: app.profiles?.includes(savedProfile) ? savedProfile : '',
                      }).payload
                  const { action, target, workspace, project, session, ...options } = source
                  return { ...node, options }
                })
              }
            }
          }
        }
        if (target === 'frontend' && (action === 'start' || action === 'restart')) {
          const discoveredFePort = targetProject.framework === 'frontend'
            ? targetProject.port
            : targetProject.frontend?.port
          const fePref = resolveProjectFrontendPref(runtimeStore, targetProject.directory, discoveredFePort)
          if (useForm && targetProject.framework === 'frontend') {
            const rawFe = String(frontendPortInput ?? '').trim()
            const typedPort = rawFe ? Number(rawFe) : null
            const validTyped = Number.isInteger(typedPort) && typedPort >= 1 && typedPort <= 65535 ? typedPort : null
            if (rawFe && !validTyped) {
              return { error: '前端开发端口必须是 1-65535 之间的整数' }
            }
            const followProject = data?.appPrefs && (!validTyped || validTyped === fePref.discoveredPort)
            const chosenPort = opts.port ?? (followProject ? undefined : validTyped ?? fePref.discoveredPort)
            if (chosenPort != null) payload.port = Number(chosenPort)
            if (followProject && fePref.locked && opts.port === undefined) payload.customFrontendPort = false
            if (opts.port === undefined) {
              if (validTyped && (!fePref.discoveredPort || validTyped !== fePref.discoveredPort)) {
                const curPrefs = readProjectPref(runtimeStore, targetProject.directory)
                if (validTyped !== fePref.savedPort || curPrefs.customFrontendPort !== true) {
                  savePreference(targetProject.directory, { frontendPort: validTyped, customFrontendPort: true })
                }
              } else if (fePref.locked && (!rawFe || validTyped === fePref.discoveredPort)) {
                savePreference(targetProject.directory, { frontendPort: null, customFrontendPort: false })
              }
            }
          } else {
            const chosenPort = opts.port ?? (data?.appPrefs ? fePref.savedPort : fePref.preferredPort)
            if (chosenPort != null) payload.port = Number(chosenPort)
          }
        }
        return { payload }
      }

      async function act(action, opts = {}) {
        const targetProject = opts.project || project
        const isFeApp = targetProject?.framework === 'frontend'
        const target = isFeApp ? 'frontend' : (opts.target || 'backend')
        const isBackgroundAction = action === 'hot-compile'
          || action === 'hot-deploy-jar'
          || action === 'sync-modules'
          || action === 'clean-modules'
          || (target === 'frontend' && action === 'install')
        if (!targetProject || (!isBackgroundAction && busy) || (!opts.project && pendingSelection)) return
        const targetRuntime = runtimeStore.runtime(targetProject.directory).getSnapshot() || targetProject.runtime
        const targetF9Building = Boolean(targetRuntime?.compiling || pendingF9BuildRef.current.has(targetProject.directory))
        if (target === 'backend' && targetProject.framework === 'f9' && targetF9Building
          && ['start', 'debug', 'restart', 'hot-compile', 'sync-modules', 'clean-modules'].includes(action)) return
        // 单应用启动前检查项目组工作流中是否存在尚未运行的前置依赖，有则弹出确认弹窗让人决定按序联启或仅单启
        if ((action === 'start' || action === 'debug') && !opts.solo && !opts.asDependency
          && !(target === 'frontend' && !isFeApp)) {
          const prereq = findAppPrerequisites(targetProject)
          if (prereq?.unreadyApps?.length) {
            setPendingPrereqLaunch({
              folder: prereq.folder,
              targetProject,
              action,
              opts,
              ancestorApps: prereq.ancestorApps,
              unreadyApps: prereq.unreadyApps,
              subDirs: prereq.subDirs,
              subEdges: prereq.subEdges,
            })
            return
          }
        }
        if (opts.openLogs) selectApp(targetProject, 'logs')
        const trackF9Build = target === 'backend' && targetProject.framework === 'f9'
          && (action === 'sync-modules' || action === 'clean-modules')
        if (trackF9Build) {
          const modeLabel = action === 'clean-modules' ? 'clean' : 'sync'
          pendingF9BuildRef.current.add(targetProject.directory)
          setPendingF9BuildModes(prev => ({ ...prev, [targetProject.directory]: modeLabel }))
        }
        if (!isBackgroundAction) setBusy(true)
        setActionError('')
        try {
          const built = buildStartActionPayload(action, targetProject, target, opts)
          if (built.error) throw new Error(built.error)
          const { payload } = built
          const result = await json('/action', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-F10-Action': '1' },
            body: JSON.stringify(payload),
          })
          runtimeStore.applyActions(new Map([[targetProject.directory, result]]))
          if (target === 'frontend' && action === 'install') triggerRefresh()
          if (target === 'backend' && ['start', 'debug', 'restart'].includes(action)) {
            manualDetachedRef.current.delete(targetProject.directory)
          }
          if (['start', 'debug', 'stop', 'restart'].includes(action)) {
            refreshPorts()
          }
        } catch (error) {
          setActionError(error.message)
        } finally {
          if (trackF9Build) {
            pendingF9BuildRef.current.delete(targetProject.directory)
            setPendingF9BuildModes(prev => {
              if (!Object.hasOwn(prev, targetProject.directory)) return prev
              const next = { ...prev }
              delete next[targetProject.directory]
              return next
            })
          }
          if (!isBackgroundAction) setBusy(false)
        }
      }

      async function startF10Pair(backendApp, frontendApp, { useCurrentForm = false, stayInFolder = false } = {}) {
        if (!backendApp || !frontendApp || busy) return
        const wantBackend = !backendApp.runtime?.active
        const wantFrontend = !frontendApp.runtime?.active
        if (!wantBackend && !wantFrontend) return

        let skippedFrontendReason = ''
        const tasks = []
        if (wantBackend) {
          tasks.push({
            app: backendApp,
            label: `后端 ${backendApp.name}`,
            payload: buildStartActionPayload('start', backendApp, 'backend', { useForm: useCurrentForm }).payload,
          })
        }
        if (wantFrontend) {
          const needDeps = !frontendApp.web?.depsInstalled || frontendApp.runtime?.missingDeps
          if (needDeps) {
            skippedFrontendReason = `前端「${frontendApp.name}」未安装依赖，已跳过启动，请先安装依赖`
          } else {
            tasks.push({
              app: frontendApp,
              label: `前端 ${frontendApp.name}`,
              payload: buildStartActionPayload('start', frontendApp, 'frontend', { useForm: false }).payload,
            })
          }
        }

        if (tasks.length === 0) {
          if (skippedFrontendReason) setActionError(skippedFrontendReason)
          return
        }

        const proxyWarn = wantFrontend && !skippedFrontendReason && frontendApp.web?.proxyMismatch && frontendApp.web?.matchedBackendPort
          ? `注意：前端代理指向 ${frontendApp.web.backendServerUrl}（同组后端端口为 :${frontendApp.web.matchedBackendPort}）`
          : ''

        setBusy(true)
        setActionError('')
        if (!stayInFolder) {
          const focusApp = wantBackend ? backendApp : frontendApp
          selectApp(focusApp, 'logs')
        }

        try {
          const settled = await Promise.allSettled(tasks.map(t => json('/action', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-F10-Action': '1' },
            body: JSON.stringify(t.payload),
          })))
          const updatesByDir = new Map()
          const startedLabels = []
          const failedMsgs = []

          settled.forEach((outcome, idx) => {
            const task = tasks[idx]
            if (outcome.status === 'fulfilled') {
              updatesByDir.set(task.app.directory, outcome.value)
              const runtime = outcome.value.runtime
              if (runtime?.status === 'failed') {
                failedMsgs.push(`${task.label}（${runtime.error || '启动失败'}）`)
              } else {
                startedLabels.push(task.label)
              }
            } else {
              failedMsgs.push(`${task.label}（${outcome.reason?.message || '启动失败'}）`)
            }
          })

          if (updatesByDir.size > 0) {
            runtimeStore.applyActions(updatesByDir)
            refreshPorts()
          }

          if (failedMsgs.length > 0) {
            const parts = []
            if (startedLabels.length > 0) parts.push(`已启动 ${startedLabels.join('、')}`)
            parts.push(`启动失败：${failedMsgs.join('；')}`)
            if (skippedFrontendReason) parts.push(skippedFrontendReason)
            setActionError(parts.join('；'))
          } else {
            const extras = [skippedFrontendReason, proxyWarn].filter(Boolean)
            if (extras.length > 0) {
              showToast({
                type: 'info',
                title: `已启动 ${startedLabels.join(' 与 ')}`,
                message: extras.join('；'),
              })
            } else {
              showToast({
                type: 'ok',
                title: tasks.length > 1 ? '前后端已并行启动' : `已启动 ${startedLabels[0]}`,
                message: `${backendApp.name} (:${backendApp.port ?? '?'}) + ${frontendApp.name} (:${frontendApp.port ?? '?'})`,
              })
            }
          }
        } finally {
          setBusy(false)
        }
      }

      async function stopFolderApps(folderObj) {
        if (!folderObj || busy) return
        setBusy(true)
        setActionError('')
        try {
          await json('/action', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-F10-Action': '1' },
            body: JSON.stringify({
              action: 'stop-folder',
              session: sessionId,
              workspace,
              folderPath: folderObj.path,
            }),
          })
          triggerRefresh()
        } catch (error) {
          setActionError(error.message)
        } finally {
          setBusy(false)
        }
      }

      return { busy, actionError, setActionError, savePreference, act, runFolderSubset, runFolderSequence, startF10Pair,
        stopFolderApps, findAppPrerequisites, getEffectiveGroupStartup, pendingF9BuildModes,
        manualDetachedRef, copyText, openInExplorer, triggerRefresh, showToast }
    }

    function useDirectoryActions({ sessionId, workspace, modalMode, setModalMode, onAdded, triggerRefresh, showToast, setToast }) {
      const [addPathInput, setAddPathInput] = useState('')
      const [modalError, setModalError] = useState('')
      const [modalBusy, setModalBusy] = useState(false)
      const [cleanChecked, setCleanChecked] = useState({})
      async function addFolder() {
        const pathVal = addPathInput.trim()
        if (!pathVal || modalBusy) return
        setModalBusy(true)
        setModalError('')
        try {
          const res = await json('/folders', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-F10-Action': '1' },
            body: JSON.stringify({ action: 'add', path: pathVal }),
          })
          setModalMode('')
          setAddPathInput('')
          onAdded(res)
          triggerRefresh()
          showToast({
            type: 'ok',
            title: res.restored ? `已恢复文件夹「${res.name}」` : `已添加文件夹「${res.name}」`,
            message: `扫描到 ${res.appCount} 个应用`,
          })
        } catch (error) {
          setModalError(error.message)
        } finally {
          setModalBusy(false)
        }
      }

      async function removeFolders(paths, folderLabel = '') {
        const list = Array.isArray(paths) ? paths : [paths]
        if (!list.length) return
        setModalBusy(true)
        setModalError('')
        try {
          const res = await json('/folders', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-F10-Action': '1' },
            body: JSON.stringify({ action: 'remove', session: sessionId, workspace, paths: list }),
          })
          setCleanChecked({})
          triggerRefresh()
          if (res.removed?.length === 1) {
            const item = res.removed[0]
            showToast({
              type: 'info',
              placement: 'sidebar',
              title: `已从列表移出文件夹「${folderLabel || item.path}」`,
              message: '未删除本地文件，可随时恢复。',
              undo: async () => {
                await json('/folders', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json', 'X-F10-Action': '1' },
                  body: JSON.stringify(
                    item.source === 'custom'
                      ? { action: 'add', path: item.path }
                      : { action: 'restore', path: item.path },
                  ),
                })
                setToast(null)
                triggerRefresh()
              },
            })
          }
        } catch (error) {
          if (modalMode) setModalError(error.message)
          else showToast({ type: 'error', title: '无法移出文件夹', message: error.message })
        } finally {
          setModalBusy(false)
        }
      }

      async function restoreFolders(target) {
        setModalBusy(true)
        setModalError('')
        try {
          await json('/folders', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-F10-Action': '1' },
            body: JSON.stringify(target === 'all' ? { action: 'restore', all: true } : { action: 'restore', path: target }),
          })
          triggerRefresh()
        } catch (error) {
          setModalError(error.message)
        } finally {
          setModalBusy(false)
        }
      }

      async function removeApps(paths, appLabel = '') {
        const list = Array.isArray(paths) ? paths : [paths]
        if (!list.length) return
        setModalBusy(true)
        setModalError('')
        try {
          const res = await json('/folders', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-F10-Action': '1' },
            body: JSON.stringify({ action: 'remove-app', session: sessionId, workspace, paths: list }),
          })
          triggerRefresh()
          if (res.removed?.length === 1) {
            const item = res.removed[0]
            showToast({
              type: 'info',
              placement: 'sidebar',
              title: `已从列表移出应用「${appLabel || item.name || item.path}」`,
              message: '未删除本地文件，可随时恢复。',
              undo: async () => {
                await json('/folders', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json', 'X-F10-Action': '1' },
                  body: JSON.stringify({ action: 'restore-app', path: item.path }),
                })
                setToast(null)
                triggerRefresh()
              },
            })
          }
        } catch (error) {
          if (modalMode) setModalError(error.message)
          else showToast({ type: 'error', title: '无法移出应用', message: error.message })
        } finally {
          setModalBusy(false)
        }
      }

      async function restoreApps(target) {
        setModalBusy(true)
        setModalError('')
        try {
          await json('/folders', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-F10-Action': '1' },
            body: JSON.stringify({ action: 'restore-app', path: target }),
          })
          triggerRefresh()
        } catch (error) {
          setModalError(error.message)
        } finally {
          setModalBusy(false)
        }
      }

      return { addPathInput, setAddPathInput, modalError, setModalError, modalBusy, cleanChecked, setCleanChecked,
        addFolder, removeFolders, restoreFolders, removeApps, restoreApps }
    }
