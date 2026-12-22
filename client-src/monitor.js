    let nextMonitorId = 0

    function useMonitor(runtimeStore, scanEnabled, modalMode, setModalMode) {
      const { sessionId, workspace } = runtimeStore
      const requests = useRequests(runtimeStore)
      const ports = useMemo(() => ({
        data: createPartition({ ports: [] }), loading: createPartition(false),
        conflicts: createPartition([]), notice: createPartition(),
      }), [runtimeStore])
      const [initialTab, setInitialTab] = useState('')
      const [portRefreshNonce, setPortRefreshNonce] = useState(0)
      const [pendingKillPort, setPendingKillPort] = useState(null)
      const [killPortBusy, setKillPortBusy] = useState(false)
      const lastPortRefresh = useRef(0)
      const monitorModalOpen = modalMode === 'monitor'
      const shouldScanPorts = scanEnabled || monitorModalOpen

      async function loadPortScan(force = false) {
        const request = requests.start('ports')
        ports.loading.set(true)
        try {
          const query = new URLSearchParams({ session: sessionId, workspace })
          if (force) query.set('refresh', '1')
          const res = await json('/system/ports?' + query, { signal: request.signal })
          if (!request.current() || !res) return null
          ports.data.set(res)
          ports.conflicts.set((res.ports || []).filter(p => p.state === 'conflict'))
          return res
        } catch {
          return null
        } finally {
          if (request.current()) ports.loading.set(false)
        }
      }

      useEffect(() => {
        if (!shouldScanPorts) return
        let timer
        let stopped = false
        let forceScan = monitorModalOpen || portRefreshNonce !== lastPortRefresh.current
        lastPortRefresh.current = portRefreshNonce
        async function pollPorts() {
          await loadPortScan(forceScan)
          forceScan = false
          if (!stopped && monitorModalOpen) {
            timer = setTimeout(pollPorts, 6000)
          }
        }
        void pollPorts()
        return () => {
          stopped = true
          requests.cancel('ports')
          clearTimeout(timer)
        }
      }, [sessionId, workspace, monitorModalOpen, portRefreshNonce, shouldScanPorts])

      function openMonitorModal(preferredTab = '') {
        ports.notice.set(null)
        setInitialTab(preferredTab)
        setModalMode('monitor')
      }
      return { ports, loadPortScan, initialTab, openMonitorModal, refreshPorts: () => setPortRefreshNonce(n => n + 1),
        pendingKillPort, setPendingKillPort, killPortBusy, setKillPortBusy }
    }

    function useConflicts(monitor) {
      const conflicts = usePartition(monitor.ports.conflicts)
      return useMemo(() => new Map(conflicts.map(item => [item.port, item])), [conflicts])
    }

    function renderMemoryAdvice(memFreeBytes, { memoryAdvice, adviceFields, busy, pendingSelection, fillJvmMemoryAdvice }) {
      const memoryAvailable = Number.isFinite(memFreeBytes)
      const enoughMemory = memoryAvailable && memFreeBytes >= memoryAdvice?.minFreeMb * (1024 ** 2)
      return h('div', { className: 'f10-notice' },
        h('span', null, memoryAdvice.reason === 'heap-oom'
          ? '当前 Java 进程报告堆内存不足。'
          : '启动时发生 ' + memoryAdvice.fullGcCount + ' 次'
            + (memoryAdvice.reason === 'metaspace-gc' ? '类加载引起的全量回收' : '堆内存全量回收')
            + '，累计暂停 ' + (memoryAdvice.pauseMs / 1000).toFixed(1) + ' 秒。'),
        enoughMemory ? h('button', {
          type: 'button', className: 'f10-btn f10-btn--sm',
          title: adviceFields.map(field => field.label + ' ' + memoryAdvice.options[field.key]).join('，'),
          disabled: busy || pendingSelection,
          onClick: () => fillJvmMemoryAdvice(adviceFields, memoryAdvice.options),
        }, '填入建议值') : memoryAvailable ? h('span', null,
          '本机当前可用 ' + (formatMemGb(memFreeBytes) || '0 GB') + '，这组配置建议至少保留 '
            + formatMemGb(memoryAdvice.minFreeMb * (1024 ** 2)) + ' 可用内存。') : null)
    }

    function useMonitorSummary(runtimeStore, monitor, advice = null) {
      const { projects } = useProjectTree(runtimeStore)
      const sample = usePartition(advice ? runtimeStore.availableMemory : runtimeStore.metrics)
      const systemMetrics = sample?.systemMetrics
      const portScanData = usePartition(monitor.ports.data)
      const allScannedPorts = portScanData?.ports || []
      const conflictPorts = allScannedPorts.filter(p => p.state === 'conflict')
      const usedPorts = allScannedPorts.filter(p => p.state === 'managed' || p.state === 'managed_debug')
      const idlePorts = allScannedPorts.filter(p => p.state === 'idle')
      const activeOrFailed = useMemo(() => projects.filter(p => p.runtime?.active || p.runtime?.status === 'failed'), [projects])
      const activeServiceCount = activeOrFailed.filter(p => p.runtime?.active).length
      const failedServiceCount = activeOrFailed.length - activeServiceCount

      const cpuPct = Math.max(0, Math.min(100, Number(systemMetrics?.cpuPercent ?? 0)))
      const memPct = Math.max(0, Math.min(100, Number(systemMetrics?.memPercent ?? 0)))
      const cpuTone = cpuPct >= 90 ? 'bad' : cpuPct >= 80 ? 'warn' : 'ok'
      const memTone = memPct >= 95 ? 'bad' : memPct >= 85 ? 'warn' : 'ok'
      const cpuDetail = systemMetrics?.cpuCores ? `${systemMetrics.cpuCores} 核` : ''
      const memUsedLabel = formatMemGb(systemMetrics?.memUsedBytes)
      const memTotalLabel = formatMemGb(systemMetrics?.memTotalBytes)
      const memDetail = memUsedLabel && memTotalLabel ? `${memUsedLabel} / ${memTotalLabel}` : ''
      const resourceSummaryTitle = `本机资源：CPU ${cpuPct}%${cpuDetail ? ` (${cpuDetail})` : ''} · 内存 ${memPct}%${memDetail ? ` (${memDetail})` : ''}`
      return { sample, portScanData, allScannedPorts, conflictPorts, usedPorts, idlePorts,
        activeOrFailed, activeServiceCount, failedServiceCount, cpuPct, memPct, cpuTone, memTone,
        cpuDetail, memDetail, resourceSummaryTitle }
    }

    function MonitorBar({ runtimeStore, monitor, compact = false, advice = null }) {
      const { openMonitorModal } = monitor
      const { sample, resourceSummaryTitle, cpuTone, cpuPct, memTone, memPct, conflictPorts, usedPorts,
        activeOrFailed, activeServiceCount, failedServiceCount } = useMonitorSummary(runtimeStore, monitor, advice)
      if (advice) return renderMemoryAdvice(sample, advice)
      if (compact) return h('button', {
        type: 'button',
        className: 'f10-btn',
        title: `${resourceSummaryTitle}，点击打开运行监控与端口排查`,
        onClick: () => openMonitorModal(),
      }, '监控',
      conflictPorts.length > 0
        ? h('span', { className: 'f10-badge f10-badge--warn' }, `${conflictPorts.length}冲突`)
        : null)
      return h('footer', { className: 'f10-mon', 'aria-label': '运行资源与端口摘要' },
        h('div', {
          className: 'f10-mon-res f10-tabular',
          title: `${resourceSummaryTitle}，点击右侧查看详细监控与端口排查`,
        },
        h('span', {
          className: 'f10-mon-pill' + (cpuTone === 'bad' ? ' f10-mon-pill--bad' : cpuTone === 'warn' ? ' f10-mon-pill--warn' : ''),
        }, cpuTone === 'ok' ? `CPU ${cpuPct}%` : `CPU ${cpuPct}% 高`),
        h('span', {
          className: 'f10-mon-pill' + (memTone === 'bad' ? ' f10-mon-pill--bad' : memTone === 'warn' ? ' f10-mon-pill--warn' : ''),
        }, memTone === 'ok' ? `内存 ${memPct}%` : `内存 ${memPct}% 高`)),
        h('button', {
          type: 'button',
          className: 'f10-mon-trigger' + (conflictPorts.length ? ' f10-mon-trigger--warn' : ''),
          title: '打开运行监控与端口排查面板',
          onClick: () => openMonitorModal(),
        }, conflictPorts.length
          ? `端口冲突 (${conflictPorts.length})`
          : (activeOrFailed.length || usedPorts.length)
            ? `监控 (${activeServiceCount}运·${usedPorts.length}占${failedServiceCount ? `·${failedServiceCount}失败` : ''})`
            : '端口排查'))
    }

    function MonitorModal({ runtimeStore, monitor, project, selectApp, actions, liveStatus, announceLive, setModalMode }) {
      const { act, busy } = actions
      const { loadPortScan, setPendingKillPort, killPortBusy } = monitor
      const { projectByDir } = runtimeStore.getTree()
      const { portScanData, allScannedPorts, conflictPorts, usedPorts, idlePorts, activeOrFailed,
        activeServiceCount, failedServiceCount, cpuPct, memPct, cpuTone, memTone, cpuDetail, memDetail } =
        useMonitorSummary(runtimeStore, monitor)
      const portScanLoading = usePartition(monitor.ports.loading)
      const monitorNotice = usePartition(monitor.ports.notice)
      const [monitorTab, setMonitorTab] = useState(monitor.initialTab
        || (conflictPorts.length ? 'ports' : (activeOrFailed.length ? 'active' : 'ports')))
      const [monitorSearch, setMonitorSearch] = useState('')
      const [monitorId] = useState(() => 'f10-monitor-' + ++nextMonitorId)
      const monitorDialogRef = useRef(null)
      const monTabRefs = useRef({})
      useEffect(() => {
        const dialog = monitorDialogRef.current
        if (dialog && !dialog.open) dialog.showModal()
      }, [])

      const closeMonitorModal = useMemo(() => () => {
        monitorDialogRef.current?.close()
        setModalMode('')
      }, [setModalMode])

      const activeRows = useMemo(() => activeOrFailed.map(app => {
        const rt = app.runtime || {}
        const isAct = Boolean(rt.active)
        const curStage = (rt.stages || []).find(s => s.status === 'running') || (rt.stages || []).find(s => s.status === 'failed')
        return h('div', {
          key: app.directory,
          className: 'f10-mon-row',
          'data-selected': project?.directory === app.directory ? 'true' : 'false',
        },
        h('button', {
          type: 'button',
          className: 'f10-mon-row-main',
          onClick: () => {
            closeMonitorModal()
            selectApp(app, 'logs')
          },
        },
        h('span', { className: 'f10-dot', 'data-state': rt.status }),
        h('span', { className: 'f10-badge ' + frameworkBadgeClass(app.framework) }, frameworkLabels[app.framework] || 'F10'),
        h('span', { style: { minWidth: 0, flex: '1 1 auto' } },
          h('span', { style: { display: 'flex', alignItems: 'center', gap: '6px' } },
            h('span', { style: { fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, app.name),
            h('span', { className: 'f10-tabular', style: { fontFamily: 'Consolas,monospace', fontSize: '11.5px', color: 'var(--f10-faint)', flex: 'none' } }, `:${app.port ?? '?'}`)),
          curStage ? h('span', { style: { display: 'block', fontSize: '11.5px', color: 'var(--f10-faint)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
            curStage.label) : null)),
        h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px', flex: 'none' } },
          h(ElapsedTimer, { clock: runtimeStore.clock, runtime: rt, display: nowMs => {
            const elMs = getRunElapsedMs(rt, nowMs)
            const elText = formatDurationLabel(elMs)
            const slowWarn = (rt.status === 'starting' || rt.status === 'waiting-debugger')
              && rt.lastTiming?.lastDurationMs && elMs !== null && elMs > rt.lastTiming.lastDurationMs
            return elText ? h('span', {
              className: 'f10-tabular',
              style: {
                font: '600 11.5px Consolas,monospace',
                color: slowWarn ? 'var(--f10-warn)' : rt.status === 'failed' ? 'var(--f10-bad)' : rt.status === 'running' ? 'var(--f10-ok)' : 'var(--f10-accent)',
              },
            }, elText) : null
          } }),
          h('button', {
            type: 'button',
            className: 'f10-btn f10-btn--sm ' + (isAct ? 'f10-btn--danger' : 'f10-btn--primary'),
            'aria-label': `${isAct ? '停止' : '重试启动'} ${app.name}`,
            disabled: busy || rt.status === 'stopping',
            onClick: () => {
              if (!isAct) closeMonitorModal()
              void act(isAct ? 'stop' : 'start', { project: app, openLogs: !isAct })
            },
          }, isAct ? '停止' : '启动')))
      }), [activeOrFailed, project, runtimeStore, selectApp, closeMonitorModal, act, busy])

      const needle = monitorSearch.trim().toLowerCase()
      const matchPortItem = p => {
        if (!needle) return true
        const roleText = p.role === 'debug' ? '调试 debug' : p.role === 'frontend' ? '前端 frontend' : '应用 backend'
        const hay = [
          `:${p.port}`,
          String(p.port || ''),
          p.projectName || '',
          p.conflictProcess || '',
          p.conflictPid ? `pid ${p.conflictPid}` : '',
          roleText,
        ].join(' ').toLowerCase()
        return hay.includes(needle)
      }
      const filteredConflicts = conflictPorts.filter(matchPortItem)
      const filteredUsed = usedPorts.filter(matchPortItem)
      const filteredIdle = idlePorts.filter(matchPortItem)
      const tabOrder = ['ports', 'active']
      const monitorPanelProps = tab => ({
        role: 'tabpanel',
        id: monitorId + '-' + tab + '-panel',
        'aria-labelledby': monitorId + '-' + tab + '-tab',
      })
      const onTabKeyDown = (event, idx) => {
        let nextIdx = -1
        if (event.key === 'ArrowRight') nextIdx = (idx + 1) % tabOrder.length
        else if (event.key === 'ArrowLeft') nextIdx = (idx - 1 + tabOrder.length) % tabOrder.length
        else if (event.key === 'Home') nextIdx = 0
        else if (event.key === 'End') nextIdx = tabOrder.length - 1
        if (nextIdx >= 0) {
          event.preventDefault()
          const nextId = tabOrder[nextIdx]
          setMonitorTab(nextId)
          monTabRefs.current[nextId]?.focus()
        }
      }
      const renderPortRow = (p, isIdle = false) => {
        const projObj = projectByDir.get(p.projectDirectory)
        const roleLabel = p.role === 'debug' ? '调试' : p.role === 'frontend' ? '前端' : '应用'
        return h('div', { key: `${isIdle ? 'idle' : 'used'}-${p.port}`, className: 'f10-mon-row' },
          h('button', {
            type: 'button',
            className: 'f10-mon-row-main',
            disabled: !projObj,
            onClick: () => {
              if (projObj) {
                closeMonitorModal()
                selectApp(projObj, 'logs')
              }
            },
          },
          h('span', { className: 'f10-tabular', style: { font: '700 12px Consolas,monospace', minWidth: '48px' } }, `:${p.port}`),
          h('span', { className: 'f10-badge' }, roleLabel),
          h('span', { style: { fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, p.projectName || (isIdle ? '项目' : '服务')),
          p.sharedCount > 1 ? h('span', { className: 'f10-badge' }, `等 ${p.sharedCount} 个工程共用`) : null),
          isIdle
            ? h('span', { style: { fontSize: '11.5px', color: 'var(--f10-faint)', flex: 'none' } }, '空闲')
            : h('span', {
              style: {
                fontSize: '11.5px',
                fontWeight: 600,
                color: p.state === 'managed_debug' ? 'var(--f10-accent)' : 'var(--f10-ok)',
                flex: 'none',
              },
            }, p.state === 'managed_debug' ? '● 调试' : '● 运行'))
      }

      const cpuColor = cpuTone === 'bad' ? 'var(--f10-bad)' : cpuTone === 'warn' ? 'var(--f10-warn)' : 'var(--f10-accent)'
      const memColor = memTone === 'bad' ? 'var(--f10-bad)' : memTone === 'warn' ? 'var(--f10-warn)' : 'var(--f10-accent)'

      return h('dialog', {
        ref: monitorDialogRef,
        className: 'f10-modal f10-modal--wide f10-monitor-dialog',
        role: 'dialog',
        'aria-label': '运行监控与端口排查',
        'aria-modal': 'true',
        onClose: () => setModalMode(current => current === 'monitor' ? '' : current),
        onClick: event => { if (event.target === event.currentTarget) closeMonitorModal() },
      },
        liveStatus,
        h('div', { className: 'f10-modal-head' },
          h('h3', null, '运行监控与端口排查'),
          h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px' } },
            h('button', {
              type: 'button',
              className: 'f10-btn f10-btn--sm',
              disabled: portScanLoading,
              onClick: () => {
                void loadPortScan(true).then(res => {
                  if (res) announceLive(`端口排查完成，发现 ${res.summary?.conflictCount || 0} 处冲突`)
                })
              },
            }, icon('refresh'), portScanLoading ? '排查中…' : '刷新排查'),
            h('button', { type: 'button', className: 'f10-btn f10-btn--sm', autoFocus: true, onClick: closeMonitorModal }, icon('close'), '关闭'))),
        h('div', { className: 'f10-modal-body' },
          monitorNotice ? h('div', {
            className: 'f10-notice ' + (
              monitorNotice.type === 'error' ? 'f10-notice--error'
                : monitorNotice.type === 'ok' ? 'f10-notice--ok' : 'f10-notice--info'
            ),
            role: monitorNotice.type === 'error' ? 'alert' : 'status',
          }, monitorNotice.text) : null,

          h('div', { className: 'f10-mon-metrics', role: 'region', 'aria-label': '本机资源概览' },
            h('div', { className: 'f10-mon-metric-card' },
              h('div', { className: 'f10-mon-metric-head' },
                h('span', { style: { fontWeight: 600 } }, 'CPU 使用率', cpuDetail ? h('span', { style: { color: 'var(--f10-faint)', fontWeight: 400, marginLeft: '6px' } }, cpuDetail) : null),
                h('strong', { className: 'f10-tabular', style: { color: cpuColor } }, `${cpuPct}%`)),
              h('progress', {
                className: 'f10-res-meter',
                'aria-label': '本机 CPU 使用率',
                value: cpuPct,
                max: 100,
                style: { '--meter-color': cpuColor },
              })),
            h('div', { className: 'f10-mon-metric-card' },
              h('div', { className: 'f10-mon-metric-head' },
                h('span', { style: { fontWeight: 600 } }, '内存使用率', memDetail ? h('span', { style: { color: 'var(--f10-faint)', fontWeight: 400, marginLeft: '6px' } }, memDetail) : null),
                h('strong', { className: 'f10-tabular', style: { color: memColor } }, `${memPct}%`)),
              h('progress', {
                className: 'f10-res-meter',
                'aria-label': '本机内存使用率',
                value: memPct,
                max: 100,
                style: { '--meter-color': memColor },
              }))),

          h('div', { className: 'f10-mon-toolbar' },
            h('div', { className: 'f10-mon-tabs', role: 'tablist', 'aria-label': '监控视图' },
              h('button', {
                ref: el => { monTabRefs.current.ports = el },
                type: 'button',
                role: 'tab',
                className: 'f10-mon-tab',
                id: monitorId + '-ports-tab',
                'aria-controls': monitorId + '-ports-panel',
                tabIndex: monitorTab === 'ports' ? 0 : -1,
                'aria-selected': monitorTab === 'ports' ? 'true' : 'false',
                onClick: () => setMonitorTab('ports'),
                onKeyDown: event => onTabKeyDown(event, 0),
              }, '端口排查', h('span', {
                className: 'f10-tabular',
                style: { color: conflictPorts.length ? 'var(--f10-warn)' : 'var(--f10-faint)' },
              }, conflictPorts.length ? `(${conflictPorts.length}冲突)` : `(${usedPorts.length}占 / ${allScannedPorts.length})`)),
              h('button', {
                ref: el => { monTabRefs.current.active = el },
                type: 'button',
                role: 'tab',
                className: 'f10-mon-tab',
                id: monitorId + '-active-tab',
                'aria-controls': monitorId + '-active-panel',
                tabIndex: monitorTab === 'active' ? 0 : -1,
                'aria-selected': monitorTab === 'active' ? 'true' : 'false',
                onClick: () => setMonitorTab('active'),
                onKeyDown: event => onTabKeyDown(event, 1),
              }, '服务状态', h('span', { className: 'f10-tabular', style: { color: 'var(--f10-accent)' } },
                `(${activeServiceCount} 运行${failedServiceCount ? ` · ${failedServiceCount} 失败` : ''})`))),
            monitorTab === 'ports' ? h('div', { className: 'f10-search', style: { width: 'min(260px, 100%)' } },
              icon('search'),
              h('input', {
                type: 'search',
                'aria-label': '搜索端口、工程或进程',
                placeholder: '搜端口、工程名、进程或 PID…',
                value: monitorSearch,
                onChange: event => setMonitorSearch(event.target.value),
              })) : null),

          h('div', { ...monitorPanelProps(monitorTab === 'ports' ? 'active' : 'ports'), hidden: true }),
          monitorTab === 'ports' ? h('div', { ...monitorPanelProps('ports'), tabIndex: 0, className: 'f10-mon-section', style: { gap: '10px' } },
            filteredConflicts.length ? h('div', { className: 'f10-mon-section' },
              h('div', { className: 'f10-mon-section-title' },
                h('span', { style: { color: 'var(--f10-warn)' } }, `端口冲突 (${filteredConflicts.length})`),
                h('span', { style: { fontWeight: 400 } }, '按端口号去重合并；如多工程共用同一端口请勿同时启动')),
              filteredConflicts.map(p => {
                const projObj = projectByDir.get(p.projectDirectory)
                return h('div', { key: `c-${p.port}`, className: 'f10-mon-row f10-mon-row--warn' },
                  h('div', { style: { minWidth: 0, flex: '1 1 auto', display: 'flex', flexDirection: 'column', gap: '3px' } },
                    h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' } },
                      h('span', { className: 'f10-tabular', style: { font: '700 12.5px Consolas,monospace', color: 'var(--f10-warn)' } }, `:${p.port}`),
                      h('span', { style: { fontWeight: 700, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, p.projectName || '工作区端口'),
                      p.sharedCount > 1 ? h('span', { className: 'f10-badge f10-badge--warn' }, `等 ${p.sharedCount} 个工程共用`) : null),
                    h('div', { style: { fontSize: '12px', color: 'var(--f10-warn)' } },
                      `外部占用：${p.conflictProcess} (PID ${p.conflictPid})`)),
                  h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px', flex: 'none' } },
                    projObj ? h('button', {
                      type: 'button',
                      className: 'f10-btn f10-btn--sm',
                      onClick: () => {
                        closeMonitorModal()
                        selectApp(projObj, 'logs')
                      },
                    }, '查看工程') : null,
                    h('button', {
                      type: 'button',
                      className: 'f10-btn f10-btn--sm f10-btn--danger',
                      disabled: killPortBusy,
                      'aria-label': `释放被 ${p.conflictProcess} 占用的端口 ${p.port}`,
                      onClick: () => setPendingKillPort(p),
                    }, '释放端口')))
              })) : null,

            filteredUsed.length ? h('div', { className: 'f10-mon-section' },
              h('div', { className: 'f10-mon-section-title' }, `工作台占用端口 (${filteredUsed.length})`),
              filteredUsed.map(p => renderPortRow(p, false))) : null,

            filteredIdle.length ? (needle
              ? h('div', { className: 'f10-mon-section' },
                h('div', { className: 'f10-mon-section-title' }, `空闲端口 (${filteredIdle.length})`),
                filteredIdle.map(p => renderPortRow(p, true)))
              : h('details', { className: 'f10-smooth-details', style: { border: '1px solid var(--f10-line)', borderRadius: '8px', background: 'var(--f10-surface)' } },
                h('summary', null, icon('chevron'), `查看其余 ${filteredIdle.length} 个空闲工作区端口`),
                h('div', { style: { padding: '6px 8px 8px', display: 'flex', flexDirection: 'column', gap: '5px', borderTop: '1px solid var(--f10-line)' } },
                  filteredIdle.map(p => renderPortRow(p, true))))) : null,

            (!filteredConflicts.length && !filteredUsed.length && !filteredIdle.length)
              ? h('div', { className: 'f10-empty', style: { padding: '16px', textAlign: 'center' } },
                needle ? '没有匹配的端口、工程或进程。' : '当前未扫描到工作区端口。') : null)
            : h('div', { ...monitorPanelProps('active'), tabIndex: 0, className: 'f10-mon-section' },
              activeRows.length ? activeRows : h('div', { className: 'f10-empty', style: { padding: '16px', textAlign: 'center' } },
                '当前无运行中或异常服务；在左侧列表启动项目后，可在此集中查看运行状态与耗时。'))),
        h('div', { className: 'f10-modal-foot', style: { justifyContent: 'space-between' } },
          h('span', { className: 'f10-tabular', style: { fontSize: '11.5px', color: 'var(--f10-faint)' } },
            `最近扫描 ${portScanData?.scannedAt ? formatIsoTime(portScanData.scannedAt) : '—'} · 共 ${allScannedPorts.length} 个工作区端口`),
          h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px' } },
            h('button', {
              type: 'button',
              className: 'f10-btn',
              disabled: portScanLoading,
              onClick: () => {
                void loadPortScan(true).then(res => {
                  if (res) announceLive(`端口排查完成，发现 ${res.summary?.conflictCount || 0} 处冲突`)
                })
              },
            }, icon('refresh'), portScanLoading ? '排查中…' : '刷新排查'),
            h('button', {
              type: 'button',
              className: 'f10-btn f10-btn--primary',
              onClick: closeMonitorModal,
            }, '关闭'))))
    }

    function KillPortDialog({ monitor, actions, announceLive }) {
      const { setActionError, showToast } = actions
      const { pendingKillPort, setPendingKillPort, killPortBusy, setKillPortBusy, loadPortScan } = monitor
      const setMonitorNotice = monitor.ports.notice.set
      const requests = useRequests(monitor.ports)
      const killDialogRef = useRef(null)
      useEffect(() => {
        const dlg = killDialogRef.current
        if (!dlg) return
        if (pendingKillPort && !dlg.open) {
          dlg.showModal()
        }
      }, [pendingKillPort])

      async function confirmKillExternalPort(item) {
        if (!item || killPortBusy) return
        const request = requests.start('kill')
        setKillPortBusy(true)
        try {
          const res = await json('/system/kill-port', {
            signal: request.signal,
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-F10-Action': '1' },
            body: JSON.stringify({ pid: item.conflictPid, port: item.port }),
          })
          if (!request.current()) return
          await loadPortScan(true)
          if (!request.current()) return
          if (res?.killed) {
            const msg = `已结束外部进程 ${res.processName || 'PID ' + item.conflictPid} 并释放端口 :${item.port}`
            announceLive(msg)
            setMonitorNotice({ type: 'ok', text: msg })
            showToast({ type: 'ok', title: `端口 :${item.port} 已释放`, message: msg })
          } else {
            const msg = res?.message || `端口 :${item.port} 已空闲`
            announceLive(msg)
            setMonitorNotice({ type: 'info', text: msg })
            showToast({ type: 'info', title: `端口 :${item.port} 已空闲`, message: msg })
          }
        } catch (error) {
          if (!request.current()) return
          setMonitorNotice({ type: 'error', text: error.message })
          setActionError(error.message)
        } finally {
          setKillPortBusy(false)
        }
      }

      return h('dialog', {
        ref: killDialogRef,
        className: 'f10-dlg',
        'aria-labelledby': 'f10-kill-dlg-title',
        onClose: event => {
          const dlg = event.currentTarget
          const rv = dlg.returnValue
          dlg.returnValue = ''
          const targetItem = pendingKillPort
          setPendingKillPort(null)
          if (rv === 'confirm' && targetItem) {
            void confirmKillExternalPort(targetItem)
          }
        },
      },
      h('form', { method: 'dialog', style: { padding: '16px', display: 'flex', flexDirection: 'column', gap: '12px' } },
        h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '10px' } },
          h('h1', { id: 'f10-kill-dlg-title', style: { margin: 0, fontSize: '14px', fontWeight: 700, color: 'var(--f10-bad)' } }, '确认释放外部占用端口？'),
          h('button', { type: 'submit', value: 'cancel', 'aria-label': '关闭确认弹窗', className: 'f10-mini-btn f10-mini-btn--ghost' }, '×')),
        h('p', { style: { margin: 0, fontSize: '12.5px', lineHeight: 1.55, color: 'var(--f10-faint)' } },
          pendingKillPort
            ? `即将结束外部进程 ${pendingKillPort.conflictProcess} (PID ${pendingKillPort.conflictPid}) 以释放本地端口 :${pendingKillPort.port}（对应工程「${pendingKillPort.projectName || '工作区项目'}」）。若该进程仍有未保存任务会被强制中断，请确认是否继续。`
            : ''),
        h('div', { style: { display: 'flex', justifyContent: 'flex-end', gap: '8px', paddingTop: '8px', borderTop: '1px solid var(--f10-line)' } },
          h('button', { type: 'submit', value: 'cancel', autoFocus: true, className: 'f10-btn f10-btn--sm' }, '取消'),
          h('button', { type: 'submit', value: 'confirm', className: 'f10-btn f10-btn--sm f10-btn--danger' }, '确认结束并释放'))))
    }
