    const emptyLogs = createPartition()

    function LogView({ runtimeStore, project, visible, busy, act, setActionError }) {
      const isFe = project.framework === 'frontend'
      const runtime = usePartition(visible ? runtimeStore.logs(project.directory, isFe ? 'frontend' : 'backend') : emptyLogs)
      const [search, setSearch] = useState('')
      const [logView, setLogView] = useState(() => {
        const saved = readPrefs().logView
        return LOG_VIEWS.some(([key]) => key === saved) ? saved : 'app'
      })
      const [errorsOnly, setErrorsOnly] = useState(false)
      const [follow, setFollow] = useState(true)
      const consoleRef = useRef(null)

      const logs = runtime?.logs || []
      const currentLogView = isFe ? 'all' : logView
      const filterErrors = currentLogView !== 'gc' && errorsOnly
      const filterText = search.trim().toLowerCase()
      const { lines: visibleLogs, lastIndex } = useMemo(() => filterLogs(logs, currentLogView, filterErrors, filterText),
        [logs, currentLogView, filterErrors, filterText])
      // readLogs 的游标为「日志流 ID:累计行数」。缓存淘汰旧行时，最后一条可见日志的序号不变。
      const logEnd = Number(runtime?.logCursor?.split(':').at(-1))
      const visibleEnd = Number.isFinite(logEnd) ? logEnd - logs.length + lastIndex : lastIndex

      useEffect(() => {
        if (follow && visibleLogs.length && consoleRef.current) consoleRef.current.scrollTop = consoleRef.current.scrollHeight
      }, [visibleEnd, visibleLogs.at(-1), follow, filterText, filterErrors, currentLogView, visible])

      if (!visible) return null
      return h('div', { className: 'f10-body' },
        h('div', { className: 'f10-log-tools' },
          !isFe ? h('div', { className: 'f10-pills', role: 'group', 'aria-label': '日志分类' },
            LOG_VIEWS.map(([key, label]) => h('button', {
              key, type: 'button', className: 'f10-pill', 'aria-pressed': logView === key ? 'true' : 'false',
              onClick: () => { setLogView(key); writePrefs({ logView: key }) },
            }, label))) : null,
          h('div', { className: 'f10-search f10-log-search' },
            icon('search'),
            h('input', {
              type: 'search', 'aria-label': '搜索日志', placeholder: '搜索运行日志…',
              value: search, onChange: event => setSearch(event.target.value),
            })),
          currentLogView !== 'gc' ? h('label', { className: 'f10-toggle' },
            h('input', { type: 'checkbox', checked: errorsOnly, onChange: event => setErrorsOnly(event.target.checked) }), '只看错误') : null,
          h('label', { className: 'f10-toggle' },
            h('input', { type: 'checkbox', checked: follow, onChange: event => setFollow(event.target.checked) }), '跟随滚动'),
          h('button', {
            type: 'button', className: 'f10-btn f10-btn--sm', disabled: !logs.length || busy, title: '清空当前应用的全部日志，含筛选隐藏的内容',
            onClick: () => { void act('clear-logs', { target: isFe ? 'frontend' : 'backend' }) },
          }, icon('trash'), '清空'),
          h('button', {
            type: 'button', className: 'f10-btn f10-btn--sm', disabled: !visibleLogs.length,
            onClick: async () => {
              try { await navigator.clipboard.writeText(visibleLogs.join('\n')) }
              catch { setActionError('无法写入剪贴板，可以选中日志手动复制。') }
            },
          }, icon('copy'), '复制'),
          h('span', { className: 'f10-count' }, `${visibleLogs.length} / ${logs.length} 行`)),
        h('div', { className: 'f10-console', ref: consoleRef, role: 'region', 'aria-label': '运行日志', tabIndex: 0 },
          visibleLogs.length ? visibleLogs.map((line, index) => h('div', {
            key: index,
            className: 'f10-log-line ' + (isError(line) ? 'f10-log-error' : /\bWARN(?:ING)?\b/.test(line) ? 'f10-log-warn'
              : /^\[(?:F10|F9|前端)(?:\s[^\]]+)?\]/.test(line) ? 'f10-log-accent' : ''),
          }, line)) : h('span', { className: 'f10-empty' }, logs.length ? '没有匹配的日志。' : '启动后，实时控制台输出会显示在这里。')))
    }
