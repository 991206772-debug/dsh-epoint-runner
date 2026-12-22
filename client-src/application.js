    // 同一面板所有可见的启动耗时共用一个时钟。最后一个读者离开即释放计时器。
    function createElapsedClock() {
      let timer
      let now = Date.now()
      const listeners = new Set()
      function tick() {
        now = Date.now()
        for (const listener of [...listeners]) listener()
      }
      function sync() {
        clearInterval(timer)
        if (!document.hidden && listeners.size) {
          tick()
          timer = setInterval(tick, 1000)
        }
      }
      return {
        getSnapshot: () => now,
        subscribe(listener) {
          if (!listeners.size) {
            document.addEventListener?.('visibilitychange', sync)
            listeners.add(listener)
            sync()
          } else listeners.add(listener)
          return () => {
            listeners.delete(listener)
            if (!listeners.size) {
              clearInterval(timer)
              document.removeEventListener?.('visibilitychange', sync)
            }
          }
        },
      }
    }

    const stoppedClock = createPartition()
    function ElapsedTimer({ clock, runtime, display }) {
      const starting = runtime.status === 'starting' || runtime.status === 'waiting-debugger'
      const now = usePartition(starting ? clock : stoppedClock)
      return display(now ?? Date.now())
    }

    function StartupTimeline({ runtime, clock }) {
      const appStatus = runtime.status
      return h(ElapsedTimer, { clock, runtime, display: nowMs => {
        const hasCurrentStages = runtime.stages?.length > 0
        const stages = hasCurrentStages
          ? runtime.stages
          : (runtime.lastTiming?.lastStages || []).map(stage => ({ ...stage, status: 'ok' }))
        const totalMs = hasCurrentStages ? getRunElapsedMs(runtime, nowMs) : null
        const prevMs = hasCurrentStages ? runtime.previousTiming?.lastDurationMs : runtime.lastTiming?.lastDurationMs
        const bestMs = (hasCurrentStages ? runtime.previousTiming?.bestDurationMs : null) ?? runtime.lastTiming?.bestDurationMs
        const slowWarn = (appStatus === 'starting' || appStatus === 'waiting-debugger')
          && typeof prevMs === 'number' && typeof totalMs === 'number' && totalMs > prevMs
        const diffMs = (appStatus === 'running' && typeof totalMs === 'number' && typeof prevMs === 'number')
          ? totalMs - prevMs
          : null
        const diffLabel = (diffMs !== null && Math.abs(diffMs) >= 1000)
          ? (diffMs < 0 ? `（快 ${formatDurationLabel(-diffMs)}）` : `（慢 ${formatDurationLabel(diffMs)}）`)
          : ''
        return h('section', { className: 'f10-pipe', 'aria-label': '启动阶段耗时时间轴' },
          h('div', { className: 'f10-pipe-head' },
            h('span', { style: { fontWeight: 700, color: appStatus === 'running' ? 'var(--f10-ok)' : appStatus === 'failed' ? 'var(--f10-bad)' : 'var(--f10-ink)' } },
              hasCurrentStages
                ? (appStatus === 'running' ? '服务启动成功' : appStatus === 'failed' ? '启动失败' : '启动阶段耗时')
                : '启动阶段耗时'),
            h('div', { className: 'f10-tabular', style: { display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap', font: '600 11.5px Consolas,"Microsoft YaHei",monospace' } },
              totalMs !== null ? h('span', {
                style: {
                  color: slowWarn ? 'var(--f10-warn)' : appStatus === 'running' ? 'var(--f10-ok)' : appStatus === 'failed' ? 'var(--f10-bad)' : 'var(--f10-accent)',
                },
              }, `${appStatus === 'running' ? '启动耗时' : '已用时'} ${formatDurationLabel(totalMs)}`) : null,
              typeof prevMs === 'number' ? h('span', {
                style: { color: 'var(--f10-faint)', fontWeight: 500 },
                title: typeof bestMs === 'number' ? `历史最快 ${formatDurationLabel(bestMs)}` : undefined,
              }, `${hasCurrentStages ? (appStatus === 'running' ? '上次' : '上次参考') : '上次启动'} ${formatDurationLabel(prevMs)}${diffLabel}`) : null)),
          stages.length ? h('div', { className: 'f10-pipe-steps' },
            stages.map((st, idx) => {
              const stMs = getStageDurationMs(st, nowMs)
              const stText = (stMs !== null && (stMs > 0 || st.status === 'running')) ? formatDurationLabel(stMs) : ''
              return h(React.Fragment, { key: st.id || idx },
                idx > 0 ? h('span', { style: { color: 'var(--f10-faint)' }, 'aria-hidden': true }, '→') : null,
                h('span', { className: 'f10-pipe-step', 'data-state': st.status },
                  h('span', {
                    className: 'f10-dot',
                    'data-state': st.status === 'running' ? 'starting' : st.status === 'ok' ? 'running' : st.status === 'failed' ? 'failed' : 'idle',
                  }),
                  h('span', null, st.label),
                  stText ? h('span', {
                    className: 'f10-tabular',
                    style: {
                      fontFamily: 'Consolas,monospace',
                      color: st.status === 'running' ? 'var(--f10-accent)' : 'var(--f10-faint)',
                    },
                  }, stText) : null))
            })) : null,
          stages.some(s => Array.isArray(s.subSteps) && s.subSteps.length > 0)
            ? h('div', { className: 'f10-pipe-subs' },
              stages
                .filter(s => Array.isArray(s.subSteps) && s.subSteps.length > 0)
                .flatMap(s => s.subSteps)
                .map(sub => {
                  const subMs = getStageDurationMs(sub, nowMs)
                  const subText = (subMs !== null && (subMs > 0 || sub.status === 'running')) ? formatDurationLabel(subMs) : ''
                  return h('span', { key: sub.id, className: 'f10-pipe-sub' },
                    h('span', {
                      className: 'f10-dot',
                      'data-state': sub.status === 'running' ? 'starting' : sub.status === 'ok' ? 'running' : sub.status === 'failed' ? 'failed' : 'idle',
                    }),
                    h('span', null, sub.label),
                    subText ? h('span', { className: 'f10-tabular', style: { fontFamily: 'Consolas,monospace' } }, subText) : null)
                }))
            : null)
      } })
    }

    function ApplicationView({ runtimeStore, project, activeFolderObj, navigation, actions, monitor, directories,
      editorRef, activeTab, setActiveTab, pendingSelection, modalMode, cleanDialog, setCleanDialog }) {
      const { sessionId, clock } = runtimeStore
      const { projects, assembledFolders, runningAppCount } = useProjectTree(runtimeStore)
      const { envSummary } = runtimeStore.catalog.getSnapshot()
      const globalDefaultDebugPort = envSummary?.defaultDebugPort || 5005
      const { showSidebar, sidebarCollapsed, setSidebarCollapsed, mobileListOpen, setMobileListOpen,
        selectFolderView, openSettingsModal } = navigation
      const { busy, actionError, setActionError, pendingBuildModes, manualDetachedRef,
        act, startF10Pair, triggerRefresh } = actions
      const { setPendingKillPort, killPortBusy } = monitor
      const { removeApps } = directories
      const conflictByPort = useConflicts(monitor)
      const connectionError = usePartition(runtimeStore.connection)
      const runtime = usePartition(runtimeStore.runtime(project.directory)) || { status: 'idle', active: false }
      const effectiveDebugSummary = usePartition(runtimeStore.debugSummary(project.directory))
      const debugRef = useRef(null)
      const form = useApplicationPreferences(project, globalDefaultDebugPort, runtimeStore, actions)
      const { profile, setProfile, debugEnabledInput, setDebugEnabledInput, debugPortInput,
        syncModulesInput, setSyncModulesInput, jrebelInput, setJrebelInput, javaHomeInput,
        mavenBinInput, jvmMemoryForm, resetFrontendPortOverride } = form
      const [mavenMenuFor, setMavenMenuFor] = useState('')
      const [mavenMenuAlignLeft, setMavenMenuAlignLeft] = useState(false)
      const mavenActionsRef = useRef(null)
      const mavenButtonRef = useRef(null)
      const appStatus = runtime?.status || 'idle'
      const appActive = Boolean(runtime?.active)
      const mavenProfile = appActive ? (runtime?.selectedProfile ?? runtime?.profile ?? '') : profile
      const profileTopologies = project?.maven?.profileTopologies
      const mavenTopology = profileTopologies && Object.hasOwn(profileTopologies, mavenProfile)
        ? profileTopologies[mavenProfile] : project?.maven
      const f9Modules = mavenTopology?.relatedModules || []
      const buildMode = activeBuildMode(runtime, pendingBuildModes[project.directory])
      const f9BuildMode = project.framework === 'f9' ? buildMode : ''
      const f9Building = Boolean(f9BuildMode)

      useEffect(() => {
        if (!mavenMenuFor || mavenMenuFor !== project?.directory) return
        mavenActionsRef.current?.querySelector('[role="menuitem"]')?.focus()
        const outside = event => {
          if (!mavenActionsRef.current?.contains(event.target)) setMavenMenuFor('')
        }
        const escape = event => {
          if (event.key !== 'Escape') return
          event.preventDefault()
          setMavenMenuFor('')
          mavenButtonRef.current?.focus()
        }
        window.addEventListener?.('pointerdown', outside)
        window.addEventListener?.('keydown', escape)
        return () => {
          window.removeEventListener?.('pointerdown', outside)
          window.removeEventListener?.('keydown', escape)
        }
      }, [mavenMenuFor, project?.directory])
      const config = useConfiguration({ runtimeStore, project, activeTab, setActiveTab, appActive, form, triggerRefresh })
      const { configDirty, rawDirty, jvmMemoryDirty, fillJvmMemoryAdvice } = config
      const revision = runtimeStore.catalog.getSnapshot().appPrefs?.[project.directory]?.revision ?? 0
      useEffect(() => {
        if (!configDirty && !jvmMemoryDirty && revision !== form.baseline.current.revision) form.reloadPrefs()
      }, [revision, configDirty, jvmMemoryDirty])
      useEditor(editorRef, { dirty: config.dirty, saving: config.saving, save: config.save, launch: { ...form, mavenProfile } })

      const isF9 = project.framework === 'f9'
      const isFe = project.framework === 'frontend'
      const memoryAdvice = isF9 ? runtime?.jvmMemoryAdvice : null
      const memoryDraft = memoryAdvice ? readF9MemoryForm(writeF9MemoryForm(jvmMemoryForm)).values : {}
      const adviceFields = memoryAdvice ? JVM_MEMORY_FIELDS.filter(field =>
        Number(memoryAdvice.options?.[field.key]) > Number(memoryDraft[field.key] || 0)) : []
      const jrebelForRun = isF9 && appActive && Boolean(runtime?.jrebel)
      const jrebelReady = jrebelForRun && Boolean(runtime?.hotloadReady)
      const jrebelModules = jrebelForRun ? (runtime.jrebelModules || []) : []
      const monitoredModules = jrebelModules.filter(module => module.monitored).length
      const jrebelNeedsRestart = isF9 && appActive && jrebelInput && !jrebelForRun
      const jrebelRestartHint = '当前进程未挂载 JRebel，重启后可热编译'
      const showHotCompile = appActive && appStatus !== 'stopping' && (!isF9 || jrebelForRun || jrebelNeedsRestart)
      // 用实际完成时间计算剩余显示时长，轮询和切换工程都不会重新计时。
      const [expiredAt, setExpiredCompile] = useState(0)
      const compile = hotCompileAction(runtime, buildMode, expiredAt)
      const compileState = currentCompileState(runtime)
      useEffect(() => {
        if (!compile.until) return
        const timer = setTimeout(() => setExpiredCompile(compile.until), Math.max(0, compile.until - Date.now()))
        return () => clearTimeout(timer)
      }, [compile.until])
      let jrebelLabel = ''
      if (jrebelReady) {
        jrebelLabel = 'JRebel 就绪' + (runtime.hotloadCount ? ` (${runtime.hotloadCount})` : '')
      } else if (jrebelForRun) {
        jrebelLabel = 'JRebel 等待热加载就绪'
      } else if (isF9 && jrebelInput) {
        jrebelLabel = jrebelNeedsRestart ? 'JRebel · 重启后启用' : 'JRebel · 下次启动启用'
      }
      const f9SourceModules = f9Modules.filter(item => item.packaging !== 'pom')
      const mavenMenuOpen = mavenMenuFor === project.directory
      const mavenActionsDisabled = busy || pendingSelection || f9Building || appStatus === 'stopping'
      const openCleanDialog = () => setCleanDialog({
        directory: project.directory, name: project.name, modules: f9Modules,
        profile: mavenProfile, profileLabel: mavenProfile || project.defaultProfile, updateSnapshots: false,
        stopFailed: appActive && appStatus === 'failed', startedAtMs: runtime.startedAtMs,
      })
      const detectedTc = project.maven?.toolchain || {}
      const effectiveJavaHome = javaHomeInput.trim() || detectedTc.javaHome || ''
      const effectiveMavenBin = mavenBinInput.trim() || detectedTc.mavenBin || ''
      const missingF9Toolchain = isF9 && (!effectiveJavaHome || !effectiveMavenBin)
      const f10Tc = project.f10?.toolchain || {}
      const missingF10Gradle = !isFe && !isF9 && !(f10Tc.gradleLauncher || envSummary?.f10?.gradleOk)
      const missingF10Java = !isFe && !isF9 && !(f10Tc.javaHome || envSummary?.f10?.javaOk)
      const fePm = isFe ? (project.web?.packageManager || 'pnpm') : (project.frontend?.packageManager || '')
      const missingFeLauncher = Boolean(fePm && envSummary?.frontend && !envSummary.frontend[fePm + 'Ok'])
      const needFrontendInstall = isFe && (!project.web?.depsInstalled || runtime?.missingDeps)
      const frontendInstalling = Boolean(runtime?.installing)

      const displayedProfile = isF9 ? mavenProfile : (appActive ? (runtime?.profile || '') : profile)
      const btn = (label, action, disabled, className, glyph, title = '') => h('button', {
        type: 'button',
        title: title || undefined,
        className: 'f10-btn' + (className ? ' ' + className : ''),
        disabled: busy || pendingSelection || disabled || (f9Building && ['start', 'restart', 'sync-modules'].includes(action)),
        onClick: event => {
          event.stopPropagation()
          void act(action, { openLogs: action !== 'clear-logs' && action !== 'stop' })
        },
      }, icon(glyph), h('span', null, label))

      function hotCompileButton(compact = false) {
        if (isFe || !showHotCompile) return null
        const hint = isF9 ? '增量编译 class 触发 JRebel 热加载' : '增量编译后端工程及已引入源码工程的 class，免重启生效'
        return h('button', {
          type: 'button',
          className: 'f10-btn f10-compile' + (compact ? ' f10-btn--sm' : ''),
          'data-compile': compile.state,
          'aria-busy': compile.state === 'running',
          title: jrebelNeedsRestart ? jrebelRestartHint : (compile.title || hint),
          disabled: busy || pendingSelection || jrebelNeedsRestart || Boolean(buildMode),
          onClick: event => {
            event.stopPropagation()
            void act('hot-compile', { openLogs: true })
          },
        }, icon(compile.glyph), h('span', { 'aria-live': 'polite' }, compile.label))
      }

      function renderMavenMenu() {
        const item = (glyph, label, desc, execute, { disabled = false, badge = '', title = '' } = {}) => {
          const isDisabled = disabled || mavenActionsDisabled
          return h('button', {
            type: 'button', role: 'menuitem', tabIndex: -1,
            'aria-disabled': isDisabled, title: title || undefined,
            onClick: () => {
              if (isDisabled) return
              setMavenMenuFor('')
              mavenButtonRef.current?.focus()
              execute()
            },
          },
          h('span', { className: 'f10-maven-item-icon', 'aria-hidden': true }, icon(glyph)),
          h('span', { className: 'f10-maven-item-body' },
            h('span', { className: 'f10-maven-item-title' }, label),
            h('span', { className: 'f10-maven-item-desc' }, desc)),
          isDisabled && badge
            ? h('span', { className: 'f10-maven-item-badge' }, badge)
            : h('span', { className: 'f10-maven-item-arrow', 'aria-hidden': true }, '›'))
        }
        const refresh = action => () => void act(action, { updateSnapshots: true, openLogs: true })
        const openMavenMenu = () => {
          const btnRect = mavenButtonRef.current?.getBoundingClientRect?.()
          const mainRect = mavenButtonRef.current?.closest?.('.f10-main')?.getBoundingClientRect?.()
          const leftSpace = btnRect ? (btnRect.right - (mainRect ? mainRect.left : 0)) : 320
          setMavenMenuAlignLeft(leftSpace < 300)
          setMavenMenuFor(project.directory)
        }
        return h('div', {
          className: 'f10-maven-actions', ref: mavenActionsRef,
          onBlur: event => {
            if (!event.currentTarget.contains(event.relatedTarget)) setMavenMenuFor('')
          },
        },
        h('button', {
          type: 'button', className: 'f10-btn', ref: mavenButtonRef, disabled: mavenActionsDisabled,
          title: '依赖刷新与清理重编操作',
          'aria-haspopup': 'menu', 'aria-expanded': mavenMenuOpen, 'aria-controls': mavenMenuOpen ? 'f10-maven-menu' : undefined,
          onClick: () => {
            if (mavenMenuOpen) setMavenMenuFor('')
            else openMavenMenu()
          },
          onKeyDown: event => {
            if (event.key !== 'ArrowDown') return
            event.preventDefault()
            if (mavenMenuOpen) mavenActionsRef.current?.querySelector('[role="menuitem"]')?.focus()
            else openMavenMenu()
          },
        }, icon('pkg'), h('span', null, f9BuildMode === 'clean' ? '重建中…' : '依赖与重建 ▾')),
        mavenMenuOpen ? h('div', {
          id: 'f10-maven-menu', role: 'menu', 'aria-label': '依赖与重建操作',
          className: 'f10-maven-menu' + (mavenMenuAlignLeft ? ' f10-maven-menu--left' : ''),
          onKeyDown: event => {
            if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
            event.preventDefault()
            const items = Array.from(event.currentTarget.querySelectorAll('[role="menuitem"]'))
            const index = items.indexOf(event.target)
            const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1
              : (index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length
            items[next]?.focus()
          },
        },
        item('trash', '清理缓存并重编…', '清旧编译缓存（不删源码），切分支或报错时用', openCleanDialog, {
          disabled: appActive,
          badge: appActive ? '需先停止服务' : '',
          title: appActive ? '需先停止服务，才能清理缓存并重编' : '清理旧的编译缓存（target 目录）并重新编译，不会删除源码',
        }),
        h('div', { className: 'f10-maven-sep', role: 'separator' }),
        f9Modules.length ? item('download', '拉取最新依赖并同步模块', '强制联网检查远程新包，再同步关联模块', refresh('sync-modules'), {
          title: '强制向远端仓库检查更新（Maven -U）并同步关联模块',
        }) : null,
        item(
          appActive ? 'restart' : 'play',
          appActive ? '拉取最新依赖并重启' : '拉取最新依赖并启动',
          appActive ? '强制联网检查远程新包后再重启服务' : '强制联网检查远程新包后再启动服务',
          refresh(appActive ? 'restart' : 'start'),
          { title: appActive ? '强制向远端仓库检查更新（Maven -U）后重启' : '强制向远端仓库检查更新（Maven -U）后启动' },
        )) : null)
      }

      const activeCustomPath = readProjectPref(runtimeStore, project.directory).customVisitPath || ''
      const activeFePref = isFe ? resolveProjectFrontendPref(runtimeStore, project.directory, project.port) : null
      const effectiveDetailPort = isFe
        ? (appActive && runtime?.port ? runtime.port : (activeFePref.preferredPort ?? project.port))
        : project.port
      const headVisitUrl = resolveEffectiveUrl(project, runtime, activeCustomPath)
      const siblingBackend = isFe ? findSiblingBackendForFrontend(project, projects) : null
      const matchedSibPort = isFe ? (project.web?.matchedBackendPort || siblingBackend?.port) : null
      const proxyBad = isFe && project.web?.proxyMismatch && matchedSibPort

      let modalNode = null
      if (cleanDialog?.directory === project.directory) {
        const stopFailed = cleanDialog.stopFailed && appActive && appStatus === 'failed'
          && cleanDialog.startedAtMs === runtime.startedAtMs
        const closeCleanDialog = () => {
          setCleanDialog(null)
          mavenButtonRef.current?.focus()
        }
        modalNode = h('div', {
          className: 'f10-modal-backdrop',
          onClick: event => { if (event.target === event.currentTarget) closeCleanDialog() },
        },
        h('div', {
          className: 'f10-modal', role: 'dialog', 'aria-modal': true, 'aria-labelledby': 'f10-maven-clean-title',
          onKeyDown: event => {
            if (event.key === 'Escape') { event.stopPropagation(); closeCleanDialog() }
          },
        },
        h('div', { className: 'f10-modal-head' }, h('h3', { id: 'f10-maven-clean-title' }, '清理缓存并重新编译')),
        h('div', { className: 'f10-modal-body' },
          stopFailed ? h('div', null, '将先停止 ' + project.name + ' 启动失败后仍在运行的进程，再执行以下重建操作。') : null,
          h('div', null, '仅清理编译缓存（target 目录），不会删除源码和配置文件；完成后需手动启动服务。'),
          h('ol', { className: 'f10-maven-targets' },
            cleanDialog.modules.map(module => h('li', { key: module.directory || module.name, title: module.directory },
              h('strong', null, module.name),
              h('span', { className: 'f10-maven-target-action' },
                ' · ', module.packaging === 'pom' ? '安装父工程配置' : '清理并重装本地模块'),
              ' ',
              h('code', { className: 'f10-maven-cmd' }, module.packaging === 'pom' ? '-N install -DskipTests' : 'clean install -DskipTests'))),
            h('li', { title: cleanDialog.directory },
              h('strong', null, cleanDialog.name),
              h('span', { className: 'f10-maven-target-action' },
                ' · 清理并重新编译 · 配置：', cleanDialog.profileLabel || '工程默认配置'),
              ' ',
              h('code', { className: 'f10-maven-cmd' }, 'clean compile'))),
          h('label', { className: 'f10-toggle' },
            h('input', {
              type: 'checkbox', checked: cleanDialog.updateSnapshots,
              onChange: event => {
                const checked = event.target.checked
                setCleanDialog(current => ({ ...current, updateSnapshots: checked }))
              },
            }), '同时强制联网拉取最新远程依赖（Maven -U）')),
        h('div', { className: 'f10-modal-foot' },
          h('button', { type: 'button', className: 'f10-btn', autoFocus: true, onClick: closeCleanDialog }, '取消'),
          h('button', {
            type: 'button', className: 'f10-btn f10-btn--primary', disabled: mavenActionsDisabled || (appActive && !stopFailed),
            onClick: async () => {
              setCleanDialog(null)
              if (stopFailed && (await act('stop'))?.runtime?.active !== false) return
              void act('clean-modules', {
                project, useForm: true,
                profile: cleanDialog.profile, updateSnapshots: cleanDialog.updateSnapshots, openLogs: true,
                expectedModules: cleanDialog.modules.map(module => module.directory),
              })
            },
          }, '确认重建'))))
      }

      const debug = !isFe ? h(DebugView, { runtimeStore, project, runtime, navigation, actions, form, debugRef,
        activeTab, setActiveTab, pendingSelection, f9Building, modalMode, effectiveDebugSummary,
        runButtons: h(React.Fragment, null,
          hotCompileButton(true),
          appActive ? btn('停止', 'stop', appStatus === 'stopping', 'f10-btn--sm f10-btn--danger', 'stop') : null),
      }) : null
      const mainContent = activeTab === 'debug' && !isFe ? null : h('div', { className: 'f10-main' },
        showSidebar ? h('div', { className: 'f10-mobile-bar' },
        h('button', {
          type: 'button',
          className: 'f10-btn f10-btn--sm',
          onClick: () => setMobileListOpen(open => !open),
        }, mobileListOpen ? '收起项目列表' : `切换项目 (${assembledFolders.length} · ${runningAppCount} 运行中)`),
        h('button', {
          type: 'button',
          className: 'f10-btn f10-btn--sm',
          onClick: triggerRefresh,
        }, icon('refresh'), '刷新')) : null,

      h('header', { className: 'f10-head' },
        h('div', { className: 'f10-head-row' },
          h('div', { className: 'f10-head-info' },
            h('div', { className: 'f10-head-title' },
              activeFolderObj ? h('button', {
                type: 'button',
                className: 'f10-btn f10-btn--sm',
                title: '返回所属文件夹全局总览',
                onClick: () => selectFolderView(activeFolderObj),
              }, icon('back'), activeFolderObj.name) : null,
              h('span', { className: 'f10-badge ' + frameworkBadgeClass(project.framework) }, frameworkLabels[project.framework] || 'F10'),
              h('h2', null, project.name || project.displayName),
              project.subPath ? h('span', { className: 'f10-badge' }, project.subPath) : null,
              h('span', { className: 'f10-status f10-tabular', role: 'status' },
                h('span', { className: 'f10-dot', 'data-state': appStatus }),
                h(ElapsedTimer, { clock, runtime, display: nowMs => {
                  const label = states[appStatus] || appStatus
                  const elMs = getRunElapsedMs(runtime, nowMs)
                  const elStr = formatDurationLabel(elMs)
                  if (!elStr) return label
                  if (appStatus === 'starting' || appStatus === 'waiting-debugger' || appStatus === 'running') {
                    return `${label} · ${elStr}`
                  }
                  return label
                } })),
              headVisitUrl && appStatus !== 'running'
                ? h('span', { style: { font: '11.5px Consolas,monospace', color: 'var(--f10-faint)' } }, headVisitUrl)
                : null),
            h('div', { className: 'f10-path', title: project.directory }, project.directory)),
          h('div', { className: 'f10-head-actions' },
            appStatus === 'running' && headVisitUrl ? h('a', {
              className: 'f10-btn f10-btn--success',
              href: headVisitUrl,
              target: '_blank',
              rel: 'noopener noreferrer',
              title: '在新标签页打开系统访问入口',
            }, icon('external'), '打开访问 ↗') : null,
            isFe && !appActive && (needFrontendInstall || frontendInstalling)
              ? btn(frontendInstalling ? '安装中…' : `安装依赖 (${project.web?.packageManager || 'pnpm'})`, 'install', frontendInstalling, needFrontendInstall ? 'f10-btn--primary' : '', 'download', '安装前端依赖')
              : null,
            !appActive ? btn('启动', 'start', frontendInstalling, needFrontendInstall ? '' : 'f10-btn--primary', 'play', isFe ? '启动前端开发服务' : (debugEnabledInput ? '启动后端（已勾选开启断点调试端口，不阻塞启动）' : '启动后端服务')) : null,
            !isFe ? h('button', {
              type: 'button',
              className: 'f10-btn' + (effectiveDebugSummary?.paused ? ' f10-btn--primary' : ''),
              disabled: busy || pendingSelection || Boolean(runtime?.installing) || appStatus === 'stopping' || (!appActive && f9Building),
              title: !appActive
                ? '以调试模式启动并直接进入断点调试工作区（端口就绪后自动挂载）'
                : (effectiveDebugSummary?.paused ? '当前已命中断点，点击查看代码与变量' : '进入断点调试工作区'),
              onClick: () => {
                manualDetachedRef.current.delete(project.directory)
                if (!appActive) {
                  const dbgPref = resolveProjectDebugPref(runtimeStore, project.directory, globalDefaultDebugPort)
                  const portVal = Number(debugPortInput) || dbgPref.preferredPort
                  const autoPort = !dbgPref.locked && (!String(debugPortInput || '').trim() || portVal === globalDefaultDebugPort)
                  setDebugEnabledInput(true)
                  actions.savePreference(project.directory, { debugEnabled: true })
                  setActiveTab('debug')
                  void act('start', { openLogs: false, debug: true, debugSuspend: false, debugPort: portVal, autoDebugPort: autoPort })
                } else {
                  setActiveTab('debug')
                }
              },
            }, icon('debug'), effectiveDebugSummary?.paused ? '调试 · 已暂停' : effectiveDebugSummary?.connected ? '调试 · 已挂载' : '调试') : null,
            (() => {
              const pairedFe = (!isFe && !isF9 && !appActive) ? findPairedFrontendForF10(project, projects) : null
              if (!pairedFe || pairedFe.runtime?.active) return null
              return h('button', {
                type: 'button',
                className: 'f10-btn',
                disabled: busy || pendingSelection || Boolean(pairedFe.runtime?.installing),
                title: `使用当前配置并行启动 ${project.name} 与同组前端 ${pairedFe.name}`,
                onClick: () => void startF10Pair(project, pairedFe, { useCurrentForm: true }),
              }, icon('play'), '启动含前端')
            })(),
            hotCompileButton(),
            !isFe && !isF9 && appActive && appStatus !== 'stopping'
              && project.hotload?.jarWatchEnabled && project.hotload?.jarWatchPath
              && (project.hotload?.includedBuilds?.length > 0)
              ? btn('热部署 JAR', 'hot-deploy-jar', Boolean(buildMode), '', 'bolt')
              : null,
            isF9 && appStatus !== 'stopping' && f9Modules.length > 0
              ? btn(f9BuildMode === 'sync' ? '同步中…' : '同步模块', 'sync-modules', f9Building, '', 'refresh', '按依赖顺序将关联源码模块 install 到本地 Maven 仓库')
              : null,
            appActive ? btn('重启', 'restart', appStatus === 'stopping', '', 'restart') : null,
            appActive ? btn('停止', 'stop', appStatus === 'stopping', 'f10-btn--danger', 'stop') : null,
            isF9 ? renderMavenMenu() : null,
            !showSidebar ? h(MonitorBar, { runtimeStore, monitor, compact: true }) : null,
            !showSidebar ? h('button', {
              type: 'button',
              className: 'f10-btn',
              title: '全局运行环境配置（默认先自动探测，探测不到可手动维护）',
              onClick: () => openSettingsModal(''),
            }, icon('settings'), '全局配置',
            (envSummary?.relevantMissingCount > 0)
              ? h('span', { className: 'f10-badge f10-badge--warn' }, String(envSummary.relevantMissingCount))
              : null) : null,
            !sessionId ? h('button', {
              type: 'button',
              className: 'f10-btn',
              disabled: busy || appActive || f9Building,
              title: appActive ? '运行中不可移出，请先停止服务' : f9Building ? '正在执行构建，请稍候' : '从列表移出此应用（不删除本地文件）',
              onClick: () => void removeApps(project.directory, project.name),
            }, icon('trash'), '移出此应用') : null)),

        h('div', { className: 'f10-subbar' },
          !isFe && (!isF9 || (project.profiles || []).length > 0) ? h('div', { className: 'f10-inline-field' },
            h('label', { htmlFor: 'f10-profile-select' }, isF9 ? 'Maven Profile' : '依赖配置'),
            h('select', {
              id: 'f10-profile-select',
              'aria-label': isF9 ? 'Maven Profile' : '打包依赖配置',
              disabled: appActive || busy || pendingSelection || f9Building,
              value: displayedProfile,
              onChange: event => {
                setProfile(event.target.value)
                actions.savePreference(project.directory, { startupProfile: event.target.value || null })
              },
            },
            h('option', { value: '' }, project.defaultProfile ? '默认 · ' + project.defaultProfile : '工程默认配置'),
            (project.profiles || []).map(value => h('option', { key: value, value }, value)))) : null,
          isF9 && f9Modules.length > 0 ? h('label', { className: 'f10-toggle', title: '启动前按依赖关系构建并安装关联源码模块' },
            h('input', {
              type: 'checkbox',
              checked: syncModulesInput,
              disabled: appActive || busy || pendingSelection,
              onChange: event => {
                const checked = event.target.checked
                setSyncModulesInput(checked)
                actions.savePreference(project.directory, { syncModules: checked })
              },
            }), '启动前同步模块') : null,
          !isFe ? h('label', {
            className: 'f10-toggle',
            title: appActive
              ? '已启动，如需切换调试端口开关请点击停止或重启'
              : '启动时默认开放本地断点调试端口（若默认端口被其它服务占用将自动顺延空闲端口）',
          },
            h('input', {
              type: 'checkbox',
              checked: debugEnabledInput,
              disabled: appActive || busy || pendingSelection,
              onChange: event => {
                const checked = event.target.checked
                setDebugEnabledInput(checked)
                actions.savePreference(project.directory, { debugEnabled: checked })
              },
            }), `开启断点调试 (:${(appActive && runtime?.debug && runtime?.debugPort) ? runtime.debugPort : (debugPortInput || globalDefaultDebugPort)})`) : null,
          isF9 ? h('div', { className: 'f10-chips' },
            h('label', { className: 'f10-toggle', title: '启动或重启时应用此设置' },
              h('input', {
                type: 'checkbox',
                checked: jrebelInput,
                disabled: busy || pendingSelection || appStatus === 'stopping',
                onChange: event => {
                  const checked = event.target.checked
                  setJrebelInput(checked)
                  actions.savePreference(project.directory, { jrebel: checked })
                },
              }), 'JRebel 热加载'),
            jrebelLabel ? h('span', {
              className: 'f10-badge ' + (jrebelReady ? 'f10-badge--ok' : jrebelNeedsRestart ? 'f10-badge--warn' : 'f10-badge--accent'),
              title: jrebelReady && runtime.hotloadCount ? '本次启动以来的累计类重载次数' : undefined,
            }, jrebelLabel) : null,
            jrebelForRun && !jrebelInput
              ? h('span', { className: 'f10-badge f10-badge--warn' }, 'JRebel · 重启后停用') : null) : null,
          h('div', { className: 'f10-chips' },
            isF9 && activeFolderObj ? h('button', {
              className: 'f10-btn f10-btn--sm', type: 'button', 'aria-label': '调整项目组启动顺序',
              onClick: () => selectFolderView(activeFolderObj, 'overview', { scrollToPipe: true }),
            }, icon('workflow'), '启动顺序') : null,
            h('span', { className: 'f10-chip' }, `端口 :${effectiveDetailPort ?? '?'}`),
            activeFePref?.mismatch
              ? h('span', { className: 'f10-badge f10-badge--warn' }, `覆盖 :${activeFePref.savedPort}（工程识别 :${activeFePref.discoveredPort}）`)
              : null,
            headVisitUrl ? h('span', { className: 'f10-chip' },
              '入口 ', headVisitUrl,
              activeCustomPath ? h('span', { className: 'f10-badge f10-badge--accent' }, '自定义') : null) : null,
            !isFe && project.dbSummary?.label ? h('span', { className: 'f10-chip' }, icon('db'), project.dbSummary.label) : null,
            !isFe && !isF9 && project.hotload?.classfileEnabled
              ? h('span', { className: 'f10-badge ' + (runtime?.hotloadReady ? 'f10-badge--ok' : 'f10-badge--accent') },
                runtime?.hotloadReady
                  ? ('热加载就绪' + (runtime?.hotloadCount ? ` (${runtime.hotloadCount})` : ''))
                  : '已启用热加载')
              : null,
            !isFe && !isF9 && (project.hotload?.includedBuilds?.length > 0)
              ? h('span', {
                className: 'f10-chip',
                title: project.hotload.includedBuilds.map(item => item.directory).join('\n'),
              }, `含 ${project.hotload.includedBuilds.length} 个源码工程 (${project.hotload.includedBuilds.map(item => item.name).join(', ')})`)
              : null,
            isF9 && f9SourceModules.length > 0
              ? h('span', {
                className: 'f10-chip',
                title: f9SourceModules.map((item, idx) => `${idx + 1}. ${item.artifactId} (${item.directory})`).join('\n'),
              }, `含 ${f9SourceModules.length} 个源码模块 (${f9SourceModules.map(item => item.name).join(', ')})`)
              : null,
            jrebelModules.length > 0
              ? h('span', {
                className: 'f10-badge ' + (monitoredModules === jrebelModules.length ? 'f10-badge--ok' : 'f10-badge--warn'),
                title: jrebelModules.map(module => `${module.name} · ${module.monitored ? '已监控' : '未确认监控'}`).join('\n'),
              }, `源码模块已监控 ${monitoredModules}/${jrebelModules.length}`)
              : null,
            isFe ? h('span', { className: 'f10-chip' }, icon('web'), `${project.web?.packageManager || 'pnpm'} · ${project.web?.bundler || 'vite'}`) : null,
            isFe && project.web?.backendServerUrl
              ? h('span', { className: 'f10-chip' }, `代理 ${project.web.backendServerUrl}`) : null,
            needFrontendInstall && !appActive ? h('span', { className: 'f10-badge f10-badge--warn' }, '未安装依赖') : null,
            proxyBad ? h('span', { className: 'f10-badge f10-badge--warn' }, `同组后端端口为 :${matchedSibPort}`) : null,
            missingF10Gradle ? h('span', { className: 'f10-badge f10-badge--warn' }, '待配置 Gradle') : null,
            missingF9Toolchain ? h('span', { className: 'f10-badge f10-badge--warn' }, '待配置 JDK8 / Maven') : null,
            missingFeLauncher ? h('span', { className: 'f10-badge f10-badge--warn' }, `待配置 ${fePm}`) : null,
            runtime?.debugAddress ? h('button', {
              type: 'button',
              className: 'f10-badge ' + (effectiveDebugSummary?.paused ? 'f10-badge--warn' : effectiveDebugSummary?.connected ? 'f10-badge--ok' : 'f10-badge--accent'),
              style: { cursor: 'pointer' },
              title: '点击切换到「断点调试」页签',
              onClick: () => setActiveTab('debug'),
            }, icon('debug'), effectiveDebugSummary?.paused ? `已暂停 :${runtime.debugPort}` : effectiveDebugSummary?.connected ? `已挂载 :${runtime.debugPort}` : `调试端口 :${runtime.debugPort}`) : null)),

        (!appActive && effectiveDetailPort && conflictByPort.has(effectiveDetailPort)) ? (() => {
          const conflict = conflictByPort.get(effectiveDetailPort)
          return h('div', { className: 'f10-notice', role: 'alert' },
            h('span', null, `⚠ 端口 :${effectiveDetailPort} 正被外部进程 ${conflict.conflictProcess} (PID ${conflict.conflictPid}) 占用，直接启动将会失败。`),
            h('button', {
              type: 'button',
              className: 'f10-btn f10-btn--sm f10-btn--danger',
              disabled: killPortBusy,
              onClick: () => setPendingKillPort(conflict),
            }, '释放端口'))
        })() : null,

        activeTab === 'logs' && adviceFields.length ? h(MonitorBar, {
          runtimeStore, monitor, advice: { memoryAdvice, adviceFields, busy, pendingSelection, fillJvmMemoryAdvice },
        }) : null,
        (runtime?.stages?.length > 0 || typeof runtime?.lastTiming?.lastDurationMs === 'number')
          ? h(StartupTimeline, { runtime, clock }) : null,
        compileState && !(compileState.status === 'ok' && compile.state === 'pending') ? h('div', {
          className: 'f10-notice ' + (
            compileState.status === 'failed' ? 'f10-notice--error'
              : compileState.status === 'ok' ? 'f10-notice--ok' : ''
          ),
        },
        h('span', { title: compileState.reloadedClasses?.join('\n') }, compileState.message),
        !isFe && !isF9 && appActive && !project.hotload?.classfileEnabled && compileState.status === 'ok'
          ? h('span', { style: { color: 'var(--f10-warn)', fontSize: '11.5px' } },
            '提示：项目未开启 hotload.dev.classfile.enabled=1，热加载不会自动生效，可在项目配置中开启后重启。') : null) : null,
        runtime?.installState ? h('div', {
          className: 'f10-notice ' + (
            runtime.installState.status === 'failed' ? 'f10-notice--error'
              : runtime.installState.status === 'ok' ? 'f10-notice--ok' : ''
          ),
        },
        h('span', null, runtime.installState.message),
        runtime.installState.status === 'ok' && !appActive
          ? btn('启动', 'start', false, 'f10-btn--sm f10-btn--primary', 'play') : null) : null,
        runtime?.debugAddress && appStatus === 'waiting-debugger' ? h('div', { className: 'f10-notice' },
          h('span', null, '调试端口正等待调试器连接 ' + runtime.debugAddress),
          h('button', {
            type: 'button',
            className: 'f10-btn f10-btn--sm f10-btn--primary',
            onClick: () => { setActiveTab('debug'); void debugRef.current?.debugAct('attach') },
          }, icon('debug'), '立即连接内置调试器')) : null,
        effectiveDebugSummary?.paused ? h('div', { className: 'f10-notice f10-notice--ok' },
          h('span', null, `断点已暂停：${effectiveDebugSummary.location?.className || ''}${effectiveDebugSummary.location?.method ? '.' + effectiveDebugSummary.location.method : ''}（第 ${effectiveDebugSummary.location?.line ?? '?'} 行）`),
          activeTab !== 'debug' ? h('button', {
            type: 'button',
            className: 'f10-btn f10-btn--sm f10-btn--primary',
            onClick: () => setActiveTab('debug'),
          }, icon('debug'), '查看变量与单步') : null) : null,
        !isFe && !isF9 && !project.hasBootRunJvmArgs && !appActive ? h('div', { className: 'f10-notice' },
          '工程脚本未识别到 bootRun 的 JVM 参数，请核对 F10 模板配置。') : null,
        missingF10Gradle && !appActive ? h('div', { className: 'f10-notice' },
          h('span', null, '未自动探测到 F10 Gradle 启动脚本（如 gradle21.cmd 或 gradle.bat），请手动维护后启动。'),
          h('button', {
            type: 'button',
            className: 'f10-btn f10-btn--sm f10-btn--primary',
            onClick: () => openSettingsModal('f10.gradleLauncher'),
          }, icon('settings'), '去配置运行环境 →')) : null,
        !missingF10Gradle && missingF10Java && !appActive ? h('div', { className: 'f10-notice' },
          h('span', null, '未探测到 F10 配套 JDK 21 目录（仅影响内置 jdb 断点调试与线程快照；启动不注入 JAVA_HOME）。'),
          h('button', {
            type: 'button',
            className: 'f10-btn f10-btn--sm',
            onClick: () => openSettingsModal('f10.javaHome'),
          }, icon('settings'), '补充 JDK 21')) : null,
        missingF9Toolchain && !appActive ? h('div', { className: 'f10-notice' },
          h('span', null, '未自动检测到完整的 JDK 8 或 Maven 路径，请在全局环境配置或「项目配置」填写后再启动。'),
          h('button', {
            type: 'button',
            className: 'f10-btn f10-btn--sm f10-btn--primary',
            onClick: () => openSettingsModal('f9.javaHome'),
          }, icon('settings'), '去配置运行环境 →')) : null,
        missingFeLauncher && !appActive ? h('div', { className: 'f10-notice' },
          h('span', null, `未在系统 PATH 中探测到前端命令 ${fePm}.cmd，请维护可执行路径。`),
          h('button', {
            type: 'button',
            className: 'f10-btn f10-btn--sm f10-btn--primary',
            onClick: () => openSettingsModal('frontend.' + fePm + 'Bin'),
          }, icon('settings'), '去配置运行环境 →')) : null,
        proxyBad ? h('div', { className: 'f10-notice' },
          h('span', null, `代理提示：当前前端代理指向 ${project.web.backendServerUrl}，同组后端端口为 :${matchedSibPort}，可在「项目配置」一键对齐。`)) : null,
        isFe && activeFePref?.mismatch ? h('div', { className: 'f10-notice', role: 'status' },
          h('span', null, `前端端口差异提示：当前保留本地覆盖端口 :${activeFePref.savedPort}，与工程识别端口 :${activeFePref.discoveredPort} 不一致（将按 :${activeFePref.savedPort} 启动）。`),
          h('button', {
            type: 'button',
            className: 'f10-btn f10-btn--sm f10-btn--primary',
            disabled: busy || pendingSelection,
            onClick: () => resetFrontendPortOverride(project),
          }, `切回工程端口 :${activeFePref.discoveredPort}`)) : null,
        isFe && project.portDiagnostic && !activeFePref?.locked ? h('div', { className: 'f10-notice f10-notice--error', role: 'alert' },
          h('span', null, project.portDiagnostic)) : null,
        isF9 && runtime?.startupMessage ? h('div', { className: 'f10-notice f10-notice--info', role: 'status' },
          h('span', null, runtime.startupMessage)) : null,
        (actionError || connectionError)
          ? h('div', { role: 'alert', className: 'f10-notice f10-notice--error' },
            h('span', null, actionError || connectionError)) : null,
        runtime?.error
          ? h('div', { role: 'alert', className: 'f10-notice f10-notice--error' },
            h('span', null, '运行错误：' + runtime.error + (needFrontendInstall ? '（检测到缺少前端依赖）' : '')),
            h('div', { style: { display: 'flex', gap: '6px', flexWrap: 'wrap' } },
              needFrontendInstall && !appActive
                ? btn(frontendInstalling ? '安装中…' : '安装依赖', 'install', frontendInstalling, 'f10-btn--sm f10-btn--primary', 'download') : null,
              isF9 && appStatus === 'failed' ? h('button', {
                type: 'button', className: 'f10-btn f10-btn--sm', disabled: mavenActionsDisabled, onClick: openCleanDialog,
              }, appActive ? '停止并重编…' : '清理并重编…') : null,
              activeTab !== 'logs' ? h('button', {
                type: 'button', className: 'f10-btn f10-btn--sm',
                onClick: () => setActiveTab('logs'),
              }, '查看日志') : null)) : null),

      h('div', { className: 'f10-tabs' },
        h('div', { className: 'f10-tab-list', role: 'tablist', 'aria-label': '工作台视图' },
          h('button', {
            type: 'button', role: 'tab', className: 'f10-tab',
            'aria-selected': activeTab === 'logs' ? 'true' : 'false',
            onClick: () => setActiveTab('logs'),
          }, h('span', { className: 'f10-dot', 'data-state': appStatus }), '运行日志'),
          !isFe ? h('button', {
            type: 'button', role: 'tab', className: 'f10-tab',
            'aria-selected': activeTab === 'debug' ? 'true' : 'false',
            onClick: () => setActiveTab('debug'),
          },
          icon('debug'),
          '断点调试',
          effectiveDebugSummary?.paused
            ? h('span', { className: 'f10-badge f10-badge--warn' }, '已暂停')
            : effectiveDebugSummary?.connected
              ? h('span', { className: 'f10-badge f10-badge--ok' }, '已挂载')
              : (effectiveDebugSummary?.breakpointCount > 0
                ? h('span', { className: 'f10-badge' }, String(effectiveDebugSummary.breakpointCount))
                : null)) : null,
          h('button', {
            type: 'button', role: 'tab', className: 'f10-tab',
            'aria-selected': activeTab === 'config' ? 'true' : 'false',
            onClick: () => setActiveTab('config'),
          }, '应用配置', configDirty || jvmMemoryDirty ? h('span', { className: 'f10-dirty-dot', title: '有未保存的修改' }) : null),
          h('button', {
            type: 'button', role: 'tab', className: 'f10-tab',
            'aria-selected': activeTab === 'raw' ? 'true' : 'false',
            onClick: () => setActiveTab('raw'),
          }, '配置文件', rawDirty ? h('span', { className: 'f10-dirty-dot', title: '有未保存的修改' }) : null)),
        showSidebar ? h('button', {
          type: 'button',
          className: 'f10-btn f10-btn--sm',
          title: sidebarCollapsed ? '展开左侧工程列表栏' : '收起左侧工程列表栏，给代码/日志更多空间',
          onClick: () => setSidebarCollapsed(c => !c),
        }, icon('panelLeft'), sidebarCollapsed ? '展开工程栏' : '收起工程栏') : null),

        h(LogView, { runtimeStore, project, visible: activeTab === 'logs', busy, act, setActionError }),
        activeTab === 'config' ? h(ConfigurationView, { runtimeStore, project, runtime, activeFolderObj,
          form, config, navigation, actions, btn }) : null,
        activeTab === 'raw' ? h(RawConfigView, { project, raw: config.raw }) : null)

      return h(React.Fragment, null, modalNode, debug, mainContent)
    }
