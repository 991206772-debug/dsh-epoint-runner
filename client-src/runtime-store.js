    let lastWorkspaceView = null

    async function json(path, options) {
      const response = await fetch(API + path, options)
      const text = await response.text()
      let body = null
      try {
        body = text ? JSON.parse(text) : null
      } catch {
        const detail = text.trim().slice(0, 120) || '响应非 JSON'
        throw new Error(`接口请求失败（HTTP ${response.status}：${detail}），若刚更新插件请重启 DSH`)
      }
      if (!response.ok) throw new Error(body?.error || `请求失败（HTTP ${response.status}）`)
      return body
    }

    // 每种请求只允许最后一次提交结果。即使宿主忽略 abort，也用序号丢弃晚到的响应。
    function createRequests() {
      const pending = new Map()
      let sequence = 0
      function cancel(key) {
        pending.get(key)?.controller.abort()
        pending.delete(key)
      }
      function start(key) {
        cancel(key)
        const controller = new AbortController()
        const id = ++sequence
        pending.set(key, { id, controller })
        return {
          signal: controller.signal,
          current: () => !controller.signal.aborted && pending.get(key)?.id === id,
        }
      }
      function clear() {
        for (const key of pending.keys()) cancel(key)
      }
      return { start, cancel, clear }
    }

    function useRequests(scope) {
      const requests = useMemo(createRequests, [scope])
      useCommitEffect(() => requests.clear, [requests])
      return requests
    }

    function sameSnapshot(a, b) {
      if (Object.is(a, b)) return true
      if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false
      if (Array.isArray(a) || Array.isArray(b)) {
        return Array.isArray(a) && Array.isArray(b) && a.length === b.length
          && a.every((item, i) => sameSnapshot(item, b[i]))
      }
      const keys = Object.keys(a)
      return keys.length === Object.keys(b).length
        && keys.every(key => Object.hasOwn(b, key) && sameSnapshot(a[key], b[key]))
    }

    function createPartition(initial = null) {
      let value = initial
      const listeners = new Set()
      const notify = () => { for (const listener of [...listeners]) listener() }
      return {
        subscribe(listener) {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
        getSnapshot: () => value,
        set(next, batch) {
          if (sameSnapshot(value, next)) return false
          value = next
          if (batch) batch.push(notify)
          else notify()
          return true
        },
      }
    }

    function usePartition(partition) {
      return useSyncExternalStore(partition.subscribe, partition.getSnapshot)
    }

    function assembleProjects(projects, serverFolders) {
      const projectByDir = new Map(projects.map(p => [p.directory, p]))
      function folders() {
        if (serverFolders.length > 0) {
          return serverFolders.map(f => ({
            ...f,
            apps: (f.appDirs || []).map(dir => projectByDir.get(dir)).filter(Boolean),
          })).filter(f => f.apps.length > 0)
        }
        const map = new Map()
        for (const item of projects) {
          const gPath = item.groupPath || item.workspaceRoot || item.directory
          const key = normKey(gPath)
          let entry = map.get(key)
          if (!entry) {
            entry = {
              id: gPath,
              name: item.groupName || item.workspaceTitle || item.name,
              path: gPath,
              source: item.folderSource || 'scanned',
              apps: [],
              activeCount: 0,
              events: [],
            }
            map.set(key, entry)
          }
          entry.apps.push(item)
          if (item.runtime?.active) entry.activeCount++
        }
        return [...map.values()]
      }
      return { projects, projectByDir, assembledFolders: folders(), runningAppCount: projects.filter(p => p.runtime?.status === 'running').length }
    }

    function withoutLogs(value) {
      if (!value) return null
      const { logs, logKeep, logCursor, ...detail } = value
      return detail
    }

    function createRuntimeStore(sessionId, workspace) {
      const catalog = createPartition()
      const summaries = createPartition(Object.create(null))
      const folderActivity = createPartition([])
      const metrics = createPartition({ systemMetrics: null, activeRuns: [] })
      const hasRunningProjects = createPartition(false)
      const availableMemory = createPartition()
      const connection = createPartition('')
      const requests = createRequests()
      const directories = new Map()
      const attemptedImports = new Set()
      const pendingPrefs = new Map()
      let tree = assembleProjects([], [])
      let latest = null
      let catalogVersion = ''

      function streams(directory) {
        if (!directories.has(directory)) {
          directories.set(directory, {
            runtime: createPartition(), frontendRuntime: createPartition(), debugSummary: createPartition(),
            backend: createPartition(), frontend: createPartition(),
          })
        }
        return directories.get(directory)
      }

      function setLogs(partition, page, batch) {
        const current = partition.getSnapshot()
        const merged = mergeLogPage(current, page)
        const lines = merged?.logs || []
        const logs = sameSnapshot(current?.logs, lines) ? current.logs : lines
        partition.set({ logs, logCursor: merged?.logCursor || '' }, batch)
        return partition.getSnapshot()
      }

      // 先更新全部快照，再通知订阅者，避免同一帧读到新目录和旧运行状态。
      function publish(view, restored = false, reuseCatalog = false) {
        const batch = []
        const { projects = [], folders = [], selected, runtime, frontendRuntime, debugSummary,
          systemMetrics = null, activeRuns = [], ...metadata } = view
        const activity = []
        const staticFolders = folders.map(({ events, activeCount, ...folder }) => {
          activity.push({ events, activeCount })
          return folder
        })
        const details = Object.create(null)
        const staticProjects = projects.map(({ runtime: summary, frontendRuntime: front, ...item }) => {
          const dir = item.directory
          const current = streams(dir)
          const selectedApp = dir === selected
          current.runtime.set(withoutLogs(selectedApp ? runtime ?? summary : summary), batch)
          current.frontendRuntime.set(withoutLogs(selectedApp ? frontendRuntime ?? front : front), batch)
          current.debugSummary.set(selectedApp && !restored ? debugSummary ?? null : null, batch)
          const old = summaries.getSnapshot()[dir]
          const detail = current.runtime.getSnapshot()
          const frontend = current.frontendRuntime.getSnapshot()
          details[dir] = old && old.runtime === detail && old.frontendRuntime === frontend
            ? old : { runtime: detail, frontendRuntime: frontend }
          return item
        })
        for (const dir of directories.keys()) {
          if (!Object.hasOwn(details, dir)) directories.delete(dir)
        }
        if (!reuseCatalog && metadata.appPrefs) {
          const previous = catalog.getSnapshot()?.appPrefs
          const next = scopedAppPrefs(metadata.appPrefs, projects)
          metadata.appPrefs = sameSnapshot(previous, next) ? previous : next
          view = { ...view, appPrefs: metadata.appPrefs }
        }
        const catalogChanged = !reuseCatalog && catalog.set({ ...metadata, folders: staticFolders, projects: staticProjects, restored }, batch)
        const summariesChanged = summaries.set(details, batch)
        const activityChanged = folderActivity.set(activity, batch)
        if (catalogChanged || summariesChanged || activityChanged) {
          const data = catalog.getSnapshot()
          tree = assembleProjects(data.projects.map(p => ({ ...p, ...details[p.directory] })),
            data.folders.map((folder, index) => ({ ...folder, ...activity[index] })))
        }
        // 采样时间不参与资源条的展示，也不应触发一次界面更新。
        const { sampledAt, ...resources } = systemMetrics || {}
        metrics.set({ systemMetrics: systemMetrics ? resources : null, activeRuns }, batch)
        hasRunningProjects.set(activeRuns.length > 0, batch)
        availableMemory.set(systemMetrics?.memFreeBytes, batch)
        connection.set('', batch)
        latest = view
        if (selected && directories.has(selected)) {
          const current = streams(selected)
          const backend = setLogs(current.backend, runtime, batch)
          const frontend = setLogs(current.frontend, frontendRuntime, batch)
          latest = {
            ...view,
            runtime: runtime && { ...current.runtime.getSnapshot(), ...backend },
            frontendRuntime: frontendRuntime && { ...current.frontendRuntime.getSnapshot(), ...frontend },
          }
        }
        if (!sessionId && !restored) lastWorkspaceView = { workspace, view: latest }
        for (const notify of batch) notify()
      }

      if (!sessionId && lastWorkspaceView?.workspace === workspace) publish(lastWorkspaceView.view, true)

      function poll(selected, force) {
        let timer
        let stopped = false
        async function refresh() {
          if (stopped) return
          const request = requests.start('state')
          const previous = latest
          try {
            const query = new URLSearchParams({ session: sessionId, workspace, project: selected })
            const sameProject = !selected || selected === previous?.selected
            query.set('logCursor', sameProject ? previous?.runtime?.logCursor || '' : '')
            query.set('frontendLogCursor', sameProject ? previous?.frontendRuntime?.logCursor || '' : '')
            if (force) {
              query.set('refresh', '1')
              catalogVersion = ''
            } else if (previous && catalogVersion) {
              query.set('mode', 'compact')
              query.set('catalogVersion', catalogVersion)
            }
            force = false
            const response = await json('/state?' + query, { signal: request.signal })
            if (!request.current() || previous !== latest) return
            const { compact, catalogVersion: version, projectSummaries, folderActivity: activity, ...data } = response
            if (compact === true) {
              if (!previous || !catalogVersion || version !== catalogVersion) {
                catalogVersion = ''
                throw new Error('工程列表版本已变化，将重新获取完整状态')
              }
              const byPath = new Map(activity.map(item => [item.path, item]))
              publish({
                ...previous, ...data,
                projects: previous.projects.map(app => ({ ...app, ...projectSummaries[app.directory] })),
                folders: (previous.folders || []).map(folder => ({ ...folder, ...byPath.get(folder.path) })),
              }, false, true)
              return
            }
            const warning = data.appPrefs && await migrateAppPrefs(data, sessionId, workspace, attemptedImports).catch(error => error.message)
            if (request.current() && previous === latest) {
              catalogVersion = version || ''
              publish(data)
              if (warning) connection.set('部分旧偏好未迁移：' + warning)
            }
          } catch (error) {
            if (request.current() && previous === latest) connection.set(error.message)
          } finally {
            if (!stopped && request.current()) timer = setTimeout(refresh, 1100)
          }
        }
        void refresh()
        return () => {
          stopped = true
          requests.clear()
          clearTimeout(timer)
        }
      }

      function applyActions(results) {
        if (!latest) return
        const projects = latest.projects.map(item => {
          const result = results.get(item.directory)
          if (!result) return item
          const merged = result.project
            ? { ...result.project, workspaceId: item.workspaceId, workspaceTitle: item.workspaceTitle,
                groupName: item.groupName, groupPath: item.groupPath, subPath: item.subPath, folderSource: item.folderSource }
            : item
          return { ...merged, runtime: result.runtime }
        })
        const selected = results.get(latest.selected)
        publish({ ...latest, projects, ...(selected ? { runtime: selected.runtime, frontendRuntime: selected.frontendRuntime } : {}) })
      }

      function savePreference(directory, patch, revision) {
        if (!latest?.appPrefs) {
          saveLocalProjectPref(directory, patch)
          return Promise.resolve()
        }
        const current = latest.appPrefs[directory]?.revision ?? 0
        const pending = pendingPrefs.get(directory)
        const save = async previous => {
          const expectedRevision = previous && (revision === undefined || previous.expectedRevision === revision)
            ? previous.revision : revision ?? current
          const result = await postAppPrefs('', { session: sessionId, workspace, directory, patch, expectedRevision })
          // 回执只能更新所属面板中仍可见的应用，迟到的回执不能覆盖新一轮轮询。
          if (tree.projectByDir.has(directory) && result.revision >= (latest.appPrefs?.[directory]?.revision ?? 0)) {
            const appPrefs = { ...latest.appPrefs, [directory]: result.prefs }
            const shared = !sessionId && lastWorkspaceView?.view === latest
            latest = { ...latest, appPrefs }
            if (shared) lastWorkspaceView = { workspace, view: latest }
            catalog.set({ ...catalog.getSnapshot(), appPrefs })
          }
          return { ...result, expectedRevision }
        }
        const task = (pending || Promise.resolve()).then(save).finally(() => {
          if (pendingPrefs.get(directory) === task) pendingPrefs.delete(directory)
        })
        pendingPrefs.set(directory, task)
        return task
      }

      function saveGroup(key, settings) {
        if (latest) publish({ ...latest, groupSettings: { ...latest.groupSettings, [key]: settings } })
      }

      return {
        sessionId, workspace, clock: createElapsedClock(), catalog, summaries, folderActivity,
        metrics, hasRunningProjects, availableMemory, connection, poll, applyActions, saveGroup, savePreference,
        getTree: () => tree,
        runtime: directory => streams(directory).runtime,
        frontendRuntime: directory => streams(directory).frontendRuntime,
        // 独立前端应用也通过 /state 的主 runtime 和 logCursor 返回日志。
        logs: (directory, target) => streams(directory)[tree.projectByDir.get(directory)?.framework === 'frontend' ? 'backend' : target],
        debugSummary: directory => streams(directory).debugSummary,
      }
    }

    function useProjectTree(runtimeStore) {
      usePartition(runtimeStore.catalog)
      usePartition(runtimeStore.summaries)
      usePartition(runtimeStore.folderActivity)
      return runtimeStore.getTree()
    }
