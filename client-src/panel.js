    const useCommitEffect = React.useLayoutEffect || useEffect

    function useCommittedRef(ref, value) {
      useCommitEffect(() => {
        ref.current = value
        return () => { ref.current = null }
      })
    }

    function useEditor(editorRef, editor) {
      useCommittedRef(editorRef, editor)
      const hasAnyUnsavedChanges = editor.dirty
      useEffect(() => {
        if (typeof window === 'undefined' || !hasAnyUnsavedChanges) return
        const onBeforeUnload = event => {
          event.preventDefault()
          event.returnValue = ''
        }
        window.addEventListener?.('beforeunload', onBeforeUnload)
        return () => window.removeEventListener?.('beforeunload', onBeforeUnload)
      }, [hasAnyUnsavedChanges])
    }

    function StartupNotifications({ runtimeStore, announceLive, showToast, selectApp }) {
      const { projects } = useProjectTree(runtimeStore)
      const prevAppStatusMapRef = useRef(new Map())
      const appStatusInitRef = useRef(false)
      useEffect(() => {
        if (!projects.length) return
        const prevMap = prevAppStatusMapRef.current
        const nextMap = new Map()
        for (const item of projects) {
          const st = item.runtime?.status || 'idle'
          nextMap.set(item.directory, st)
        }
        if (!appStatusInitRef.current) {
          appStatusInitRef.current = true
          prevAppStatusMapRef.current = nextMap
          return
        }
        for (const item of projects) {
          const rt = item.runtime || {}
          const curStatus = rt.status || 'idle'
          const prevStatus = prevMap.get(item.directory)
          if (prevStatus === 'starting' || prevStatus === 'waiting-debugger') {
            if (curStatus === 'running') {
              const durMs = getRunElapsedMs(rt, Date.now())
              const durText = formatDurationLabel(durMs)
              const prevMs = rt.previousTiming?.lastDurationMs
              let diffText = ''
              if (typeof durMs === 'number' && typeof prevMs === 'number') {
                const diff = durMs - prevMs
                if (Math.abs(diff) >= 1000) {
                  diffText = diff < 0 ? `（比上次快 ${formatDurationLabel(-diff)}）` : `（比上次慢 ${formatDurationLabel(diff)}）`
                }
              }
              const customPath = readProjectPref(runtimeStore, item.directory).customVisitPath || ''
              const visitUrl = resolveEffectiveUrl(item, rt, customPath)
              const msg = `${durText ? `启动耗时 ${durText}` : '服务已就绪'}${diffText}`
              announceLive(`${item.name} 启动成功，${msg}`)
              showToast({
                type: 'ok',
                title: `${item.name} 启动成功`,
                message: msg,
                actionUrl: visitUrl || '',
                onFocusApp: () => selectApp(item, 'logs'),
                focusLabel: '查看应用',
              }, 8000)
            } else if (curStatus === 'failed') {
              const msg = rt.error || '启动异常退出，请查看运行日志排查'
              announceLive(`${item.name} 启动失败：${msg}`)
              showToast({
                type: 'error',
                title: `${item.name} 启动失败`,
                message: msg,
                onFocusApp: () => selectApp(item, 'logs'),
                focusLabel: '查看日志',
              }, 8000)
            }
          }
        }
        prevAppStatusMapRef.current = nextMap
      }, [projects])
      return null
    }

    function useContextMenu() {
      const [ctxMenu, setCtxMenu] = useState(null)
      const [ctxActiveIdx, setCtxActiveIdx] = useState(-1)
      const [ctxPos, setCtxPos] = useState({ left: 0, top: 0 })
      const ctxMenuRef = useRef(null)
      const closeCtxMenu = () => {
        setCtxMenu(null)
        setCtxActiveIdx(-1)
      }

      useEffect(() => {
        if (!ctxMenu) return
        setCtxActiveIdx(-1)
        const vw = typeof window !== 'undefined' ? (window.innerWidth || 1280) : 1280
        const vh = typeof window !== 'undefined' ? (window.innerHeight || 800) : 800
        const items = ctxMenu.items || []
        const estW = ctxMenuRef.current?.offsetWidth || 226
        const estH = ctxMenuRef.current?.offsetHeight || Math.min(vh - 20, items.length * 30 + (ctxMenu.title ? 32 : 12))
        const left = ctxMenu.x + estW > vw - 8 ? Math.max(8, ctxMenu.x - estW) : Math.max(8, ctxMenu.x)
        const top = ctxMenu.y + estH > vh - 8 ? Math.max(8, vh - estH - 8) : Math.max(8, ctxMenu.y)
        setCtxPos({ left, top })
        ctxMenuRef.current?.focus?.()
      }, [ctxMenu])

      useEffect(() => {
        if (!ctxMenu) return
        const onScroll = () => closeCtxMenu()
        const onKey = event => {
          if (event.key === 'Escape') {
            event.preventDefault()
            event.stopPropagation()
            closeCtxMenu()
            return
          }
          const actionable = []
          ;(ctxMenu.items || []).forEach((it, idx) => {
            if (it && it.type !== 'sep' && it.type !== 'label' && !it.disabled) actionable.push(idx)
          })
          if (!actionable.length) return
          if (event.key === 'ArrowDown') {
            event.preventDefault()
            const cur = actionable.indexOf(ctxActiveIdx)
            setCtxActiveIdx(actionable[(cur + 1) % actionable.length])
          } else if (event.key === 'ArrowUp') {
            event.preventDefault()
            const cur = actionable.indexOf(ctxActiveIdx)
            setCtxActiveIdx(actionable[(cur - 1 + actionable.length) % actionable.length])
          } else if (event.key === 'Enter' && ctxActiveIdx >= 0) {
            event.preventDefault()
            const it = ctxMenu.items[ctxActiveIdx]
            if (it && !it.disabled && it.onSelect) {
              closeCtxMenu()
              it.onSelect()
            }
          }
        }
        window.addEventListener?.('keydown', onKey, true)
        window.addEventListener?.('wheel', onScroll, { passive: true })
        window.addEventListener?.('resize', onScroll)
        return () => {
          window.removeEventListener?.('keydown', onKey, true)
          window.removeEventListener?.('wheel', onScroll)
          window.removeEventListener?.('resize', onScroll)
        }
      }, [ctxMenu, ctxActiveIdx])

      const ctxMenuNode = ctxMenu ? h(React.Fragment, null,
        h('div', {
          className: 'f10-ctx-backdrop',
          onMouseDown: closeCtxMenu,
          onContextMenu: e => { e.preventDefault(); closeCtxMenu() },
        }),
        h('div', {
          ref: ctxMenuRef,
          className: 'f10-ctx-menu',
          role: 'menu',
          tabIndex: -1,
          'aria-label': ctxMenu.title || '快捷菜单',
          style: { left: `${ctxPos.left}px`, top: `${ctxPos.top}px` },
          onMouseDown: e => e.stopPropagation(),
        },
        ctxMenu.title ? h('div', { className: 'f10-ctx-title', title: ctxMenu.title }, ctxMenu.title) : null,
        (ctxMenu.items || []).map((item, idx) => {
          if (!item) return null
          if (item.type === 'sep') return h('div', { key: 'sep-' + idx, className: 'f10-ctx-sep', role: 'separator' })
          if (item.type === 'label') return h('div', { key: 'lbl-' + idx, className: 'f10-ctx-label-hd' }, item.label)
          const focused = idx === ctxActiveIdx
          return h('button', {
            key: item.key || idx,
            type: 'button',
            role: 'menuitem',
            disabled: Boolean(item.disabled),
            title: item.title || (item.disabled ? item.disabledReason : undefined),
            className: 'f10-ctx-item' + (item.danger ? ' f10-ctx-item--danger' : ''),
            style: focused ? { background: item.danger ? 'color-mix(in srgb,var(--f10-bad) 13%,transparent)' : 'var(--f10-accent-soft)' } : undefined,
            onMouseEnter: () => { if (!item.disabled) setCtxActiveIdx(idx) },
            onClick: () => {
              if (item.disabled) return
              closeCtxMenu()
              item.onSelect?.()
            },
          },
          item.icon ? h('span', { className: 'f10-ctx-icon', 'aria-hidden': true }, icon(item.icon)) : h('span', { className: 'f10-ctx-icon', 'aria-hidden': true }),
          h('span', { className: 'f10-ctx-label' }, item.label),
          item.hint ? h('span', { className: 'f10-ctx-hint' }, item.hint) : null)
        }))) : null

      function openCtxMenu(event, menu) {
        if (isNativeContextMenuEvent(event)) return
        event.preventDefault?.()
        event.stopPropagation?.()
        setCtxMenu({
          x: Number(event.clientX) || 120,
          y: Number(event.clientY) || 120,
          title: menu.title || '',
          items: (menu.items || []).filter(Boolean),
        })
      }

      function openCtxMenuAtButton(event, menu) {
        event.preventDefault?.()
        event.stopPropagation?.()
        const rect = event.currentTarget?.getBoundingClientRect?.()
        setCtxMenu({
          x: rect ? rect.left : (Number(event.clientX) || 120),
          y: rect ? rect.bottom + 4 : (Number(event.clientY) || 120),
          title: menu.title || '',
          items: (menu.items || []).filter(Boolean),
        })
      }

      return { ctxMenuNode, openCtxMenu, openCtxMenuAtButton }
    }

    function usePanelTheme(panelRef) {
      const [darkTheme, setDarkTheme] = useState(() => prefersDarkTheme(null))
      useEffect(() => {
        if (typeof document === 'undefined') return
        const syncTheme = () => {
          const next = prefersDarkTheme(panelRef.current)
          setDarkTheme(prev => (prev === next ? prev : next))
        }
        syncTheme()
        const mql = typeof window !== 'undefined' ? window.matchMedia?.('(prefers-color-scheme: dark)') : null
        mql?.addEventListener?.('change', syncTheme)
        const observer = typeof MutationObserver !== 'undefined' ? new MutationObserver(syncTheme) : null
        if (observer) {
          const targets = new Set([document.documentElement, document.body, panelRef.current?.parentElement].filter(Boolean))
          for (const target of targets) {
            observer.observe(target, {
              attributes: true,
              attributeFilter: ['class', 'data-theme', 'data-color-mode', 'style'],
            })
          }
        }
        return () => {
          mql?.removeEventListener?.('change', syncTheme)
          observer?.disconnect()
        }
      }, [])

      return darkTheme
    }

    function Panel({ sessionId = '', updates }) {
      const initialPrefs = useMemo(() => (sessionId ? {} : readPrefs()), [sessionId])
      const [workspace, setWorkspace] = useState(initialPrefs.workspace || '')
      const [viewMode, setViewMode] = useState(initialPrefs.viewMode || 'folder')
      const [selectedFolder, setSelectedFolder] = useState(initialPrefs.selectedFolder || '')
      const [selected, setSelected] = useState(initialPrefs.selected || '')
      const [mobileListOpen, setMobileListOpen] = useState(false)
      const [activeTab, setActiveTab] = useState('logs')
      const [refreshNonce, setRefreshNonce] = useState(0)
      const [folderTab, setFolderTab] = useState('overview') // 'overview' | 'config'
      const [folderLogDir, setFolderLogDir] = useState('')
      const [pendingLeaveAction, setPendingLeaveAction] = useState(null)
      const [pendingPrereqLaunch, setPendingPrereqLaunch] = useState(null)
      const scrollToPipeRef = useRef(false)
      const [cleanDialog, setCleanDialog] = useState(null)
      const [sidebarCollapsed, setSidebarCollapsed] = useState(false)
      const [modalMode, setModalMode] = useState('') // '' | 'add' | 'clean' | 'settings' | 'monitor'
      const [toast, setToast] = useState(null)
      const [pendingRemoveFolder, setPendingRemoveFolder] = useState(null)
      const [liveAnnouncement, setLiveAnnouncement] = useState('')
      const panelRef = useRef(null)
      const removeFolderDialogRef = useRef(null)
      const forceRefreshRef = useRef(false)
      const toastTimerRef = useRef(null)
      const darkTheme = usePanelTheme(panelRef)
      const [focusKey, setFocusKey] = useState('')
      const [savingBeforeLeave, setSavingBeforeLeave] = useState(false)
      const announceTimer = useRef(null)
      const editorRef = useRef(null)
      const treeControls = useRef(null)
      const workspaces = useRef([])
      const runtimeStore = useMemo(() => createRuntimeStore(sessionId, workspace), [sessionId, workspace])
      const startupPreview = useMemo(() => createPartition(), [runtimeStore])
      const data = usePartition(runtimeStore.catalog)
      const connectionError = usePartition(runtimeStore.connection)
      const { projects, assembledFolders, projectByDir } = useMemo(() =>
        assembleProjects(data?.projects || [], data?.folders || []), [data])
      const hiddenTotal = (data?.hiddenFolders?.length || 0) + (data?.hiddenApps?.length || 0)
      useCommitEffect(() => {
        if (data?.workspaces) workspaces.current = data.workspaces
      }, [data])
      const pollTarget = viewMode === 'folder' && folderLogDir ? folderLogDir : selected
      useEffect(() => {
        const force = forceRefreshRef.current
        forceRefreshRef.current = false
        return runtimeStore.poll(pollTarget, force)
      }, [runtimeStore, pollTarget, refreshNonce])
      useEffect(() => () => {
        clearTimeout(toastTimerRef.current)
        clearTimeout(announceTimer.current)
      }, [runtimeStore])

      // 确定当前文件夹和当前应用（处理刷新/清理后的回退）
      const activeFolderObj = useMemo(() => {
        if (!assembledFolders.length) return null
        if (selectedFolder) {
          const hit = assembledFolders.find(f => normKey(f.path) === normKey(selectedFolder))
          if (hit) return hit
        }
        if (selected) {
          const hitByApp = assembledFolders.find(f => f.apps.some(a => a.directory === selected))
          if (hitByApp) return hitByApp
        }
        return assembledFolders[0]
      }, [assembledFolders, selectedFolder, selected])

      const project = useMemo(() => {
        if (!projects.length) return null
        if (selected && projectByDir.has(selected)) return projectByDir.get(selected)
        return activeFolderObj?.apps?.[0] || projects[0]
      }, [projects, projectByDir, selected, activeFolderObj])

      const effectiveViewMode = useMemo(() => {
        if (!activeFolderObj) return 'empty'
        if (viewMode === 'folder') return 'folder'
        return project ? 'app' : 'empty'
      }, [viewMode, activeFolderObj, project])

      const pendingSelection = Boolean(effectiveViewMode === 'app' && selected && project && selected !== project.directory)
      const showSidebar = !sessionId || assembledFolders.length > 1 || projects.length > 1
      const inDebugMode = Boolean(effectiveViewMode === 'app' && project && project.framework !== 'frontend' && activeTab === 'debug')
      const hasSidebar = inDebugMode || showSidebar
      const visibleSidebar = hasSidebar && !sidebarCollapsed
      const monitorModalOpen = modalMode === 'monitor'
      const monitor = useMonitor(runtimeStore, Boolean(!data?.restored && projects.length), modalMode, setModalMode)
      const { pendingKillPort } = monitor
      const actions = useRunActions({ runtimeStore, project, pendingSelection, selectApp, editorRef, startupPreview,
        setPendingPrereqLaunch, triggerRefresh, refreshPorts: monitor.refreshPorts, showToast })
      const { busy, setActionError, act, runFolderSubset } = actions
      const directories = useDirectoryActions({ sessionId, workspace, modalMode, setModalMode,
        onAdded, triggerRefresh, showToast, setToast })
      const { setModalError, setCleanChecked, removeFolders } = directories
      const navigation = { selectApp, selectFolderView, setModalMode, openSettingsModal,
        mobileListOpen, setMobileListOpen, sidebarCollapsed, setSidebarCollapsed, showSidebar }
      const { ctxMenuNode, openCtxMenu, openCtxMenuAtButton } = useContextMenu()
      const menus = { openCtxMenu, openCtxMenuAtButton, ...createTreeMenus({ runtimeStore, navigation, actions,
        directories, monitor, treeControls, setCleanDialog, setPendingRemoveFolder }) }

      useEffect(() => {
        if (sessionId) return
        writePrefs({
          workspace,
          viewMode,
          selectedFolder: activeFolderObj?.path || selectedFolder,
          selected: selected || project?.directory || '',
        })
      }, [sessionId, workspace, viewMode, activeFolderObj?.path, selectedFolder, selected, project?.directory])
      useEffect(() => {
        if (!modalMode || modalMode === 'monitor' || pendingKillPort || pendingRemoveFolder) return
        const onKeyDown = event => {
          if (event.key === 'Escape') {
            event.preventDefault()
            setModalMode('')
          }
        }
        window.addEventListener?.('keydown', onKeyDown)
        return () => window.removeEventListener?.('keydown', onKeyDown)
      }, [modalMode, pendingKillPort, pendingRemoveFolder])

      useEffect(() => {
        const dlg = removeFolderDialogRef.current
        if (!dlg) return
        if (pendingRemoveFolder && !dlg.open) {
          dlg.showModal()
        }
      }, [pendingRemoveFolder])

      useEffect(() => {
        if (!pendingLeaveAction && !pendingPrereqLaunch) return
        const onKey = event => {
          if (event.key !== 'Escape') return
          event.preventDefault?.()
          if (pendingPrereqLaunch) setPendingPrereqLaunch(null)
          else setPendingLeaveAction(null)
        }
        window.addEventListener?.('keydown', onKey, true)
        return () => window.removeEventListener?.('keydown', onKey, true)
      }, [pendingLeaveAction, pendingPrereqLaunch])

      function openSettingsModal(key = '') {
        setFocusKey(key || data?.envSummary?.missingItems?.[0]?.key || '')
        setModalMode('settings')
      }

      function onAdded(res) {
        guardUnsaved('切换到新添加的文件夹', () => {
          if (workspace) setWorkspace('')
          setSelected('')
          setSelectedFolder(res.folderPath)
          setViewMode(res.appCount > 1 ? 'folder' : 'app')
        })
      }

      function triggerRefresh() {
        forceRefreshRef.current = true
        setRefreshNonce(n => n + 1)
      }

      function announceLive(msg) {
        setLiveAnnouncement('')
        clearTimeout(announceTimer.current)
        announceTimer.current = setTimeout(() => setLiveAnnouncement(msg), 25)
      }

      function showToast(nextToast, durationMs = 6000) {
        if (toastTimerRef.current) clearTimeout(toastTimerRef.current)
        setToast(nextToast)
        toastTimerRef.current = setTimeout(() => setToast(null), durationMs)
      }

      async function saveBeforeLeave() {
        const pending = pendingLeaveAction
        const editor = editorRef.current
        if (!pending || !editor || editor.saving || savingBeforeLeave) return
        setSavingBeforeLeave(true)
        try {
          const ok = await editor.save()
          setPendingLeaveAction(null)
          if (ok) pending.proceed()
        } finally {
          setSavingBeforeLeave(false)
        }
      }

      function guardUnsaved(label, proceed) {
        if (!editorRef.current?.dirty) {
          setPendingLeaveAction(null)
          proceed()
          return
        }
        setPendingLeaveAction({ label, proceed })
      }

      function selectFolderView(folderObj, targetTab = null, { scrollToPipe = false, bypassGuard = false } = {}) {
        if (!folderObj) return
        const switching = effectiveViewMode !== 'folder' || normKey(activeFolderObj?.path) !== normKey(folderObj.path)
        const go = () => {
          setCleanDialog(null)
          setSelectedFolder(folderObj.path)
          setViewMode('folder')
          if (targetTab) setFolderTab(targetTab)
          else if (switching) setFolderTab('overview')
          if (switching) setFolderLogDir('')
          if (scrollToPipe) scrollToPipeRef.current = true
          if (!folderObj.apps.some(a => a.directory === selected)) {
            setSelected(folderObj.apps[0]?.directory || '')
          }
          setActionError('')
          setMobileListOpen(false)
        }
        if (!bypassGuard && switching) {
          guardUnsaved(`切换到项目组「${folderObj.name}」`, go)
          return
        }
        setPendingLeaveAction(null)
        go()
      }

      function selectApp(appObj, targetTab = null, { bypassGuard = false } = {}) {
        if (!appObj) return
        const switching = effectiveViewMode !== 'app' || project?.directory !== appObj.directory
        const go = () => {
          setCleanDialog(null)
          setSelected(appObj.directory)
          setSelectedFolder(appObj.groupPath || activeFolderObj?.path || '')
          setViewMode('app')
          const nextTab = targetTab || activeTab
          setActiveTab(appObj.framework === 'frontend' && nextTab === 'debug' ? 'logs' : nextTab)
          setActionError('')
          setMobileListOpen(false)
        }
        if (!bypassGuard && switching) {
          guardUnsaved(`切换到应用「${appObj.name}」`, go)
          return
        }
        setPendingLeaveAction(null)
        go()
      }

      const workspaceSelect = sessionId ? null : h('select', {
        'aria-label': '筛选工作区',
        value: workspace,
        disabled: busy,
        onChange: event => {
          const nextWs = event.target.value
          const go = () => {
            setWorkspace(nextWs)
            setSelectedFolder('')
            setSelected('')
            setActionError('')
          }
          guardUnsaved('切换工作区筛选', go)
        },
      },
      h('option', { value: '' }, '全部工作区'),
      (data?.workspaces || workspaces.current).map(item => h('option', { key: item.id, value: item.id, title: item.path }, item.title)))

      let mainContent
      if (effectiveViewMode === 'empty') {
        let hint = '正在扫描 F10 / F9 / 前端工程…'
        if (connectionError) hint = '连接 DSH 服务失败'
        else if (data) hint = sessionId
          ? '当前会话目录及子目录未找到 F10 (Gradle)、F9 (Maven/Tomcat7) 或 Web 前端工程。'
          : (hiddenTotal ? '当前列表项目已全部清理移出。' : '已登记的工作区中暂未找到 F10、F9 或 Web 前端工程。')
        mainContent = h('div', { className: 'f10-main' },
          h('div', { className: 'f10-empty-panel' },
            h('div', { style: { fontSize: '15px', fontWeight: 700 } }, hint),
            !sessionId ? h('div', { style: { color: 'var(--f10-faint)', fontSize: '12px' } },
              hiddenTotal
                ? `有 ${hiddenTotal} 项已清理隐藏的文件夹或应用可随时恢复，也可通过「+ 添加」直接加入本地文件夹。`
                : '请在 DSH 侧栏登记工作区或点击左上角「+ 添加」选择本地项目文件夹后点击刷新。') : null,
            connectionError ? h('div', { className: 'f10-notice f10-notice--error', role: 'alert' }, connectionError) : null,
            h('div', { style: { display: 'flex', gap: '8px', flexWrap: 'wrap' } },
              !sessionId ? h('button', {
                type: 'button', className: 'f10-btn f10-btn--primary',
                onClick: () => { setModalError(''); setModalMode('add') },
              }, '+ 添加文件夹') : null,
              !sessionId && hiddenTotal > 0 ? h('button', {
                type: 'button', className: 'f10-btn',
                onClick: () => { setModalError(''); setCleanChecked({}); setModalMode('clean') },
              }, `恢复已清理 (${hiddenTotal})`) : null,
              h('button', { type: 'button', className: 'f10-btn', onClick: () => openSettingsModal('') }, icon('settings'), '全局配置'),
              h('button', { type: 'button', className: 'f10-btn', onClick: triggerRefresh }, icon('refresh'), '重新扫描'))))
      } else if (effectiveViewMode === 'folder' && activeFolderObj) {
        mainContent = h(FolderView, {
          key: normKey(activeFolderObj.path), folderPath: activeFolderObj.path, folderTab, setFolderTab, scrollToPipeRef,
          folderLogDir, setFolderLogDir,
          runtimeStore, navigation, actions, menus, monitor, editorRef, startupPreview,
          confirmOpen: Boolean(pendingLeaveAction || pendingPrereqLaunch),
        })
      } else {
        mainContent = h(ApplicationView, {
          key: JSON.stringify([sessionId, workspace, project.directory]), project, activeFolderObj,
          runtimeStore, navigation, actions, monitor, directories, editorRef, activeTab, setActiveTab,
          pendingSelection, modalMode, cleanDialog, setCleanDialog,
        })
      }

      const liveStatus = h('div', { role: 'status', 'aria-live': 'polite', className: 'f10-sr-only' }, liveAnnouncement)
      let modalNode = null
      if (modalMode === 'add') modalNode = h(AddFolderModal, { directories, setModalMode })
      if (modalMode === 'clean') modalNode = h(CleanModal, { runtimeStore, directories, setModalMode })
      if (modalMode === 'settings') modalNode = h(SettingsModal, { runtimeStore, focusKey, triggerRefresh, setModalMode })
      if (monitorModalOpen) modalNode = h(MonitorModal, { runtimeStore, monitor, project, selectApp,
        actions, liveStatus, announceLive, setModalMode })

      const toastNode = toast && (toast.placement !== 'sidebar' || !visibleSidebar || inDebugMode) ? h('div', { className: 'f10-toast', role: 'status' },
        h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '10px', fontWeight: 700 } },
          h('span', { style: { color: toast.type === 'error' ? 'var(--f10-bad)' : toast.type === 'ok' ? 'var(--f10-ok)' : 'var(--f10-ink)' } }, toast.title),
          h('button', { type: 'button', className: 'f10-mini-btn f10-mini-btn--ghost', onClick: () => setToast(null) }, '×')),
        toast.message ? h('div', { style: { color: 'var(--f10-faint)' } }, toast.message) : null,
        (toast.undo || toast.actionUrl || toast.onFocusApp) ? h('div', { style: { display: 'flex', justifyContent: 'flex-end', gap: '6px', flexWrap: 'wrap' } },
          toast.onFocusApp ? h('button', {
            type: 'button',
            className: 'f10-btn f10-btn--sm',
            onClick: () => {
              toast.onFocusApp()
              setToast(null)
            },
          }, toast.focusLabel || '查看日志') : null,
          toast.actionUrl ? h('a', {
            className: 'f10-btn f10-btn--sm f10-btn--success',
            href: toast.actionUrl,
            target: '_blank',
            rel: 'noopener noreferrer',
          }, icon('external'), '打开访问 ↗') : null,
          toast.undo ? h('button', {
            type: 'button',
            className: 'f10-btn f10-btn--sm f10-btn--primary',
            onClick: () => { void toast.undo() },
          }, '撤销移出') : null) : null) : null

      return h('section', {
        ref: panelRef,
        className: 'f10-panel',
        'data-theme': darkTheme ? 'dark' : 'light',
        'aria-label': 'Epoint 运行面板',
      },
        toastNode,
        ctxMenuNode,
        modalNode,
        pendingLeaveAction ? h('div', {
          className: 'f10-confirm-backdrop',
          onClick: event => {
            if (event.target === event.currentTarget) setPendingLeaveAction(null)
          },
        },
        h('div', {
          className: 'f10-confirm-card',
          role: 'alertdialog',
          'aria-modal': 'true',
          'aria-labelledby': 'f10-unsaved-dlg-title',
        },
        h('div', { className: 'f10-confirm-head' },
          h('span', { className: 'f10-confirm-icon' }, icon('warning')),
          h('h3', { id: 'f10-unsaved-dlg-title', className: 'f10-confirm-title' }, '有未保存的配置修改'),
          h('button', {
            type: 'button',
            className: 'f10-mini-btn f10-mini-btn--ghost',
            'aria-label': '继续编辑',
            onClick: () => setPendingLeaveAction(null),
          }, '×')),
        h('div', { className: 'f10-confirm-body' },
          h('span', null, `当前有未保存的配置修改，即将${pendingLeaveAction.label}。`),
          h('span', { style: { fontSize: '12px', color: 'var(--f10-muted)' } }, '你可以直接保存并继续切换，或放弃本次未保存的改动。')),
        h('div', { className: 'f10-confirm-foot' },
          h('button', {
            type: 'button',
            className: 'f10-btn f10-btn--sm',
            onClick: () => setPendingLeaveAction(null),
          }, '继续编辑'),
          h('button', {
            type: 'button',
            className: 'f10-btn f10-btn--sm f10-btn--danger',
            onClick: () => {
              const next = pendingLeaveAction.proceed
              setPendingLeaveAction(null)
              next?.()
            },
          }, '放弃修改并切换'),
          h('button', {
            type: 'button',
            className: 'f10-btn f10-btn--sm f10-btn--primary',
            disabled: savingBeforeLeave || editorRef.current?.saving,
            onClick: () => { void saveBeforeLeave() },
          }, icon('save'), (savingBeforeLeave || editorRef.current?.saving) ? '保存中…' : '保存并切换')))) : null,
        pendingPrereqLaunch ? h('div', {
          className: 'f10-confirm-backdrop',
          onClick: event => {
            if (event.target === event.currentTarget) setPendingPrereqLaunch(null)
          },
        },
        h('div', {
          className: 'f10-confirm-card',
          role: 'alertdialog',
          'aria-modal': 'true',
          'aria-labelledby': 'f10-prereq-dlg-title',
        },
        h('div', { className: 'f10-confirm-head' },
          h('span', { className: 'f10-confirm-icon f10-confirm-icon--info' }, icon('workflow')),
          h('h3', { id: 'f10-prereq-dlg-title', className: 'f10-confirm-title' }, '前置依赖尚未启动'),
          h('button', {
            type: 'button',
            className: 'f10-mini-btn f10-mini-btn--ghost',
            'aria-label': '取消启动',
            onClick: () => setPendingPrereqLaunch(null),
          }, '×')),
        h('div', { className: 'f10-confirm-body' },
          h('span', null,
            '即将启动「',
            h('strong', { style: { color: 'var(--f10-ink)' } }, pendingPrereqLaunch.targetProject.name),
            '」，检测到以下工作流前置应用尚未运行：'),
          h('div', { className: 'f10-confirm-list' },
            pendingPrereqLaunch.unreadyApps.map(dep => {
              const st = dep.runtime?.status || 'idle'
              return h('div', { key: dep.directory, className: 'f10-confirm-list-row' },
                h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '6px' } },
                  h('span', { className: 'f10-dot', 'data-state': st }),
                  h('strong', null, dep.name),
                  h('span', { style: { font: '11.5px Consolas,monospace', color: 'var(--f10-faint)' } }, `:${dep.port ?? '?'}`)),
                h('span', { className: 'f10-badge' }, states[st] || '未启动'))
            })),
          h('span', { style: { fontSize: '12px', color: 'var(--f10-muted)' } }, '选择「按序联启」会先启动上述前置应用，就绪后自动继续启动当前应用。')),
        h('div', { className: 'f10-confirm-foot' },
          h('button', {
            type: 'button',
            className: 'f10-btn f10-btn--sm',
            onClick: () => setPendingPrereqLaunch(null),
          }, '取消'),
          h('button', {
            type: 'button',
            className: 'f10-btn f10-btn--sm',
            onClick: () => {
              const req = pendingPrereqLaunch
              setPendingPrereqLaunch(null)
              void act(req.action, { ...req.opts, solo: true })
            },
          }, '仅单独启动'),
          h('button', {
            type: 'button',
            className: 'f10-btn f10-btn--sm f10-btn--primary',
            onClick: () => {
              const req = pendingPrereqLaunch
              setPendingPrereqLaunch(null)
              void runFolderSubset(req.folder, {
                subDirs: req.subDirs,
                subEdges: req.subEdges,
                targetProject: req.targetProject,
                action: req.action,
                opts: req.opts,
              })
            },
          }, icon('play'), '按序联启（推荐）')))) : null,
        h(UpdateNotice, { updates, runtimeStore }),
        h(StartupNotifications, { key: 'notifications:' + workspace, runtimeStore, announceLive, showToast, selectApp }),
        !monitorModalOpen ? liveStatus : null,
        h('div', { key: 'shell:' + workspace, className: 'f10-shell' + (visibleSidebar ? '' : ' f10-shell--single') },
          showSidebar ? h(Sidebar, { visible: visibleSidebar && !inDebugMode, runtimeStore, navigation, actions, directories, monitor,
            menus, treeControls, startupPreview, project, activeFolderObj, effectiveViewMode, workspaceSelect, toast, setToast }) : null,
          mainContent),
        h(KillPortDialog, { monitor, actions, announceLive }),
        h('dialog', {
          ref: removeFolderDialogRef,
          className: 'f10-dlg',
          'aria-labelledby': 'f10-rm-folder-dlg-title',
          onClose: event => {
            const dlg = event.currentTarget
            const rv = dlg.returnValue
            dlg.returnValue = ''
            const targetFolder = pendingRemoveFolder
            setPendingRemoveFolder(null)
            if (rv === 'confirm' && targetFolder) {
              void removeFolders(targetFolder.path, targetFolder.name)
            }
          },
        },
        h('form', { method: 'dialog', style: { padding: '16px', display: 'flex', flexDirection: 'column', gap: '12px' } },
          h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '10px' } },
            h('h3', { id: 'f10-rm-folder-dlg-title', style: { margin: 0, fontSize: '14px', fontWeight: 700, color: 'var(--f10-bad)' } }, '确认从列表移出文件夹？'),
            h('button', { type: 'submit', value: 'cancel', 'aria-label': '关闭确认弹窗', className: 'f10-mini-btn f10-mini-btn--ghost' }, '×')),
          h('p', { style: { margin: 0, fontSize: '12.5px', lineHeight: 1.55, color: 'var(--f10-faint)' } },
            pendingRemoveFolder
              ? `即将从列表移出文件夹「${pendingRemoveFolder.name}」（包含 ${pendingRemoveFolder.appCount} 个应用，路径：${pendingRemoveFolder.path}）。此操作不会删除本地磁盘文件，后续可随时通过「清理」或「+ 添加」恢复。`
              : ''),
          h('div', { style: { display: 'flex', justifyContent: 'flex-end', gap: '8px', paddingTop: '8px', borderTop: '1px solid var(--f10-line)' } },
            h('button', { type: 'submit', value: 'cancel', autoFocus: true, className: 'f10-btn f10-btn--sm' }, '取消'),
            h('button', { type: 'submit', value: 'confirm', className: 'f10-btn f10-btn--sm f10-btn--danger' }, '确认移出')))))
    }
