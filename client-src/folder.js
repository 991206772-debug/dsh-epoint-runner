    function FolderAppConfigDrawer({
      app, folder, runtimeStore, navigation, actions, effStartup,
      isGroupDirty, groupSaving, onSaveGroup, onUpdateAppOption,
      focusProbe, onOpenLogs, onClose, onConfigSaved,
    }) {
      const data = runtimeStore.catalog.getSnapshot()
      const globalDefaultDebugPort = data?.envSummary?.defaultDebugPort || 5005
      const runtime = usePartition(runtimeStore.runtime(app.directory)) || app.runtime || { status: 'idle', active: false }
      const form = useApplicationPreferences(app, globalDefaultDebugPort, runtimeStore, actions)
      const config = useConfiguration({
        runtimeStore,
        project: app,
        activeTab: 'config',
        setActiveTab: () => {},
        appActive: Boolean(runtime?.active),
        form,
        triggerRefresh: actions.triggerRefresh,
      })
      const [probeOpen, setProbeOpen] = useState(Boolean(focusProbe || app.framework === 'f9'))
      const [closeConfirm, setCloseConfirm] = useState(false)
      const lastSavedNoticeRef = useRef(null)
      const isF9 = app.framework === 'f9'
      const opt = effStartup.appOptions?.[app.directory] || {}
      const probe = opt.probe || {}
      const hasProbeOrSkip = Boolean(probe.path || probe.expect || (opt.jarText ?? (opt.skipJars || []).join(', ')).trim())
      const waitingLabel = getNodeWaitingLabel({ ...app, runtime })
      const displayStatus = waitingLabel ? 'waiting' : (runtime.status || 'idle')
      const statusText = waitingLabel || (displayStatus === 'idle' ? '未启动' : (states[displayStatus] || displayStatus))
      const isAct = Boolean(runtime?.active)

      useEffect(() => {
        if (focusProbe && isF9) setProbeOpen(true)
      }, [focusProbe, isF9, app.directory])

      useEffect(() => {
        const notice = config.structured.configNotice
        if (notice && notice.type === 'ok' && notice !== lastSavedNoticeRef.current) {
          lastSavedNoticeRef.current = notice
          onConfigSaved?.()
        }
      }, [config.structured.configNotice])

      const requestClose = () => {
        if (config.dirty) {
          setCloseConfirm(true)
          return
        }
        onClose()
      }

      const drawerBtn = (label, action, disabled, extraClass = '', ic = null) => h('button', {
        type: 'button',
        className: 'f10-btn ' + extraClass,
        disabled: actions.busy || disabled,
        onClick: () => { void actions.act(action, { project: app }) },
      }, ic ? icon(ic) : null, label)

      return h(React.Fragment, null,
        h('div', { className: 'f10-drawer-backdrop', onClick: requestClose }),
        h('aside', {
          className: 'f10-side-drawer',
          role: 'dialog',
          'aria-modal': false,
          'aria-label': `${app.name} 配置与详情`,
        },
        h('header', { className: 'f10-side-drawer-head' },
          h('div', { className: 'f10-side-drawer-title-wrap' },
            h('div', { className: 'f10-side-drawer-title-row' },
              h('span', { className: 'f10-dot', 'data-state': displayStatus }),
              h('h3', { className: 'f10-side-drawer-title' }, app.name),
              h('span', { className: 'f10-badge ' + frameworkBadgeClass(app.framework) }, frameworkLabels[app.framework] || 'F10'),
              h('span', { className: 'f10-side-drawer-status' }, statusText)),
            h('div', { className: 'f10-side-drawer-sub', title: app.directory }, `:${app.port ?? '?'} · ${app.subPath || app.name}`)),
          h('div', { className: 'f10-side-drawer-actions' },
            !isAct ? drawerBtn('启动', 'start', isF9 && Boolean(runtime.compiling), 'f10-btn--sm f10-btn--primary', 'play') : null,
            isAct ? drawerBtn('重启', 'restart', runtime.status === 'stopping', 'f10-btn--sm', 'restart') : null,
            isAct ? drawerBtn('停止', 'stop', runtime.status === 'stopping', 'f10-btn--sm f10-btn--danger', 'stop') : null,
            h('button', {
              type: 'button',
              className: 'f10-btn f10-btn--sm',
              onClick: () => onOpenLogs?.(app.directory),
            }, '看日志'),
            h('button', {
              type: 'button',
              className: 'f10-btn f10-btn--sm',
              title: '在完整页面打开应用配置与原始文件',
              onClick: () => navigation.selectApp(app, 'config'),
            }, icon('external'), '完整页面'),
            h('button', {
              type: 'button',
              className: 'f10-mini-btn f10-mini-btn--ghost',
              'aria-label': '关闭详情抽屉',
              onClick: requestClose,
            }, '×'))),
        closeConfirm ? h('div', { className: 'f10-drawer-confirm', role: 'alert' },
          h('span', null, '当前有未保存的应用配置修改。'),
          h('div', { style: { display: 'flex', gap: '6px', flexWrap: 'wrap' } },
            h('button', { type: 'button', className: 'f10-btn f10-btn--sm', onClick: () => setCloseConfirm(false) }, '继续编辑'),
            h('button', {
              type: 'button', className: 'f10-btn f10-btn--sm f10-btn--danger',
              onClick: () => { setCloseConfirm(false); onClose() },
            }, '放弃并关闭'),
            h('button', {
              type: 'button', className: 'f10-btn f10-btn--sm f10-btn--primary',
              disabled: config.saving,
              onClick: async () => {
                const ok = await config.save()
                if (ok) { setCloseConfirm(false); onClose() }
              },
            }, config.saving ? '保存中…' : '保存并关闭'))) : null,
        h('div', { className: 'f10-drawer-scroll' },
          isF9 ? h('section', { className: 'f10-drawer-probe' },
            h('div', { className: 'f10-drawer-probe-head' },
              h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap', minWidth: 0 } },
                h('strong', null, `当前选中：${app.name} · 就绪检查与跳过 JAR 扫描`),
                hasProbeOrSkip ? h('span', { className: 'f10-badge f10-badge--accent' }, '已配置') : null),
              h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px', flex: 'none' } },
                isGroupDirty ? h('button', {
                  type: 'button', className: 'f10-btn f10-btn--sm f10-btn--primary',
                  disabled: groupSaving,
                  onClick: () => void onSaveGroup(),
                }, icon('save'), groupSaving ? '保存中…' : '保存项目配置') : null,
                h('button', {
                  type: 'button', className: 'f10-btn f10-btn--sm',
                  'aria-expanded': probeOpen ? 'true' : 'false',
                  onClick: () => setProbeOpen(v => !v),
                }, probeOpen ? '▾ 收起' : '▸ 展开'))),
            probeOpen ? h('div', { className: 'f10-flow-inspector-body' },
              h('div', { className: 'f10-form-grid' },
                field('检查路径', h('input', {
                  type: 'text',
                  maxLength: 512,
                  placeholder: '/rest/health',
                  value: probe.path || '',
                  onChange: e => onUpdateAppOption(app.directory, { probe: { ...probe, path: e.target.value } }),
                })),
                field('请求方式', h('select', {
                  value: probe.method || 'GET',
                  onChange: e => onUpdateAppOption(app.directory, { probe: { ...probe, method: e.target.value } }),
                }, h('option', { value: 'GET' }, 'GET'), h('option', { value: 'POST' }, 'POST'))),
                field('成功响应包含', h('input', {
                  type: 'text',
                  maxLength: 256,
                  placeholder: '例如 "ready":true',
                  value: probe.expect || '',
                  onChange: e => onUpdateAppOption(app.directory, { probe: { ...probe, expect: e.target.value } }),
                })),
                field('本机代理端口', h('input', {
                  type: 'number',
                  min: 1,
                  max: 65535,
                  placeholder: '可选',
                  value: probe.proxyPort || '',
                  onChange: e => onUpdateAppOption(app.directory, { probe: { ...probe, proxyPort: e.target.value } }),
                })),
                field('跳过注解扫描的 JAR', h('input', {
                  type: 'text',
                  placeholder: '完整文件名，逗号分隔',
                  value: opt.jarText ?? (opt.skipJars || []).join(', '),
                  onChange: e => onUpdateAppOption(app.directory, { jarText: e.target.value }),
                }), true))) : null) : null,
          h(ConfigurationView, {
            runtimeStore, project: app, runtime, activeFolderObj: folder,
            form, config, navigation, actions, btn: drawerBtn,
          }))))
    }

    function FolderView({ runtimeStore, navigation, actions, monitor, menus, editorRef, startupPreview,
      folderPath, folderTab, setFolderTab, scrollToPipeRef, folderLogDir = '', setFolderLogDir = () => {}, confirmOpen }) {
      const { sessionId, workspace } = runtimeStore
      const { assembledFolders, runningAppCount } = useProjectTree(runtimeStore)
      const activeFolderObj = assembledFolders.find(item => normKey(item.path) === normKey(folderPath))
      const groupSettingsMap = runtimeStore.catalog.getSnapshot()?.groupSettings || {}
      const connectionError = usePartition(runtimeStore.connection)
      const conflictByPort = useConflicts(monitor)
      const { selectApp, selectFolderView, mobileListOpen, setMobileListOpen, showSidebar, openSettingsModal } = navigation
      const { busy, actionError, pendingBuildModes, triggerRefresh, runFolderSequence, act, startF10Pair, stopFolderApps } = actions
      const { openCtxMenu, openCtxMenuAtButton, buildAppMenuItems, buildFolderMenuItems } = menus
      const requests = useRequests(runtimeStore)
      const [groupDraft, setGroupDraft] = useState(null)
      const [groupSaving, setGroupSaving] = useState(false)
      const [groupNotice, setGroupNotice] = useState(null)
      const [groupConfigData, setGroupConfigData] = useState({ folderPath: '', loading: false, error: '', apps: [] })
      const [dbReplaceDraft, setDbReplaceDraft] = useState({ open: false, fromHostPort: '', toHostPort: '', busy: false, notice: null })
      const [dagSelectedDir, setDagSelectedDir] = useState('')
      const [dagConnectDraft, setDagConnectDraft] = useState(null)
      const [seenRecommendations, setSeenRecommendations] = useState(() => readPrefs().seenWorkflowEdges?.[groupKeyFor(folderPath)])
      const [recommendationsOpen, setRecommendationsOpen] = useState(false)
      const [dagHoverEdgeKey, setDagHoverEdgeKey] = useState('')
      const [dagEdgeNotice, setDagEdgeNotice] = useState(null)
      const [configDrawerDir, setConfigDrawerDir] = useState('')
      const [drawerFocusProbe, setDrawerFocusProbe] = useState(false)
      const [logDrawerTall, setLogDrawerTall] = useState(false)
      const [eventsHistoryOpen, setEventsHistoryOpen] = useState(false)
      const [dagPositionsMap, setDagPositionsMap] = useState({})
      const [dagDraggingDir, setDagDraggingDir] = useState('')
      const [dagTrayGhost, setDagTrayGhost] = useState(null)
      const [dagCanvasDropReady, setDagCanvasDropReady] = useState(false)
      const [dagTrayDropReady, setDagTrayDropReady] = useState(false)
      const [dagLiveAnnouncement, setDagLiveAnnouncement] = useState('')
      const dagDragRef = useRef(null)
      const dagCardDragRef = useRef(null)
      const dagTrayDragRef = useRef(null)
      const dagSuppressClickRef = useRef('')
      const dagViewportRef = useRef(null)
      const dagStageRef = useRef(null)
      const dagTrayRef = useRef(null)
      const dagInspectorRef = useRef(null)
      const [eventsExpanded, setEventsExpanded] = useState(false)
      const pipeSectionRef = useRef(null)
      const [, setPrefsRevision] = useState(0)
      const releaseDrag = useRef(null)
      const releaseCardDrag = useRef(null)
      const releaseTrayDrag = useRef(null)
      const inspectorTimer = useRef(null)
      const liveTimer = useRef(null)
      useEffect(() => () => {
        releaseDrag.current?.()
        releaseCardDrag.current?.()
        releaseTrayDrag.current?.()
        clearTimeout(inspectorTimer.current)
        clearTimeout(liveTimer.current)
      }, [])
      const announceDag = msg => {
        setDagLiveAnnouncement('')
        clearTimeout(liveTimer.current)
        liveTimer.current = setTimeout(() => setDagLiveAnnouncement(msg), 20)
      }
      useEditor(editorRef, {
        dirty: Boolean(groupDraft?.dirty), saving: groupSaving, save: () => saveGroupSettings(activeFolderObj),
      })
      // 侧栏联启按钮与右键菜单只读取当前编排，工具链和表单留在本视图。
      useCommitEffect(() => {
        startupPreview.set(groupDraft && { folderPath: groupDraft.folderPath, startup: groupDraft.startup })
      }, [startupPreview, groupDraft])
      useCommitEffect(() => () => startupPreview.set(null), [startupPreview])

      function resetFrontendPortOverride(app) {
        actions.savePreference(app.directory, { frontendPort: null, customFrontendPort: false })
        setPrefsRevision(n => n + 1)
      }

      function getEffectiveGroupF9(folderObj) {
        if (!folderObj) return {}
        if (groupDraft && normKey(groupDraft.folderPath) === normKey(folderObj.path)) {
          return groupDraft.f9 || {}
        }
        const saved = getGroupSetting(groupSettingsMap, folderObj.path)
        return { ...(saved?.f9 || {}) }
      }

      function initGroupDraftFromServer(folderObj) {
        const saved = getGroupSetting(groupSettingsMap, folderObj.path)
        const startup = deriveGroupStartup(folderObj.apps, saved?.startup, readProjectPrefs())
        const f9 = {
          javaHome: saved?.f9?.javaHome || '',
          mavenBin: saved?.f9?.mavenBin || '',
          mavenSettings: saved?.f9?.mavenSettings || '',
          jrebelJar: saved?.f9?.jrebelJar || '',
          moduleSyncMode: saved?.f9?.moduleSyncMode || '',
          jvmMemoryOptions: saved?.f9?.jvmMemoryOptions || '',
        }
        return {
          folderPath: folderObj.path,
          f9,
          startup,
          dirty: startup.source === 'legacy',
          legacyMigrated: startup.source === 'legacy',
        }
      }

      function updateGroupDraft(folderObj, updater) {
        setGroupNotice(null)
        setGroupDraft(prev => {
          const base = (prev && normKey(prev.folderPath) === normKey(folderObj.path))
            ? prev
            : initGroupDraftFromServer(folderObj)
          const next = updater(base)
          const allDirs = (folderObj.apps || []).map(a => a.directory)
          const byDir = new Map((folderObj.apps || []).map(a => [a.directory, a]))
          let canvasSet
          if (Array.isArray(next.startup?.canvasDirs)) {
            canvasSet = new Set(next.startup.canvasDirs.filter(d => byDir.has(d)))
          } else {
            const disabledSet = new Set((next.startup?.disabled || []).filter(d => byDir.has(d)))
            canvasSet = new Set(allDirs.filter(d => !disabledSet.has(d)))
          }
          // 任何建立的连线端点都自动纳入联启画布白名单
          const rawEdges = Array.isArray(next.startup?.edges) ? next.startup.edges : []
          for (const e of rawEdges) {
            if (byDir.has(e?.from) && byDir.has(e?.to) && e.from !== e.to) {
              canvasSet.add(e.from)
              canvasSet.add(e.to)
            }
          }
          const canvasDirs = allDirs.filter(d => canvasSet.has(d))
          const disabled = allDirs.filter(d => !canvasSet.has(d))
          const cleanEdges = normalizeDagEdgeList(rawEdges, canvasSet)
          const cleanStages = deriveStagesFromEdges(canvasDirs, cleanEdges, byDir)
          return {
            ...next,
            folderPath: folderObj.path,
            startup: {
              ...(next.startup || {}),
              canvasDirs,
              edges: cleanEdges,
              stages: cleanStages,
              disabled,
            },
            dirty: true,
          }
        })
      }

      function normalizeGroupAppOptionsForSave(folderObj, startup) {
        const appByDir = new Map(folderObj.apps.map(a => [a.directory, a]))
        const cleanOpts = {}
        for (const [dir, rawOpt] of Object.entries(startup?.appOptions || {})) {
          const app = appByDir.get(dir)
          if (!app || !rawOpt) continue
          const res = validateProbeAndSkipJars(app.name, app.port, rawOpt)
          if (res.error) return { error: res.error }
          if (res.value.probe || (Array.isArray(res.value.skipJars) && res.value.skipJars.length)) {
            cleanOpts[dir] = res.value
          }
        }
        return { value: cleanOpts }
      }

      async function saveGroupSettings(folderObj) {
        if (!folderObj || groupSaving) return false
        const draft = (groupDraft && normKey(groupDraft.folderPath) === normKey(folderObj.path))
          ? groupDraft
          : initGroupDraftFromServer(folderObj)
        const optCheck = normalizeGroupAppOptionsForSave(folderObj, draft.startup)
        if (optCheck.error) {
          setGroupNotice({ type: 'error', text: optCheck.error })
          return false
        }
        const allDirs = folderObj.apps.map(a => a.directory)
        const byDir = new Map(folderObj.apps.map(a => [a.directory, a]))
        const canvasSet = new Set(
          Array.isArray(draft.startup.canvasDirs)
            ? draft.startup.canvasDirs.filter(d => byDir.has(d))
            : allDirs.filter(d => !(draft.startup.disabled || []).includes(d)),
        )
        const enabledDirs = allDirs.filter(d => canvasSet.has(d))
        const disabled = allDirs.filter(d => !canvasSet.has(d))
        const cleanEdges = normalizeDagEdgeList(draft.startup.edges || [], canvasSet)
        const cleanStages = deriveStagesFromEdges(enabledDirs, cleanEdges, byDir)
        const request = requests.start('save')
        setGroupSaving(true)
        setGroupNotice(null)
        try {
          const body = {
            session: sessionId,
            workspace,
            folderPath: folderObj.path,
            f9: {
              javaHome: String(draft.f9?.javaHome || '').trim(),
              mavenBin: String(draft.f9?.mavenBin || '').trim(),
              mavenSettings: String(draft.f9?.mavenSettings || '').trim(),
              jrebelJar: String(draft.f9?.jrebelJar || '').trim(),
              moduleSyncMode: String(draft.f9?.moduleSyncMode || '').trim(),
              jvmMemoryOptions: String(draft.f9?.jvmMemoryOptions || '').trim(),
            },
            startup: {
              edges: cleanEdges,
              stages: cleanStages,
              disabled,
              appOptions: optCheck.value,
            },
          }
          const res = await json('/group-settings', {
            signal: request.signal,
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-F10-Action': '1' },
            body: JSON.stringify(body),
          })
          if (!request.current()) return false
          const gKey = res.groupKey || groupKeyFor(folderObj.path)
          runtimeStore.saveGroup(gKey, res.groupSettings || body)
          rememberRecommendations(false)
          setGroupDraft(null)
          setDagEdgeNotice(null)
          setGroupNotice({
            type: 'ok',
            text: enabledDirs.length === 0
              ? '项目组配置已保存（当前联启画布为空，未配置联启清单）。'
              : cleanEdges.length > 0
                ? `项目组配置已保存，已配置 ${enabledDirs.length} 个联启应用与 ${cleanEdges.length} 条依赖连线。`
                : `项目组配置已保存，联启画布内 ${enabledDirs.length} 个应用将并行启动。`,
          })
          triggerRefresh()
          return true
        } catch (error) {
          if (!request.current()) return false
          setGroupNotice({ type: 'error', text: error.message })
          return false
        } finally {
          if (request.current()) setGroupSaving(false)
        }
      }

      async function loadGroupConfig(folderObj, force = false) {
        if (!folderObj) return
        if (!force && normKey(groupConfigData.folderPath) === normKey(folderObj.path) && !groupConfigData.loading && groupConfigData.apps.length > 0) {
          return
        }
        const request = requests.start('group')
        setGroupConfigData(prev => ({
          folderPath: folderObj.path,
          loading: true,
          error: '',
          apps: normKey(prev.folderPath) === normKey(folderObj.path) ? prev.apps : [],
        }))
        try {
          const query = new URLSearchParams({
            session: sessionId,
            workspace,
            folderPath: folderObj.path,
          })
          const res = await json('/group-config?' + query, { signal: request.signal })
          if (!request.current()) return
          const apps = Array.isArray(res?.apps) ? res.apps : []
          setGroupConfigData({ folderPath: folderObj.path, loading: false, error: '', apps })
          const defaultFrom = extractMostCommonDbHost(apps)
          setDbReplaceDraft(prev => ({
            ...prev,
            fromHostPort: prev.fromHostPort && !force ? prev.fromHostPort : defaultFrom,
            notice: force ? null : prev.notice,
          }))
        } catch (error) {
          if (!request.current()) return
          setGroupConfigData({ folderPath: folderObj.path, loading: false, error: error.message, apps: [] })
        }
      }

      async function replaceGroupDbHost(folderObj) {
        if (!folderObj || dbReplaceDraft.busy) return
        const fromHostPort = String(dbReplaceDraft.fromHostPort || '').trim()
        const toHostPort = String(dbReplaceDraft.toHostPort || '').trim()
        if (!fromHostPort || !toHostPort) {
          setDbReplaceDraft(prev => ({ ...prev, notice: { type: 'error', text: '请填写原数据库地址与新数据库地址。' } }))
          return
        }
        if (fromHostPort === toHostPort) {
          setDbReplaceDraft(prev => ({ ...prev, notice: { type: 'error', text: '新地址与原地址相同，无需替换。' } }))
          return
        }
        const request = requests.start('group')
        setDbReplaceDraft(prev => ({ ...prev, busy: true, notice: null }))
        try {
          const res = await json('/group-config', {
            signal: request.signal,
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-F10-Action': '1' },
            body: JSON.stringify({
              session: sessionId,
              workspace,
              folderPath: folderObj.path,
              mode: 'replace-db-host',
              fromHostPort,
              toHostPort,
            }),
          })
          if (!request.current()) return
          const updated = Array.isArray(res?.updated) ? res.updated : []
          const apps = Array.isArray(res?.apps) ? res.apps : groupConfigData.apps
          setGroupConfigData({ folderPath: folderObj.path, loading: false, error: '', apps })
          setDbReplaceDraft(prev => ({
            ...prev,
            busy: false,
            fromHostPort: updated.length ? toHostPort : prev.fromHostPort,
            notice: updated.length
              ? { type: 'ok', text: `已批量更新 ${updated.length} 个应用的数据库地址（${updated.map(u => u.name).join('、')}），重启对应服务后生效。` }
              : { type: 'info', text: `未找到包含「${fromHostPort}」的数据库配置。` },
          }))
          if (updated.length) triggerRefresh()
        } catch (error) {
          if (!request.current()) return
          setDbReplaceDraft(prev => ({ ...prev, busy: false, notice: { type: 'error', text: error.message } }))
        }
      }

      useEffect(() => {
        if (!activeFolderObj) return
        if (folderTab === 'config') {
          setDagConnectDraft(null)
          void loadGroupConfig(activeFolderObj, false)
          return
        }
        if (scrollToPipeRef.current) {
          scrollToPipeRef.current = false
          const timer = setTimeout(() => {
            pipeSectionRef.current?.scrollIntoView?.({ block: 'start', behavior: 'smooth' })
          }, 60)
          return () => clearTimeout(timer)
        }
      }, [folderTab, activeFolderObj?.path])

      const openConfigDrawer = (dir, { focusProbe = false } = {}) => {
        if (!dir) return
        setDagSelectedDir(dir)
        setDrawerFocusProbe(focusProbe)
        setConfigDrawerDir(dir)
      }

      const openLogDrawer = dir => {
        if (!dir) return
        setEventsHistoryOpen(false)
        setFolderLogDir(dir)
      }

      useEffect(() => {
        if (!dagConnectDraft || confirmOpen) return
        const onKey = event => {
          if (event.key === 'Escape') {
            event.preventDefault?.()
            dagDragRef.current = null
            setDagConnectDraft(null)
          }
        }
        window.addEventListener?.('keydown', onKey, true)
        return () => window.removeEventListener?.('keydown', onKey, true)
      }, [Boolean(dagConnectDraft), confirmOpen])

      useEffect(() => {
        if (confirmOpen || dagConnectDraft) return
        if (!eventsHistoryOpen && !configDrawerDir && !folderLogDir) return
        const onKey = event => {
          if (event.key !== 'Escape') return
          if (eventsHistoryOpen) {
            event.preventDefault?.()
            setEventsHistoryOpen(false)
          } else if (configDrawerDir) {
            event.preventDefault?.()
            setConfigDrawerDir('')
            setDagSelectedDir('')
          } else if (folderLogDir) {
            event.preventDefault?.()
            setFolderLogDir('')
          }
        }
        window.addEventListener?.('keydown', onKey, true)
        return () => window.removeEventListener?.('keydown', onKey, true)
      }, [confirmOpen, Boolean(dagConnectDraft), eventsHistoryOpen, configDrawerDir, folderLogDir])

      function buildDagNodeMenuItems(app, folderObj, ops) {
        if (!app || !folderObj) return []
        const isF9 = app.framework === 'f9'
        const rt = app.runtime || {}
        const isAct = Boolean(rt.active)
        const {
          isDisabled = false,
          isPreview = false,
          allDirs = [],
          confirmedEdges = [],
          byDir = new Map(),
          onConnect,
          onDisconnect,
          onSetDisabled,
          onInspect,
        } = ops || {}
        const items = []
        if (isDisabled || isPreview) {
          items.push({
            key: 'enable-app',
            icon: 'plus',
            label: '加入联启画布',
            onSelect: () => onSetDisabled?.(app.directory, false),
          })
        }
        const candidateOthers = (allDirs.length ? allDirs : folderObj.apps.map(a => a.directory)).filter(d => d !== app.directory)
        const relatedEdges = confirmedEdges.filter(e => e.from === app.directory || e.to === app.directory)
        const existingKeys = new Set(confirmedEdges.map(e => edgeKey(e.from, e.to)))
        const canConnectTo = candidateOthers.filter(target =>
          !existingKeys.has(edgeKey(app.directory, target))
          && !wouldEdgeCreateCycle(confirmedEdges, app.directory, target))
        const canDependOn = candidateOthers.filter(source =>
          !existingKeys.has(edgeKey(source, app.directory))
          && !wouldEdgeCreateCycle(confirmedEdges, source, app.directory))

        if (canConnectTo.length) {
          items.push({ type: 'label', label: '连向（在其之前启动）' })
          for (const targetDir of canConnectTo) {
            const targetName = byDir.get(targetDir)?.name || targetDir
            items.push({
              key: 'to-' + targetDir,
              icon: 'arrowRight',
              label: `设为「${targetName}」前置`,
              onSelect: () => onConnect?.(app.directory, targetDir),
            })
          }
        }
        if (canDependOn.length) {
          items.push({ type: 'label', label: '依赖（在其之后启动）' })
          for (const sourceDir of canDependOn) {
            const sourceName = byDir.get(sourceDir)?.name || sourceDir
            items.push({
              key: 'from-' + sourceDir,
              icon: 'arrowLeft',
              label: `依赖「${sourceName}」启动`,
              onSelect: () => onConnect?.(sourceDir, app.directory),
            })
          }
        }
        if (relatedEdges.length) {
          items.push({ type: 'label', label: '已建立连线' })
          for (const e of relatedEdges) {
            const fn = byDir.get(e.from)?.name || e.from
            const tn = byDir.get(e.to)?.name || e.to
            items.push({
              key: 'disc-' + e.from + '->' + e.to,
              icon: 'close',
              label: `断开 ${fn} → ${tn}`,
              danger: true,
              onSelect: () => onDisconnect?.(e.from, e.to),
            })
          }
        }
        if (!isDisabled && !isPreview) {
          if (items.length) items.push({ type: 'sep' })
          if (isF9) {
            items.push({
              key: 'probe',
              icon: 'sliders',
              label: '就绪检查与跳过 JAR 扫描',
              onSelect: () => onInspect?.(app.directory),
            })
          }
          items.push({
            key: 'disable',
            icon: 'ban',
            label: '移出联启画布',
            onSelect: () => onSetDisabled?.(app.directory, true),
          })
        }
        items.push({ type: 'sep' })
        items.push({
          key: 'start-one',
          icon: isAct ? 'restart' : 'play',
          label: isAct ? '单独重启此应用' : '仅单独启动此应用',
          disabled: busy,
          onSelect: () => void act(isAct ? 'restart' : 'start', { project: app, solo: true }),
        })
        items.push({
          key: 'view-logs',
          icon: 'file',
          label: '查看实时日志',
          onSelect: () => openLogDrawer(app.directory),
        })
        items.push({
          key: 'open-cfg',
          icon: 'settings',
          label: '配置与详情',
          onSelect: () => openConfigDrawer(app.directory, { focusProbe: false }),
        })
        return items.filter(Boolean)
      }

      if (!activeFolderObj) return null
      const folder = activeFolderObj
      const gKey = groupKeyFor(folder.path)
      const folderAppByDir = new Map(folder.apps.map(a => [a.directory, a]))
      const folderActiveApps = folder.apps.filter(a => a.runtime?.active)
      const statusCounts = new Map()
      for (const app of folder.apps) {
        const status = appDisplayStatus(app)
        if (status !== 'idle' && status !== 'stopped') statusCounts.set(status, (statusCounts.get(status) || 0) + 1)
      }
      const folderEvents = folder.events || []
      const hasF9InFolder = folder.apps.some(a => a.framework === 'f9')
      const activeGroupDraft = (groupDraft && normKey(groupDraft.folderPath) === normKey(folder.path))
        ? groupDraft
        : null
      const effStartup = actions.getEffectiveGroupStartup(folder, groupDraft)
      const effF9 = getEffectiveGroupF9(folder)
      const isLegacyMigrated = Boolean(activeGroupDraft?.legacyMigrated || (!activeGroupDraft && effStartup.source === 'legacy'))
      const isGroupDirty = Boolean(activeGroupDraft?.dirty || effStartup.source === 'legacy')
      const disabledDirs = (effStartup.disabled || []).filter(d => folderAppByDir.has(d))
      const disabledSet = new Set(disabledDirs)
      const allFolderDirs = folder.apps.map(a => a.directory)
      const activeDirs = Array.isArray(effStartup.canvasDirs)
        ? effStartup.canvasDirs.filter(d => folderAppByDir.has(d))
        : allFolderDirs.filter(d => !disabledSet.has(d))
      const activeDirSet = new Set(activeDirs)
      const activeApps = activeDirs.map(d => folderAppByDir.get(d)).filter(Boolean)
      const confirmedEdges = normalizeDagEdgeList(effStartup.edges || [], activeDirSet)
      const confirmedEdgeKeySet = new Set(confirmedEdges.map(e => edgeKey(e.from, e.to)))
      const hasConfirmedEdges = confirmedEdges.length > 0
      const enabledAppCount = activeDirs.length
      const enabledActiveCount = activeApps.filter(a => a.runtime?.active).length
      const anyPartialActive = enabledActiveCount > 0 && enabledActiveCount < enabledAppCount
      const allEnabledActive = enabledAppCount > 0 && enabledActiveCount === enabledAppCount
      const folderBusyDisable = busy || folder.apps.some(a => a.runtime?.status === 'stopping' || Boolean(a.runtime?.installing))
      const nameCounts = new Map()
      for (const a of folder.apps) nameCounts.set(a.name, (nameCounts.get(a.name) || 0) + 1)

      // 对整个项目组扫描真实推荐依赖（只认真实引用，绝不凑无关应用）
      const suggestedAll = computeSuggestedWorkflowEdges(folder.apps)
      const unconfirmedRecEdges = []
      {
        const simEdges = [...confirmedEdges]
        for (const rec of suggestedAll.edges) {
          const k = edgeKey(rec.from, rec.to)
          if (confirmedEdgeKeySet.has(k)) continue
          if (wouldEdgeCreateCycle(simEdges, rec.from, rec.to)) continue
          unconfirmedRecEdges.push(rec)
          simEdges.push({ from: rec.from, to: rec.to })
        }
      }
      // 已有编排只在工具栏按需查看推荐，不让未采纳的应用参与画布排版。
      const autoPreview = effStartup.source === 'default' && !Array.isArray(seenRecommendations)
      const showRecommendations = unconfirmedRecEdges.length > 0 && (autoPreview || recommendationsOpen)
      const visibleSuggestedEdges = autoPreview ? unconfirmedRecEdges : []
      const recChainLabels = buildWorkflowChainLabels(visibleSuggestedEdges, folderAppByDir)
      const recKeys = unconfirmedRecEdges.map(e => edgeKey(groupKeyFor(e.from), groupKeyFor(e.to)))
      const hasNewRecommendations = Array.isArray(seenRecommendations) && recKeys.some(key => !seenRecommendations.includes(key))
      function rememberRecommendations(open) {
        setRecommendationsOpen(open)
        setSeenRecommendations(recKeys)
        writePrefs({ seenWorkflowEdges: { ...readPrefs().seenWorkflowEdges, [gKey]: recKeys } })
      }
      const customPositions = dagPositionsMap[gKey] ?? readDagLayout(gKey)
      const hasCustomDagPositions = Object.keys(customPositions).some(d => folderAppByDir.has(d))

      const dagLayout = layoutWorkflowDag(activeDirs, confirmedEdges, visibleSuggestedEdges, folderAppByDir, customPositions)
      const overviewTopo = computeWorkflowTopology(activeDirs, confirmedEdges, folderAppByDir)
      const groupCfgMatches = normKey(groupConfigData.folderPath) === normKey(folder.path)
      const groupCfgApps = groupCfgMatches ? groupConfigData.apps : []
      const anyDbInGroup = groupCfgApps.some(a => Boolean(a.jdbcUrl))

      const activeConnect = (dagConnectDraft && normKey(dagConnectDraft.folderPath) === normKey(folder.path))
        ? dagConnectDraft
        : null

      const connectDagEdge = (fromDir, toDir) => {
        setDagConnectDraft(null)
        if (!fromDir || !toDir || fromDir === toDir) {
          // 松手/点击自身或空白处静默取消，绝不报错
          return
        }
        if (!folderAppByDir.has(fromDir) || !folderAppByDir.has(toDir)) return
        if (confirmedEdgeKeySet.has(edgeKey(fromDir, toDir))) {
          setDagEdgeNotice(null)
          return
        }
        if (wouldEdgeCreateCycle(confirmedEdges, fromDir, toDir)) {
          const fn = folderAppByDir.get(fromDir)?.name || fromDir
          const tn = folderAppByDir.get(toDir)?.name || toDir
          setDagEdgeNotice({ type: 'warn', text: `无法建立 ${fn} → ${tn}：该连接会形成循环依赖。` })
          return
        }
        setDagEdgeNotice(null)
        updateGroupDraft(folder, base => {
          const curCanvas = new Set(base.startup.canvasDirs || allFolderDirs.filter(d => !(base.startup.disabled || []).includes(d)))
          curCanvas.add(fromDir)
          curCanvas.add(toDir)
          return {
            ...base,
            startup: {
              ...base.startup,
              canvasDirs: allFolderDirs.filter(d => curCanvas.has(d)),
              edges: [...(base.startup.edges || []), { from: fromDir, to: toDir }],
            },
          }
        })
      }

      const disconnectDagEdge = (fromDir, toDir) => {
        setDagHoverEdgeKey('')
        setDagEdgeNotice(null)
        updateGroupDraft(folder, base => ({
          ...base,
          startup: {
            ...base.startup,
            edges: (base.startup.edges || []).filter(e => !(e.from === fromDir && e.to === toDir)),
          },
        }))
      }

      const acceptSingleSuggestedEdge = edge => {
        if (!edge?.from || !edge?.to) return
        connectDagEdge(edge.from, edge.to)
      }

      const acceptAllSuggestedEdges = () => {
        if (!unconfirmedRecEdges.length) return
        setDagEdgeNotice(null)
        setRecommendationsOpen(false)
        updateGroupDraft(folder, base => {
          const curCanvas = new Set(base.startup.canvasDirs || allFolderDirs.filter(d => !(base.startup.disabled || []).includes(d)))
          const merged = [...(base.startup.edges || [])]
          for (const rec of unconfirmedRecEdges) {
            if (!merged.some(e => e.from === rec.from && e.to === rec.to) && !wouldEdgeCreateCycle(merged, rec.from, rec.to)) {
              merged.push({ from: rec.from, to: rec.to })
              curCanvas.add(rec.from)
              curCanvas.add(rec.to)
            }
          }
          return {
            ...base,
            startup: {
              ...base.startup,
              canvasDirs: allFolderDirs.filter(d => curCanvas.has(d)),
              edges: merged,
            },
          }
        })
      }

      const saveDagPositions = nextPositions => {
        setDagPositionsMap(prev => ({ ...prev, [gKey]: nextPositions }))
        writeDagLayout(gKey, nextPositions)
      }

      const resetDagPositions = () => {
        saveDagPositions({})
        announceDag('已恢复自动分层排版')
      }

      const setAppDisabled = (dir, disabled, dropPos = null) => {
        setDagConnectDraft(null)
        setDagEdgeNotice(null)
        if (disabled) {
          if (customPositions[dir]) {
            const nextPos = { ...customPositions }
            delete nextPos[dir]
            saveDagPositions(nextPos)
          }
          if (dagSelectedDir === dir) setDagSelectedDir('')
        } else if (dropPos && Number.isFinite(dropPos.x) && Number.isFinite(dropPos.y)) {
          saveDagPositions({ ...customPositions, [dir]: { x: Math.round(dropPos.x), y: Math.round(dropPos.y) } })
        }
        const appName = folderAppByDir.get(dir)?.name || dir
        announceDag(disabled ? `已将 ${appName} 移出联启画布` : `已将 ${appName} 加入联启画布`)
        updateGroupDraft(folder, base => {
          const curCanvas = new Set(base.startup.canvasDirs || allFolderDirs.filter(d => !(base.startup.disabled || []).includes(d)))
          let curEdges = base.startup.edges || []
          if (disabled) {
            curCanvas.delete(dir)
            curEdges = curEdges.filter(e => e.from !== dir && e.to !== dir)
          } else {
            curCanvas.add(dir)
          }
          return {
            ...base,
            startup: {
              ...base.startup,
              canvasDirs: allFolderDirs.filter(d => curCanvas.has(d)),
              edges: curEdges,
            },
          }
        })
      }

      const getConnectPair = (draft, targetDir) => {
        if (!draft || !targetDir) return null
        return draft.side === 'in'
          ? { from: targetDir, to: draft.fromDir }
          : { from: draft.fromDir, to: targetDir }
      }

      const isValidConnectTarget = (draft, targetDir) => {
        if (!draft || !targetDir || targetDir === draft.fromDir) return false
        const pair = getConnectPair(draft, targetDir)
        if (!pair) return false
        if (confirmedEdgeKeySet.has(edgeKey(pair.from, pair.to))) return false
        return !wouldEdgeCreateCycle(confirmedEdges, pair.from, pair.to)
      }

      const handlePortPointerDown = (event, fromDir, side) => {
        event.stopPropagation?.()
        if (event.button !== undefined && event.button !== 0) return
        const startX = Number(event.clientX) || 0
        const startY = Number(event.clientY) || 0
        const portRect = event.currentTarget?.getBoundingClientRect?.()
        const anchorX = portRect ? (portRect.left + portRect.width / 2) : startX
        const anchorY = portRect ? (portRect.top + portRect.height / 2) : startY
        releaseDrag.current?.()
        dagDragRef.current = { fromDir, side, startX, startY, anchorX, anchorY, moved: false }

        const onMove = moveEv => {
          const drag = dagDragRef.current
          if (!drag) return
          const cx = Number(moveEv.clientX) || 0
          const cy = Number(moveEv.clientY) || 0
          const dist = Math.hypot(cx - drag.startX, cy - drag.startY)
          if (!drag.moved && dist >= 6) drag.moved = true
          if (!drag.moved) return
          let hoverDir = ''
          const hitEl = typeof document !== 'undefined' ? document.elementFromPoint?.(cx, cy) : null
          const hitCard = hitEl?.closest?.('[data-dag-dir]')
          if (hitCard) hoverDir = hitCard.getAttribute('data-dag-dir') || ''
          setDagConnectDraft({
            folderPath: folder.path,
            fromDir: drag.fromDir,
            side: drag.side,
            mode: 'drag',
            startX: drag.anchorX,
            startY: drag.anchorY,
            curX: cx,
            curY: cy,
            hoverDir,
          })
        }

        releaseDrag.current = () => {
          window.removeEventListener?.('pointermove', onMove, true)
          window.removeEventListener?.('pointerup', onUp, true)
          window.removeEventListener?.('mousemove', onMove, true)
          window.removeEventListener?.('mouseup', onUp, true)
          releaseDrag.current = null
        }
        const onUp = upEv => {
          releaseDrag.current?.()
          const drag = dagDragRef.current
          dagDragRef.current = null
          if (!drag) return
          if (!drag.moved) {
            // 轻点句柄 → 切换点选连线模式
            setDagConnectDraft(prev => {
              if (prev && prev.mode === 'click' && prev.fromDir === drag.fromDir && prev.side === drag.side && normKey(prev.folderPath) === normKey(folder.path)) {
                return null
              }
              return {
                folderPath: folder.path,
                fromDir: drag.fromDir,
                side: drag.side,
                mode: 'click',
                hoverDir: '',
              }
            })
            return
          }
          const cx = Number(upEv?.clientX) || 0
          const cy = Number(upEv?.clientY) || 0
          const hitEl = typeof document !== 'undefined' ? document.elementFromPoint?.(cx, cy) : null
          const hitCard = hitEl?.closest?.('[data-dag-dir]')
          const targetDir = hitCard?.getAttribute?.('data-dag-dir') || ''
          // 松手在自己或空白处 → 静默取消不报错
          if (!targetDir || targetDir === drag.fromDir) {
            setDagConnectDraft(null)
            return
          }
          const pair = drag.side === 'in'
            ? { from: targetDir, to: drag.fromDir }
            : { from: drag.fromDir, to: targetDir }
          connectDagEdge(pair.from, pair.to)
        }

        window.addEventListener?.('pointermove', onMove, true)
        window.addEventListener?.('pointerup', onUp, true)
        window.addEventListener?.('mousemove', onMove, true)
        window.addEventListener?.('mouseup', onUp, true)
      }

      const isPointerOverEl = (el, clientX, clientY) => {
        const rect = el?.getBoundingClientRect?.()
        if (!rect) return false
        return clientX >= rect.left && clientX <= rect.right && clientY >= rect.top - 4 && clientY <= rect.bottom + 10
      }

      const handleCardPointerDown = (event, app, placed) => {
        if (!placed || activeConnect?.mode === 'click') return
        if (event.button !== undefined && event.button !== 0) return
        if (event.target?.closest?.('.f10-flow-pin, .f10-flow-more')) return
        const dir = app.directory
        const startX = Number(event.clientX) || 0
        const startY = Number(event.clientY) || 0
        releaseCardDrag.current?.()
        dagCardDragRef.current = {
          dir,
          startX,
          startY,
          originX: placed.x,
          originY: placed.y,
          latestPos: { x: placed.x, y: placed.y },
          moved: false,
        }
        const seedPositions = {}
        for (const [k, v] of dagLayout.positions.entries()) seedPositions[k] = { x: v.x, y: v.y }

        const onMove = mv => {
          const drag = dagCardDragRef.current
          if (!drag) return
          const cx = Number(mv.clientX) || 0
          const cy = Number(mv.clientY) || 0
          const dx = cx - drag.startX
          const dy = cy - drag.startY
          if (!drag.moved && Math.hypot(dx, dy) < 4) return
          if (!drag.moved) {
            drag.moved = true
            setDagDraggingDir(drag.dir)
          }
          const stageW = Math.max(dagStageRef.current?.clientWidth || dagLayout.width, DAG_LAYOUT.nodeW + 24)
          const stageH = Math.max(dagStageRef.current?.clientHeight || dagLayout.height, DAG_LAYOUT.nodeH + 24)
          const nx = Math.max(10, Math.min(drag.originX + dx, Math.max(10, stageW - DAG_LAYOUT.nodeW - 10)))
          const ny = Math.max(10, Math.min(drag.originY + dy, Math.max(10, stageH - DAG_LAYOUT.nodeH - 10)))
          drag.latestPos = { x: Math.round(nx), y: Math.round(ny) }
          setDagPositionsMap(prev => ({
            ...prev,
            [gKey]: { ...(prev[gKey] || seedPositions), [drag.dir]: drag.latestPos },
          }))
          setDagTrayDropReady(isPointerOverEl(dagTrayRef.current, cx, cy))
        }

        const onUp = up => {
          releaseCardDrag.current?.()
          const drag = dagCardDragRef.current
          dagCardDragRef.current = null
          setDagDraggingDir('')
          setDagTrayDropReady(false)
          if (!drag || !drag.moved) return
          dagSuppressClickRef.current = drag.dir
          const cx = Number(up?.clientX) || 0
          const cy = Number(up?.clientY) || 0
          if (isPointerOverEl(dagTrayRef.current, cx, cy)) {
            setAppDisabled(drag.dir, true)
            return
          }
          const nextMap = { ...(dagPositionsMap[gKey] || seedPositions), [drag.dir]: drag.latestPos }
          writeDagLayout(gKey, nextMap)
          announceDag(`${app.name} 已移动`)
        }

        releaseCardDrag.current = () => {
          window.removeEventListener?.('pointermove', onMove, true)
          window.removeEventListener?.('pointerup', onUp, true)
          window.removeEventListener?.('mousemove', onMove, true)
          window.removeEventListener?.('mouseup', onUp, true)
          releaseCardDrag.current = null
        }

        window.addEventListener?.('pointermove', onMove, true)
        window.addEventListener?.('pointerup', onUp, true)
        window.addEventListener?.('mousemove', onMove, true)
        window.addEventListener?.('mouseup', onUp, true)
      }

      const handleCardGripKeyDown = (event, app, placed) => {
        if (!placed) return
        const delta = 18
        let dx = 0
        let dy = 0
        if (event.key === 'ArrowLeft') dx = -delta
        else if (event.key === 'ArrowRight') dx = delta
        else if (event.key === 'ArrowUp') dy = -delta
        else if (event.key === 'ArrowDown') dy = delta
        else return
        event.preventDefault()
        event.stopPropagation()
        const nx = Math.max(10, Math.min(placed.x + dx, Math.max(10, dagLayout.width - DAG_LAYOUT.nodeW - 10)))
        const ny = Math.max(10, Math.min(placed.y + dy, Math.max(10, dagLayout.height - DAG_LAYOUT.nodeH - 10)))
        const seed = {}
        for (const [k, v] of dagLayout.positions.entries()) seed[k] = { x: v.x, y: v.y }
        saveDagPositions({ ...seed, [app.directory]: { x: Math.round(nx), y: Math.round(ny) } })
        announceDag(`${app.name} 已移动`)
      }

      const handleTrayPointerDown = (event, app) => {
        if (activeConnect?.mode === 'click') return
        if (event.button !== undefined && event.button !== 0) return
        if (event.target?.closest?.('.f10-flow-pin')) return
        const startX = Number(event.clientX) || 0
        const startY = Number(event.clientY) || 0
        releaseTrayDrag.current?.()
        dagTrayDragRef.current = { dir: app.directory, startX, startY, moved: false }

        const onMove = mv => {
          const drag = dagTrayDragRef.current
          if (!drag) return
          const cx = Number(mv.clientX) || 0
          const cy = Number(mv.clientY) || 0
          if (!drag.moved && Math.hypot(cx - drag.startX, cy - drag.startY) < 5) return
          drag.moved = true
          setDagTrayGhost({ name: app.name, port: app.port, x: cx, y: cy })
          setDagCanvasDropReady(isPointerOverEl(dagViewportRef.current, cx, cy))
        }

        const onUp = up => {
          releaseTrayDrag.current?.()
          const drag = dagTrayDragRef.current
          dagTrayDragRef.current = null
          setDagTrayGhost(null)
          setDagCanvasDropReady(false)
          if (!drag || !drag.moved) return
          dagSuppressClickRef.current = drag.dir
          const cx = Number(up?.clientX) || 0
          const cy = Number(up?.clientY) || 0
          if (isPointerOverEl(dagViewportRef.current, cx, cy)) {
            const sr = dagStageRef.current?.getBoundingClientRect?.()
            const dropPos = sr
              ? {
                x: Math.max(10, Math.min(cx - sr.left - DAG_LAYOUT.nodeW / 2, Math.max(10, sr.width - DAG_LAYOUT.nodeW - 10))),
                y: Math.max(10, Math.min(cy - sr.top - DAG_LAYOUT.nodeH / 2, Math.max(10, sr.height - DAG_LAYOUT.nodeH - 10))),
              }
              : null
            setAppDisabled(drag.dir, false, dropPos)
          }
        }

        releaseTrayDrag.current = () => {
          window.removeEventListener?.('pointermove', onMove, true)
          window.removeEventListener?.('pointerup', onUp, true)
          window.removeEventListener?.('mousemove', onMove, true)
          window.removeEventListener?.('mouseup', onUp, true)
          releaseTrayDrag.current = null
        }

        window.addEventListener?.('pointermove', onMove, true)
        window.addEventListener?.('pointerup', onUp, true)
        window.addEventListener?.('mousemove', onMove, true)
        window.addEventListener?.('mouseup', onUp, true)
      }

      const updateAppOption = (dir, patch) => {
        updateGroupDraft(folder, base => {
          const cur = base.startup.appOptions?.[dir] || {}
          return {
            ...base,
            startup: {
              ...base.startup,
              appOptions: {
                ...(base.startup.appOptions || {}),
                [dir]: { ...cur, ...patch },
              },
            },
          }
        })
      }

      const updateGroupF9Field = (key, value) => {
        updateGroupDraft(folder, base => ({
          ...base,
          f9: { ...(base.f9 || {}), [key]: value },
        }))
      }

      const selectedNodeDir = (dagSelectedDir && folderAppByDir.has(dagSelectedDir))
        ? dagSelectedDir
        : ''
      const selectedNodeApp = selectedNodeDir ? folderAppByDir.get(selectedNodeDir) : null
      const focusInspectorFor = dir => {
        openConfigDrawer(dir, { focusProbe: true })
      }

      const renderOverviewAppCard = (app, { isDisabled = false, depNames = [] } = {}) => {
        const rt = app.runtime || { status: 'idle', active: false }
        const isAct = Boolean(rt.active)
        const isRun = rt.status === 'running'
        const isFe = app.framework === 'frontend'
        const fePref = isFe ? resolveProjectFrontendPref(runtimeStore, app.directory, app.port) : null
        const displayAppPort = isFe ? (isAct && rt.port ? rt.port : (fePref.preferredPort ?? app.port)) : app.port
        const needDeps = isFe && (!app.web?.depsInstalled || rt.missingDeps)
        const installing = Boolean(rt.installing)
        const customPath = readProjectPref(runtimeStore, app.directory).customVisitPath || ''
        const visitUrl = resolveEffectiveUrl(app, rt, customPath)
        const matchedSibPort = isFe ? app.web?.matchedBackendPort : null
        const proxyBad = isFe && app.web?.proxyMismatch && matchedSibPort
        const portConflict = (!isAct && displayAppPort) ? conflictByPort.get(displayAppPort) : null
        const jdbcShort = !isFe ? compactJdbcLabel(app.dbSummary?.url || '', app.dbSummary?.label || '') : ''
        const metaChips = [
          displayAppPort != null ? `:${displayAppPort}` : ':?',
          visitUrl ? (visitUrl + (customPath ? '（自定义）' : '')) : '',
          jdbcShort,
          isFe ? `${app.web?.packageManager || 'pnpm'} · ${app.web?.bundler || 'vite'}` : '',
          app.framework === 'f9' && app.maven?.relatedModules?.length > 0 ? `${app.maven.relatedModules.length} 关联模块` : '',
        ].filter(Boolean)

        const hasAlerts = Boolean(
          (needDeps && !isAct)
          || portConflict
          || fePref?.mismatch
          || (isFe && app.portDiagnostic && !fePref?.locked)
          || proxyBad,
        )

        const waitingLabel = getNodeWaitingLabel(app)
        const displayStatus = waitingLabel ? 'waiting' : rt.status
        return h('div', {
          key: app.directory,
          className: 'f10-ov-card' + (isDisabled ? ' f10-ov-card--disabled' : ''),
          'data-state': displayStatus,
          onContextMenu: event => openCtxMenu(event, { title: app.name, items: buildAppMenuItems(app) }),
        },
        h('div', { className: 'f10-ov-info' },
          h('div', { className: 'f10-ov-title' },
            h('span', { className: 'f10-dot', 'data-state': displayStatus }),
            h('button', {
              type: 'button',
              className: 'f10-ov-name',
              onClick: () => selectApp(app, 'logs'),
            }, app.name),
            h('span', { className: 'f10-badge ' + frameworkBadgeClass(app.framework) }, frameworkLabels[app.framework] || 'F10'),
            depNames.length > 0 ? h('span', { className: 'f10-dep-chip' }, `前置：${depNames.join('、')}`) : null,
            app.subPath && app.subPath !== app.name ? h('span', { style: { fontSize: '11.5px', color: 'var(--f10-muted)' } }, app.subPath) : null,
            h('span', { className: 'f10-status' }, waitingLabel || (states[rt.status] || rt.status)),
            shouldShowStartupMessage(app, waitingLabel)
              ? h('span', { style: { fontSize: '11.5px', color: 'var(--f10-accent)' }, role: 'status' }, rt.startupMessage)
              : null),
          h('div', { className: 'f10-ov-summary' },
            metaChips.map((part, i) => h('span', { key: i, className: 'f10-ov-meta-chip', title: part }, part))),
          hasAlerts ? h('div', { className: 'f10-ov-alerts' },
            portConflict ? h('span', { className: 'f10-badge f10-badge--warn' }, `端口被 ${portConflict.conflictProcess} (PID ${portConflict.conflictPid}) 占用`) : null,
            needDeps && !isAct ? h('span', { className: 'f10-badge f10-badge--warn' }, '未安装依赖') : null,
            fePref?.mismatch ? h('span', { className: 'f10-badge f10-badge--warn' }, `本地覆盖 :${fePref.savedPort} ≠ 工程 :${fePref.discoveredPort}`) : null,
            fePref?.mismatch ? h('button', {
              type: 'button',
              className: 'f10-btn f10-btn--sm',
              onClick: () => resetFrontendPortOverride(app),
            }, `切回 :${fePref.discoveredPort}`) : null,
            isFe && app.portDiagnostic && !fePref?.locked ? h('span', { className: 'f10-badge f10-badge--warn', title: app.portDiagnostic }, '端口配置无效') : null,
            proxyBad ? h('span', { className: 'f10-badge f10-badge--warn' }, `代理指向 ${app.web.backendServerUrl}（同组 :${matchedSibPort}）`) : null) : null),
        h('div', { className: 'f10-ov-actions' },
          isRun && visitUrl ? h('a', {
            className: 'f10-btn f10-btn--sm f10-btn--success',
            href: visitUrl,
            target: '_blank',
            rel: 'noopener noreferrer',
          }, icon('external'), '打开访问 ↗') : null,
          !isAct && needDeps ? h('button', {
            type: 'button',
            className: 'f10-btn f10-btn--sm f10-btn--primary',
            disabled: busy || installing,
            onClick: () => { void act('install', { project: app, openLogs: true }) },
          }, icon('download'), installing ? '安装中…' : `安装依赖 (${app.web?.packageManager || 'pnpm'})`) : null,
          !isAct ? h('button', {
            type: 'button',
            className: 'f10-btn f10-btn--sm' + (needDeps ? '' : ' f10-btn--primary'),
            disabled: busy || installing || (app.framework === 'f9' && Boolean(rt.compiling || pendingBuildModes[app.directory])),
            onClick: () => { void act('start', { project: app }) },
          }, icon('play'), '启动') : null,
          isAct ? h('button', {
            type: 'button',
            className: 'f10-btn f10-btn--sm',
            disabled: busy || rt.status === 'stopping' || (app.framework === 'f9' && Boolean(rt.compiling || pendingBuildModes[app.directory])),
            onClick: () => { void act('restart', { project: app }) },
          }, icon('restart'), '重启') : null,
          isAct ? h('button', {
            type: 'button',
            className: 'f10-btn f10-btn--sm f10-btn--danger',
            disabled: busy || rt.status === 'stopping',
            onClick: () => { void act('stop', { project: app }) },
          }, icon('stop'), '停止') : null,
          h('button', {
            type: 'button',
            className: 'f10-btn f10-btn--sm',
            onClick: () => openLogDrawer(app.directory),
          }, '日志'),
          h('button', {
            type: 'button',
            className: 'f10-btn f10-btn--sm',
            onClick: () => openConfigDrawer(app.directory, { focusProbe: false }),
          }, '配置'),
          h('button', {
            type: 'button',
            className: 'f10-more-btn',
            'aria-label': `更多操作 ${app.name}`,
            'aria-haspopup': 'menu',
            title: '更多操作（或右键点击）',
            onClick: event => openCtxMenuAtButton(event, { title: app.name, items: buildAppMenuItems(app) }),
          }, icon('more'))))
      }

      const renderDagNodeCard = (app, { placed = null, stepNum = null, isPreview = false } = {}) => {
        const dir = app.directory
        const opt = effStartup.appOptions?.[dir] || {}
        const probe = opt.probe || {}
        const hasProbeOrSkip = Boolean(probe.path || probe.expect || (opt.jarText ?? (opt.skipJars || []).join(', ')).trim())
        const isSelected = selectedNodeDir === dir
        const isDragging = dagDraggingDir === dir
        const isSource = Boolean(activeConnect && activeConnect.fromDir === dir)
        const isTarget = Boolean(activeConnect && isValidConnectTarget(activeConnect, dir))
        const isDim = Boolean(activeConnect && !isSource && !isTarget)
        const isHoverTarget = Boolean(activeConnect && isTarget && activeConnect.hoverDir === dir)
        const rtStatus = app.runtime?.status || 'idle'
        const waitingLabel = getNodeWaitingLabel(app)
        const displayStatus = waitingLabel ? 'waiting' : rtStatus
        const statusText = isTarget
          ? '点击完成连接'
          : (isPreview ? '推荐预览' : (waitingLabel || (rtStatus === 'idle' ? '未启动' : (states[rtStatus] || rtStatus))))
        const hasOut = (dagLayout.displayEdges || []).some(e => e.from === dir)
        const hasIn = (dagLayout.displayEdges || []).some(e => e.to === dir)
        const fw = app.framework || 'f10'
        const fwLabel = frameworkLabels[fw] || 'F10'
        const duplicateName = (nameCounts.get(app.name) || 0) > 1
        const subLabel = duplicateName && app.subPath && app.subPath !== app.name ? app.subPath : ''
        const menuItems = buildDagNodeMenuItems(app, folder, {
          isDisabled: false,
          isPreview,
          allDirs: allFolderDirs,
          confirmedEdges,
          byDir: folderAppByDir,
          onConnect: connectDagEdge,
          onDisconnect: disconnectDagEdge,
          onSetDisabled: setAppDisabled,
          onInspect: focusInspectorFor,
        })
        const classNames = [
          'f10-flow-node',
          placed ? 'f10-flow-node--placed' : 'f10-flow-node--card',
          hasIn ? 'f10-flow-node--has-in' : '',
          hasOut ? 'f10-flow-node--has-out' : '',
          isDragging ? 'f10-flow-node--dragging' : '',
          isSource ? 'f10-flow-node--source' : '',
          isTarget ? 'f10-flow-node--target' : '',
          isHoverTarget ? 'f10-flow-node--hover' : '',
          isDim ? 'f10-flow-node--dim' : '',
        ].filter(Boolean).join(' ')
        const styleObj = placed
          ? { left: `${placed.x}px`, top: `${placed.y}px`, width: `${DAG_LAYOUT.nodeW}px`, minHeight: `${DAG_LAYOUT.nodeH}px` }
          : undefined

        return h('div', {
          key: dir,
          className: classNames,
          style: styleObj,
          'data-fw': fw,
          'data-status': displayStatus,
          'data-dag-dir': dir,
          'data-selected': isSelected ? 'true' : 'false',
          'data-suggested': isPreview ? 'true' : 'false',
          'data-drop': isHoverTarget ? 'true' : 'false',
          role: 'group',
          title: app.directory,
          'aria-label': `工作流节点 ${app.name}`,
          onPointerDown: event => handleCardPointerDown(event, app, placed),
          onMouseDown: event => {
            if (typeof window === 'undefined' || !('PointerEvent' in window)) {
              handleCardPointerDown(event, app, placed)
            }
          },
          onClick: () => {
            if (dagSuppressClickRef.current === dir) {
              dagSuppressClickRef.current = ''
              return
            }
            if (activeConnect?.mode === 'click') {
              if (activeConnect.fromDir === dir) {
                setDagConnectDraft(null)
              } else {
                const pair = getConnectPair(activeConnect, dir)
                if (pair) connectDagEdge(pair.from, pair.to)
              }
              return
            }
            openConfigDrawer(dir, { focusProbe: fw === 'f9' })
          },
          onMouseEnter: () => {
            if (activeConnect && activeConnect.mode === 'drag') {
              setDagConnectDraft(prev => prev ? { ...prev, hoverDir: dir } : prev)
            }
          },
          onContextMenu: event => openCtxMenu(event, { title: app.name, items: menuItems }),
        },
        h('div', { className: 'f10-flow-card-top' },
          h('div', { className: 'f10-flow-icon-box', 'data-fw': fw }, flowSymbol(fw)),
          h('div', { className: 'f10-flow-headings' },
            h('div', { className: 'f10-flow-name', title: app.directory }, app.name),
            h('div', { className: 'f10-flow-subrow' },
              h('span', { className: 'f10-badge f10-flow-fw-badge ' + frameworkBadgeClass(fw) }, fwLabel),
              stepNum != null ? h('span', { className: 'f10-flow-number', 'aria-label': `第 ${stepNum} 步` }, String(stepNum).padStart(2, '0')) : null,
              subLabel ? h('span', { className: 'f10-flow-subpath', title: subLabel }, subLabel) : null)),
          h('div', { className: 'f10-flow-card-tools' },
            placed ? h('button', {
              type: 'button',
              className: 'f10-flow-grip',
              'aria-label': `拖动 ${app.name}。聚焦后可用方向键移动。`,
              title: '拖动卡片自由摆位（聚焦后可用方向键微调）',
              onClick: event => event.stopPropagation(),
              onKeyDown: event => handleCardGripKeyDown(event, app, placed),
            }, icon('grip')) : null,
            h('button', {
              type: 'button',
              className: 'f10-flow-more',
              'aria-label': `节点操作 ${app.name}`,
              'aria-haspopup': 'menu',
              title: '连接、移出或管理此节点（也可右键卡片）',
              onClick: event => openCtxMenuAtButton(event, { title: app.name, items: menuItems }),
            }, icon('more')))),
        h('div', { className: 'f10-flow-meta' },
          h('span', {
            className: 'f10-flow-meta-status',
            title: waitingLabel ? (app.runtime?.startupMessage || waitingLabel) : undefined,
          },
          h('i', { className: 'f10-flow-state', 'data-status': displayStatus }),
          h('span', { className: 'f10-flow-meta-text' }, statusText)),
          h('span', { className: 'f10-flow-meta-right' },
            hasProbeOrSkip ? h('span', { className: 'f10-flow-probe-tag' }, '检查') : null,
            h('code', null, `:${app.port ?? '?'}`))),
        h('button', {
          type: 'button',
          className: 'f10-flow-pin',
          'data-pin': 'in',
          'aria-pressed': isSource && activeConnect?.side === 'in' ? 'true' : 'false',
          'aria-label': `从 ${app.name} 左侧连入前置依赖`,
          title: '拖拽或点击选择前置依赖',
          onPointerDown: event => handlePortPointerDown(event, dir, 'in'),
          onMouseDown: event => {
            if (typeof window === 'undefined' || !('PointerEvent' in window)) {
              handlePortPointerDown(event, dir, 'in')
            }
          },
          onClick: event => event.stopPropagation(),
        }),
        h('button', {
          type: 'button',
          className: 'f10-flow-pin',
          'data-pin': 'out',
          'aria-pressed': isSource && activeConnect?.side === 'out' ? 'true' : 'false',
          'aria-label': `从 ${app.name} 右侧连出下游依赖`,
          title: '拖拽或点击连向下游应用',
          onPointerDown: event => handlePortPointerDown(event, dir, 'out'),
          onMouseDown: event => {
            if (typeof window === 'undefined' || !('PointerEvent' in window)) {
              handlePortPointerDown(event, dir, 'out')
            }
          },
          onClick: event => event.stopPropagation(),
        }))
      }

      const affectedDbCount = dbReplaceDraft.fromHostPort.trim()
        ? groupCfgApps.filter(a => matchesDbHostFilter(a, dbReplaceDraft.fromHostPort)).length
        : 0

      const f10Pair = resolveF10FrontendPair(folder.apps)
      const canPairQuick = Boolean(f10Pair && effStartup.source === 'default' && (!f10Pair.backend.runtime?.active || !f10Pair.frontend.runtime?.active))
      const pairPartial = Boolean(canPairQuick && (Boolean(f10Pair.backend.runtime?.active) !== Boolean(f10Pair.frontend.runtime?.active)))
      const startAllBtnLabel = canPairQuick
        ? (pairPartial ? '补启（含前端）' : '联启（含前端）')
        : enabledAppCount === 0
          ? (visibleSuggestedEdges.length > 0 ? '编排联启 · 发现推荐' : '编排联启')
          : anyPartialActive
            ? '补启联启'
            : (hasConfirmedEdges ? `联动启动 (${enabledAppCount})` : `并行联启 (${enabledAppCount})`)
      const restartAllBtnLabel = hasConfirmedEdges ? '联动重启' : '重启联启'

      const folderHeader = h('header', {
        className: 'f10-head',
        onContextMenu: event => openCtxMenu(event, { title: folder.name, items: buildFolderMenuItems(folder) }),
      },
      h('div', { className: 'f10-head-row' },
        h('div', { className: 'f10-head-info' },
          h('div', { className: 'f10-head-title' },
            h('span', { className: 'f10-badge f10-badge--accent' }, icon('folder'), '项目组'),
            h('h2', null, folder.name),
            h('span', { className: 'f10-badge' }, `${folder.apps.length} 个应用`),
            enabledAppCount > 0 ? h('span', { className: 'f10-badge f10-badge--accent' }, `联启 ${enabledAppCount}`) : null,
            statusCounts.size > 0
              ? ['running', 'starting', 'waiting', 'waiting-debugger', 'stopping', 'failed'].map(status => {
                const count = statusCounts.get(status)
                if (!count) return null
                const label = status === 'waiting' ? '等待中' : (status === 'starting' ? '启动中' : states[status])
                return h('span', {
                  key: status, className: 'f10-badge ' + (status === 'running' ? 'f10-badge--ok' : 'f10-badge--warn'),
                }, `${count} ${label}`)
              })
              : h('span', { className: 'f10-badge' }, '全部未启动')),
          h('div', { className: 'f10-path', title: folder.path }, folder.path)),
        h('div', { className: 'f10-head-actions' },
          h('button', {
            type: 'button',
            className: 'f10-btn f10-btn--primary',
            disabled: folderBusyDisable || allEnabledActive,
            title: allEnabledActive
              ? '联启清单中没有需要补启的应用'
              : (enabledAppCount === 0 && !canPairQuick
                ? '尚未编排联启清单，请在下方联启画布中把需要联启的应用加入画布'
                : (hasConfirmedEdges ? '按画布依赖顺序联启已编排的应用' : '并行启动联启画布内的应用')),
            onClick: () => {
              if (canPairQuick) {
                void startF10Pair(f10Pair.backend, f10Pair.frontend, { stayInFolder: true })
              } else if (enabledAppCount === 0) {
                selectFolderView(folder, 'overview', { scrollToPipe: true })
              } else {
                void runFolderSequence(folder, 'start-folder')
              }
            },
          }, icon(enabledAppCount === 0 && !canPairQuick ? 'workflow' : 'play'), startAllBtnLabel),
          h('button', {
            type: 'button',
            className: 'f10-btn',
            disabled: folderBusyDisable || enabledAppCount === 0 || enabledActiveCount === 0,
            title: enabledAppCount === 0
              ? '尚未编排联启清单'
              : (enabledActiveCount === 0 ? '联启清单中暂无运行中应用' : '按联启画布重新启动已编排应用'),
            onClick: () => void runFolderSequence(folder, 'restart-folder'),
          }, icon('restart'), restartAllBtnLabel),
          h('button', {
            type: 'button',
            className: 'f10-btn f10-btn--danger',
            disabled: busy || folderActiveApps.length === 0,
            title: folderActiveApps.length === 0 ? '当前没有运行中应用' : '停止该文件夹下所有运行中服务',
            onClick: () => void stopFolderApps(folder),
          }, icon('stop'), '全部停止'),
          h('button', {
            type: 'button',
            className: 'f10-btn',
            'aria-label': `更多项目组操作 ${folder.name}`,
            'aria-haspopup': 'menu',
            title: '更多操作（含打开目录、移出文件夹等）',
            onClick: event => openCtxMenuAtButton(event, { title: folder.name, items: buildFolderMenuItems(folder) }),
          }, icon('more')))),
      (actionError || connectionError) ? h('div', { role: 'alert', className: 'f10-notice f10-notice--error' }, actionError || connectionError) : null)

      const folderTabsBar = h('div', { className: 'f10-tabs' },
        h('div', { className: 'f10-tab-list', role: 'tablist', 'aria-label': '项目组视图' },
          h('button', {
            type: 'button',
            role: 'tab',
            className: 'f10-tab',
            'aria-selected': folderTab === 'overview' ? 'true' : 'false',
            onClick: () => setFolderTab('overview'),
          },
          icon('layers'),
          '运行与联启',
          h('span', { className: 'f10-tab-count' }, `${enabledAppCount}/${folder.apps.length}`),
          isGroupDirty ? h('span', { className: 'f10-dirty-dot', title: '有未保存的编排或配置修改' }) : null),
          h('button', {
            type: 'button',
            role: 'tab',
            className: 'f10-tab',
            'aria-selected': folderTab === 'config' ? 'true' : 'false',
            onClick: () => setFolderTab('config'),
          },
          icon('sliders'),
          '环境与配置',
          h('span', { className: 'f10-tab-count' }, 'DB / JDK'))),
        h('span', { className: 'f10-tabs-hint' }, folderTab === 'overview' ? '画布与运行列表同屏 · 可拖动卡片' : '数据库 · Redis · 工具链'))

      const selectedOpt = selectedNodeDir ? (effStartup.appOptions?.[selectedNodeDir] || {}) : {}
      const selectedProbe = selectedOpt.probe || {}
      const selectedIsF9 = selectedNodeApp?.framework === 'f9'
      const hasWorkflowGraph = dagLayout.connectedDirs.length > 0
      const showCanvasStage = hasWorkflowGraph || activeApps.length > 0
      const stageNodeDirs = [...new Set([...dagLayout.connectedDirs, ...(hasWorkflowGraph ? [] : dagLayout.independentDirs)])]

      const saveBarNode = h('div', { className: 'f10-sticky-bar' + (isGroupDirty ? ' f10-sticky-bar--dirty' : '') },
        h('div', { className: 'f10-sticky-status' },
          isGroupDirty ? h('span', { className: 'f10-dirty-dot' }) : null,
          isGroupDirty
            ? h('strong', null, isLegacyMigrated ? '已检测到旧启动依赖，点击保存即可迁入项目组配置' : '有未保存的编排或配置修改')
            : h('span', null, '修改数据库主机后立即写入对应配置文件；工具链覆写点击保存生效。')),
        h('div', { style: { display: 'flex', gap: '8px', flexWrap: 'wrap' } },
          activeGroupDraft?.dirty ? h('button', {
            type: 'button',
            className: 'f10-btn f10-btn--sm',
            disabled: groupSaving,
            onClick: () => { setGroupDraft(null); setGroupNotice(null); setDagEdgeNotice(null); setDagConnectDraft(null) },
          }, icon('undo'), '还原') : null,
          h('button', {
            type: 'button',
            className: 'f10-btn f10-btn--sm f10-btn--primary',
            disabled: groupSaving || !isGroupDirty,
            onClick: () => void saveGroupSettings(folder),
          }, icon('save'), groupSaving ? '保存中…' : '保存项目配置')))

      /* 联启工作流画布区块（方案 A：直接位于「运行与联启」首页顶部） */
      const workflowSection = h('section', {
        ref: pipeSectionRef,
        className: 'f10-cfg-card f10-deps f10-flow-shell',
        'aria-label': '启动顺序编排',
      },
      h('div', { className: 'f10-flow-toolbar' },
        h('div', { className: 'f10-flow-toolbar-left' },
          h('span', { className: 'f10-cfg-title' }, icon('workflow'), '联启工作流编排'),
          h('span', { className: 'f10-cfg-sub' },
            enabledAppCount > 0
              ? `${enabledAppCount} / ${folder.apps.length} 应用 · `
                + (confirmedEdges.length > 0 ? `已确认 ${confirmedEdges.length} 条连线` : '画布内并行启动')
              : `共 ${folder.apps.length} 个应用 · 画布为空`)),
        h('div', { className: 'f10-flow-toolbar-right' },
          h('div', { className: 'f10-flow-legend' },
            h('span', { className: 'f10-flow-legend-item' }, h('span', { className: 'f10-flow-legend-line' }), '悬停线断开'),
            visibleSuggestedEdges.length > 0
              ? h('span', { className: 'f10-flow-legend-item' }, h('span', { className: 'f10-flow-legend-line f10-flow-legend-line--rec' }), '虚线待采纳')
              : null),
          !showRecommendations && unconfirmedRecEdges.length > 0 ? h('button', {
            type: 'button',
            className: 'f10-btn f10-btn--sm',
            onClick: () => rememberRecommendations(true),
          }, icon('bolt'), `查看推荐 (${unconfirmedRecEdges.length})`,
          hasNewRecommendations ? h('span', { className: 'f10-badge f10-badge--accent' }, '有新推荐') : null) : null,
          h('button', {
            type: 'button',
            className: 'f10-btn f10-btn--sm',
            disabled: !hasCustomDagPositions,
            title: '恢复自动分层整齐排版',
            onClick: resetDagPositions,
          }, icon('layout'), '自动整理'))),

      /* 推荐摘要条（只展示真实匹配链路，绝不凑无关应用） */
      showRecommendations ? h('div', { className: 'f10-suggest-bar' },
        h('div', { style: { minWidth: 0, flex: '1 1 260px', display: 'flex', alignItems: 'center', gap: '4px', flexWrap: 'wrap' } },
          h('strong', null, autoPreview ? '自动匹配到联启链路：' : '推荐依赖'),
          h('span', { className: 'f10-suggest-chains' },
            autoPreview
              ? recChainLabels.map((lbl, idx) => h('span', { key: idx, className: 'f10-suggest-chain-pill' }, lbl))
              : unconfirmedRecEdges.map(edge => {
                const label = `${folderAppByDir.get(edge.from).name} → ${folderAppByDir.get(edge.to).name}`
                return h('button', {
                  key: edgeKey(edge.from, edge.to), type: 'button', className: 'f10-btn f10-btn--sm',
                  title: [edge.reason, edge.warning].filter(Boolean).join(' · '),
                  onClick: () => acceptSingleSuggestedEdge(edge),
                }, `采纳 ${label}${edge.warning ? ' ⚠' : ''}`)
              }))),
        h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' } },
          h('button', {
            type: 'button',
            className: 'f10-btn f10-btn--sm',
            onClick: () => rememberRecommendations(false),
          }, '忽略推荐'),
          h('button', {
            type: 'button',
            className: 'f10-btn f10-btn--sm f10-btn--primary',
            onClick: acceptAllSuggestedEdges,
          }, icon('bolt'), '采纳全部推荐'))) : null,

      /* 点选/拖拽连线操作提示条 */
      activeConnect ? h('div', { className: 'f10-flow-connect-bar', role: 'status' },
        h('span', null,
          activeConnect.mode === 'drag'
            ? (activeConnect.side === 'in'
              ? `正在为「${folderAppByDir.get(activeConnect.fromDir)?.name || activeConnect.fromDir}」拖入前置：松手在目标卡片完成连线`
              : `正在从「${folderAppByDir.get(activeConnect.fromDir)?.name || activeConnect.fromDir}」拖出连线：松手在目标卡片完成连线`)
            : (activeConnect.side === 'in'
              ? `正在为「${folderAppByDir.get(activeConnect.fromDir)?.name || activeConnect.fromDir}」选择前置：点击上游卡片完成连线，按 Esc 取消`
              : `正在从「${folderAppByDir.get(activeConnect.fromDir)?.name || activeConnect.fromDir}」连线：点击下游卡片完成连线，按 Esc 取消`)),
        activeConnect.mode === 'click' ? h('button', {
          type: 'button',
          className: 'f10-btn f10-btn--sm',
          onClick: () => setDagConnectDraft(null),
        }, '取消') : null) : null,

      /* 防环等温和提示 */
      dagEdgeNotice ? h('div', {
        className: 'f10-notice f10-notice--info',
        role: 'status',
      }, h('span', null, dagEdgeNotice.text)) : null,

      /* 主点阵画布（支持自由拖动卡片、拖圆点连线、从托盘拖入） */
      h('div', {
        ref: dagViewportRef,
        className: 'f10-flow-canvas'
          + (activeConnect ? ' f10-flow-canvas--connecting' : '')
          + (dagCanvasDropReady ? ' f10-flow-canvas--drop-ready' : ''),
        onClick: event => {
          if (event.target === event.currentTarget) {
            if (activeConnect?.mode === 'click') setDagConnectDraft(null)
            else if (dagSelectedDir) setDagSelectedDir('')
          }
        },
      },
      showCanvasStage ? h('div', {
        ref: dagStageRef,
        className: 'f10-flow-stage-wrap',
        style: { width: `${dagLayout.width}px`, height: `${dagLayout.height}px` },
        onClick: event => {
          if (event.target === event.currentTarget) {
            if (activeConnect?.mode === 'click') setDagConnectDraft(null)
            else if (dagSelectedDir) setDagSelectedDir('')
          }
        },
      },
      /* 底层 SVG 连线层（.f10-panel .f10-flow-lines 高权重压过全局 14px svg 规则） */
      h('svg', {
        className: 'f10-flow-lines',
        width: dagLayout.width,
        height: dagLayout.height,
        viewBox: `0 0 ${dagLayout.width} ${dagLayout.height}`,
        'aria-hidden': false,
      },
      dagLayout.displayEdges.map(edge => {
        const fromApp = folderAppByDir.get(edge.from)
        const toApp = folderAppByDir.get(edge.to)
        const fromName = fromApp?.name || edge.from
        const toName = toApp?.name || edge.to
        const fromSt = fromApp?.runtime?.status || 'idle'
        const toSt = toApp?.runtime?.status || 'idle'
        const isConfirmed = edge.kind === 'confirmed'
        const isHover = dagHoverEdgeKey === edge.key
        const isFlowing = isConfirmed && (fromSt === 'starting' || (fromSt === 'running' && toSt === 'starting'))
        const isReady = isConfirmed && fromSt === 'running' && toSt === 'running'
        const label = isConfirmed
          ? `断开 ${fromName} → ${toName}`
          : `采纳建议 ${fromName} → ${toName}${edge.reason ? `（${edge.reason}）` : ''}`
        const handleEdgeActivate = event => {
          event?.stopPropagation?.()
          if (isConfirmed) disconnectDagEdge(edge.from, edge.to)
          else acceptSingleSuggestedEdge(edge)
        }
        return h('g', {
          key: edge.kind + '-' + edge.key,
          className: 'f10-flow-edge'
            + (isHover ? ' f10-flow-edge--hover' : '')
            + (isFlowing ? ' f10-flow-edge--flowing' : '')
            + (isReady ? ' f10-flow-edge--ready' : ''),
          role: 'button',
          tabIndex: 0,
          'aria-label': label,
          'data-kind': edge.kind,
          'data-edge-kind': edge.kind,
          'data-edge-from': edge.from,
          'data-edge-to': edge.to,
          onMouseEnter: () => setDagHoverEdgeKey(edge.key),
          onMouseLeave: () => setDagHoverEdgeKey(cur => (cur === edge.key ? '' : cur)),
          onClick: handleEdgeActivate,
          onKeyDown: event => {
            if (event.key === 'Enter' || event.key === ' ' || (isConfirmed && (event.key === 'Delete' || event.key === 'Backspace'))) {
              event.preventDefault()
              handleEdgeActivate(event)
            }
          },
        },
        h('title', null, label),
        h('path', { className: 'f10-flow-edge-hit', d: edge.d }),
        h('path', { className: 'f10-flow-edge-path', d: edge.d }),
        h('path', {
          className: 'f10-flow-edge-arrow',
          transform: `translate(${edge.x2 + 2} ${edge.y2}) rotate(${edge.arrowAngle || 0})`,
          d: 'M 0 0 L -8 -4.2 L -6.4 0 L -8 4.2 Z',
        }))
      })),

      /* 卡片层：所有已加入/预览节点均支持自由拖动和方向键微调 */
      stageNodeDirs.map(dir => {
        const app = folderAppByDir.get(dir)
        const placed = dagLayout.positions.get(dir)
        if (!app || !placed) return null
        return renderDagNodeCard(app, {
          placed,
          stepNum: hasWorkflowGraph ? placed.step : null,
          isPreview: dagLayout.previewOnlyDirs.has(dir),
        })
      }),

      /* 连线标签层：实线默认纯净无遮挡（悬停浮出圆形 × 断开）；推荐虚线展示理由药丸 */
      dagLayout.displayEdges.map(edge => {
        const fromName = folderAppByDir.get(edge.from)?.name || edge.from
        const toName = folderAppByDir.get(edge.to)?.name || edge.to
        const isConfirmed = edge.kind === 'confirmed'
        const isHover = dagHoverEdgeKey === edge.key
        if (isConfirmed && !isHover) return null
        const text = isConfirmed
          ? '×'
          : `建议 · ${edge.reason || '引用'}${edge.warning ? ' ⚠' : ''}`
        const titleText = isConfirmed
          ? `点击断开 ${fromName} → ${toName}`
          : `点击仅采纳此条建议：${fromName} → ${toName}${edge.warning ? `（${edge.warning}）` : ''}`
        return h('button', {
          key: 'lbl-' + edge.kind + '-' + edge.key,
          type: 'button',
          className: `f10-flow-edge-label f10-flow-edge-label--${edge.kind}`
            + (isHover ? ' f10-flow-edge-label--hover' : '')
            + (!isConfirmed && edge.warning ? ' f10-flow-edge-label--warn' : ''),
          style: { left: `${edge.midX}px`, top: `${edge.midY}px` },
          title: titleText,
          'aria-label': isConfirmed ? `断开 ${fromName} → ${toName}` : `采纳 ${fromName} → ${toName}`,
          onMouseEnter: () => setDagHoverEdgeKey(edge.key),
          onMouseLeave: () => setDagHoverEdgeKey(cur => (cur === edge.key ? '' : cur)),
          onClick: event => {
            event.stopPropagation()
            if (isConfirmed) disconnectDagEdge(edge.from, edge.to)
            else acceptSingleSuggestedEdge(edge)
          },
        }, text)
      }))
        : h('div', { className: 'f10-flow-empty' },
          h('span', null, '联启画布为空 · 点击或拖入下方「可添加应用」加入画布'),
          h('span', { className: 'f10-flow-empty-sub' }, '未加入画布的应用不会随联启启动，可随时单独启动；拖动卡片自由摆位，拖两侧圆点连线'))),

      /* 顶层全视口临时拖拽虚线层（跨画布与托盘不被裁切） */
      activeConnect?.mode === 'drag' ? h('svg', {
        className: 'f10-flow-overlay',
        'aria-hidden': true,
      },
      (() => {
        const x1 = Number(activeConnect.startX) || 0
        const y1 = Number(activeConnect.startY) || 0
        const x2 = Number(activeConnect.curX) || x1
        const y2 = Number(activeConnect.curY) || y1
        const dx = Math.max(36, Math.abs(x2 - x1) * 0.45)
        const dirSign = activeConnect.side === 'in' ? -1 : 1
        const d = `M ${x1} ${y1} C ${x1 + dirSign * dx} ${y1}, ${x2 - dirSign * dx} ${y2}, ${x2} ${y2}`
        return h('path', { className: 'f10-flow-temp-line', d })
      })()) : null,

      /* 托盘拖入浮标 */
      dagTrayGhost ? h('div', {
        className: 'f10-flow-drag-ghost',
        style: { left: `${dagTrayGhost.x}px`, top: `${dagTrayGhost.y}px` },
        'aria-hidden': true,
      },
      icon('plus'),
      h('span', null, dagTrayGhost.name),
      h('code', null, `:${dagTrayGhost.port ?? '?'}`)) : null,

      /* 画布内独立并行应用（仅当主画布已有连线且另有无连线应用时显示） */
      hasWorkflowGraph && dagLayout.independentDirs.length > 0 ? h('div', { className: 'f10-flow-tray-section f10-flow-indep-dock' },
        h('div', { className: 'f10-flow-tray-head' }, `画布内并行应用 (${dagLayout.independentDirs.length}) · 随联启同时拉起`),
        h('div', { className: 'f10-flow-indep-grid' },
          dagLayout.independentDirs.map(dir => {
            const app = folderAppByDir.get(dir)
            return app ? renderDagNodeCard(app, { placed: null, stepNum: null }) : null
          }))) : null,

      /* 底部紧凑托盘 Dock（支持点击加入、拖进画布、以及将画布卡片拖回此处移出） */
      h('div', {
        ref: dagTrayRef,
        className: 'f10-flow-tray-section f10-flow-tray-dock' + (dagTrayDropReady ? ' f10-flow-tray-dock--drop' : ''),
      },
      h('div', { className: 'f10-flow-tray-dock-label' }, `可添加应用 (${disabledDirs.length})`),
      disabledDirs.length > 0 ? h('div', { className: 'f10-flow-tray-grid' },
        disabledDirs.map(dir => {
          const app = folderAppByDir.get(dir)
          if (!app) return null
          const dup = (nameCounts.get(app.name) || 0) > 1
          const traySub = dup && app.subPath && app.subPath !== app.name ? ` (${app.subPath})` : ''
          const poolMenu = buildDagNodeMenuItems(app, folder, {
            isDisabled: true,
            allDirs: allFolderDirs,
            confirmedEdges,
            byDir: folderAppByDir,
            onConnect: connectDagEdge,
            onDisconnect: disconnectDagEdge,
            onSetDisabled: setAppDisabled,
            onInspect: focusInspectorFor,
          })
          return h('div', {
            key: dir,
            className: 'f10-flow-node f10-flow-option',
            'data-dag-dir': dir,
            role: 'button',
            tabIndex: 0,
            title: `拖进画布或点击加入「${app.name}」，也可拖右侧圆点直接连线 · ${app.directory}`,
            'aria-label': `加入联启画布 ${app.name}`,
            onPointerDown: event => handleTrayPointerDown(event, app),
            onMouseDown: event => {
              if (typeof window === 'undefined' || !('PointerEvent' in window)) {
                handleTrayPointerDown(event, app)
              }
            },
            onClick: () => {
              if (dagSuppressClickRef.current === dir) {
                dagSuppressClickRef.current = ''
                return
              }
              if (activeConnect?.mode === 'click') {
                if (activeConnect.fromDir === dir) setDagConnectDraft(null)
                else {
                  const pair = getConnectPair(activeConnect, dir)
                  if (pair) connectDagEdge(pair.from, pair.to)
                }
                return
              }
              setAppDisabled(dir, false)
            },
            onKeyDown: event => {
              if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault()
                setAppDisabled(dir, false)
              }
            },
            onContextMenu: event => openCtxMenu(event, { title: app.name, items: poolMenu }),
          },
          icon('grip'),
          h('span', { className: 'f10-flow-name' }, app.name + traySub),
          h('code', null, `:${app.port ?? '?'}`),
          h('button', {
            type: 'button',
            className: 'f10-flow-pin',
            'data-pin': 'out',
            'aria-label': `从 ${app.name} 右侧拖出连线加入画布`,
            title: '拖拽连向目标应用（自动加入画布）',
            onPointerDown: event => handlePortPointerDown(event, dir, 'out'),
            onMouseDown: event => {
              if (typeof window === 'undefined' || !('PointerEvent' in window)) {
                handlePortPointerDown(event, dir, 'out')
              }
            },
            onClick: event => event.stopPropagation(),
          }))
        }))
        : h('span', { className: 'f10-flow-tray-empty' }, '全部应用已加入画布 · 把卡片拖回此处可移出联启')),

      h('div', { role: 'status', 'aria-live': 'polite', className: 'f10-sr-only' }, dagLiveAnnouncement))

      const overviewBody = h('div', { className: 'f10-body f10-body--scroll' },
        isGroupDirty ? saveBarNode : null,
        groupNotice ? h('div', {
          className: 'f10-notice ' + (groupNotice.type === 'error' ? 'f10-notice--error' : 'f10-notice--ok'),
          role: groupNotice.type === 'error' ? 'alert' : 'status',
        }, groupNotice.text) : null,
        workflowSection,
        hasConfirmedEdges ? h(React.Fragment, null,
          overviewTopo.layers.map((layerDirs, layerIdx) => {
            const appsInLayer = layerDirs.map(d => folderAppByDir.get(d)).filter(Boolean)
            if (!appsInLayer.length) return null
            const upstreamNames = [...new Set(
              layerDirs.flatMap(d => (overviewTopo.incoming.get(d) || []).map(dep => folderAppByDir.get(dep)?.name || dep)),
            )]
            const stageTitle = layerIdx === 0
              ? `联启 · 第 ${layerIdx + 1} 步 · 先启动`
              : `联启 · 第 ${layerIdx + 1} 步 · 等待 ${upstreamNames.join('、')} 就绪`
            return h('section', { key: 'layer-' + layerIdx, className: 'f10-stage-group' },
              h('div', { className: 'f10-stage-head' },
                h('div', { className: 'f10-stage-head-left' },
                  h('span', { className: 'f10-stage-num' }, stageTitle),
                  appsInLayer.length > 1 ? h('span', { className: 'f10-stage-hint' }, '同层并行启动') : null),
                layerIdx === 0 && overviewTopo.layers.length > 1
                  ? h('span', { className: 'f10-stage-hint' }, '就绪后自动继续下游应用') : null),
              appsInLayer.map(app => {
                const deps = (overviewTopo.incoming.get(app.directory) || []).map(dep => folderAppByDir.get(dep)?.name || dep)
                return renderOverviewAppCard(app, { depNames: deps })
              }))
          }),
          overviewTopo.independentDirs.length > 0 ? h('section', { key: 'indep', className: 'f10-stage-group' },
            h('div', { className: 'f10-stage-head' },
              h('div', { className: 'f10-stage-head-left' },
                h('span', { className: 'f10-stage-num f10-stage-num--muted' }, `联启画布内并行 (${overviewTopo.independentDirs.length})`),
                h('span', { className: 'f10-stage-hint' }, '已加入联启画布，无前后依赖'))),
            overviewTopo.independentDirs.map(d => folderAppByDir.get(d)).filter(Boolean).map(app => renderOverviewAppCard(app))) : null)
          : (activeApps.length > 0 ? h('section', { key: 'parallel-canvas', className: 'f10-stage-group' },
            h('div', { className: 'f10-stage-head' },
              h('div', { className: 'f10-stage-head-left' },
                h('span', { className: 'f10-stage-num' }, `联启清单 · 并行启动 (${activeApps.length})`),
                h('span', { className: 'f10-stage-hint' }, '已加入画布，无前后依赖，联启时同时拉起')),
              visibleSuggestedEdges.length > 0 ? h('button', {
                type: 'button',
                className: 'f10-btn f10-btn--sm',
                onClick: () => selectFolderView(folder, 'overview', { scrollToPipe: true }),
              }, icon('bolt'), `检测到 ${visibleSuggestedEdges.length} 条推荐依赖 →`) : null),
            overviewTopo.independentDirs.map(d => folderAppByDir.get(d)).filter(Boolean).map(app => renderOverviewAppCard(app)))
            : h('div', { className: 'f10-suggest-bar' },
              h('span', null, visibleSuggestedEdges.length > 0
                ? `尚未配置联启清单（检测到推荐依赖：${recChainLabels.join('；')}，可在上方画布一键采纳）`
                : '尚未配置联启清单 · 在上方画布加入需要联启的应用，或下方按需单独启动。'))),
        disabledDirs.length > 0 ? h('section', { className: 'f10-stage-group' + (activeApps.length > 0 ? ' f10-stage-group--disabled' : '') },
          h('div', { className: 'f10-stage-head' },
            h('div', { className: 'f10-stage-head-left' },
              h('span', { className: 'f10-stage-num f10-stage-num--muted' }, activeApps.length > 0 ? `未加入联启 (${disabledDirs.length})` : `组内应用 (${disabledDirs.length})`),
              h('span', { className: 'f10-stage-hint' }, '不会随联启自动启动，可下方按需单独启动'))),
          disabledDirs.map(d => folderAppByDir.get(d)).filter(Boolean).map(app => renderOverviewAppCard(app, { isDisabled: activeApps.length > 0 }))) : null,
        folderEvents.length > 0 ? (() => {
          const latestEv = folderEvents[0]
          return h('div', { className: 'f10-events-strip' },
            h('div', { className: 'f10-events-strip-main' },
              h('span', { className: 'f10-events-strip-tag' }, '动态'),
              h('span', { style: { color: 'var(--f10-faint)', fontFamily: 'Consolas,monospace', fontSize: '11px', flex: 'none' } }, formatIsoTime(latestEv.time)),
              h('span', { className: 'f10-badge ' + frameworkBadgeClass(latestEv.framework) }, frameworkLabels[latestEv.framework] || 'F10'),
              h('strong', { style: { flex: 'none' } }, latestEv.appName),
              h('span', {
                className: 'f10-events-strip-text',
                title: latestEv.text,
                style: {
                  color: latestEv.level === 'error' ? 'var(--f10-bad)' : latestEv.level === 'ok' ? 'var(--f10-ok)' : latestEv.level === 'warn' ? 'var(--f10-warn)' : 'var(--f10-faint)',
                },
              }, latestEv.text)),
            h('div', { className: 'f10-events-strip-actions' },
              h('button', {
                type: 'button',
                className: 'f10-btn f10-btn--sm',
                onClick: () => openLogDrawer(latestEv.appDir),
              }, '看日志'),
              h('button', {
                type: 'button',
                className: 'f10-btn f10-btn--sm',
                'aria-expanded': eventsHistoryOpen ? 'true' : 'false',
                onClick: () => setEventsHistoryOpen(v => !v),
              }, `全部 (${folderEvents.length})`)))
        })()
          : h('button', {
            type: 'button',
            className: 'f10-events-collapsed',
            'aria-expanded': eventsExpanded ? 'true' : 'false',
            onClick: () => setEventsExpanded(v => !v),
          },
          h('span', null, '本文件夹实时动态（暂无）'),
          h('span', { style: { fontSize: '11px' } }, eventsExpanded ? '收起' : '点击展开说明')),
        folderEvents.length === 0 && eventsExpanded ? h('div', { className: 'f10-notice f10-notice--info' },
          '点击联启或任意应用的「启动」后，此处会自动汇总本组各服务的启动与状态动态。') : null)

      const groupConfigBody = h('div', { className: 'f10-body f10-body--scroll' },
        saveBarNode,
        groupNotice ? h('div', {
          className: 'f10-notice ' + (groupNotice.type === 'error' ? 'f10-notice--error' : 'f10-notice--ok'),
          role: groupNotice.type === 'error' ? 'alert' : 'status',
        }, groupNotice.text) : null,

        /* 区块 1：组内配置一览与批量切换数据库主机 */
        h('section', { className: 'f10-cfg-card', 'aria-label': '组内配置一览' },
          h('div', { className: 'f10-cfg-card-head' },
            h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
              h('span', { className: 'f10-cfg-title' }, icon('db'), '组内配置一览'),
              h('span', { className: 'f10-cfg-sub' }, '集中查看端口、访问路径、数据库与 Redis')),
            h('button', {
              type: 'button',
              className: 'f10-btn f10-btn--sm',
              disabled: groupConfigData.loading,
              onClick: () => void loadGroupConfig(folder, true),
            }, icon('refresh'), groupConfigData.loading ? '读取中…' : '刷新')),
          groupConfigData.error ? h('div', { className: 'f10-notice f10-notice--error' }, groupConfigData.error) : null,
          groupCfgApps.length > 0 ? h('div', { className: 'f10-table-wrap' },
            h('table', { className: 'f10-table' },
              h('thead', null,
                h('tr', null,
                  h('th', null, '应用'),
                  h('th', null, '端口'),
                  h('th', null, '访问路径'),
                  h('th', null, '数据库'),
                  h('th', null, 'Redis'),
                  h('th', null, '操作'))),
              h('tbody', null,
                groupCfgApps.map(row => {
                  const targetApp = folderAppByDir.get(row.directory)
                  return h('tr', { key: row.directory },
                    h('td', null,
                      h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px' } },
                        h('strong', null, row.name),
                        h('span', { className: 'f10-badge ' + frameworkBadgeClass(row.framework) }, frameworkLabels[row.framework] || 'F10'))),
                    h('td', { className: 'f10-table-mono' }, row.port ? `:${row.port}` : '-'),
                    h('td', { className: 'f10-table-mono', title: row.url || row.contextPath || '' }, row.contextPath || row.url || '-'),
                    h('td', { className: 'f10-table-mono', title: row.jdbcUrl || '' }, compactJdbcLabel(row.jdbcUrl, row.jdbcSummary?.label || (typeof row.jdbcSummary === 'string' ? row.jdbcSummary : '')) || '-'),
                    h('td', { className: 'f10-table-mono', title: row.redisSetting || '' }, row.redisSetting || '-'),
                    h('td', null,
                      h('button', {
                        type: 'button',
                        className: 'f10-btn f10-btn--sm',
                        disabled: !targetApp,
                        onClick: () => targetApp && openConfigDrawer(targetApp.directory, { focusProbe: false }),
                      }, '编辑')))
                })))) : h('div', { className: 'f10-empty', style: { padding: '6px 2px' } },
            groupConfigData.loading ? '正在读取组内应用配置…' : '暂未读取到配置摘要。'),
          anyDbInGroup ? h('div', { className: 'f10-db-replace' },
            h('div', { className: 'f10-cfg-card-head' },
              h('span', { className: 'f10-cfg-title', style: { fontSize: '12px' } }, icon('swap'), '批量替换数据库地址'),
              h('span', { className: 'f10-cfg-sub' }, affectedDbCount > 0 ? `预计影响 ${affectedDbCount} 个工程` : '自动识别最常见 host:port')),
            h('div', { className: 'f10-db-replace-row' },
              field('原地址 (host:port)', h('input', {
                type: 'text',
                placeholder: '例如 127.0.0.1:3306',
                value: dbReplaceDraft.fromHostPort,
                onChange: e => setDbReplaceDraft(prev => ({ ...prev, fromHostPort: e.target.value, notice: null })),
              })),
              field('新地址 (host:port)', h('input', {
                type: 'text',
                placeholder: '例如 10.0.0.10:3306',
                value: dbReplaceDraft.toHostPort,
                onChange: e => setDbReplaceDraft(prev => ({ ...prev, toHostPort: e.target.value, notice: null })),
              })),
              h('button', {
                type: 'button',
                className: 'f10-btn f10-btn--primary',
                style: { minHeight: '29px' },
                disabled: dbReplaceDraft.busy || !dbReplaceDraft.fromHostPort.trim() || !dbReplaceDraft.toHostPort.trim(),
                onClick: () => void replaceGroupDbHost(folder),
              }, dbReplaceDraft.busy ? '替换中…' : `批量替换${affectedDbCount > 0 ? ` (${affectedDbCount})` : ''}`)),
            dbReplaceDraft.notice ? h('div', {
              className: 'f10-notice ' + (
                dbReplaceDraft.notice.type === 'error' ? 'f10-notice--error'
                  : dbReplaceDraft.notice.type === 'ok' ? 'f10-notice--ok' : 'f10-notice--info'
              ),
            }, dbReplaceDraft.notice.text) : null) : null),

        /* 区块 3：项目组工具链与运行默认（含 F9 应用时展示） */
        hasF9InFolder ? h('section', { className: 'f10-cfg-card', 'aria-label': '项目组工具链与运行默认' },
          h('div', { className: 'f10-cfg-card-head' },
            h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
              h('span', { className: 'f10-cfg-title' }, icon('settings'), '项目组工具链与运行默认'),
              h('span', { className: 'f10-cfg-sub' }, '统一覆写本组所有 F9 应用，留空即继承全局配置')),
            h('button', {
              type: 'button',
              className: 'f10-btn f10-btn--sm',
              onClick: () => openSettingsModal('f9.javaHome'),
            }, icon('settings'), '全局配置')),
          h('div', { className: 'f10-form-grid' },
            ...[
              ['javaHome', 'JDK 8 目录', 'JAVA_HOME', '留空继承全局 JDK 8'],
              ['mavenBin', 'Maven 可执行文件', 'mvn.bat', '留空继承全局 Maven'],
              ['mavenSettings', 'Maven settings.xml', 'settings.xml', '留空继承全局或 Maven 默认'],
              ['jrebelJar', 'JRebel Agent 文件', 'agent', '留空继承全局 JRebel 配置'],
            ].map(([key, label, codeKey, placeholder]) => {
              const val = effF9[key] || ''
              const isOverride = Boolean(String(val).trim())
              return h('div', { key, className: 'f10-field f10-field--full' },
                h('span', { className: 'f10-field-label' },
                  h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '6px' } },
                    label,
                    h('span', { className: 'f10-key-tag' }, codeKey)),
                  h('span', { className: 'f10-source-pill' + (isOverride ? ' f10-source-pill--override' : '') },
                    isOverride ? '本组覆写' : '继承全局')),
                h('input', {
                  type: 'text',
                  value: val,
                  placeholder,
                  onChange: e => updateGroupF9Field(key, e.target.value),
                }))
            }),
            field('模块同步方式', h('select', {
              value: effF9.moduleSyncMode || '',
              onChange: e => updateGroupF9Field('moduleSyncMode', e.target.value),
            },
            h('option', { value: '' }, '继承默认（合并构建）'),
            h('option', { value: 'reactor' }, '合并构建（reactor）'),
            h('option', { value: 'parallel' }, '并行构建（2 线程）'),
            h('option', { value: 'legacy' }, '原有方式')), false, 'group-sync-mode', effF9.moduleSyncMode ? '本组覆写' : '继承全局'),
            field('JVM 内存预设', h('input', {
              type: 'text',
              placeholder: '如 -Xms1024m -Xmx2048m，留空继承全局/应用',
              value: effF9.jvmMemoryOptions || '',
              onChange: e => updateGroupF9Field('jvmMemoryOptions', e.target.value),
            }), false, 'group-jvm-mem', effF9.jvmMemoryOptions ? '本组覆写' : '继承全局'))) : null)

      const logDrawerApp = folderLogDir ? (folderAppByDir.get(folderLogDir) || null) : null
      // 只调整标签顺序，当前日志始终由用户选中的目录决定。
      function orderedLogTabs() {
        const priority = { running: 0, starting: 0, 'waiting-debugger': 0, failed: 1, waiting: 2, stopping: 3 }
        const stageByDir = new Map()
        effStartup.stages.forEach((stage, index) => stage.forEach(dir => stageByDir.set(dir, index)))
        return folder.apps.map(item => ({
          item, status: appDisplayStatus(item), stage: stageByDir.get(item.directory) ?? effStartup.stages.length,
        })).sort((a, b) => (priority[a.status] ?? 4) - (priority[b.status] ?? 4) || a.stage - b.stage)
      }
      const configDrawerApp = configDrawerDir ? (folderAppByDir.get(configDrawerDir) || null) : null
      const logDrawerNode = logDrawerApp ? h('section', {
        className: 'f10-log-drawer' + (logDrawerTall ? ' f10-log-drawer--tall' : ''),
        role: 'region',
        'aria-label': `${logDrawerApp.name} 实时日志抽屉`,
      },
      h('div', { className: 'f10-log-drawer-head' },
        h('div', { className: 'f10-log-drawer-tabs', role: 'tablist', 'aria-label': '切换应用日志' },
          orderedLogTabs().map(({ item, status }) => {
            const isSel = item.directory === logDrawerApp.directory
            return h('button', {
              key: item.directory,
              type: 'button',
              role: 'tab',
              className: 'f10-log-drawer-tab',
              'aria-selected': isSel ? 'true' : 'false',
              onClick: () => setFolderLogDir(item.directory),
            },
            h('span', { className: 'f10-dot', 'data-state': status }),
            item.name)
          })),
        h('div', { className: 'f10-log-drawer-actions' },
          h('button', {
            type: 'button',
            className: 'f10-btn f10-btn--sm',
            onClick: () => setLogDrawerTall(v => !v),
          }, logDrawerTall ? '▾ 标准高度' : '▴ 展开高度'),
          h('button', {
            type: 'button',
            className: 'f10-btn f10-btn--sm',
            title: '在完整页面打开日志',
            onClick: () => selectApp(logDrawerApp, 'logs'),
          }, icon('external'), '完整视图'),
          h('button', {
            type: 'button',
            className: 'f10-mini-btn f10-mini-btn--ghost',
            'aria-label': '关闭日志抽屉',
            onClick: () => setFolderLogDir(''),
          }, '×'))),
      h('div', { className: 'f10-log-drawer-body' },
        h(LogView, {
          runtimeStore,
          project: logDrawerApp,
          visible: true,
          busy,
          act: (actionName, opts = {}) => act(actionName, { ...opts, project: logDrawerApp }),
          setActionError: actions.setActionError,
        }))) : null

      const eventsModalNode = eventsHistoryOpen && folderEvents.length > 0 ? h(React.Fragment, null,
        h('div', { className: 'f10-drawer-backdrop', onClick: () => setEventsHistoryOpen(false) }),
        h('div', { className: 'f10-events-modal', role: 'dialog', 'aria-label': '本文件夹实时动态历史' },
          h('div', { className: 'f10-events-head' },
            h('span', { className: 'f10-cfg-title' }, `本文件夹实时动态 (${folderEvents.length})`),
            h('button', {
              type: 'button',
              className: 'f10-mini-btn f10-mini-btn--ghost',
              'aria-label': '关闭实时动态',
              onClick: () => setEventsHistoryOpen(false),
            }, '×')),
          h('div', { className: 'f10-events-list f10-events-list--modal' },
            folderEvents.map(ev => h('div', { key: ev.id, className: 'f10-event-row' },
              h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap', minWidth: 0 } },
                h('span', { style: { color: 'var(--f10-faint)' } }, formatIsoTime(ev.time)),
                h('span', { className: 'f10-badge ' + frameworkBadgeClass(ev.framework) }, frameworkLabels[ev.framework] || 'F10'),
                h('strong', null, ev.appName),
                h('span', {
                  style: {
                    color: ev.level === 'error' ? 'var(--f10-bad)' : ev.level === 'ok' ? 'var(--f10-ok)' : ev.level === 'warn' ? 'var(--f10-warn)' : 'var(--f10-ink)',
                  },
                }, ev.text)),
              h('button', {
                type: 'button',
                className: 'f10-mini-btn f10-mini-btn--ghost',
                onClick: () => openLogDrawer(ev.appDir),
              }, '看日志')))))) : null

      const configDrawerNode = configDrawerApp ? h(FolderAppConfigDrawer, {
        key: configDrawerApp.directory,
        app: configDrawerApp,
        folder,
        runtimeStore,
        navigation,
        actions,
        effStartup,
        isGroupDirty,
        groupSaving,
        onSaveGroup: () => saveGroupSettings(folder),
        onUpdateAppOption: updateAppOption,
        focusProbe: drawerFocusProbe,
        onOpenLogs: openLogDrawer,
        onClose: () => { setConfigDrawerDir(''); setDagSelectedDir('') },
        onConfigSaved: () => { void loadGroupConfig(folder, true) },
      }) : null

      return h('div', { className: 'f10-main f10-folder-main-shell' },
        showSidebar ? h('div', { className: 'f10-mobile-bar' },
          h('button', {
            type: 'button', className: 'f10-btn f10-btn--sm',
            onClick: () => setMobileListOpen(open => !open),
          }, mobileListOpen ? '收起列表' : `切换文件夹 (${assembledFolders.length} · ${runningAppCount} 运行中)`),
          h('button', { type: 'button', className: 'f10-btn f10-btn--sm', onClick: triggerRefresh }, icon('refresh'), '刷新')) : null,
        folderHeader,
        folderTabsBar,
        folderTab === 'config' ? groupConfigBody : overviewBody,
        logDrawerNode,
        eventsModalNode,
        configDrawerNode)
    }
