    function AddFolderModal({ directories, setModalMode }) {
      const { addPathInput, setAddPathInput, setModalError, modalError, modalBusy, addFolder } = directories
      return h('div', {
        className: 'f10-modal-backdrop',
        onClick: event => { if (event.target === event.currentTarget) setModalMode('') },
      },
      h('div', { className: 'f10-modal', role: 'dialog', 'aria-label': '添加项目文件夹' },
        h('div', { className: 'f10-modal-head' },
          h('h3', null, '添加项目文件夹'),
          h('button', { type: 'button', className: 'f10-btn f10-btn--sm', onClick: () => setModalMode('') }, icon('close'), '关闭')),
        h('div', { className: 'f10-modal-body' },
          field('本地项目文件夹绝对路径', h('input', {
            type: 'text',
            value: addPathInput,
            placeholder: '填写项目文件夹的完整路径',
            onChange: event => { setAddPathInput(event.target.value); setModalError('') },
            onKeyDown: event => { if (event.key === 'Enter') void addFolder() },
          }), true),
          h('div', { style: { fontSize: '12px', color: 'var(--f10-faint)' } },
            '将自动扫描该目录下包含的 F10（Gradle）、F9（Maven/Tomcat7）及配套或独立的 Web 前端工程；若该路径曾被清理隐藏，将直接恢复展示。'),
          modalError ? h('div', { className: 'f10-notice f10-notice--error' }, modalError) : null),
        h('div', { className: 'f10-modal-foot' },
          h('button', { type: 'button', className: 'f10-btn', onClick: () => setModalMode('') }, '取消'),
          h('button', {
            type: 'button',
            className: 'f10-btn f10-btn--primary',
            disabled: modalBusy || !addPathInput.trim(),
            onClick: () => { void addFolder() },
          }, modalBusy ? '扫描中…' : '扫描并加入列表'))))
    }

    function CleanModal({ runtimeStore, directories, setModalMode }) {
      const { modalBusy, modalError, cleanChecked, setCleanChecked, removeFolders, restoreFolders, restoreApps } = directories
      const { assembledFolders } = useProjectTree(runtimeStore)
      const data = runtimeStore.catalog.getSnapshot()
      const hiddenFolders = data?.hiddenFolders || []
      const hiddenApps = data?.hiddenApps || []
      const hiddenTotal = hiddenFolders.length + hiddenApps.length
      const selectedCleanPaths = assembledFolders
        .filter(f => f.activeCount === 0 && cleanChecked[normKey(f.path)])
        .map(f => f.path)
      return h('div', {
        className: 'f10-modal-backdrop',
        onClick: event => { if (event.target === event.currentTarget) setModalMode('') },
      },
      h('div', { className: 'f10-modal', role: 'dialog', 'aria-label': '清理与管理文件夹' },
        h('div', { className: 'f10-modal-head' },
          h('h3', null, '清理与管理文件夹'),
          h('button', { type: 'button', className: 'f10-btn f10-btn--sm', onClick: () => setModalMode('') }, icon('close'), '关闭')),
        h('div', { className: 'f10-modal-body' },
          h('div', { className: 'f10-notice f10-notice--info' },
            '安全提示：清理仅将文件夹移出插件展示列表，不会删除本地磁盘上的任何文件；手动添加的目录移出后直接移除记录。'),
          modalError ? h('div', { className: 'f10-notice f10-notice--error' }, modalError) : null,

          h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' } },
            h('strong', { style: { fontSize: '12.5px' } }, `当前列表中的文件夹 (${assembledFolders.length})`),
            h('button', {
              type: 'button',
              className: 'f10-btn f10-btn--sm f10-btn--danger',
              disabled: modalBusy || !selectedCleanPaths.length,
              onClick: () => { void removeFolders(selectedCleanPaths) },
            }, `批量移出选中 (${selectedCleanPaths.length})`)),
          h('div', { className: 'f10-clean-list' },
            assembledFolders.length ? assembledFolders.map(f => {
              const key = normKey(f.path)
              const isAct = f.activeCount > 0
              return h('div', { key: f.path, className: 'f10-clean-row' },
                h('label', {
                  style: {
                    display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0, flex: 1,
                    cursor: isAct ? 'not-allowed' : 'pointer', opacity: isAct ? 0.7 : 1,
                  },
                },
                h('input', {
                  type: 'checkbox',
                  disabled: isAct,
                  checked: Boolean(!isAct && cleanChecked[key]),
                  onChange: event => setCleanChecked(prev => ({ ...prev, [key]: event.target.checked })),
                }),
                h('div', { style: { minWidth: 0, flex: 1 } },
                  h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' } },
                    h('strong', { style: { fontSize: '12.5px' } }, f.name),
                    h('span', { className: 'f10-badge' }, `${f.apps.length} 应用`),
                    f.source === 'custom' ? h('span', { className: 'f10-badge f10-badge--accent' }, '手动添加') : null,
                    isAct ? h('span', { className: 'f10-badge f10-badge--ok' }, '运行中 · 需先停止才可移出') : null),
                  h('div', { className: 'f10-path', title: f.path }, f.path))),
                h('button', {
                  type: 'button',
                  className: 'f10-btn f10-btn--sm f10-btn--danger',
                  disabled: modalBusy || isAct,
                  onClick: () => { void removeFolders(f.path, f.name) },
                }, '移出'))
            }) : h('div', { className: 'f10-clean-row', style: { color: 'var(--f10-faint)' } }, '当前列表为空。')),

          h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', marginTop: '4px' } },
            h('strong', { style: { fontSize: '12.5px' } }, `已清理 / 已隐藏的扫描文件夹 (${hiddenFolders.length})`),
            hiddenTotal > 0 ? h('button', {
              type: 'button',
              className: 'f10-btn f10-btn--sm',
              disabled: modalBusy,
              onClick: () => { void restoreFolders('all') },
            }, '全部恢复') : null),
          h('div', { className: 'f10-clean-list' },
            hiddenFolders.length ? hiddenFolders.map(hf => h('div', { key: hf.path, className: 'f10-clean-row' },
              h('div', { style: { minWidth: 0, flex: 1 } },
                h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px' } },
                  h('strong', { style: { fontSize: '12.5px' } }, hf.name),
                  h('span', { className: 'f10-badge' }, `${hf.appCount} 应用`)),
                h('div', { className: 'f10-path', title: hf.path }, hf.path)),
              h('button', {
                type: 'button',
                className: 'f10-btn f10-btn--sm f10-btn--primary',
                disabled: modalBusy,
                onClick: () => { void restoreFolders(hf.path) },
              }, '恢复'))) : h('div', { className: 'f10-clean-row', style: { color: 'var(--f10-faint)' } }, '暂无已清理的扫描目录。')),

          h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', marginTop: '4px' } },
            h('strong', { style: { fontSize: '12.5px' } }, `已清理 / 已隐藏的单个应用 (${hiddenApps.length})`)),
          h('div', { className: 'f10-clean-list' },
            hiddenApps.length ? hiddenApps.map(ha => h('div', { key: ha.path, className: 'f10-clean-row' },
              h('div', { style: { minWidth: 0, flex: 1 } },
                h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' } },
                  h('strong', { style: { fontSize: '12.5px' } }, ha.name),
                  h('span', { className: 'f10-badge ' + frameworkBadgeClass(ha.framework) }, frameworkLabels[ha.framework] || 'F10'),
                  ha.groupName ? h('span', { className: 'f10-badge' }, ha.groupName) : null,
                  ha.port ? h('span', { style: { font: '11px Consolas,monospace', color: 'var(--f10-faint)' } }, `:${ha.port}`) : null),
                h('div', { className: 'f10-path', title: ha.path }, ha.path)),
              h('button', {
                type: 'button',
                className: 'f10-btn f10-btn--sm f10-btn--primary',
                disabled: modalBusy,
                onClick: () => { void restoreApps(ha.path) },
              }, '恢复'))) : h('div', { className: 'f10-clean-row', style: { color: 'var(--f10-faint)' } }, '暂无已隐藏的单个应用。')))))
    }

    function SettingsModal({ runtimeStore, focusKey, setModalMode, triggerRefresh }) {
      const data = usePartition(runtimeStore.catalog)
      const projects = data?.projects || []
      const envSummary = data?.envSummary
      const requests = useRequests(runtimeStore)
      const [envData, setEnvData] = useState(null)
      const [envDraft, setEnvDraft] = useState(null)
      const [envLoading, setEnvLoading] = useState(false)
      const [envSaving, setEnvSaving] = useState(false)
      const [envNotice, setEnvNotice] = useState(null)
      const [envFocusKey, setEnvFocusKey] = useState('')
      const [envScanning, setEnvScanning] = useState(false)
      const [envScanResult, setEnvScanResult] = useState(null)
      const envBodyRef = useRef(null)
      const focusTimer = useRef(null)
      useEffect(() => {
        void loadGlobalSettings()
        return () => clearTimeout(focusTimer.current)
      }, [runtimeStore])

      async function loadGlobalSettings(forceRefresh = false) {
        const request = requests.start('settings')
        setEnvLoading(true)
        setEnvNotice(null)
        try {
          const res = await json('/settings' + (forceRefresh ? '?refresh=1' : ''), { signal: request.signal })
          if (!request.current()) return
          setEnvData(res)
          const base = JSON.parse(JSON.stringify(res.settings || {}))
          // 若历史曾把 F9 全局默认路径存在浏览器 localStorage 且服务端尚未填，自动带入草稿方便迁移
          const legacyDefaults = runtimeStore.catalog.getSnapshot()?.appPrefs ? {} : readPrefs().f9Defaults || {}
          if (base.f9) {
            for (const k of ['javaHome', 'mavenBin', 'mavenSettings', 'jrebelJar']) {
              if (!base.f9[k] && typeof legacyDefaults[k] === 'string' && legacyDefaults[k].trim()) {
                base.f9[k] = legacyDefaults[k].trim()
              }
            }
          }
          setEnvDraft(base)
          if (!forceRefresh && focusKey) focusEnvField(focusKey)
        } catch (error) {
          if (!request.current()) return
          setEnvNotice({ type: 'error', text: error.message })
        } finally {
          if (request.current()) setEnvLoading(false)
        }
      }

      function focusEnvField(fullKey) {
        if (!fullKey) return
        setEnvFocusKey(fullKey)
        clearTimeout(focusTimer.current)
        focusTimer.current = setTimeout(() => {
          const box = envBodyRef.current?.querySelector(`[data-env-key="${fullKey}"]`)
          if (box) {
            box.scrollIntoView({ block: 'center', behavior: 'smooth' })
            const inp = box.querySelector('input')
            if (inp) inp.focus()
          }
        }, 40)
      }

      function updateEnvDraft(section, key, value) {
        setEnvDraft(prev => {
          const base = prev || { f10: {}, f9: {}, frontend: {}, defaults: {} }
          return {
            ...base,
            [section]: { ...(base[section] || {}), [key]: value },
          }
        })
        setEnvNotice(null)
      }

      async function saveGlobalSettings(draftOverride = null) {
        const targetDraft = draftOverride || envDraft
        if (!targetDraft || envSaving) return
        const request = requests.start('settings')
        setEnvLoading(false)
        setEnvSaving(true)
        setEnvNotice(null)
        try {
          const res = await json('/settings', {
            signal: request.signal,
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-F10-Action': '1' },
            body: JSON.stringify(targetDraft),
          })
          if (!request.current()) return
          setEnvData(res)
          setEnvDraft(JSON.parse(JSON.stringify(res.settings || {})))
          setEnvNotice({ type: 'ok', text: '全局环境配置已校验并保存生效。' })
          triggerRefresh()
        } catch (error) {
          if (!request.current()) return
          setEnvNotice({ type: 'error', text: error.message })
        } finally {
          if (request.current()) setEnvSaving(false)
        }
      }

      async function scanGlobalEnvironment() {
        if (envScanning || envSaving) return
        const request = requests.start('scan')
        setEnvScanning(true)
        setEnvNotice(null)
        try {
          const res = await json('/settings/scan', {
            signal: request.signal,
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-F10-Action': '1' },
            body: JSON.stringify({}),
          })
          if (!request.current()) return
          setEnvScanResult(res)
          const total = (res.f10Gradle?.length || 0)
            + (res.f10Java21?.length || 0)
            + (res.f9Java8?.length || 0)
            + (res.f9Maven?.length || 0)
            + (res.f9Jrebel?.length || 0)
          if (!total) {
            setEnvNotice({
              type: 'error',
              text: '在本地盘符根 1-2 层未发现 Gradle / JDK 工具目录，请直接在下方填写实际路径。',
            })
          }
        } catch (error) {
          if (!request.current()) return
          setEnvNotice({ type: 'error', text: error.message })
        } finally {
          if (request.current()) setEnvScanning(false)
        }
      }

      function applyRecommendedScan(autoSave = false) {
        if (!envScanResult || !envDraft) return
        const resMap = envData?.resolved || {}
        const next = JSON.parse(JSON.stringify(envDraft))
        next.f10 = next.f10 || {}
        next.f9 = next.f9 || {}
        const needsFill = (entry, current) => {
          const path = String(current || '').trim()
          return !path || (entry?.status === 'invalid' && path === entry.manual)
        }

        const topGradle = envScanResult.f10Gradle?.[0] || null
        if (needsFill(resMap.f10?.gradleLauncher, next.f10.gradleLauncher) && resMap.f10?.gradleLauncher?.status !== 'auto' && topGradle) {
          next.f10.gradleLauncher = topGradle.path
        }
        const canDeduceJava21 = Boolean(
          topGradle && next.f10.gradleLauncher === topGradle.path && topGradle.deducedJavaHome,
        )
        if (needsFill(resMap.f10?.javaHome, next.f10.javaHome) && resMap.f10?.javaHome?.status !== 'auto') {
          if (canDeduceJava21) next.f10.javaHome = ''
          else if (envScanResult.f10Java21?.[0]) next.f10.javaHome = envScanResult.f10Java21[0].path
        }
        if (needsFill(resMap.f9?.javaHome, next.f9.javaHome) && resMap.f9?.javaHome?.status !== 'auto' && envScanResult.f9Java8?.[0]) {
          next.f9.javaHome = envScanResult.f9Java8[0].path
        }
        if (needsFill(resMap.f9?.mavenBin, next.f9.mavenBin) && resMap.f9?.mavenBin?.status !== 'auto' && envScanResult.f9Maven?.[0]) {
          next.f9.mavenBin = envScanResult.f9Maven[0].path
        }

        setEnvDraft(next)
        if (autoSave) {
          void saveGlobalSettings(next)
        } else {
          setEnvNotice({ type: 'ok', text: '已将推荐路径填入上方草稿，点击「保存并生效」即可完成校验。' })
        }
      }

      const resMap = envData?.resolved || {}
      const missingItems = envSummary?.missingItems || []
      const missingByKey = new Map(missingItems.map(item => [item.key, item]))

      const renderEnvField = (section, key, label, placeholderHint, { fullWidth = true, required = true } = {}) => {
        const fullKey = `${section}.${key}`
        const info = resMap[section]?.[key] || {}
        const missingEntry = missingByKey.get(fullKey) || null
        const isRelevantMissing = Boolean(missingEntry) && info.status !== 'manual' && info.status !== 'auto'
        const draftVal = envDraft?.[section]?.[key] ?? ''
        const status = info.status || (required || isRelevantMissing ? 'missing' : 'optional-empty')

        let badgeText = '未配置（可选）'
        let badgeCls = ''
        if (status === 'manual') {
          badgeText = '已手动指定' + (info.version ? ` · ${info.version}` : '')
          badgeCls = 'f10-badge--accent'
        } else if (status === 'auto') {
          badgeText = '已自动探测' + (info.version ? ` · ${info.version}` : '')
          badgeCls = 'f10-badge--ok'
        } else if (status === 'invalid') {
          badgeText = '路径无效'
          badgeCls = 'f10-badge--warn'
        } else if (isRelevantMissing) {
          badgeText = '当前工程需要 · 未探测到'
          badgeCls = 'f10-badge--warn'
        } else if (status === 'missing') {
          badgeText = required ? '未探测到，请维护' : '未探测到（可选）'
          badgeCls = required ? 'f10-badge--warn' : ''
        }

        const isFocus = envFocusKey === fullKey
        const placeholder = info.detected ? `自动探测：${info.detected}` : placeholderHint
        const appsText = missingEntry?.apps?.length ? missingEntry.apps.slice(0, 3).join('、') + (missingEntry.apps.length > 3 ? ` 等 ${missingEntry.apps.length} 个工程` : '') : ''

        return h('div', {
          key: fullKey,
          'data-env-key': fullKey,
          className: 'f10-field'
            + (fullWidth ? ' f10-field--full' : '')
            + (isRelevantMissing || status === 'invalid' ? ' f10-env-field--warn' : '')
            + (isFocus ? ' f10-env-field--focus' : ''),
        },
        h('div', { className: 'f10-field-label' },
          h('span', null, label),
          h('span', { className: 'f10-badge ' + badgeCls }, badgeText)),
        h('div', { className: 'f10-input-group' },
          h('input', {
            type: 'text',
            value: draftVal,
            disabled: envLoading || envSaving,
            placeholder,
            onChange: event => updateEnvDraft(section, key, event.target.value),
          }),
          draftVal ? h('button', {
            type: 'button',
            className: 'f10-btn f10-btn--sm',
            disabled: envLoading || envSaving,
            title: '清空手动配置并恢复自动探测',
            onClick: () => updateEnvDraft(section, key, ''),
          }, '恢复探测') : null),
        info.status === 'invalid' && info.message
          ? h('div', { className: 'f10-env-hint f10-env-hint--err' }, info.message)
          : (isRelevantMissing
            ? h('div', { className: 'f10-env-hint f10-env-hint--warn' },
              (fullKey === 'f10.javaHome' && envDraft?.f10?.gradleLauncher)
                ? '保存后将自动尝试从上方 Gradle 启动脚本推导 JDK 21'
                : (appsText ? `影响工程：${appsText}（请填写可执行文件路径）` : (info.message || '当前工程需要此项，请手动维护')))
            : (draftVal && info.detected
              ? h('div', { className: 'f10-env-hint' }, `自动探测备用路径：${info.detected}`)
              : null)))
      }

      const sectionHasIssue = section => {
        if (missingItems.some(m => m.key.startsWith(section + '.'))) return true
        const map = resMap[section] || {}
        return Object.values(map).some(item => item?.status === 'invalid')
      }

      const detectedStacks = {
        f10: projects.some(p => p.framework === 'f10'),
        f9: projects.some(p => p.framework === 'f9'),
        frontend: projects.some(p => p.framework === 'frontend'),
      }
      const anyProjectsLoaded = projects.length > 0
      const wrapEnvCard = (card) => {
        const isStackCard = card.id === 'f10' || card.id === 'f9' || card.id === 'frontend'
        const shouldCollapse = anyProjectsLoaded && isStackCard && !detectedStacks[card.id] && !card.hasIssue
        if (!shouldCollapse) return card.node
        return h('details', { key: card.id, className: 'f10-collapse-card' },
          h('summary', null,
            h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '7px' } },
              h('span', { className: 'f10-caret-sm' }, icon('chevron')),
              card.title),
            h('span', { className: 'f10-badge' }, '当前工作区未检测到')),
          h('div', { className: 'f10-collapse-body' }, card.body))
      }

      const f10EnvBody = h('div', { className: 'f10-form-grid' },
        renderEnvField('f10', 'gradleLauncher', 'Gradle 启动脚本 / 命令', '填写脚本路径或 PATH 中的 Gradle 命令', { required: true }),
        renderEnvField('f10', 'javaHome', 'JDK 21 目录（用于内置 jdb / jstack 调试）', '填写包含 bin\\java.exe 的 JDK 21 目录', { required: false }))
      const f9EnvBody = h('div', { className: 'f10-form-grid' },
        renderEnvField('f9', 'javaHome', 'JDK 8 目录 (JAVA_HOME)', '填写包含 bin\\java.exe 的 JDK 8 目录', { required: true }),
        renderEnvField('f9', 'mavenBin', 'Maven 可执行文件 (mvn.bat / mvn.cmd)', '填写脚本路径或 PATH 中的 Maven 命令', { required: true }),
        renderEnvField('f9', 'mavenSettings', '全局 Maven settings.xml（可选）', '留空使用 Maven 默认配置', { required: false }),
        renderEnvField('f9', 'jrebelJar', 'JRebel Agent 文件（可选）', '填写匹配 JDK 的 DLL 或发行包中的 jrebel.jar', { required: false }))
      const feEnvBody = h('div', { className: 'f10-form-grid' },
        renderEnvField('frontend', 'pnpmBin', 'pnpm 命令 (pnpm.cmd)', '留空从 PATH 探测 pnpm.cmd', { required: false }),
        renderEnvField('frontend', 'npmBin', 'npm 命令 (npm.cmd)', '留空从 PATH 探测 npm.cmd', { required: false }),
        renderEnvField('frontend', 'yarnBin', 'yarn 命令 (yarn.cmd)', '留空从 PATH 探测 yarn.cmd', { required: false }))

      const keepRunningChecked = envDraft?.defaults?.keepRunningOnExit === true
      const envCards = [
        {
          id: 'defaults',
          title: '运行行为与通用偏好',
          hasIssue: resMap.defaults?.nodePath?.status === 'invalid',
          node: h('section', { key: 'defaults', className: 'f10-cfg-card' + (resMap.defaults?.nodePath?.status === 'invalid' ? ' f10-cfg-card--warn' : '') },
            h('div', { className: 'f10-cfg-card-head' },
              h('span', { className: 'f10-cfg-title' }, '运行行为与通用偏好'),
              h('span', { className: 'f10-cfg-sub' }, '退出 DSH 策略与默认端口')),
            h('div', { className: 'f10-form-grid' },
              h('div', {
                'data-env-key': 'defaults.keepRunningOnExit',
                className: 'f10-field f10-field--full' + (envFocusKey === 'defaults.keepRunningOnExit' ? ' f10-env-field--focus' : ''),
              },
                h('label', { className: 'f10-switch-row' },
                  h('span', { className: 'f10-switch-meta' },
                    h('span', { className: 'f10-switch-title' },
                      h('span', null, '退出 DSH 后保持项目运行'),
                      h('span', { className: 'f10-badge ' + (keepRunningChecked ? 'f10-badge--ok' : '') },
                        keepRunningChecked ? '保持后台运行' : '默认随 DSH 关闭')),
                    h('span', { className: 'f10-env-hint' },
                      '默认关闭：最后一个 DSH 退出时自动停止由本插件启动的服务。开启后，退出或重启 DSH 时保持服务继续运行（保存即生效，不会中断当前服务）。')),
                  h('input', {
                    type: 'checkbox',
                    role: 'switch',
                    className: 'f10-switch',
                    checked: keepRunningChecked,
                    disabled: envLoading || envSaving,
                    onChange: event => updateEnvDraft('defaults', 'keepRunningOnExit', event.target.checked),
                  }))),
              renderEnvField('defaults', 'nodePath', '后台运行用 Node.js（22 及以上）', '留空自动探测独立 node.exe', { required: false }),
              resMap.defaults?.nodePath?.status === 'missing'
                ? h('div', {
                  className: 'f10-field--full f10-env-hint' + (keepRunningChecked ? ' f10-env-hint--warn' : ''),
                }, (keepRunningChecked ? '仅本次 DSH 有效。' : '如需开启退出后保持运行：') + resMap.defaults.nodePath.message) : null,
              field('默认断点调试端口', h('input', {
                type: 'number',
                min: 1,
                max: 65535,
                disabled: envLoading || envSaving,
                value: envDraft?.defaults?.debugPort ?? 5005,
                onChange: event => updateEnvDraft('defaults', 'debugPort', event.target.value),
              })))),
        },
        {
          id: 'f10',
          title: 'F10 运行与调试环境（Gradle / JDK 21）',
          hasIssue: sectionHasIssue('f10'),
          body: f10EnvBody,
          node: h('section', {
            key: 'f10',
            className: 'f10-cfg-card' + (sectionHasIssue('f10') ? ' f10-cfg-card--warn' : ''),
          },
          h('div', { className: 'f10-cfg-card-head' },
            h('span', { className: 'f10-cfg-title' }, 'F10 运行与调试环境（Gradle / JDK 21）'),
            h('span', { className: 'f10-cfg-sub' }, '不注入 JAVA_HOME')),
          f10EnvBody),
        },
        {
          id: 'f9',
          title: 'F9 运行环境（JDK 8 / Maven / JRebel）',
          hasIssue: sectionHasIssue('f9'),
          body: f9EnvBody,
          node: h('section', {
            key: 'f9',
            className: 'f10-cfg-card' + (sectionHasIssue('f9') ? ' f10-cfg-card--warn' : ''),
          },
          h('div', { className: 'f10-cfg-card-head' },
            h('span', { className: 'f10-cfg-title' }, 'F9 运行环境（JDK 8 / Maven / JRebel）'),
            h('span', { className: 'f10-cfg-sub' }, '项目组或单应用可单独覆写')),
          f9EnvBody),
        },
        {
          id: 'frontend',
          title: 'Web 前端环境（Node 包管理器）',
          hasIssue: sectionHasIssue('frontend'),
          body: feEnvBody,
          node: h('section', {
            key: 'frontend',
            className: 'f10-cfg-card' + (sectionHasIssue('frontend') ? ' f10-cfg-card--warn' : ''),
          },
          h('div', { className: 'f10-cfg-card-head' },
            h('span', { className: 'f10-cfg-title' }, 'Web 前端环境（Node 包管理器）'),
            h('span', { className: 'f10-cfg-sub' }, '留空优先自动查找系统 PATH')),
          feEnvBody),
        },
      ]
      // 缺失或错误卡片置顶，当前工作区不含的干净技术栈折叠收纳
      const orderedCards = [
        ...envCards.filter(c => c.hasIssue),
        ...envCards.filter(c => !c.hasIssue && (!anyProjectsLoaded || c.id === 'defaults' || detectedStacks[c.id])),
        ...envCards.filter(c => !c.hasIssue && anyProjectsLoaded && c.id !== 'defaults' && !detectedStacks[c.id]),
      ].map(wrapEnvCard)

      const scanCandidates = envScanResult ? [
        ...(envScanResult.f10Gradle || []).map(item => ({
          key: `f10.gradleLauncher:${item.path}`,
          section: 'f10',
          fieldKey: 'gradleLauncher',
          badge: 'F10 Gradle',
          path: item.path,
          extra: item.deducedJavaHome ? `配套 JDK ${item.deducedJavaVersion || 21}: ${item.deducedJavaHome}` : (item.sourceHint || ''),
        })),
        ...(envScanResult.f10Java21 || []).map(item => ({
          key: `f10.javaHome:${item.path}`,
          section: 'f10',
          fieldKey: 'javaHome',
          badge: `JDK ${item.version || 21}`,
          path: item.path,
          extra: item.hasJdb ? '含 jdb/jstack 调试器' : '',
        })),
        ...(envScanResult.f9Java8 || []).map(item => ({
          key: `f9.javaHome:${item.path}`,
          section: 'f9',
          fieldKey: 'javaHome',
          badge: `JDK ${item.version || 8}`,
          path: item.path,
          extra: '',
        })),
        ...(envScanResult.f9Maven || []).map(item => ({
          key: `f9.mavenBin:${item.path}`,
          section: 'f9',
          fieldKey: 'mavenBin',
          badge: 'F9 Maven',
          path: item.path,
          extra: '',
        })),
        ...(envScanResult.f9Jrebel || []).map(item => ({
          key: `f9.jrebelJar:${item.path}`,
          section: 'f9',
          fieldKey: 'jrebelJar',
          badge: 'JRebel',
          path: item.path,
          extra: item.sourceHint || '',
        })),
      ] : []

      const hasQuickFixCandidate = Boolean(
        envScanResult && (
          (missingByKey.has('f10.gradleLauncher') && envScanResult.f10Gradle?.length)
          || (missingByKey.has('f10.javaHome') && (envScanResult.f10Gradle?.[0]?.deducedJavaHome || envScanResult.f10Java21?.length))
          || (missingByKey.has('f9.javaHome') && envScanResult.f9Java8?.length)
          || (missingByKey.has('f9.mavenBin') && envScanResult.f9Maven?.length)
        ),
      )

      return h('div', {
        className: 'f10-modal-backdrop',
        onClick: event => { if (event.target === event.currentTarget) setModalMode('') },
      },
      h('div', { className: 'f10-modal f10-modal--wide', role: 'dialog', 'aria-label': '全局配置' },
        h('div', { className: 'f10-modal-head' },
          h('h3', null, '全局配置'),
          h('button', { type: 'button', className: 'f10-btn f10-btn--sm', onClick: () => setModalMode('') }, icon('close'), '关闭')),
        h('div', { className: 'f10-modal-body', ref: envBodyRef },
          missingItems.length > 0 ? h('div', { className: 'f10-env-alert', role: 'status' },
            h('div', { className: 'f10-env-alert-title' },
              h('span', null, `当前工作区有 ${missingItems.length} 项所需运行环境未探测到（已置顶标黄）：`),
              h('button', {
                type: 'button',
                className: 'f10-btn f10-btn--sm f10-btn--primary',
                disabled: envLoading || envSaving || envScanning,
                title: '仅扫描当前机器盘符根目录 1-2 层工具目录，不修改系统环境变量',
                onClick: () => { void scanGlobalEnvironment() },
              }, icon('search'), envScanning ? '正在浅层扫描…' : '一键扫描本机工具目录')),
            missingItems.map(item => h('div', { key: item.key, className: 'f10-env-alert-row' },
              h('div', { style: { minWidth: 0, flex: 1 } },
                h('strong', null, item.label),
                item.apps?.length ? h('span', { style: { color: 'var(--f10-faint)', marginLeft: '6px' } },
                  `影响工程：${item.apps.slice(0, 3).join('、')}${item.apps.length > 3 ? ` 等 ${item.apps.length} 个` : ''}`) : null),
              h('button', {
                type: 'button',
                className: 'f10-btn f10-btn--sm f10-btn--primary',
                onClick: () => focusEnvField(item.key),
              }, '定位填写'))))
            : (!envLoading && envData ? h('div', { className: 'f10-notice f10-notice--ok' },
              '当前工作区所需本机环境已全部自动探测就绪，留空即可自动使用；如需指定其它版本可在此覆写。') : null),
          scanCandidates.length > 0 ? h('div', { className: 'f10-env-scan', role: 'region', 'aria-label': '本机浅层扫描结果' },
            h('div', { className: 'f10-env-scan-title' },
              h('span', null, `已扫描 ${(envScanResult.scannedRoots || []).join('、')} 根下浅层目录（耗时 ${envScanResult.durationMs || 0}ms），发现 ${scanCandidates.length} 项候选：`),
              hasQuickFixCandidate ? h('button', {
                type: 'button',
                className: 'f10-btn f10-btn--sm f10-btn--primary',
                disabled: envSaving || envScanning,
                onClick: () => applyRecommendedScan(true),
              }, icon('bolt'), '一键填入缺失项并保存') : null),
            scanCandidates.map(cand => {
              const alreadySet = (envDraft?.[cand.section]?.[cand.fieldKey] || '') === cand.path
              return h('div', { key: cand.key, className: 'f10-env-alert-row' },
                h('div', { style: { minWidth: 0, flex: 1, display: 'flex', flexDirection: 'column', gap: '2px' } },
                  h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' } },
                    h('span', { className: 'f10-badge f10-badge--accent' }, cand.badge),
                    h('span', { style: { fontFamily: 'Consolas, monospace', wordBreak: 'break-all' } }, cand.path)),
                  cand.extra ? h('span', { className: 'f10-env-hint' }, cand.extra) : null),
                h('button', {
                  type: 'button',
                  className: 'f10-btn f10-btn--sm' + (alreadySet ? '' : ' f10-btn--primary'),
                  disabled: envSaving || envScanning || alreadySet,
                  onClick: () => {
                    updateEnvDraft(cand.section, cand.fieldKey, cand.path)
                    focusEnvField(`${cand.section}.${cand.fieldKey}`)
                  },
                }, alreadySet ? '已填入' : '填入'))
            })) : null,
          h('div', { className: 'f10-notice f10-notice--info' },
            h('span', null, '规则：留空即走本机自动探测；F10 启动直接执行指定脚本，绝不修改或注入系统默认的 JDK 8 JAVA_HOME。' + (envData?.storePath ? ` 配置文件：${envData.storePath}` : ''))),
          envNotice ? h('div', {
            className: 'f10-notice ' + (envNotice.type === 'error' ? 'f10-notice--error' : 'f10-notice--ok'),
            role: envNotice.type === 'error' ? 'alert' : 'status',
          }, envNotice.text) : null,
          envLoading && !envDraft ? h('div', { style: { padding: '16px', color: 'var(--f10-faint)' } }, '正在探测本机环境…')
            : h('div', { style: { display: 'flex', flexDirection: 'column', gap: '10px' } }, orderedCards)),
        h('div', { className: 'f10-modal-foot' },
          h('button', {
            type: 'button',
            className: 'f10-btn',
            disabled: envLoading || envSaving || envScanning,
            title: '仅扫描当前机器盘符根目录 1-2 层工具目录，不修改系统环境变量',
            onClick: () => { void scanGlobalEnvironment() },
          }, icon('search'), envScanning ? '浅层扫描中…' : '扫描本机目录'),
          h('button', {
            type: 'button',
            className: 'f10-btn',
            disabled: envLoading || envSaving || envScanning,
            onClick: () => { void loadGlobalSettings(true) },
          }, icon('refresh'), envLoading ? '探测中…' : '重新探测'),
          h('button', {
            type: 'button',
            className: 'f10-btn',
            onClick: () => setModalMode(''),
          }, '关闭'),
          h('button', {
            type: 'button',
            className: 'f10-btn f10-btn--primary',
            disabled: envLoading || envSaving || envScanning || !envDraft,
            onClick: () => { void saveGlobalSettings() },
          }, icon('save'), envSaving ? '校验保存中…' : '保存并生效'))))
    }
