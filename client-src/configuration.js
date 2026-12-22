    // 两种编辑器的草稿跟随 ApplicationView 的 key，页签只控制当前渲染哪一个编辑器。
    function useConfiguration({ runtimeStore, project, activeTab, setActiveTab, appActive, form, triggerRefresh }) {
      const { sessionId, workspace } = runtimeStore
      const data = runtimeStore.catalog.getSnapshot()
      const { projects } = data
      const globalDefaultDebugPort = data.envSummary?.defaultDebugPort || 5005
      const { debugPortInput, setDebugPortInput, frontendPortInput, setFrontendPortInput, customVisitInput,
        moduleSyncModeInput, javaHomeInput, mavenBinInput, mavenSettingsInput, jrebelJarInput,
        jvmMemoryForm, setJvmMemoryForm } = form
      const requests = useRequests(runtimeStore)
      const [configProject, setConfigProject] = useState('')
      const [configData, setConfigData] = useState(null)
      const [configDraft, setConfigDraft] = useState(null)
      const [configDirty, setConfigDirty] = useState(false)
      const [configLoading, setConfigLoading] = useState(false)
      const [configSaving, setConfigSaving] = useState(false)
      const [configNotice, setConfigNotice] = useState(null)
      const [showPassword, setShowPassword] = useState(false)
      const [syncFrontendProxy, setSyncFrontendProxy] = useState(false)
      const [dbCheckState, setDbCheckState] = useState(null)

      const [rawFileId, setRawFileId] = useState(() => {
        const files = data.configFilesMap?.[project.framework]
        if (!files?.length || files.some(f => f.id === 'jdbc.properties')) return 'jdbc.properties'
        return project.framework === 'frontend' ? project.web?.viteConfigFile || files[0].id : files[0].id
      })
      const [rawProject, setRawProject] = useState('')
      const [rawLoadedFile, setRawLoadedFile] = useState('')
      const [rawContent, setRawContent] = useState('')
      const [rawSavedContent, setRawSavedContent] = useState('')
      const [rawLoading, setRawLoading] = useState(false)
      const [rawSaving, setRawSaving] = useState(false)
      const [rawNotice, setRawNotice] = useState(null)
      const jvmMemoryModeRef = useRef(null)
      const focusJvmMemoryRef = useRef('')
      const savedEmpty = Boolean(data.appPrefs && form.baseline.current.hasCustomMemory && !jvmMemoryForm.saved)
      const currentAppJvmDirty = project.framework === 'f9' && (
        writeF9MemoryForm(jvmMemoryForm) !== jvmMemoryForm.saved || (jvmMemoryForm.mode === 'empty') !== savedEmpty
      )
      const currentRawDirty = Boolean(
        rawLoadedFile === rawFileId && rawProject === project?.directory && rawContent !== rawSavedContent,
      )
      const isFe = project.framework === 'frontend'
      const fallbackConfigFiles = isFe
        ? [{ id: project.web?.viteConfigFile || 'package.json', label: '前端配置', sensitive: false }]
        : [{ id: 'jdbc.properties', label: '数据库配置', sensitive: true }]
      const configFiles = (configData?.framework === project.framework && configData?.files)
        ? configData.files
        : (data?.configFilesMap?.[project.framework] || fallbackConfigFiles)
      const currentRawMeta = configFiles.find(f => f.id === rawFileId)

      useEffect(() => {
        if (activeTab !== 'config' || !project || configProject !== project.directory
          || focusJvmMemoryRef.current !== project.directory || !jvmMemoryModeRef.current) return
        focusJvmMemoryRef.current = ''
        jvmMemoryModeRef.current.focus()
      }, [activeTab, project?.directory, configProject, configDraft])

      useEffect(() => {
        if (activeTab === 'config' && configProject !== project.directory) void loadStructuredConfig(project)
        if (activeTab === 'raw' && (rawProject !== project.directory || rawLoadedFile !== rawFileId)) {
          void loadRawFile(project, rawFileId)
        }
      }, [activeTab, project.directory, rawFileId])

      async function loadStructuredConfig(targetProject, force = false) {
        if (!targetProject) return
        if (!force && configProject === targetProject.directory && configData) return
        const request = requests.start('config')
        setConfigLoading(true)
        setConfigNotice(null)
        try {
          const query = new URLSearchParams({
            session: sessionId,
            workspace,
            project: targetProject.directory,
          })
          const cfg = await json('/config?' + query, { signal: request.signal })
          if (!request.current()) return
          setConfigProject(targetProject.directory)
          setConfigData(cfg)
          setConfigDraft(JSON.parse(JSON.stringify(cfg)))
          setConfigDirty(false)
          if (force) form.reloadPrefs()
          setDbCheckState(null)
          const sibFe = findSiblingFrontendWithVar(targetProject, projects)
          setSyncFrontendProxy(Boolean(targetProject.frontend?.proxyMismatch || sibFe?.web?.proxyMismatch))
        } catch (error) {
          if (!request.current()) return
          setConfigNotice({ type: 'error', text: error.message })
        } finally {
          if (request.current()) setConfigLoading(false)
        }
      }

      async function loadRawFile(targetProject, fileId, force = false) {
        if (!targetProject || !fileId) return
        if (!force && rawProject === targetProject.directory && rawLoadedFile === fileId) return
        const request = requests.start('raw')
        setRawLoading(true)
        setRawNotice(null)
        try {
          const query = new URLSearchParams({
            session: sessionId,
            workspace,
            project: targetProject.directory,
            file: fileId,
          })
          const res = await json('/config?' + query, { signal: request.signal })
          if (!request.current()) return
          setRawProject(targetProject.directory)
          setRawLoadedFile(fileId)
          setRawContent(res.content || '')
          setRawSavedContent(res.content || '')
        } catch (error) {
          if (!request.current()) return
          setRawNotice({ type: 'error', text: error.message })
        } finally {
          if (request.current()) setRawLoading(false)
        }
      }

      function discardCurrentEdits() {
        if (configDirty || currentAppJvmDirty) {
          if (configData) setConfigDraft(JSON.parse(JSON.stringify(configData)))
          setConfigDirty(false)
          form.reloadPrefs()
          setConfigNotice(null)
        }
        if (currentRawDirty) {
          setRawContent(rawSavedContent)
          setRawNotice(null)
        }
      }

      async function saveConfig() {
        if (!project || !configDraft || configProject !== project.directory || configSaving) return false
        const request = requests.start('config')
        setConfigSaving(true)
        setConfigNotice(null)
        try {
          const rawDebug = String(debugPortInput || '').trim()
          const parsedDebug = Number(rawDebug)
          const rawFe = String(frontendPortInput ?? '').trim()
          const parsedFe = Number(rawFe)
          const original = form.baseline.current
          const prefPatch = {}
          if (customVisitInput.trim() !== original.customVisitPath) prefPatch.customVisitPath = customVisitInput.trim() || null
          if (project.framework !== 'frontend') {
            if (!rawDebug || (Number.isInteger(parsedDebug) && parsedDebug === globalDefaultDebugPort)) {
              if (original.debugPort && rawDebug !== original.debugPort) {
                prefPatch.debugPort = null
                prefPatch.customDebugPort = false
              }
              if (rawDebug) setDebugPortInput('')
            } else if (Number.isInteger(parsedDebug) && parsedDebug >= 1 && parsedDebug <= 65535) {
              if (rawDebug !== original.debugPort) {
                prefPatch.debugPort = parsedDebug
                prefPatch.customDebugPort = true
              }
            } else {
              throw new Error('后端调试端口必须是 1-65535 之间的整数，或留空以自动顺延')
            }
          } else {
            const fePref = resolveProjectFrontendPref(runtimeStore, project.directory, project.port)
            if (!rawFe || (Number.isInteger(parsedFe) && parsedFe === fePref.discoveredPort)) {
              if (fePref.locked && rawFe !== original.frontendPort) {
                prefPatch.frontendPort = null
                prefPatch.customFrontendPort = false
              }
              if (fePref.discoveredPort) setFrontendPortInput(String(fePref.discoveredPort))
            } else if (Number.isInteger(parsedFe) && parsedFe >= 1 && parsedFe <= 65535) {
              if (rawFe !== original.frontendPort) {
                prefPatch.frontendPort = parsedFe
                prefPatch.customFrontendPort = true
              }
            } else {
              throw new Error('前端开发端口必须是 1-65535 之间的整数，或留空以跟随工程配置')
            }
          }
          const isF9 = project.framework === 'f9'
          const jvmMemoryOptions = writeF9MemoryForm(jvmMemoryForm)
          const memoryChanged = currentAppJvmDirty
          if (isF9) {
            const paths = { javaHome: javaHomeInput, mavenBin: mavenBinInput, mavenSettings: mavenSettingsInput, jrebelJar: jrebelJarInput }
            for (const [key, value] of Object.entries(paths)) {
              if (value.trim() !== original[key]) prefPatch[key] = value.trim() || null
            }
            if (moduleSyncModeInput !== original.moduleSyncMode) prefPatch.moduleSyncMode = moduleSyncModeInput || null
            if (memoryChanged) prefPatch.jvmMemoryOptions = jvmMemoryForm.mode === 'inherit' ? null : jvmMemoryOptions
          }
          if (Object.keys(prefPatch).length && original.revision !== (data.appPrefs?.[project.directory]?.revision ?? 0)) {
            throw new Error('应用偏好已被其他面板修改，请重新加载配置后再保存')
          }
          const sibFe = project.framework !== 'frontend' ? findSiblingFrontendWithVar(project, projects) : null
          const res = await json('/config', {
            signal: request.signal,
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-F10-Action': '1' },
            body: JSON.stringify({
              session: sessionId,
              workspace,
              project: project.directory,
              ...configDraft,
              ...(isF9 ? { jvmMemoryOptions, javaHome: javaHomeInput.trim() } : {}),
              syncFrontendProxy: project.framework !== 'frontend' ? syncFrontendProxy : false,
              ...(sibFe ? { frontendDirectory: sibFe.directory } : {}),
            }),
          })
          if (!request.current()) return false
          if (Object.keys(prefPatch).length) {
            await runtimeStore.savePreference(project.directory, prefPatch, original.revision)
            if (!request.current()) return false
            form.reloadPrefs()
          }
          setConfigData(res.config)
          setConfigDraft(JSON.parse(JSON.stringify(res.config)))
          setConfigDirty(false)
          if (!currentRawDirty) setRawProject('')
          const written = Array.isArray(res.writtenFiles) ? res.writtenFiles : null
          const noSourceChange = written && written.length === 0
          setConfigNotice({
            type: 'ok',
            local: Boolean(noSourceChange && !memoryChanged),
            text: memoryChanged
              ? (appActive ? '内存配置已保存，重启当前应用后生效。' : '内存配置已保存，下次启动时生效。')
              : noSourceChange
                ? '仅更新了本机偏好，未修改工程源文件。'
                : (appActive
                  ? `已保存并写回 ${written ? written.length + ' 个源文件' : '工程源文件'}（重启服务后生效；自定义访问入口已立即生效）。`
                  : `已保存并写回 ${written ? written.length + ' 个源文件' : '工程源文件'}。`),
          })
          triggerRefresh()
          return true
        } catch (error) {
          if (!request.current()) return false
          setConfigNotice({ type: 'error', text: error.message })
          return false
        } finally {
          if (request.current()) setConfigSaving(false)
        }
      }

      function changeJvmMemoryMode(mode) {
        const parsed = readF9MemoryForm(writeF9MemoryForm(jvmMemoryForm))
        if (mode === 'custom' && parsed.mode === 'advanced') {
          setConfigNotice({ type: 'error', text: '高级参数无法换算为整数 MB，请修改参数后再切换。' })
          return
        }
        setConfigNotice(null)
        setJvmMemoryForm({ ...parsed, mode, saved: jvmMemoryForm.saved, directory: jvmMemoryForm.directory })
      }

      function fillJvmMemoryAdvice(fields, options) {
        setJvmMemoryForm(current => {
          const args = (writeF9MemoryForm(current).match(/\S+/g) || [])
            .filter(argument => !fields.some(field => argument.startsWith(field.flag)))
          args.push(...fields.map(field => field.flag + options[field.key] + 'm'))
          return { ...readF9MemoryForm(args.join(' ')), saved: current.saved, directory: current.directory }
        })
        focusJvmMemoryRef.current = project.directory
        setActiveTab('config')
      }

      async function saveRawConfig() {
        if (!project || rawSaving) return false
        const request = requests.start('raw')
        setRawSaving(true)
        setRawNotice(null)
        try {
          const res = await json('/config', {
            signal: request.signal,
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-F10-Action': '1' },
            body: JSON.stringify({
              mode: 'raw',
              session: sessionId,
              workspace,
              project: project.directory,
              file: rawFileId,
              content: rawContent,
            }),
          })
          if (!request.current()) return false
          setRawContent(res.content)
          setRawSavedContent(res.content)
          if (!configDirty && !currentAppJvmDirty) setConfigProject('')
          setRawNotice({
            type: 'ok',
            text: appActive ? `${rawFileId} 已保存，重启后生效。` : `${rawFileId} 已保存。`,
          })
          triggerRefresh()
          return true
        } catch (error) {
          if (!request.current()) return false
          setRawNotice({ type: 'error', text: error.message })
          return false
        } finally {
          if (request.current()) setRawSaving(false)
        }
      }

      async function save() {
        if ((configDirty || currentAppJvmDirty) && !await saveConfig()) return false
        return !currentRawDirty || saveRawConfig()
      }

      async function testDb() {
        if (!project || dbCheckState?.checking) return
        const request = requests.start('db')
        setDbCheckState({ checking: true })
        try {
          const res = await json('/check-db', {
            signal: request.signal,
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-F10-Action': '1' },
            body: JSON.stringify({
              session: sessionId,
              workspace,
              project: project.directory,
              url: configDraft?.jdbc?.url || '',
            }),
          })
          if (!request.current()) return
          setDbCheckState({ checking: false, ...res })
        } catch (error) {
          if (!request.current()) return
          setDbCheckState({ checking: false, ok: false, message: error.message })
        }
      }

      function updateDraft(section, key, value) {
        setConfigDraft(prev => {
          if (!prev) return prev
          return { ...prev, [section]: { ...prev[section], [key]: value } }
        })
        setConfigDirty(true)
        setConfigNotice(null)
        if (section === 'application' && key === 'port') {
          setSyncFrontendProxy(Boolean(findSiblingFrontendWithVar(project, projects) || project?.frontend))
        }
      }

      return {
        dirty: configDirty || currentAppJvmDirty || currentRawDirty, saving: configSaving || rawSaving, save,
        configDirty, rawDirty: currentRawDirty, jvmMemoryDirty: currentAppJvmDirty, fillJvmMemoryAdvice,
        structured: { configLoading, configSaving, configDraft, configProject, configNotice, setConfigDirty,
          discardCurrentEdits, loadStructuredConfig, saveConfig, updateDraft, showPassword, setShowPassword,
          syncFrontendProxy, setSyncFrontendProxy, dbCheckState, testDb, changeJvmMemoryMode, jvmMemoryModeRef },
        raw: { rawFileId, setRawFileId, rawLoading, rawSaving, configFiles, currentRawMeta, loadRawFile,
          saveRawConfig, rawNotice, rawContent, setRawContent, setRawNotice },
      }
    }

    function ConfigurationView({ runtimeStore, project, runtime, activeFolderObj, form, config, navigation, actions, btn }) {
      const { projects, groupSettings: groupSettingsMap, envSummary, appPrefs } = usePartition(runtimeStore.catalog)
      const globalDefaultDebugPort = envSummary?.defaultDebugPort || 5005
      const { selectFolderView, openSettingsModal } = navigation
      const { act, getEffectiveGroupStartup } = actions
      const { configDirty, jvmMemoryDirty } = config
      const { configLoading, configSaving, configDraft, configProject, configNotice, setConfigDirty,
        discardCurrentEdits, loadStructuredConfig, saveConfig, updateDraft, showPassword, setShowPassword,
        syncFrontendProxy, setSyncFrontendProxy, dbCheckState, testDb, changeJvmMemoryMode, jvmMemoryModeRef } = config.structured
      const { debugPortInput, setDebugPortInput, frontendPortInput, setFrontendPortInput, customVisitInput,
        setCustomVisitInput, moduleSyncModeInput, setModuleSyncModeInput, javaHomeInput, setJavaHomeInput,
        mavenBinInput, setMavenBinInput, mavenSettingsInput, setMavenSettingsInput, jrebelJarInput, setJrebelJarInput,
        jvmMemoryForm, setJvmMemoryForm, resetFrontendPortOverride } = form
      const appActive = Boolean(runtime?.active)
      const appStatus = runtime?.status || 'idle'
      const frontendInstalling = Boolean(runtime?.installing)
      const activeFePref = resolveProjectFrontendPref(runtimeStore, project.directory, project.port)
      const effectiveUrl = resolveEffectiveUrl(project, runtime, customVisitInput)
      const siblingBackend = findSiblingBackendForFrontend(project, projects)
      return h('div', { className: 'f10-body f10-body--scroll' },
        h('div', { className: 'f10-sticky-bar' + ((configDirty || jvmMemoryDirty) ? ' f10-sticky-bar--dirty' : '') },
          h('div', { className: 'f10-sticky-status' },
            (configDirty || jvmMemoryDirty) ? h('span', { className: 'f10-dirty-dot' }) : null,
            configLoading
              ? h('span', null, '正在读取配置文件…')
              : (configDirty || jvmMemoryDirty)
                ? h('strong', null, '有未保存修改 · 端口/数据库等改动将写回工程源文件，调试端口/访问入口/JVM 偏好仅存本机')
                : h('span', null, '端口与框架配置写回源文件；访问入口与调试端口仅保存在本机。')),
          h('div', { style: { display: 'flex', gap: '8px', flexWrap: 'wrap' } },
            (configDirty || jvmMemoryDirty) ? h('button', {
              type: 'button', className: 'f10-btn f10-btn--sm', disabled: configLoading || configSaving,
              onClick: () => discardCurrentEdits(),
            }, icon('undo'), '放弃修改') : null,
            h('button', {
              type: 'button', className: 'f10-btn f10-btn--sm', disabled: configLoading || configSaving,
              onClick: () => { void loadStructuredConfig(project, true) },
            }, icon('refresh'), '重新加载'),
            h('button', {
              type: 'button', className: 'f10-btn f10-btn--sm f10-btn--primary',
              disabled: configLoading || configSaving || !configDraft || configProject !== project.directory || (!configDirty && !jvmMemoryDirty),
              onClick: () => { void saveConfig() },
            }, icon('save'), configSaving ? '保存中…' : '保存配置'))),

        configNotice ? h('div', {
          className: 'f10-notice ' + (configNotice.type === 'error' ? 'f10-notice--error' : 'f10-notice--ok'),
          role: configNotice.type === 'error' ? 'alert' : 'status',
        },
        h('span', null, configNotice.text),
        configNotice.type === 'ok' && appActive && !configNotice.local
          ? btn('重启生效', 'restart', appStatus === 'stopping', 'f10-btn--sm', 'restart') : null) : null,

        configDraft && configProject === project.directory ? (() => {
          const cfgIsFe = configDraft.framework === 'frontend'
          const cfgIsF9 = configDraft.framework === 'f9'
          const ownerGroupStartup = activeFolderObj ? getEffectiveGroupStartup(activeFolderObj) : null
          const myCanvasSet = new Set(ownerGroupStartup?.canvasDirs || [])
          const myInCanvas = myCanvasSet.has(project.directory)
          const groupOrderLabel = (() => {
            if (!ownerGroupStartup || !activeFolderObj) return '未加入联启'
            if (!myInCanvas) return '未加入联启（可单独启动）'
            const validActive = activeFolderObj.apps.map(a => a.directory).filter(d => myCanvasSet.has(d))
            const topo = computeWorkflowTopology(validActive, ownerGroupStartup.edges || [], new Map(activeFolderObj.apps.map(a => [a.directory, a])))
            if (!topo.validEdges.length) return '联启画布内并行'
            const d = topo.depthMap.get(project.directory)
            if (d === undefined) return '联启画布内并行（无前后依赖）'
            const deps = (topo.incoming.get(project.directory) || [])
              .map(dep => activeFolderObj.apps.find(a => a.directory === dep)?.name || dep)
            return deps.length ? `第 ${d + 1} 步（前置：${deps.join('、')}）` : `第 ${d + 1} 步`
          })()
          const cards = []

          if (activeFolderObj) {
            cards.push(h('div', { key: 'group-link', className: 'f10-link-banner' },
              h('span', null,
                '所属项目组「',
                h('strong', null, activeFolderObj.name),
                `」启动顺序：`,
                h('strong', null, groupOrderLabel)),
              h('button', {
                type: 'button',
                className: 'f10-btn f10-btn--sm',
                onClick: () => selectFolderView(activeFolderObj, 'overview', { scrollToPipe: true }),
              }, '去运行与联启调整 →')))
          }

          cards.push(
            h('section', { key: 'visit', className: 'f10-cfg-card' },
              h('div', { className: 'f10-cfg-card-head' },
                h('span', { className: 'f10-cfg-title' }, icon('external'), '访问入口与运行'),
                h('span', { className: 'f10-cfg-sub' }, `自动识别：${project.url || '未知'}`)),
              h('div', { className: 'f10-form-grid' },
                field('自定义访问路径', h('input', {
                  type: 'text',
                  value: customVisitInput,
                  placeholder: '留空走自动默认，如 /epoint-web/frame/login',
                  onChange: event => { setCustomVisitInput(event.target.value); setConfigDirty(true) },
                }), true, 'visit-path', '仅存本机'),
                field('最终跳转地址预览', h('div', { className: 'f10-chip', style: { minHeight: '29px' } }, effectiveUrl || '请先完善端口与上下文路径'), true))),
          )

          if (cfgIsFe) {
            const feCfg = configDraft.frontend || {}
            cards.push(h('section', { key: 'fe', className: 'f10-cfg-card' },
              h('div', { className: 'f10-cfg-card-head' },
                h('span', { className: 'f10-cfg-title' }, icon('web'), `前端开发服务（${feCfg.packageManager || 'pnpm'} · ${feCfg.bundler || 'vite'}）`),
                h('button', {
                  type: 'button',
                  className: 'f10-btn f10-btn--sm',
                  disabled: frontendInstalling || appActive,
                  onClick: () => { void act('install', { openLogs: true }) },
                }, icon('download'), frontendInstalling ? '安装中…' : '重新安装依赖')),
              h('div', { className: 'f10-form-grid' },
                field('前端开发端口（本面板偏好）', h('div', { className: 'f10-input-group' },
                  h('input', {
                    type: 'number', min: 1, max: 65535, value: frontendPortInput,
                    placeholder: activeFePref?.discoveredPort ? `跟随工程识别 :${activeFePref.discoveredPort}` : '如 5173',
                    onChange: event => { setFrontendPortInput(event.target.value); setConfigDirty(true) },
                  }),
                  activeFePref?.mismatch ? h('button', {
                    type: 'button',
                    className: 'f10-btn f10-btn--sm',
                    onClick: () => resetFrontendPortOverride(project),
                  }, `切回 :${activeFePref.discoveredPort}`) : null)),
                activeFePref?.mismatch ? h('span', { className: 'f10-cfg-sub f10-field--full', style: { color: 'var(--f10-warn)' } },
                  `本地覆盖端口 :${activeFePref.savedPort} 与工程识别端口 :${activeFePref.discoveredPort} 不一致；留空或点击「切回」即可跟随工程配置。`)
                  : (activeFePref?.discoveredPort ? h('span', { className: 'f10-cfg-sub f10-field--full' },
                    `当前工程识别端口 :${activeFePref.discoveredPort}（未修改时不写入本地覆盖偏好）`) : null),
                field('启动脚本 / 构建器', h('div', { className: 'f10-chip', style: { minHeight: '29px' } },
                  `${feCfg.packageManager || 'pnpm'} run ${feCfg.devScript || 'dev'} (${feCfg.bundler || 'vite'})`)),
                field('后端代理地址 (BACKEND_SERVER_URL)', h('div', { className: 'f10-input-group' },
                  h('input', {
                    type: 'text',
                    value: feCfg.backendServerUrl || '',
                    disabled: !feCfg.hasBackendUrlVar,
                    placeholder: feCfg.hasBackendUrlVar ? 'http://localhost:8380' : '未在 vite.config 中定义 BACKEND_SERVER_URL',
                    onChange: event => updateDraft('frontend', 'backendServerUrl', event.target.value),
                  }),
                  feCfg.hasBackendUrlVar && siblingBackend?.port ? h('button', {
                    type: 'button',
                    className: 'f10-btn f10-btn--sm',
                    onClick: () => updateDraft('frontend', 'backendServerUrl', 'http://localhost:' + siblingBackend.port),
                  }, `对齐 :${siblingBackend.port}`) : null), true),
                field('依赖安装根目录', h('div', { className: 'f10-chip', style: { minHeight: '29px' } },
                  feCfg.installDirectory || project.directory), true))))
            return cards
          }

          const sibFeForBackend = findSiblingFrontendWithVar(project, projects)
          const proxyPreviewUrl = project.frontend?.backendServerUrl || sibFeForBackend?.web?.backendServerUrl || '未设置'
          cards.push(
            h('section', { key: 'jdbc', className: 'f10-cfg-card' },
              h('div', { className: 'f10-cfg-card-head' },
                h('span', { className: 'f10-cfg-title' }, icon('db'), '数据库配置（JDBC）'),
                h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
                  h('span', { className: 'f10-cfg-sub' }, 'src/main/resources/jdbc.properties'),
                  h('button', {
                    type: 'button', className: 'f10-btn f10-btn--sm', disabled: Boolean(dbCheckState?.checking),
                    onClick: () => { void testDb() },
                  }, dbCheckState?.checking ? '探测中…' : '测试连通性'))),
              dbCheckState && !dbCheckState.checking ? h('div', {
                className: 'f10-notice ' + (dbCheckState.ok ? 'f10-notice--ok' : 'f10-notice--error'),
              }, dbCheckState.message + (dbCheckState.latencyMs != null ? `（耗时 ${dbCheckState.latencyMs}ms）` : '')) : null,
              h('div', { className: 'f10-form-grid' },
                field('JDBC URL', h('input', {
                  type: 'text', value: configDraft.jdbc.url,
                  placeholder: 'jdbc:mysql://127.0.0.1:3306/f10?...',
                  onChange: event => updateDraft('jdbc', 'url', event.target.value),
                }), true, 'jdbc-url', 'url'),
                field('用户名', h('input', {
                  type: 'text', value: configDraft.jdbc.username,
                  onChange: event => updateDraft('jdbc', 'username', event.target.value),
                }), false, 'jdbc-user', 'username'),
                field('密码', h('div', { className: 'f10-input-group' },
                  h('input', {
                    type: showPassword ? 'text' : 'password',
                    value: configDraft.jdbc.password,
                    onChange: event => updateDraft('jdbc', 'password', event.target.value),
                  }),
                  h('button', {
                    type: 'button', className: 'f10-btn f10-btn--sm',
                    onClick: () => setShowPassword(value => !value),
                  }, icon('eye'), showPassword ? '隐藏' : '显示')), false, 'jdbc-pwd', 'password'),
                h('div', { className: 'f10-form-grid f10-form-grid--3 f10-field--full' },
                  field('初始连接', h('input', {
                    type: 'number', min: 0, value: configDraft.jdbc.initialSize,
                    onChange: event => updateDraft('jdbc', 'initialSize', event.target.value),
                  }), false, 'jdbc-init', 'initialSize'),
                  field('最小空闲', h('input', {
                    type: 'number', min: 0, value: configDraft.jdbc.minIdle,
                    onChange: event => updateDraft('jdbc', 'minIdle', event.target.value),
                  }), false, 'jdbc-min', 'minIdle'),
                  field('最大连接', h('input', {
                    type: 'number', min: 0, value: configDraft.jdbc.maxActive,
                    onChange: event => updateDraft('jdbc', 'maxActive', event.target.value),
                  }), false, 'jdbc-max', 'maxActive')))),

            cfgIsF9 ? h('section', { key: 'app', className: 'f10-cfg-card' },
              h('div', { className: 'f10-cfg-card-head' },
                h('span', { className: 'f10-cfg-title' }, 'Tomcat 容器与应用配置'),
                h('span', { className: 'f10-cfg-sub' },
                  configDraft.maven?.hasApplicationProps ? 'pom.xml / application.properties' : 'pom.xml (tomcat7-maven-plugin)')),
              h('div', { className: 'f10-form-grid' },
                field('Tomcat 端口', h('input', {
                  type: 'number', min: 1, max: 65535, value: configDraft.application.port,
                  onChange: event => updateDraft('application', 'port', event.target.value),
                }), false, 'app-port', configDraft.maven?.tomcatPortSource === 'plugin' ? 'plugin <port>' : 'maven.tomcat.port'),
                field('访问路径', h('input', {
                  type: 'text', value: configDraft.application.contextPath, placeholder: '/epoint-web',
                  onChange: event => updateDraft('application', 'contextPath', event.target.value),
                }), false, 'app-path', configDraft.maven?.tomcatPathSource === 'plugin' ? 'plugin <path>' : 'maven.tomcat.path'),
                configDraft.maven?.hasApplicationProps ? field('应用名称', h('input', {
                  type: 'text', value: configDraft.application.name ?? '',
                  onChange: event => updateDraft('application', 'name', event.target.value),
                }), false, 'app-name', 'application.name') : null,
                configDraft.maven?.hasApplicationProps ? field('扩展扫描包', h('input', {
                  type: 'text', value: configDraft.application.scanPackages ?? '', placeholder: 'com.test,com.test2',
                  onChange: event => updateDraft('application', 'scanPackages', event.target.value),
                }), false, 'app-scan', 'base-packages') : null),
              (configDraft.frontend || sibFeForBackend) ? h('label', { className: 'f10-toggle', style: { marginTop: '2px', color: 'var(--f10-ink)' } },
                h('input', {
                  type: 'checkbox', checked: syncFrontendProxy,
                  onChange: event => setSyncFrontendProxy(event.target.checked),
                }),
                `保存时同步更新同组前端 vite.config 的 BACKEND_SERVER_URL（当前：${proxyPreviewUrl}）`) : null)
              : h('section', { key: 'app', className: 'f10-cfg-card' },
                h('div', { className: 'f10-cfg-card-head' },
                  h('span', { className: 'f10-cfg-title' }, '应用与服务代理'),
                  h('span', { className: 'f10-cfg-sub' }, 'src/main/resources/application.properties')),
                h('div', { className: 'f10-form-grid' },
                  field('服务端口', h('input', {
                    type: 'number', min: 1, max: 65535, value: configDraft.application.port,
                    onChange: event => updateDraft('application', 'port', event.target.value),
                  }), false, 'f10-port', 'server.port'),
                  field('访问路径', h('input', {
                    type: 'text', value: configDraft.application.contextPath, placeholder: '/epoint-web',
                    onChange: event => updateDraft('application', 'contextPath', event.target.value),
                  }), false, 'f10-ctx', 'context-path'),
                  field('应用名称', h('input', {
                    type: 'text', value: configDraft.application.name,
                    onChange: event => updateDraft('application', 'name', event.target.value),
                  }), false, 'f10-name', 'spring.application.name'),
                  field('Nacos 注册开关', h('select', {
                    value: configDraft.application.nacosEnabled,
                    onChange: event => updateDraft('application', 'nacosEnabled', event.target.value),
                  },
                  h('option', { value: 'false' }, 'false（普通模式）'),
                  h('option', { value: 'true' }, 'true（微服务模式）'),
                  h('option', { value: '' }, '留空'))),
                  field('Nacos 地址', h('input', {
                    type: 'text', value: configDraft.application.nacosServer, placeholder: '127.0.0.1:8848',
                    onChange: event => updateDraft('application', 'nacosServer', event.target.value),
                  }), false, 'nacos-addr', 'nacos.config.server'),
                  field('Nacos 命名空间', h('input', {
                    type: 'text', value: configDraft.application.nacosNamespace,
                    onChange: event => updateDraft('application', 'nacosNamespace', event.target.value),
                  }))),
                (configDraft.frontend || sibFeForBackend) ? h('label', { className: 'f10-toggle', style: { marginTop: '2px', color: 'var(--f10-ink)' } },
                  h('input', {
                    type: 'checkbox', checked: syncFrontendProxy,
                    onChange: event => setSyncFrontendProxy(event.target.checked),
                  }),
                  `保存时同步更新同组前端 vite.config 的 BACKEND_SERVER_URL（当前：${proxyPreviewUrl}）`) : null),

            h('section', { key: 'frame', className: 'f10-cfg-card' },
              h('div', { className: 'f10-cfg-card-head' },
                h('span', { className: 'f10-cfg-title' }, '框架参数'),
                h('span', { className: 'f10-cfg-sub' }, 'src/main/resources/epointframe.properties')),
              h('div', { className: 'f10-form-grid' },
                field('Redis 地址', h('input', {
                  type: 'text', value: configDraft.frame.redisSetting, placeholder: 'redis://127.0.0.1:6379',
                  onChange: event => updateDraft('frame', 'redisSetting', event.target.value),
                }), false, 'fr-redis', 'redisSetting'),
                field('启动初始化屏蔽', h('input', {
                  type: 'text', value: configDraft.frame.epointStartInit, placeholder: 'nocache;notask',
                  onChange: event => updateDraft('frame', 'epointStartInit', event.target.value),
                }), false, 'fr-init', 'epointStartInit'),
                field('工作流缓存', h('select', {
                  value: configDraft.frame.workflowCacheEnable,
                  onChange: event => updateDraft('frame', 'workflowCacheEnable', event.target.value),
                },
                h('option', { value: '0' }, '0（不缓存，开发推荐）'),
                h('option', { value: '1' }, '1（开启缓存）'),
                h('option', { value: '' }, '未设置')), false, 'fr-wf', 'Workflow_Cache_Enable'),
                !cfgIsF9 ? field('ClassFile 热加载', h('select', {
                  value: configDraft.frame.hotloadDevClassfile,
                  onChange: event => updateDraft('frame', 'hotloadDevClassfile', event.target.value),
                },
                h('option', { value: '1' }, '1（启用）'),
                h('option', { value: '0' }, '0（禁用）'),
                h('option', { value: '' }, '未设置'))) : null,
                !cfgIsF9 ? field('JAR 自动监听', h('select', {
                  value: configDraft.frame.jarHotloadEnabled ?? '',
                  onChange: event => updateDraft('frame', 'jarHotloadEnabled', event.target.value),
                },
                h('option', { value: '1' }, '1（启用）'),
                h('option', { value: '0' }, '0（禁用）'),
                h('option', { value: '' }, '未设置')), false, 'fr-jhw', 'jarhotload.watch.enabled') : null,
                !cfgIsF9 ? field('JAR 监听目录', h('input', {
                  type: 'text', value: configDraft.frame.jarHotloadWatchPath ?? '', placeholder: '填写用于热部署的 JAR 目录',
                  onChange: event => updateDraft('frame', 'jarHotloadWatchPath', event.target.value),
                }), false, 'fr-jhp', 'jarhotload.watch.path') : null,
                field('SOA 服务端开关', h('select', {
                  value: configDraft.frame.enableSoaFlag,
                  onChange: event => updateDraft('frame', 'enableSoaFlag', event.target.value),
                },
                h('option', { value: '1' }, '1（启用）'),
                h('option', { value: '0' }, '0（关闭）'),
                h('option', { value: '' }, '未设置')), false, 'fr-soa-flag', 'enableSoaFlag'),
                field('SOA 地址', h('input', {
                  type: 'text', value: configDraft.frame.soaAddress,
                  onChange: event => updateDraft('frame', 'soaAddress', event.target.value),
                }), false, 'fr-soa-addr', 'SOAAddress'))),

            cfgIsF9 ? (() => {
              const groupF9 = activeFolderObj ? (getGroupSetting(groupSettingsMap, activeFolderObj.path)?.f9 || {}) : {}
              const hasOverride = Boolean(
                javaHomeInput.trim() || mavenBinInput.trim() || mavenSettingsInput.trim() || jrebelJarInput.trim()
                || jvmMemoryForm.mode !== 'inherit' || (moduleSyncModeInput && (appPrefs || moduleSyncModeInput !== 'reactor'))
                || debugPortInput.trim(),
              )
              const inheritLabel = (fieldKey) => groupF9[fieldKey] ? '继承自：项目组' : '继承自：全局'
              return h('details', {
                key: 'maven',
                className: 'f10-collapse-card',
                open: true,
              },
              h('summary', null,
                h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '7px' } },
                  h('span', { className: 'f10-caret-sm' }, icon('chevron')),
                  '单应用工具链覆写（JDK 8 / Maven / JVM）'),
                h('span', { className: 'f10-source-pill' + (hasOverride ? ' f10-source-pill--override' : '') },
                  hasOverride ? '含单应用覆写' : (Object.values(groupF9).some(Boolean) ? '继承自：项目组' : '继承自：全局'))),
              h('div', { className: 'f10-collapse-body' },
                h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap' } },
                  h('span', { className: 'f10-cfg-sub' }, '留空即自动继承所属项目组或全局配置'),
                  h('div', { style: { display: 'flex', gap: '6px' } },
                    activeFolderObj ? h('button', {
                      type: 'button', className: 'f10-btn f10-btn--sm',
                      onClick: () => selectFolderView(activeFolderObj, 'config'),
                    }, '配置项目组') : null,
                    h('button', {
                      type: 'button', className: 'f10-btn f10-btn--sm',
                      onClick: () => openSettingsModal('f9.javaHome'),
                    }, icon('settings'), '全局配置'))),
                h('div', { className: 'f10-form-grid' },
                  field('JDK 8 目录', h('input', {
                    type: 'text',
                    value: javaHomeInput,
                    placeholder: groupF9.javaHome || configDraft.maven?.toolchain?.javaHome || '留空继承',
                    onChange: event => { setJavaHomeInput(event.target.value); setConfigDirty(true) },
                  }), true, 'f9-java', javaHomeInput.trim() ? '本应用覆写' : inheritLabel('javaHome')),
                  field('Maven 可执行文件', h('input', {
                    type: 'text',
                    value: mavenBinInput,
                    placeholder: groupF9.mavenBin || configDraft.maven?.toolchain?.mavenBin || '留空继承',
                    onChange: event => { setMavenBinInput(event.target.value); setConfigDirty(true) },
                  }), true, 'f9-mvn', mavenBinInput.trim() ? '本应用覆写' : inheritLabel('mavenBin')),
                  field('Maven settings.xml', h('input', {
                    type: 'text',
                    value: mavenSettingsInput,
                    placeholder: groupF9.mavenSettings || '留空使用 Maven 默认配置',
                    onChange: event => { setMavenSettingsInput(event.target.value); setConfigDirty(true) },
                  }), true, 'f9-settings', mavenSettingsInput.trim() ? '本应用覆写' : inheritLabel('mavenSettings')),
                  field('同步方式', h('select', {
                    id: 'f10-module-sync-mode',
                    value: moduleSyncModeInput,
                    disabled: configSaving,
                    title: '适用于有共同 Maven 聚合根的多模块启动前同步、手动同步与清理重建',
                    onChange: event => { setModuleSyncModeInput(event.target.value); setConfigDirty(true) },
                  },
                  groupF9.moduleSyncMode ? h('option', { value: '' }, `沿用项目组（${groupF9.moduleSyncMode === 'parallel' ? '并行构建' : groupF9.moduleSyncMode === 'legacy' ? '原有方式' : '合并构建'}）`) : appPrefs ? h('option', { value: '' }, '沿用默认设置') : null,
                  h('option', { value: 'reactor' }, '合并构建（默认）'),
                  h('option', { value: 'parallel' }, '并行构建（2 线程）'),
                  h('option', { value: 'legacy' }, '原有方式')), true),
                  field('JVM 内存', h('select', {
                    id: 'f10-jvm-memory-mode', ref: jvmMemoryModeRef, value: jvmMemoryForm.mode,
                    'aria-describedby': 'f10-jvm-memory-help',
                    onChange: event => changeJvmMemoryMode(event.target.value),
                  }, h('option', { value: 'inherit' }, '沿用现有配置'),
                  appPrefs ? h('option', { value: 'empty' }, '清空覆盖，不使用项目组内存参数') : null,
                  h('option', { value: 'custom' }, '自定义（按 MB 填写）'),
                  h('option', { value: 'advanced' }, '高级参数')), true),
                  jvmMemoryForm.mode === 'custom' ? JVM_MEMORY_FIELDS.map(item => field(item.label, h('input', {
                    type: 'number', id: 'f10-jvm-' + item.id, min: item.min, step: 1,
                    value: jvmMemoryForm.values[item.key] || '', placeholder: '留空沿用现有配置',
                    onChange: event => setJvmMemoryForm(current => ({
                      ...current, values: { ...current.values, [item.key]: event.target.value },
                    })),
                  }), false, item.key)) : null,
                  jvmMemoryForm.mode === 'advanced' ? field('JVM 内存参数', h('input', {
                    type: 'text', spellCheck: false, id: 'f10-jvm-memory-options',
                    value: jvmMemoryForm.raw, placeholder: '-Xms、-Xmx、-XX:MetaspaceSize=',
                    onChange: event => setJvmMemoryForm(current => ({ ...current, raw: event.target.value })),
                  }), true) : null,
                  h('span', { id: 'f10-jvm-memory-help', className: 'f10-cfg-sub f10-field--full' },
                    '1024 MB = 1 GB。留空的项目沿用现有配置，保存后在当前应用下次启动或重启时生效。'),
                  field('后端调试端口', h('input', {
                    type: 'number', min: 1, max: 65535, value: debugPortInput,
                    placeholder: `留空跟随 :${globalDefaultDebugPort}（被占自动顺延）`,
                    onChange: event => { setDebugPortInput(event.target.value); setConfigDirty(true) },
                  }), false, 'f9-dbg-port', '仅存本机'),
                  field('JRebel Agent 文件', h('input', {
                    type: 'text',
                    value: jrebelJarInput,
                    placeholder: groupF9.jrebelJar || configDraft.maven?.toolchain?.jrebelJar || '匹配 JDK 的 DLL 或 legacy/jrebel.jar',
                    onChange: event => { setJrebelJarInput(event.target.value); setConfigDirty(true) },
                  }), false, 'f9-jrebel', jrebelJarInput.trim() ? '本应用覆写' : inheritLabel('jrebelJar'))),
                h('span', { className: 'f10-cfg-sub' },
                  `rebel.xml：${configDraft.maven?.hasRebelXml ? '已检测到' : '未检测到'}`)))
            })()
              : h('section', { key: 'gradle', className: 'f10-cfg-card' },
                h('div', { className: 'f10-cfg-card-head' },
                  h('span', { className: 'f10-cfg-title' }, '构建与运行端口'),
                  h('span', { className: 'f10-cfg-sub' }, 'gradle.properties / 运行参数')),
                h('div', { className: 'f10-form-grid' },
                  field('工程默认 packageProfile', h('select', {
                    value: configDraft.gradle.defaultProfile,
                    disabled: !(project.profiles || []).length,
                    onChange: event => updateDraft('gradle', 'defaultProfile', event.target.value),
                  },
                  h('option', { value: '' }, '未指定'),
                  (project.profiles || []).map(value => h('option', { key: value, value }, value)))),
                  field('复合构建白名单 (includeBuilds)', h('input', {
                    type: 'text', value: configDraft.gradle.includeBuilds, placeholder: '逗号分隔同级源码工程名，留空引入全部',
                    onChange: event => updateDraft('gradle', 'includeBuilds', event.target.value),
                  })),
                  field('后端调试端口（本面板偏好）', h('input', {
                    type: 'number', min: 1, max: 65535, value: debugPortInput,
                    placeholder: `留空跟随 :${globalDefaultDebugPort}（被占自动顺延）`,
                    onChange: event => { setDebugPortInput(event.target.value); setConfigDirty(true) },
                  })))),
          )
          return cards
        })() : null)
    }

    function RawConfigView({ project, raw }) {
      const { rawFileId, setRawFileId, rawLoading, rawSaving, configFiles, currentRawMeta, loadRawFile,
        saveRawConfig, rawNotice, rawContent, setRawContent, setRawNotice } = raw
      return h('div', { className: 'f10-body', style: { gap: '8px' } },
        h('div', { className: 'f10-cfg-bar' },
          h('div', { className: 'f10-inline-field', style: { flex: '1 1 220px' } },
            h('label', { htmlFor: 'f10-raw-file' }, '配置文件'),
            h('select', {
              id: 'f10-raw-file',
              value: rawFileId,
              disabled: rawLoading || rawSaving,
              onChange: event => setRawFileId(event.target.value),
            }, configFiles.map(file => h('option', { key: file.id, value: file.id }, `${file.id} · ${file.label}${file.exists === false ? '（未创建）' : ''}`))),
            currentRawMeta?.sensitive ? h('span', { className: 'f10-badge f10-badge--warn' }, '含凭证') : null),
          h('div', { style: { display: 'flex', gap: '8px' } },
            h('button', {
              type: 'button', className: 'f10-btn f10-btn--sm', disabled: rawLoading || rawSaving,
              onClick: () => { void loadRawFile(project, rawFileId, true) },
            }, icon('refresh'), '重新加载'),
            h('button', {
              type: 'button', className: 'f10-btn f10-btn--sm f10-btn--primary',
              disabled: rawLoading || rawSaving,
              onClick: () => { void saveRawConfig() },
            }, icon('save'), rawSaving ? '保存中…' : '保存文件'))),
        rawNotice ? h('div', {
          className: 'f10-notice ' + (rawNotice.type === 'error' ? 'f10-notice--error' : 'f10-notice--ok'),
        }, rawNotice.text) : null,
        h('textarea', {
          className: 'f10-editor',
          'aria-label': '配置文件内容',
          spellCheck: false,
          disabled: rawLoading,
          value: rawLoading ? '正在读取…' : rawContent,
          onChange: event => { setRawContent(event.target.value); setRawNotice(null) },
        }))
    }
