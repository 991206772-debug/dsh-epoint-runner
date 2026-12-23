    function createTreeMenus({ runtimeStore, actions, navigation, directories, monitor, treeControls,
      setCleanDialog, setPendingRemoveFolder }) {
      const { sessionId } = runtimeStore
      const globalDefaultDebugPort = runtimeStore.catalog.getSnapshot()?.envSummary?.defaultDebugPort || 5005
      const { selectApp, selectFolderView } = navigation
      const { busy, pendingBuildModes, copyText, openInExplorer, getEffectiveGroupStartup, findAppPrerequisites,
        triggerRefresh, runFolderSequence, act, startF10Pair, stopFolderApps } = actions
      const { removeApps } = directories
      const { setPendingKillPort, killPortBusy } = monitor

      function buildFolderMenuItems(folderObj) {
        if (!folderObj) return []
        const fKey = normKey(folderObj.path)
        const { expandedMap = {}, listSearch = '', setExpandedMap } = treeControls.current || {}
        const manual = expandedMap[fKey]
        const isExpanded = listSearch.trim() ? true : (manual !== undefined ? manual : true)
        const activeCount = folderObj.apps.filter(a => a.runtime?.active).length
        const startupObj = getEffectiveGroupStartup(folderObj)
        const canvasSet = new Set(startupObj.canvasDirs || [])
        const enabledApps = folderObj.apps.filter(a => canvasSet.has(a.directory))
        const enabledActiveCount = enabledApps.filter(a => a.runtime?.active).length
        const allEnabledActive = enabledApps.length > 0 && enabledActiveCount === enabledApps.length
        const hasEnabled = enabledApps.length > 0
        const hasEdges = (startupObj.edges || []).length > 0
        const f10Pair = resolveF10FrontendPair(folderObj.apps)
        const canPairQuick = Boolean(f10Pair && startupObj.source === 'default' && (!f10Pair.backend.runtime?.active || !f10Pair.frontend.runtime?.active))
        return [
          {
            key: 'start-folder',
            icon: 'play',
            label: canPairQuick
              ? '联启（含前端）'
              : (enabledActiveCount > 0 ? '补启联启' : (hasEdges ? '联动启动' : (hasEnabled ? '并行联启' : '联动启动'))),
            disabled: busy || (!hasEnabled && !canPairQuick) || (hasEnabled && allEnabledActive),
            disabledReason: allEnabledActive ? '联启清单中没有需要补启的应用' : (!hasEnabled && !canPairQuick ? '尚未将应用加入联启画布' : undefined),
            onSelect: () => {
              if (canPairQuick) {
                void startF10Pair(f10Pair.backend, f10Pair.frontend, { stayInFolder: true })
              } else {
                void runFolderSequence(folderObj, 'start-folder')
              }
            },
          },
          {
            key: 'restart-folder',
            icon: 'restart',
            label: hasEdges ? '联动重启' : '重启联启清单',
            disabled: busy || !hasEnabled || enabledActiveCount === 0,
            disabledReason: !hasEnabled ? '尚未配置联启清单' : (enabledActiveCount === 0 ? '联启清单内暂无运行中应用' : undefined),
            onSelect: () => void runFolderSequence(folderObj, 'restart-folder'),
          },
          {
            key: 'stop-folder',
            icon: 'stop',
            label: '全部停止',
            danger: activeCount > 0,
            disabled: busy || activeCount === 0,
            disabledReason: activeCount === 0 ? '组内暂无运行中应用' : undefined,
            onSelect: () => void stopFolderApps(folderObj),
          },
          { type: 'sep' },
          {
            key: 'folder-config',
            icon: 'sliders',
            label: '环境与配置',
            onSelect: () => selectFolderView(folderObj, 'config'),
          },
          {
            key: 'folder-pipe',
            icon: 'workflow',
            label: '编排启动顺序',
            onSelect: () => selectFolderView(folderObj, 'overview', { scrollToPipe: true }),
          },
          { type: 'sep' },
          {
            key: 'toggle-expand',
            icon: isExpanded ? 'fold' : 'unfold',
            label: isExpanded ? '收起子应用' : '展开子应用',
            onSelect: () => setExpandedMap?.(prev => ({ ...prev, [fKey]: !isExpanded })),
          },
          {
            key: 'open-dir',
            icon: 'folderOpen',
            label: '在资源管理器中打开',
            onSelect: () => void openInExplorer(folderObj.path),
          },
          {
            key: 'copy-path',
            icon: 'copy',
            label: '复制文件夹路径',
            onSelect: () => void copyText(folderObj.path, '文件夹路径'),
          },
          {
            key: 'refresh',
            icon: 'refresh',
            label: '重新扫描',
            onSelect: triggerRefresh,
          },
          !sessionId ? { type: 'sep' } : null,
          !sessionId ? {
            key: 'remove-folder',
            icon: 'trash',
            label: '移出文件夹',
            danger: true,
            disabled: busy || activeCount > 0,
            disabledReason: activeCount > 0 ? '有运行中服务，请先停止后再移出' : undefined,
            onSelect: () => setPendingRemoveFolder({
              path: folderObj.path,
              name: folderObj.name,
              appCount: folderObj.apps.length,
              source: folderObj.source,
            }),
          } : null,
        ].filter(Boolean)
      }

      function buildAppMenuItems(item) {
        if (!item) return []
        const rt = runtimeStore.runtime(item.directory).getSnapshot() || item.runtime || { status: 'idle', active: false }
        const isAct = Boolean(rt.active)
        const isRun = rt.status === 'running'
        const isFe = item.framework === 'frontend'
        const isF9 = item.framework === 'f9'
        const customPath = readProjectPref(runtimeStore, item.directory).customVisitPath || ''
        const visitUrl = resolveEffectiveUrl(item, rt, customPath)
        const fePref = isFe ? resolveProjectFrontendPref(runtimeStore, item.directory, item.port) : null
        const effPort = isFe ? (isAct && rt.port ? rt.port : (fePref?.preferredPort ?? item.port)) : item.port
        const portConflict = !isAct && effPort && monitor.ports.conflicts.getSnapshot().find(p => p.port === effPort)
        const buildMode = activeBuildMode(rt, pendingBuildModes[item.directory])
        const isCompiling = Boolean(buildMode)
        const compile = hotCompileAction(rt, buildMode)
        const hasF9Mods = isF9 && Boolean(item.maven?.relatedModules?.length)
        const appPrereq = !isAct ? findAppPrerequisites(item) : null
        const hasUnreadyPrereq = Boolean(appPrereq?.unreadyApps?.length)

        const items = [
          !isAct ? {
            key: 'start',
            icon: 'play',
            label: hasUnreadyPrereq
              ? `启动（前置：${appPrereq.unreadyApps.map(a => a.name).join('、')}）`
              : '启动',
            disabled: busy || Boolean(rt.installing) || isCompiling,
            onSelect: () => void act('start', { project: item, openLogs: true }),
          } : null,
          !isAct && hasUnreadyPrereq ? {
            key: 'start-solo',
            icon: 'play',
            label: '仅单独启动此应用',
            disabled: busy || Boolean(rt.installing) || isCompiling,
            onSelect: () => void act('start', { project: item, openLogs: true, solo: true }),
          } : null,
          !isAct && !isFe ? {
            key: 'debug-start',
            icon: 'debug',
            label: '以调试模式启动',
            disabled: busy || isCompiling,
            onSelect: () => {
              selectApp(item, 'debug')
              const dbgPref = resolveProjectDebugPref(runtimeStore, item.directory, globalDefaultDebugPort)
              void act('start', {
                project: item,
                openLogs: false,
                debug: true,
                debugSuspend: false,
                debugPort: dbgPref.preferredPort,
                autoDebugPort: !dbgPref.locked,
              })
            },
          } : null,
          isAct ? {
            key: 'restart',
            icon: 'restart',
            label: '重启',
            disabled: busy || rt.status === 'stopping' || isCompiling,
            onSelect: () => void act('restart', { project: item, openLogs: true }),
          } : null,
          isAct ? {
            key: 'stop',
            icon: 'stop',
            label: '停止',
            danger: true,
            disabled: busy || rt.status === 'stopping',
            onSelect: () => void act('stop', { project: item }),
          } : null,
          isAct && !isFe ? {
            key: 'hot-compile',
            icon: compile.glyph,
            label: compile.label,
            title: compile.title,
            disabled: isCompiling || rt.status === 'stopping',
            onSelect: () => void act('hot-compile', { project: item }),
          } : null,
          { type: 'sep' },
          isRun && visitUrl ? {
            key: 'open-url',
            icon: 'external',
            label: '打开访问 ↗',
            onSelect: () => window.open?.(visitUrl, '_blank', 'noopener,noreferrer'),
          } : null,
          visitUrl ? {
            key: 'copy-url',
            icon: 'copy',
            label: '复制访问地址',
            onSelect: () => void copyText(visitUrl, '访问地址'),
          } : null,
          { type: 'sep' },
          {
            key: 'logs',
            icon: 'search',
            label: '查看运行日志',
            onSelect: () => selectApp(item, 'logs'),
          },
          {
            key: 'config',
            icon: 'sliders',
            label: '应用配置',
            onSelect: () => selectApp(item, 'config'),
          },
          {
            key: 'raw',
            icon: 'file',
            label: '编辑配置文件',
            onSelect: () => selectApp(item, 'raw'),
          },
        ]

        if (isF9) {
          items.push({ type: 'sep' })
          if (hasF9Mods) {
            items.push({
              key: 'sync-modules',
              icon: 'refresh',
              label: '同步关联模块',
              disabled: busy || isCompiling,
              onSelect: () => void act('sync-modules', { project: item, openLogs: true }),
            })
          }
          items.push({
            key: 'clean-modules',
            icon: 'pkg',
            label: '清理缓存并重编…',
            disabled: busy || isAct || isCompiling,
            disabledReason: isAct ? '需先停止服务后再清理重编' : undefined,
            onSelect: () => {
              selectApp(item, 'logs')
              setCleanDialog({
                directory: item.directory,
                name: item.name,
                modules: item.maven?.relatedModules || [],
                profile: '',
                profileLabel: item.defaultProfile || '',
                updateSnapshots: false,
              })
            },
          })
        }

        if (portConflict) {
          items.push(
            { type: 'sep' },
            {
              key: 'kill-port',
              icon: 'warning',
              label: `释放占用端口 (PID ${portConflict.conflictPid})`,
              danger: true,
              disabled: killPortBusy,
              onSelect: () => setPendingKillPort(portConflict),
            },
          )
        }

        items.push(
          { type: 'sep' },
          {
            key: 'open-dir',
            icon: 'folderOpen',
            label: '在资源管理器中打开',
            onSelect: () => void openInExplorer(item.directory),
          },
          {
            key: 'copy-path',
            icon: 'copy',
            label: '复制工程路径',
            onSelect: () => void copyText(item.directory, '工程路径'),
          },
        )
        if (!sessionId) {
          items.push({
            key: 'remove-app',
            icon: 'trash',
            label: '从列表移出',
            danger: true,
            disabled: busy || isAct || isCompiling,
            disabledReason: isAct ? '运行中不可移出，请先停止服务' : undefined,
            onSelect: () => void removeApps(item.directory, item.name),
          })
        }
        return items.filter(Boolean)
      }
      return { buildAppMenuItems, buildFolderMenuItems }
    }

    function Sidebar({ visible, runtimeStore, navigation, actions, directories, monitor, menus, treeControls, startupPreview,
      project, activeFolderObj, effectiveViewMode, workspaceSelect, toast, setToast }) {
      const { sessionId } = runtimeStore
      const { selectApp, selectFolderView, setModalMode, openSettingsModal, mobileListOpen } = navigation
      const { busy, getEffectiveGroupStartup, runFolderSequence, triggerRefresh, act, startF10Pair, stopFolderApps } = actions
      const { setModalError, setCleanChecked } = directories
      const { openCtxMenu, openCtxMenuAtButton, buildAppMenuItems, buildFolderMenuItems } = menus
      const { openMonitorModal } = monitor
      const conflictByPort = useConflicts(monitor)
      const { projects, assembledFolders, runningAppCount } = useProjectTree(runtimeStore)
      const data = runtimeStore.catalog.getSnapshot()
      const restoredView = Boolean(data?.restored)
      const connectionError = usePartition(runtimeStore.connection)
      usePartition(startupPreview)
      const envSummary = data?.envSummary || null
      const hiddenFolders = data?.hiddenFolders || []
      const hiddenApps = data?.hiddenApps || []
      const hiddenTotal = hiddenFolders.length + hiddenApps.length
      const [expandedMap, setExpandedMap] = useState({})
      const [listFilter, setListFilter] = useState('all')
      const [listSearch, setListSearch] = useState('')
      const [keepSaving, setKeepSaving] = useState(false)
      const [optimisticKeep, setOptimisticKeep] = useState(null)
      useCommittedRef(treeControls, { expandedMap, setExpandedMap, listSearch })

      function hasProjectIssue(item) {
        if (!item) return false
        const rt = item.runtime
        if (rt?.status === 'failed') return true
        if (!rt?.active && item.port && conflictByPort.has(item.port)) return true
        if (item.framework === 'frontend') {
          if (!item.web?.depsInstalled || rt?.missingDeps) return true
          if (item.web?.proxyMismatch && item.web?.matchedBackendPort) return true
        }
        return false
      }

      function appModules(item) {
        if (item.framework === 'f10') return item.hotload?.includedBuilds || []
        return item.f10Frontend?.modules || []
      }

      const visibleFolderEntries = useMemo(() => {
        const needle = listSearch.trim().toLowerCase()
        return assembledFolders
          .map(folder => {
            const apps = folder.apps.filter(item => {
              if (listFilter === 'active' && item.runtime?.status !== 'running') return false
              if (listFilter === 'issue' && !hasProjectIssue(item)) return false
              if (!needle) return true
              const hay = [
                folder.name,
                item.subPath || '',
                frameworkLabels[item.framework] || item.framework,
                item.displayName || '',
                item.name,
                item.directory,
                item.port ? String(item.port) : '',
                item.dbSummary?.label || '',
                item.web?.packageManager || '',
              ].join(' ').toLowerCase()
              return hay.includes(needle) || appModules(item).some(child => child.name.toLowerCase().includes(needle))
            }).slice().sort((a, b) => {
              const aOrder = a.framework === 'frontend' ? 1 : 0
              const bOrder = b.framework === 'frontend' ? 1 : 0
              if (aOrder !== bOrder) return aOrder - bOrder
              const aAct = a.runtime?.active ? 0 : 1
              const bAct = b.runtime?.active ? 0 : 1
              if (aAct !== bAct) return aAct - bAct
              return `${a.subPath || ''} ${a.name}`.localeCompare(`${b.subPath || ''} ${b.name}`)
            })
            const totalActive = folder.apps.filter(a => a.runtime?.active).length
            const totalRunning = folder.apps.filter(a => a.runtime?.status === 'running').length
            return { folder, apps, totalActive, totalRunning }
          })
          .filter(entry => entry.apps.length > 0)
          .sort((a, b) => {
            const aAct = a.totalActive > 0 ? 0 : 1
            const bAct = b.totalActive > 0 ? 0 : 1
            if (aAct !== bAct) return aAct - bAct
            if (a.folder.source !== b.folder.source) return a.folder.source === 'custom' ? -1 : 1
            const aWeight = Math.min(...a.apps.map(x => stateWeight(x.runtime?.status)))
            const bWeight = Math.min(...b.apps.map(x => stateWeight(x.runtime?.status)))
            if (aWeight !== bWeight) return aWeight - bWeight
            return a.folder.name.localeCompare(b.folder.name)
          })
      }, [assembledFolders, listFilter, listSearch, conflictByPort])

      const issueAppCount = projects.filter(item => hasProjectIssue(item)).length

      function buildSidebarEmptyMenuItems() {
        return [
          !sessionId ? {
            key: 'add-folder',
            icon: 'plus',
            label: '添加文件夹',
            onSelect: () => { setModalError(''); setModalMode('add') },
          } : null,
          {
            key: 'global-settings',
            icon: 'settings',
            label: '全局配置',
            onSelect: () => openSettingsModal(''),
          },
          {
            key: 'monitor',
            icon: 'warning',
            label: '端口冲突与运行监控',
            onSelect: () => openMonitorModal(),
          },
          { type: 'sep' },
          {
            key: 'refresh-all',
            icon: 'refresh',
            label: '重新扫描全部工作区',
            onSelect: triggerRefresh,
          },
        ].filter(Boolean)
      }

      function renderAppRow(item, { folder = null } = {}) {
        const itemRuntime = item.runtime || { status: 'idle', active: false }
        const isSelected = effectiveViewMode === 'app' && project?.directory === item.directory
        const itemActive = Boolean(itemRuntime.active)
        const itemRunning = itemRuntime.status === 'running'
        const needsCompile = hasPendingJavaChanges(itemRuntime, actions.pendingBuildModes[item.directory])
        const waitingLabel = getNodeWaitingLabel(item)
        const itemIsFe = item.framework === 'frontend'
        const itemFePref = itemIsFe ? resolveProjectFrontendPref(runtimeStore, item.directory, item.port) : null
        const effectiveItemPort = itemIsFe
          ? (itemRuntime.active && itemRuntime.port ? itemRuntime.port : (itemFePref.preferredPort ?? item.port))
          : item.port
        const customPath = readProjectPref(runtimeStore, item.directory).customVisitPath || ''
        const visitUrl = resolveEffectiveUrl(item, itemRuntime, customPath)
        const displayTitle = item.name
        const subHint = (item.subPath && item.subPath !== item.name) ? item.subPath : ''

        const elapsedMs = getRunElapsedMs(itemRuntime, Date.now())
        const elapsedStr = formatDurationLabel(elapsedMs)
        const portConflict = (!itemActive && effectiveItemPort) ? conflictByPort.get(effectiveItemPort) : null
        let subStateText = ''
        let subStateTone = ''
        const debugTag = (itemActive && !itemIsFe && itemRuntime.debug && itemRuntime.debugPort)
          ? `调试:${itemRuntime.debugPort}`
          : ''
        if (itemRuntime.installing) {
          subStateText = '安装依赖中…'
          subStateTone = 'accent'
        } else if (itemRuntime.status === 'failed') {
          subStateText = '失败' + (elapsedStr ? ` · ${elapsedStr}` : '')
          subStateTone = 'bad'
        } else if (waitingLabel) {
          subStateText = waitingLabel
          subStateTone = 'warn'
        } else if (itemRuntime.status === 'starting' || itemRuntime.status === 'waiting-debugger' || itemRuntime.status === 'stopping') {
          const base = states[itemRuntime.status] || itemRuntime.status
          subStateText = h(ElapsedTimer, { clock: runtimeStore.clock, runtime: itemRuntime, display: nowMs => {
            const elapsedStr = formatDurationLabel(getRunElapsedMs(itemRuntime, nowMs))
              const parts = [base]
              if (elapsedStr && itemRuntime.status !== 'stopping') parts.push(elapsedStr)
              if (debugTag && itemRuntime.status !== 'stopping') parts.push(debugTag)
            return parts.join(' · ')
          } })
          subStateTone = 'warn'
        } else if (itemRuntime.status === 'running') {
          const parts = []
          if (elapsedStr) parts.push(`启动耗时 ${elapsedStr}`)
          if (debugTag) parts.push(debugTag)
          subStateText = parts.join(' · ')
          subStateTone = 'accent'
        } else if (portConflict) {
          subStateText = `⚠ :${effectiveItemPort} 被 ${portConflict.conflictProcess} 占用`
          subStateTone = 'warn'
        } else if (itemFePref?.mismatch) {
          subStateText = `偏好 :${itemFePref.savedPort} ≠ 工程 :${itemFePref.discoveredPort}`
          subStateTone = 'warn'
        } else if (itemIsFe && item.portDiagnostic && !itemFePref?.locked) {
          subStateText = '⚠ 端口配置无效'
          subStateTone = 'warn'
        } else if (itemRuntime.status === 'stopped') {
          subStateText = '已停止'
        } else if (itemIsFe && !item.web?.depsInstalled && itemRuntime.status === 'idle') {
          subStateText = '未安装依赖'
        }

        const row = h('div', {
          key: item.directory,
          role: 'button',
          tabIndex: 0,
          className: 'f10-item',
          'data-selected': isSelected ? 'true' : 'false',
          onClick: () => selectApp(item),
          onContextMenu: event => openCtxMenu(event, { title: item.name, items: buildAppMenuItems(item) }),
          onKeyDown: event => {
            if (event.key === 'Enter' || event.key === ' ') {
              event.preventDefault()
              selectApp(item)
            }
          },
        },
        h('div', { className: 'f10-item-top' },
          h('div', { className: 'f10-item-title' },
            h('span', { className: 'f10-dot', 'data-state': waitingLabel ? 'waiting' : itemRuntime.status }),
            h('span', { className: 'f10-item-name', title: item.directory }, displayTitle),
            h('span', { className: 'f10-badge ' + frameworkBadgeClass(item.framework) }, frameworkLabels[item.framework] || 'F10')),
          h('div', { className: 'f10-item-right' },
            h('span', { className: 'f10-item-port' }, effectiveItemPort ? `:${effectiveItemPort}` : ':?'),
            itemRunning && visitUrl ? h('a', {
              className: 'f10-mini-btn f10-mini-btn--visit',
              href: visitUrl,
              target: '_blank',
              rel: 'noopener noreferrer',
              title: '打开访问：' + visitUrl,
              onClick: event => event.stopPropagation(),
            }, '↗') : null,
            h('button', {
              type: 'button',
              className: 'f10-mini-btn ' + (itemActive ? 'f10-mini-btn--stop' : 'f10-mini-btn--start'),
              disabled: busy || itemRuntime.status === 'stopping' || Boolean(itemRuntime.installing),
              onClick: event => {
                event.stopPropagation()
                void act(itemActive ? 'stop' : 'start', { project: item, openLogs: !itemActive })
              },
            }, itemActive ? '停止' : '启动'),
            h('button', {
              type: 'button',
              className: 'f10-more-btn',
              'aria-label': `更多操作 ${item.name}`,
              'aria-haspopup': 'menu',
              title: '更多操作（或右键点击）',
              onClick: event => openCtxMenuAtButton(event, { title: item.name, items: buildAppMenuItems(item) }),
            }, icon('more')))),
        (needsCompile || subStateText || subHint) ? h('div', { className: 'f10-item-sub' },
          needsCompile ? h('span', {
            className: 'f10-badge f10-compile-pending',
            title: javaChangeHint(itemRuntime, '检测到 Java 源码改动，打开应用或右键编译'),
          }, '待编译') : null,
          subStateText ? h('span', {
            className: 'f10-item-state' + (subStateTone ? ` f10-item-state--${subStateTone}` : ''),
            title: itemRuntime.error || waitingLabel || undefined,
          }, subStateText) : null,
          subHint ? h('span', { className: 'f10-item-subpath', title: subHint }, subHint) : null) : null)

        const modules = appModules(item)
        if (!modules.length) return row
        const needle = listSearch.trim().toLowerCase()
        const matches = needle && modules.some(child => child.name.toLowerCase().includes(needle))
        const key = 'modules:' + normKey(item.directory)
        const searchKey = 'search:' + key
        const expanded = matches ? expandedMap[searchKey] !== needle : Boolean(expandedMap[key])
        return h('div', { key: item.directory, className: 'f10-app-branch' },
          h('button', {
            type: 'button', className: 'f10-folder-caret',
            'data-open': expanded ? 'true' : 'false', 'aria-expanded': expanded,
            'aria-label': `${expanded ? '收起' : '展开'} ${item.name} 的子工程`,
            title: `${modules.length} 个子工程`,
            onClick: () => setExpandedMap(prev => matches
              ? { ...prev, [searchKey]: expanded ? needle : '' }
              : { ...prev, [key]: !expanded }),
          }, icon('chevron')),
          row,
          expanded ? h('ul', { className: 'f10-modules', 'aria-label': item.name + ' 的子工程' },
            modules.map(child => h('li', { key: child.directory, title: child.directory },
              icon('folder'), child.name))) : null)
      }

      const allFoldersExpanded = visibleFolderEntries.length > 0 && visibleFolderEntries.every(({ folder }) => {
        const manual = expandedMap[normKey(folder.path)]
        return manual !== undefined ? manual : true
      })

      function toggleAllFolders() {
        const nextOpen = !allFoldersExpanded
        const nextMap = { ...expandedMap }
        for (const { folder } of visibleFolderEntries) {
          nextMap[normKey(folder.path)] = nextOpen
        }
        setExpandedMap(nextMap)
      }

      if (!visible) return null
      const background = data?.background
      const keepRunning = optimisticKeep !== null ? optimisticKeep : background?.keepRunning === true
      const keepStatusTag = connectionError && /后台/.test(connectionError)
        ? { label: '重连中', title: connectionError, focus: 'defaults.keepRunningOnExit' }
        : background?.mode === 'upgrade'
          ? { label: '待升级', title: background.message || '所有任务完成后自动切换新版后台', focus: 'defaults.keepRunningOnExit' }
          : background?.mode === 'local' && keepRunning
            ? { label: '仅本次 DSH 有效', title: background.message || '请配置独立 Node.js 22+ 与 PowerShell 7', focus: 'defaults.nodePath' }
            : null

      async function toggleKeepRunning(next) {
        if (keepSaving) return
        setKeepSaving(true)
        setOptimisticKeep(next)
        try {
          await json('/settings', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-F10-Action': '1' },
            body: JSON.stringify({ patchDefaults: { keepRunningOnExit: next } }),
          })
          triggerRefresh()
        } catch (error) {
          setToast({ placement: 'sidebar', title: '保存后台运行设置失败', message: error.message })
        } finally {
          setKeepSaving(false)
          setOptimisticKeep(null)
        }
      }
      return h('aside', { className: 'f10-sidebar', 'data-open': mobileListOpen ? 'true' : 'false', 'aria-label': 'Epoint 文件夹与项目列表' },
        h('div', { className: 'f10-side-head' },
          h('div', { className: 'f10-side-title-row' },
            h('div', { className: 'f10-brand' },
              h('span', { className: 'f10-mark', 'aria-hidden': true }, 'EP'),
              h('span', { className: 'f10-side-title' }, 'Epoint 运行')),
            restoredView ? h('span', { className: 'f10-badge', role: 'status' }, connectionError ? '状态待更新' : '正在刷新状态…')
              : h('span', { className: 'f10-badge ' + (runningAppCount ? 'f10-badge--ok' : '') },
                runningAppCount ? `${runningAppCount} 运行中` : `${assembledFolders.length} 组`)),
          h('div', { className: 'f10-side-tools' },
            !sessionId ? h('button', {
              type: 'button',
              className: 'f10-btn f10-btn--sm',
              title: '添加本地项目文件夹',
              onClick: () => { setModalError(''); setModalMode('add') },
            }, '+ 添加') : null,
            !sessionId ? h('button', {
              type: 'button',
              className: 'f10-btn f10-btn--sm',
              title: '清理与管理列表文件夹',
              onClick: () => { setModalError(''); setCleanChecked({}); setModalMode('clean') },
            }, '清理', hiddenTotal > 0 ? h('span', { className: 'f10-badge f10-badge--warn' }, String(hiddenTotal)) : null) : null,
            h('div', { className: 'f10-side-tools-right' },
              h('button', {
                type: 'button',
                className: 'f10-btn f10-btn--sm',
                title: '配置本机 JDK / Gradle / Maven / 前端运行环境（默认自动探测，探测不到可手动维护）',
                onClick: () => openSettingsModal(''),
              }, icon('settings'), '全局配置',
              (envSummary?.relevantMissingCount > 0)
                ? h('span', { className: 'f10-badge f10-badge--warn' }, String(envSummary.relevantMissingCount))
                : null),
              visibleFolderEntries.length > 0 ? h('button', {
                type: 'button',
                className: 'f10-btn f10-btn--sm',
                disabled: Boolean(listSearch.trim()),
                title: listSearch.trim() ? '搜索状态下默认全部展开' : (allFoldersExpanded ? '全部收起文件夹' : '全部展开文件夹'),
                onClick: toggleAllFolders,
              }, icon(allFoldersExpanded ? 'fold' : 'unfold')) : null,
              h('button', {
                type: 'button',
                className: 'f10-btn f10-btn--sm',
                title: '重新扫描工作区',
                onClick: triggerRefresh,
              }, icon('refresh')))),
          workspaceSelect,
          h('div', { className: 'f10-pills' },
            h('button', {
              type: 'button',
              className: 'f10-pill',
              'aria-pressed': listFilter === 'all' ? 'true' : 'false',
              onClick: () => setListFilter('all'),
            }, `全部 (${projects.length})`),
            h('button', {
              type: 'button',
              className: 'f10-pill',
              'aria-pressed': listFilter === 'active' ? 'true' : 'false',
              onClick: () => setListFilter('active'),
            }, `运行中 (${runningAppCount})`),
            h('button', {
              type: 'button',
              className: 'f10-pill',
              'aria-pressed': listFilter === 'issue' ? 'true' : 'false',
              onClick: () => setListFilter('issue'),
            }, `异常/冲突 (${issueAppCount})`)),
          h('div', { className: 'f10-search' },
            icon('search'),
            h('input', {
              type: 'search',
              'aria-label': '搜索文件夹或应用',
              placeholder: '搜文件夹、F9/F10/前端、端口或库…',
              value: listSearch,
              onChange: event => setListSearch(event.target.value),
            }))),
        h('div', {
          className: 'f10-list f10-scroller',
          onContextMenu: event => {
            if (event.target?.closest?.('.f10-folder-box')) return
            openCtxMenu(event, { title: '工作区操作', items: buildSidebarEmptyMenuItems() })
          },
        },
          visibleFolderEntries.length ? visibleFolderEntries.map(({ folder, apps, totalActive, totalRunning }) => {
            const fKey = normKey(folder.path)
            const isFolderSelected = effectiveViewMode === 'folder' && activeFolderObj && normKey(activeFolderObj.path) === fKey
            const manual = expandedMap[fKey]
            const isExpanded = listSearch.trim()
              ? true
              : (manual !== undefined ? manual : true)

            const folderStartup = getEffectiveGroupStartup(folder)
            const folderCanvasSet = new Set(folderStartup.canvasDirs || [])
            const folderEnabledApps = folder.apps.filter(a => folderCanvasSet.has(a.directory))
            const enabledActive = folderEnabledApps.filter(a => a.runtime?.active).length
            const hasFolderEdges = (folderStartup.edges || []).length > 0
            const f10Pair = resolveF10FrontendPair(folder.apps)
            const canPairQuick = Boolean(f10Pair && folderStartup.source === 'default' && (!f10Pair.backend.runtime?.active || !f10Pair.frontend.runtime?.active))
            const pairPartial = Boolean(canPairQuick && (Boolean(f10Pair.backend.runtime?.active) !== Boolean(f10Pair.frontend.runtime?.active)))
            const canLinkStart = canPairQuick || (folderEnabledApps.length > 0 && enabledActive < folderEnabledApps.length)
            const allBusyDisabled = busy
              || folder.apps.some(a => a.runtime?.status === 'stopping' || Boolean(a.runtime?.installing))

            return h('div', {
              key: folder.path,
              className: 'f10-folder-box',
              'data-selected': isFolderSelected ? 'true' : 'false',
            },
            h('div', {
              className: 'f10-folder-head',
              onContextMenu: event => openCtxMenu(event, { title: folder.name, items: buildFolderMenuItems(folder) }),
            },
              h('button', {
                type: 'button',
                className: 'f10-folder-caret',
                'data-open': isExpanded ? 'true' : 'false',
                'aria-label': isExpanded ? '收起子应用' : '展开子应用',
                onClick: event => {
                  event.stopPropagation()
                  setExpandedMap(prev => ({ ...prev, [fKey]: !isExpanded }))
                },
              }, icon('chevron')),
              h('button', {
                type: 'button',
                className: 'f10-folder-main',
                title: `查看「${folder.name}」运行与联启（双击展开/收起） · ${folder.path}`,
                onClick: () => selectFolderView(folder),
                onDoubleClick: event => {
                  event.stopPropagation()
                  setExpandedMap(prev => ({ ...prev, [fKey]: !isExpanded }))
                },
              },
              icon('folder'),
              h('span', { className: 'f10-folder-name' }, folder.name),
              totalActive > 0
                ? h('span', {
                  className: 'f10-badge ' + (totalRunning ? 'f10-badge--ok' : 'f10-badge--warn'),
                  title: `运行中 ${totalRunning} / 共 ${folder.apps.length} 个应用`,
                }, `${totalRunning}/${folder.apps.length}`)
                : h('span', { className: 'f10-folder-count' }, String(folder.apps.length))),
              h('div', { className: 'f10-folder-actions' },
                canLinkStart ? h('button', {
                  type: 'button',
                  className: 'f10-mini-btn f10-mini-btn--start',
                  disabled: allBusyDisabled,
                  title: canPairQuick
                    ? `联启「${folder.name}」F10 后端与前端`
                    : (enabledActive > 0
                      ? `补启「${folder.name}」剩余联启应用`
                      : (hasFolderEdges ? `按工作流顺序联启「${folder.name}」已编排的 ${folderEnabledApps.length} 个应用` : `并行联启「${folder.name}」画布内 ${folderEnabledApps.length} 个应用`)),
                  onClick: event => {
                    event.stopPropagation()
                    if (canPairQuick) {
                      void startF10Pair(f10Pair.backend, f10Pair.frontend, { stayInFolder: effectiveViewMode === 'folder' })
                    } else {
                      void runFolderSequence(folder, 'start-folder')
                    }
                  },
                }, (enabledActive > 0 || pairPartial) ? '补启' : '联启') : null,
                totalActive > 0 ? h('button', {
                  type: 'button',
                  className: 'f10-mini-btn f10-mini-btn--stop',
                  disabled: busy,
                  title: '停止该文件夹下所有运行中服务',
                  onClick: event => {
                    event.stopPropagation()
                    void stopFolderApps(folder)
                  },
                }, '全停') : null,
                h('button', {
                  type: 'button',
                  className: 'f10-more-btn',
                  'aria-label': `更多操作 ${folder.name}`,
                  'aria-haspopup': 'menu',
                  title: '更多操作（或右键点击）',
                  onClick: event => openCtxMenuAtButton(event, { title: folder.name, items: buildFolderMenuItems(folder) }),
                }, icon('more')))),
            isExpanded ? h('div', { className: 'f10-folder-apps' },
              apps.map(app => renderAppRow(app, { folder }))) : null)
          }) : h('div', { className: 'f10-empty', style: { padding: '14px 8px', textAlign: 'center' } },
            !data && !connectionError ? '正在扫描工作区…' : projects.length ? '没有匹配的文件夹或应用。'
              : (hiddenTotal ? '当前列表已清理，可点击上方「清理」恢复或「+ 添加」。' : '当前范围内未发现 F10、F9 或前端工程。'))),
        toast?.placement === 'sidebar' ? h('div', { className: 'f10-side-undo', role: 'status' },
          h('div', { className: 'f10-side-undo-text' },
            h('div', { className: 'f10-side-undo-title', title: toast.title }, toast.title),
            toast.message ? h('div', { className: 'f10-side-undo-sub' }, toast.message) : null),
          toast.undo ? h('button', {
            type: 'button',
            className: 'f10-btn f10-btn--sm f10-btn--primary',
            onClick: () => { void toast.undo() },
          }, '撤销') : null,
          h('button', {
            type: 'button',
            className: 'f10-mini-btn f10-mini-btn--ghost',
            title: '关闭提示',
            onClick: () => setToast(null),
          }, '×')) : null,
        data ? h('div', { className: 'f10-side-keepbar' },
          h('label', {
            className: 'f10-side-keepbar-label',
            'data-checked': keepRunning ? 'true' : 'false',
            title: keepRunning
              ? '已开启：退出或重启 DSH 后由本插件启动的项目继续在后台运行（点击可改回随 DSH 关闭，不会中断当前服务）'
              : '默认随最后一个 DSH 退出自动关闭托管服务；开启后退出或重启 DSH 时保持项目继续运行',
          },
          h('span', { className: 'f10-side-keepbar-text' }, '退出 DSH 后保持运行'),
          h('input', {
            type: 'checkbox',
            role: 'switch',
            className: 'f10-switch f10-switch--sm',
            checked: keepRunning,
            disabled: keepSaving,
            onChange: event => { void toggleKeepRunning(event.target.checked) },
          })),
          keepStatusTag ? h('button', {
            type: 'button',
            className: 'f10-side-keepbar-tag',
            title: keepStatusTag.title,
            onClick: () => openSettingsModal(keepStatusTag.focus),
          }, keepStatusTag.label) : null) : null,
        h(MonitorBar, { runtimeStore, monitor }))
    }
