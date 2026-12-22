    const JAVA_KEYWORDS = new Set([
      'package', 'import', 'public', 'private', 'protected', 'class', 'interface', 'enum', 'record',
      'extends', 'implements', 'static', 'final', 'abstract', 'synchronized', 'volatile', 'transient',
      'native', 'void', 'boolean', 'byte', 'short', 'int', 'long', 'char', 'float', 'double',
      'return', 'if', 'else', 'for', 'while', 'do', 'switch', 'case', 'default', 'break', 'continue',
      'try', 'catch', 'finally', 'throw', 'throws', 'new', 'this', 'super', 'instanceof', 'true', 'false', 'null',
    ])

    function highlightNeedle(text, needle, keyPrefix) {
      if (!needle || !text) return text
      const lower = text.toLowerCase()
      const idx = lower.indexOf(needle)
      if (idx < 0) return text
      const out = []
      let pos = 0
      let cur = idx
      let k = 0
      while (cur >= 0) {
        if (cur > pos) out.push(text.slice(pos, cur))
        out.push(h('mark', { key: `${keyPrefix}-m${k++}`, className: 'f10-dbg-mark' }, text.slice(cur, cur + needle.length)))
        pos = cur + needle.length
        cur = lower.indexOf(needle, pos)
      }
      if (pos < text.length) out.push(text.slice(pos))
      return out
    }

    function isObjectRefValue(val) {
      const s = String(val || '').trim()
      return Boolean(s && (s.startsWith('instance of ') || s.startsWith('{') || /@[0-9a-f]+/i.test(s)))
    }

    function formatInlineValue(val, maxLen = 36) {
      const s = String(val ?? '').replace(/\s+/g, ' ').trim()
      return s.length > maxLen ? s.slice(0, maxLen - 1) + '…' : s
    }

    function extractLineIdentifiers(lineText) {
      const trimmed = String(lineText || '').trimStart()
      if (!trimmed || trimmed.startsWith('*') || trimmed.startsWith('/*') || trimmed.startsWith('//')) return []
      const tokenRe = /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\/\/.*$|\/\*.*?\*\/|@[A-Za-z_]\w*|\b([A-Za-z_$]\w*)\b/g
      const out = []
      const seen = new Set()
      let m
      while ((m = tokenRe.exec(lineText)) !== null) {
        const id = m[1]
        if (!id || JAVA_KEYWORDS.has(id) || seen.has(id)) continue
        const after = lineText.slice(tokenRe.lastIndex).trimStart()
        if (after.startsWith('(')) continue
        seen.add(id)
        out.push(id)
      }
      return out
    }

    function renderJavaLine(lineText, findNeedle = '', { interactive = false } = {}) {
      if (!lineText) return ' '
      const trimmed = lineText.trimStart()
      if (trimmed.startsWith('*') || trimmed.startsWith('/*') || trimmed.startsWith('//')) {
        return h('span', { className: 'f10-j-com' }, highlightNeedle(lineText, findNeedle, 'c'))
      }
      const tokenRe = /("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\/\/.*$|\/\*.*?\*\/|@[A-Za-z_]\w*|\b[A-Za-z_]\w*\b|\b\d+(?:\.\d+)?[lLfFdD]?\b)/g
      const nodes = []
      let last = 0
      let match
      let idx = 0
      while ((match = tokenRe.exec(lineText)) !== null) {
        if (match.index > last) {
          nodes.push(highlightNeedle(lineText.slice(last, match.index), findNeedle, `t${idx++}`))
        }
        const tok = match[0]
        let cls = ''
        if (tok.startsWith('//') || tok.startsWith('/*')) cls = 'f10-j-com'
        else if (tok.startsWith('"') || tok.startsWith("'")) cls = 'f10-j-str'
        else if (tok.startsWith('@')) cls = 'f10-j-ann'
        else if (/^\d/.test(tok)) cls = 'f10-j-num'
        else if (JAVA_KEYWORDS.has(tok)) cls = 'f10-j-kw'
        const content = highlightNeedle(tok, findNeedle, `s${idx++}`)
        if (!cls && interactive) {
          const after = lineText.slice(tokenRe.lastIndex).trimStart()
          const isCall = after.startsWith('(')
          if (!isCall) {
            const before = lineText.slice(0, match.index)
            const chainMatch = before.match(/((?:[A-Za-z_$][\w$]*\.)+)$/)
            const expr = chainMatch ? `${chainMatch[1]}${tok}` : tok
            nodes.push(h('span', { key: `k${idx}`, className: 'f10-j-id', 'data-expr': expr }, content))
          } else {
            nodes.push(content)
          }
        } else {
          nodes.push(cls ? h('span', { key: `k${idx}`, className: cls }, content) : content)
        }
        last = tokenRe.lastIndex
      }
      if (last < lineText.length) {
        nodes.push(highlightNeedle(lineText.slice(last), findNeedle, `e${idx}`))
      }
      return nodes.length ? nodes : ' '
    }

    function DebugView({ runtimeStore, project, runtime, navigation, actions, form, debugRef, activeTab,
      setActiveTab, pendingSelection, f9Building, modalMode, effectiveDebugSummary, runButtons }) {
      const { sessionId, workspace } = runtimeStore
      const { busy, actionError, act, showToast, manualDetachedRef } = actions
      const { mobileListOpen, setMobileListOpen, sidebarCollapsed, setSidebarCollapsed } = navigation
      const { debugPortInput, setDebugEnabledInput, javaHomeInput } = form
      const data = runtimeStore.catalog.getSnapshot()
      const globalDefaultDebugPort = data.envSummary?.defaultDebugPort || 5005
      const restoredView = data.restored
      const connectionError = usePartition(runtimeStore.connection)
      const inDebugMode = activeTab === 'debug'
      const requests = useRequests(runtimeStore)
      const inspectRequests = useRequests(runtimeStore)
      const sourceRequests = useRequests(runtimeStore)
      const focusTimer = useRef(null)
      const scrollTimer = useRef(null)
      const acting = useRef(false)
      const appStatus = runtime?.status || 'idle'
      const appActive = Boolean(runtime?.active)
      const [debugBusy, setDebugBusy] = useState(false)
      const [debugError, setDebugError] = useState('')
      const [sourceQuery, setSourceQuery] = useState('')
      const [sourceFiles, setSourceFiles] = useState({ files: [], truncated: false, rootCount: 0 })
      const [sourceTree, setSourceTree] = useState({ rootCount: 0, modules: [], packagesByModule: {}, legacyFallback: false })
      const [sourceTreeExp, setSourceTreeExp] = useState({ modules: {}, pkgs: {} })
      const [sourceTreeLoadingMod, setSourceTreeLoadingMod] = useState('')
      const [sourceFilesProject, setSourceFilesProject] = useState('')
      const [sourceListLoading, setSourceListLoading] = useState(false)
      const [openSource, setOpenSource] = useState(null)
      const [sourceLoading, setSourceLoading] = useState(false)
      const [codeSearchOpen, setCodeSearchOpen] = useState(false)
      const [codeSearchQuery, setCodeSearchQuery] = useState('')
      const [codeMatchIdx, setCodeMatchIdx] = useState(0)
      const [dbgBottomOpen, setDbgBottomOpen] = useState(false)
      const [dbgBottomTab, setDbgBottomTab] = useState('debug')
      const [evalExprInput, setEvalExprInput] = useState('')
      const [evalResult, setEvalResult] = useState(null)
      const [inspectorLogTab, setInspectorLogTab] = useState('console')
      const [debugState, setState] = useState(null)
      const [debugKeymap, setDebugKeymap] = useState(() => !sessionId && readPrefs().debugKeymap === 'eclipse' ? 'eclipse' : 'idea')
      const [hoverInspect, setHoverInspect] = useState(null)
      const [expandedLocals, setExpandedLocals] = useState({})
      const codeViewRef = useRef(null)
      const codeFindInputRef = useRef(null)
      const lastPausedKeyRef = useRef('')
      const lastAutoSwitchPauseRef = useRef('')
      const autoAttachAttemptRef = useRef(new Map())
      const autoAttachingRef = useRef(false)
      const inspectCacheRef = useRef(new Map())
      const hoverTimerRef = useRef(null)
      const hoverCloseTimerRef = useRef(null)
      const hoverAnchorElRef = useRef(null)
      useCommittedRef(debugRef, { debugAct })
      useEffect(() => {
        if (!sessionId) writePrefs({ debugKeymap })
      }, [sessionId, debugKeymap])
      useEffect(() => () => {
        clearTimeout(focusTimer.current)
        clearTimeout(scrollTimer.current)
        clearTimeout(hoverTimerRef.current)
        clearTimeout(hoverCloseTimerRef.current)
      }, [])

      function setDebugState(next) {
        setState(prev => sameSnapshot(prev, next) ? prev : next)
        runtimeStore.debugSummary(project.directory).set({
          connected: next.connected, attaching: next.attaching, paused: next.paused,
          breakpointCount: (next.breakpoints || []).length, location: next.location,
        })
      }

      async function loadDebugState(targetProject) {
        if (acting.current) return
        const request = requests.start('state')
        const query = new URLSearchParams({
          session: sessionId,
          workspace,
          project: targetProject.directory,
        })
        const res = await json('/debug/state?' + query, { signal: request.signal })
        if (request.current() && res?.debug) {
          setDebugState(res.debug)
        }
      }

      async function loadSourceList(targetProject, q = '') {
        if (!targetProject || targetProject.framework === 'frontend') return
        setSourceListLoading(true)
        const request = sourceRequests.start('list')
        try {
          const query = new URLSearchParams({
            session: sessionId,
            workspace,
            project: targetProject.directory,
          })
          if (q.trim()) query.set('q', q.trim())
          const res = await json('/debug/sources?' + query, { signal: request.signal })
          if (!request.current()) return
          setSourceFilesProject(targetProject.directory)
          setSourceFiles({
            files: res.files || [],
            truncated: Boolean(res.truncated),
            rootCount: res.rootCount || 0,
          })
        } catch (error) {
          if (!request.current()) return
          setDebugError(error.message)
        } finally {
          if (request.current()) setSourceListLoading(false)
        }
      }

      async function loadModulePackages(targetProject, moduleName, autoExpandPkg = true) {
        if (!targetProject || !moduleName) return null
        setSourceTreeLoadingMod(moduleName)
        const request = sourceRequests.start('module:' + moduleName)
        try {
          const query = new URLSearchParams({
            session: sessionId,
            workspace,
            project: targetProject.directory,
            mode: 'tree',
            module: moduleName,
          })
          const res = await json('/debug/sources?' + query, { signal: request.signal })
          if (!request.current()) return
          const pkgs = res.packages || []
          setSourceTree(prev => ({
            ...prev,
            packagesByModule: {
              ...prev.packagesByModule,
              [moduleName]: { fileCount: res.fileCount || 0, packages: pkgs },
            },
          }))
          if (autoExpandPkg && pkgs.length > 0) {
            setSourceTreeExp(prev => {
              const nextPkgs = { ...prev.pkgs }
              const autoList = pkgs.length <= 4 ? pkgs : [pkgs[0]]
              for (const p of autoList) {
                const pKey = `${moduleName}::${p.packageName}`
                if (nextPkgs[pKey] === undefined) nextPkgs[pKey] = true
              }
              return { modules: { ...prev.modules, [moduleName]: true }, pkgs: nextPkgs }
            })
          }
          return res
        } catch (error) {
          if (!request.current()) return
          setDebugError(error.message)
          return null
        } finally {
          if (request.current()) setSourceTreeLoadingMod('')
        }
      }

      function buildTreeFromFlatFiles(files = []) {
        const modMap = new Map()
        for (const f of files) {
          const mName = f.moduleName || 'default'
          if (!modMap.has(mName)) modMap.set(mName, new Map())
          const pkgMap = modMap.get(mName)
          const pName = f.packageName || '(default)'
          if (!pkgMap.has(pName)) pkgMap.set(pName, [])
          pkgMap.get(pName).push(f)
        }
        const modules = []
        const packagesByModule = {}
        const expModules = {}
        const expPkgs = {}
        const expandSingle = modMap.size <= 1
        for (const [mName, pkgMap] of modMap.entries()) {
          modules.push({ moduleName: mName, hasFiles: true })
          const pkgs = [...pkgMap.entries()]
            .sort((a, b) => a[0].localeCompare(b[0]))
            .map(([packageName, list]) => ({
              packageName,
              files: list.slice().sort((a, b) => a.className.localeCompare(b.className)),
            }))
          const fileCount = pkgs.reduce((s, p) => s + p.files.length, 0)
          packagesByModule[mName] = { fileCount, packages: pkgs }
          if (expandSingle) {
            expModules[mName] = true
            for (const p of (pkgs.length <= 4 ? pkgs : pkgs.slice(0, 1))) {
              expPkgs[`${mName}::${p.packageName}`] = true
            }
          }
        }
        return { modules, packagesByModule, expModules, expPkgs }
      }

      async function loadSourceTree(targetProject) {
        if (!targetProject || targetProject.framework === 'frontend') return
        setSourceListLoading(true)
        const request = sourceRequests.start('list')
        try {
          const query = new URLSearchParams({
            session: sessionId,
            workspace,
            project: targetProject.directory,
            mode: 'tree',
          })
          const res = await json('/debug/sources?' + query, { signal: request.signal })
          if (!request.current()) return
          setSourceFilesProject(targetProject.directory)

          if (!Array.isArray(res.modules) && Array.isArray(res.files)) {
            const built = buildTreeFromFlatFiles(res.files)
            setSourceTree({
              rootCount: res.rootCount || built.modules.length,
              modules: built.modules,
              packagesByModule: built.packagesByModule,
              legacyFallback: Boolean(res.truncated),
            })
            setSourceTreeExp({ modules: built.expModules, pkgs: built.expPkgs })
            return
          }

          const sortedModules = (Array.isArray(res.modules) ? res.modules : []).slice().sort((a, b) => {
            if (Boolean(a.hasFiles) === Boolean(b.hasFiles)) return 0
            return a.hasFiles ? -1 : 1
          })
          const nonEmptyCount = sortedModules.filter(m => m.hasFiles).length
          const packagesByModule = {}
          const expModules = {}
          const expPkgs = {}
          if (res.initialModule?.moduleName) {
            const mName = res.initialModule.moduleName
            const pkgs = res.initialModule.packages || []
            packagesByModule[mName] = { fileCount: res.initialModule.fileCount || 0, packages: pkgs }
            if (nonEmptyCount <= 1) {
              expModules[mName] = true
              const autoList = pkgs.length <= 4 ? pkgs : pkgs.slice(0, 1)
              for (const p of autoList) expPkgs[`${mName}::${p.packageName}`] = true
            }
          }
          const activeMod = (openSource && !openSource.notFound && openSource.moduleName)
            || (debugState?.breakpoints || []).find(bp => bp.moduleName)?.moduleName
            || ''
          if (nonEmptyCount > 1 && activeMod) {
            expModules[activeMod] = true
            if (openSource && !openSource.notFound && openSource.moduleName === activeMod && openSource.packageName !== undefined) {
              expPkgs[`${activeMod}::${openSource.packageName || '(default)'}`] = true
            }
          }
          setSourceTree({
            rootCount: res.rootCount || 0,
            modules: sortedModules,
            packagesByModule,
            legacyFallback: false,
          })
          setSourceTreeExp({ modules: expModules, pkgs: expPkgs })
          if (nonEmptyCount > 1 && activeMod && !packagesByModule[activeMod]) {
            void loadModulePackages(targetProject, activeMod, true)
          }
        } catch (error) {
          if (!request.current()) return
          setDebugError(error.message)
        } finally {
          if (request.current()) setSourceListLoading(false)
        }
      }

      function applyOpenedSource(targetProject, res, scrollLine = 0) {
        setOpenSource(res)
        setCodeMatchIdx(0)
        if (scrollLine > 0) {
          clearTimeout(scrollTimer.current)
          scrollTimer.current = setTimeout(() => {
            const el = codeViewRef.current?.querySelector(`[data-line="${scrollLine}"]`)
            if (el) el.scrollIntoView({ block: 'center', behavior: 'smooth' })
          }, 40)
        }
        if (res && !res.notFound && res.moduleName) {
          const mName = res.moduleName
          const pkgKey = `${mName}::${res.packageName || '(default)'}`
          setSourceTreeExp(prev => ({
            modules: { ...prev.modules, [mName]: true },
            pkgs: { ...prev.pkgs, [pkgKey]: true },
          }))
          if (!sourceTree.packagesByModule[mName]) {
            void loadModulePackages(targetProject, mName, false)
          }
        }
      }

      async function openSourceFile(targetProject, moduleName, relativePath, scrollLine = 0) {
        if (!targetProject || !relativePath) return
        setSourceLoading(true)
        setDebugError('')
        const request = sourceRequests.start('source')
        try {
          const query = new URLSearchParams({
            session: sessionId,
            workspace,
            project: targetProject.directory,
            file: relativePath,
          })
          if (moduleName) query.set('module', moduleName)
          const res = await json('/debug/sources?' + query, { signal: request.signal })
          if (!request.current()) return
          applyOpenedSource(targetProject, res, scrollLine)
        } catch (error) {
          if (!request.current()) return
          setDebugError(error.message)
        } finally {
          if (request.current()) setSourceLoading(false)
        }
      }

      async function openSourceLocation(targetProject, fqcn, fileHint = '', scrollLine = 0) {
        if (!targetProject || (!fqcn && !fileHint)) return
        setSourceLoading(true)
        setDebugError('')
        const request = sourceRequests.start('source')
        try {
          const query = new URLSearchParams({
            session: sessionId,
            workspace,
            project: targetProject.directory,
            fqcn: fqcn || '',
          })
          if (fileHint) query.set('file', fileHint)
          const res = await json('/debug/sources?' + query, { signal: request.signal })
          if (!request.current()) return
          if (res?.notFound) {
            setOpenSource(res)
            return
          }
          applyOpenedSource(targetProject, res, scrollLine)
        } catch (error) {
          if (!request.current()) return
          setDebugError(error.message)
        } finally {
          if (request.current()) setSourceLoading(false)
        }
      }

      async function debugAct(action, extra = {}) {
        if (!project || project.framework === 'frontend' || debugBusy) return
        acting.current = true
        requests.cancel('state')
        const request = requests.start('action')
        setDebugBusy(true)
        setDebugError('')
        try {
          const payload = {
            action,
            session: sessionId,
            workspace,
            project: project.directory,
            ...extra,
          }
          if (project.framework === 'f9' && javaHomeInput.trim() && !payload.javaHome) {
            payload.javaHome = javaHomeInput.trim()
          }
          const res = await json('/debug/action', {
            signal: request.signal,
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-F10-Action': '1' },
            body: JSON.stringify(payload),
          })
          if (!request.current()) return
          if (res?.debug) setDebugState(res.debug)
          if (action === 'eval') {
            setEvalResult({ expr: res.expr, result: res.result })
          } else if (action === 'thread-dump') {
            setInspectorLogTab('dump')
            showToast({ type: 'ok', title: '线程快照已采集', message: '已在右侧检验面板展示 jstack 输出。' })
          }
          return res
        } catch (error) {
          if (!request.current()) return
          setDebugError(error.message)
        } finally {
          acting.current = false
          if (request.current()) setDebugBusy(false)
        }
      }

      function toggleLineBreakpoint(lineNumber) {
        if (!openSource || openSource.notFound || !openSource.fqcn) return
        const existing = (debugState?.breakpoints || []).find(
          bp => bp.className === openSource.fqcn && bp.line === lineNumber,
        )
        if (existing) {
          void debugAct('remove-breakpoint', { id: existing.id, className: existing.className, line: existing.line })
        } else {
          void debugAct('set-breakpoint', {
            className: openSource.fqcn,
            line: lineNumber,
            moduleName: openSource.moduleName || '',
            relativePath: openSource.relativePath || '',
          })
        }
      }

      async function fetchInspectResult(expr, request) {
        const cleanExpr = String(expr || '').trim()
        if (!cleanExpr || !project) return { expr: cleanExpr, error: '无效表达式', fields: [] }
        if (inspectCacheRef.current.has(cleanExpr)) {
          return inspectCacheRef.current.get(cleanExpr)
        }
        const payload = {
          action: 'inspect',
          session: sessionId,
          workspace,
          project: project.directory,
          expr: cleanExpr,
        }
        if (project.framework === 'f9' && javaHomeInput.trim()) {
          payload.javaHome = javaHomeInput.trim()
        }
        const res = await json('/debug/action', {
          signal: request.signal,
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-F10-Action': '1' },
          body: JSON.stringify(payload),
        })
        if (!request.current()) return
        const entry = {
          expr: res?.expr || cleanExpr,
          value: res?.value || '',
          summary: res?.summary || res?.value || '',
          fields: Array.isArray(res?.fields) ? res.fields : [],
          truncated: Boolean(res?.truncated),
          error: res?.error || '',
        }
        inspectCacheRef.current.set(cleanExpr, entry)
        return entry
      }

      function computeInspectPos(rect) {
        const vw = typeof window !== 'undefined' && window.innerWidth ? window.innerWidth : 1200
        const vh = typeof window !== 'undefined' && window.innerHeight ? window.innerHeight : 800
        const x = Math.max(12, Math.min(rect?.left ?? 80, vw - 436))
        const spaceBelow = vh - (rect?.bottom ?? 120)
        const y = spaceBelow >= 230
          ? Math.max(12, (rect?.bottom ?? 120) + 6)
          : Math.max(12, (rect?.top ?? 240) - 226)
        return { x, y }
      }

      async function openInspectPopup(expr, rect, { silentOnError = false, history = [] } = {}) {
        const cleanExpr = String(expr || '').trim()
        if (!cleanExpr || !debugState?.paused) return
        const request = inspectRequests.start('hover')
        const { x, y } = computeInspectPos(rect)
        const localMatch = (debugState?.locals || []).find(v => v.name === cleanExpr)
        if (localMatch && !isObjectRefValue(localMatch.value)) {
          setHoverInspect({
            expr: cleanExpr,
            history,
            x,
            y,
            loading: false,
            value: localMatch.value,
            summary: localMatch.value,
            fields: [],
            truncated: false,
            error: '',
          })
          return
        }
        const cached = inspectCacheRef.current.get(cleanExpr)
        if (cached) {
          if (cached.error && silentOnError && !localMatch) return
          setHoverInspect({ ...cached, history, x, y, loading: false })
          return
        }
        setHoverInspect({
          expr: cleanExpr,
          history,
          x,
          y,
          loading: true,
          value: localMatch?.value || '',
          summary: localMatch?.value || '',
          fields: [],
          truncated: false,
          error: '',
        })
        try {
          const entry = await fetchInspectResult(cleanExpr, request)
          if (!request.current()) return
          if (entry.error && silentOnError && !localMatch) {
            setHoverInspect(prev => (prev?.expr === cleanExpr ? null : prev))
            return
          }
          setHoverInspect(prev => {
            if (!prev || prev.expr !== cleanExpr) return prev
            return { ...prev, ...entry, loading: false }
          })
        } catch (error) {
          if (!request.current()) return
          if (silentOnError && !localMatch) {
            setHoverInspect(prev => (prev?.expr === cleanExpr ? null : prev))
          } else {
            setHoverInspect(prev => (prev?.expr === cleanExpr ? { ...prev, loading: false, error: error.message } : prev))
          }
        }
      }

      async function toggleLocalExpand(item) {
        if (!item?.name || !debugState?.paused) return
        const cur = expandedLocals[item.name]
        if (cur?.open) {
          setExpandedLocals(prev => ({ ...prev, [item.name]: { ...prev[item.name], open: false } }))
          return
        }
        if (cur?.fields || cur?.error) {
          setExpandedLocals(prev => ({ ...prev, [item.name]: { ...prev[item.name], open: true } }))
          return
        }
        setExpandedLocals(prev => ({ ...prev, [item.name]: { open: true, loading: true, fields: [], error: '' } }))
        const request = inspectRequests.start('local:' + item.name)
        try {
          const entry = await fetchInspectResult(item.name, request)
          if (!request.current()) return
          setExpandedLocals(prev => ({
            ...prev,
            [item.name]: { open: true, loading: false, fields: entry.fields || [], value: entry.value, error: entry.error },
          }))
        } catch (error) {
          if (!request.current()) return
          setExpandedLocals(prev => ({
            ...prev,
            [item.name]: { open: true, loading: false, fields: [], error: error.message },
          }))
        }
      }

      async function copyDebugForAi() {
        if (!project) return
        const st = debugState || {}
        const loc = st.location
        const lines = [
          `# DSH 调试现场`,
          `- 应用: ${project.name} (${frameworkLabels[project.framework] || project.framework})`,
          `- 目录: ${project.directory}`,
          `- 调试状态: ${st.connected ? (st.paused ? '已在断点暂停' : '已挂载运行中') : '未挂载'}`,
          st.thread ? `- 当前线程: ${st.thread}` : '',
          loc ? `- 暂停位置: ${loc.className}.${loc.method || ''} (${loc.sourceFile?.relativePath || ''}:${loc.line})` : '',
          '',
          `## 断点列表 (${(st.breakpoints || []).length})`,
          ...(st.breakpoints || []).map(bp => `- ${bp.className}:${bp.line} (${bp.error || (bp.verified ? 'verified' : bp.deferred ? 'deferred' : 'pending')})`),
          '',
          `## 调用栈 (where)`,
          ...(st.frames || []).map(f => `- [${f.index}] ${f.raw || `${f.className}.${f.method} (${f.file}:${f.line})`}`),
          '',
          `## 局部变量 (locals)`,
          ...(st.locals || []).map(v => `- (${v.group}) ${v.name} = ${v.value}`),
          st.localsWarning ? `- 提示: ${st.localsWarning}` : '',
          evalResult ? `\n## 最近求值\n- ${evalResult.expr} => ${evalResult.result}` : '',
          st.lastThreadDump ? `\n## 最近线程快照 (${st.lastThreadDump.capturedAt || ''})\n\`\`\`\n${String(st.lastThreadDump.output || '').slice(0, 4000)}\n\`\`\`` : '',
        ].filter(x => x !== null && x !== undefined)
        const text = lines.join('\n')
        try {
          await navigator.clipboard.writeText(text)
          showToast({ type: 'ok', title: '调试现场已复制', message: '可直接粘贴到 AI 对话中进行问题定位。' })
        } catch {
          setDebugError('剪贴板写入失败，请手动复制控制台内容')
        }
      }

      const debugRunKey = project && runtime?.active && runtime?.debug && runtime?.debugPort
        ? `${project.directory}:${runtime.startedAtMs || ''}:${runtime.debugPort}`
        : ''

      useEffect(() => {
        if (restoredView || !project) return
        if (!runtime?.active || !runtime?.debug || !runtime?.debugPort) return
        if (!(Boolean(runtime.debugAddress) || appStatus === 'running')) return
        if (effectiveDebugSummary?.connected || effectiveDebugSummary?.attaching) return
        if (manualDetachedRef.current.get(project.directory) === debugRunKey) return
        const wantAuto = activeTab === 'debug' || (effectiveDebugSummary?.breakpointCount > 0)
        if (!wantAuto) return
        const attempts = autoAttachAttemptRef.current.get(debugRunKey) || 0
        if (attempts >= 3 || autoAttachingRef.current) return

        let cancelled = false
        let retryTimer = null
        async function tryAutoAttach() {
          if (cancelled || autoAttachingRef.current) return
          autoAttachingRef.current = true
          try {
            const payload = {
              action: 'attach',
              session: sessionId,
              workspace,
              project: project.directory,
              port: runtime.debugPort,
            }
            if (project.framework === 'f9' && javaHomeInput.trim()) {
              payload.javaHome = javaHomeInput.trim()
            }
            const request = requests.start('attach')
            const res = await json('/debug/action', {
              signal: request.signal,
              method: 'POST',
              headers: { 'Content-Type': 'application/json', 'X-F10-Action': '1' },
              body: JSON.stringify(payload),
            })
            if (!cancelled && request.current() && res?.debug) {
              setDebugState(res.debug)
              setDebugError('')
              autoAttachAttemptRef.current.set(debugRunKey, 0)
            }
          } catch {
            if (!cancelled) {
              const nextAttempts = (autoAttachAttemptRef.current.get(debugRunKey) || 0) + 1
              autoAttachAttemptRef.current.set(debugRunKey, nextAttempts)
              if (nextAttempts < 3) {
                retryTimer = setTimeout(() => { void tryAutoAttach() }, 1500)
              }
            }
          } finally {
            autoAttachingRef.current = false
          }
        }
        const startTimer = setTimeout(() => { void tryAutoAttach() }, 180)
        return () => {
          cancelled = true
          requests.cancel('attach')
          clearTimeout(startTimer)
          clearTimeout(retryTimer)
        }
      }, [
        restoredView,
        project?.directory, activeTab, sessionId, workspace,
        runtime?.active, runtime?.debug, runtime?.debugPort, runtime?.debugAddress, appStatus,
        effectiveDebugSummary?.connected, effectiveDebugSummary?.attaching, effectiveDebugSummary?.breakpointCount,
        debugRunKey,
      ])

      useEffect(() => {
        if (!project) return
        if (!effectiveDebugSummary?.paused || !effectiveDebugSummary?.location?.className) {
          if (!effectiveDebugSummary?.paused) lastAutoSwitchPauseRef.current = ''
          return
        }
        const loc = effectiveDebugSummary.location
        const pKey = `${project.directory}:${loc.className}:${loc.line}`
        if (pKey === lastAutoSwitchPauseRef.current) return
        lastAutoSwitchPauseRef.current = pKey
        if (activeTab !== 'debug') setActiveTab('debug')
      }, [
        project?.directory, activeTab,
        effectiveDebugSummary?.paused, effectiveDebugSummary?.location?.className, effectiveDebugSummary?.location?.line,
      ])

      useEffect(() => {
        if (!inDebugMode) return
        if (!sourceQuery.trim() && sourceFilesProject !== project.directory) void loadSourceTree(project)
        return () => {
          sourceRequests.clear()
          setSourceLoading(false)
          setSourceListLoading(false)
          setSourceTreeLoadingMod('')
          lastPausedKeyRef.current = ''
          inspectRequests.clear()
          clearTimeout(hoverTimerRef.current)
          clearTimeout(hoverCloseTimerRef.current)
        }
      }, [inDebugMode, project.directory, sourceRequests, inspectRequests])

      useEffect(() => {
        if (!inDebugMode) return
        let timer
        let stopped = false
        async function pollDebug() {
          try {
            await loadDebugState(project)
          } catch {
            // 下一轮继续读取调试状态。
          } finally {
            if (!stopped) timer = setTimeout(pollDebug, 750)
          }
        }
        void pollDebug()
        return () => {
          stopped = true
          requests.cancel('state')
          clearTimeout(timer)
        }
      }, [inDebugMode, project.directory, requests])

      useEffect(() => {
        if (!inDebugMode || !sourceQuery.trim()) return
        const timer = setTimeout(() => void loadSourceList(project, sourceQuery), 180)
        return () => {
          clearTimeout(timer)
          sourceRequests.cancel('list')
        }
      }, [sourceQuery, inDebugMode, sourceRequests])

      useEffect(() => {
        inspectRequests.clear()
        inspectCacheRef.current.clear()
        setHoverInspect(null)
        setExpandedLocals({})
      }, [inDebugMode, debugState?.paused, debugState?.location?.className, debugState?.location?.line, debugState?.thread, debugState?.activeFrameIndex])

      useEffect(() => {
        if (!inDebugMode || !debugState?.paused || !debugState?.location?.className) {
          if (!debugState?.paused) lastPausedKeyRef.current = ''
          return
        }
        const loc = debugState.location
        const key = `${loc.className}:${loc.line}:${debugState.thread}`
        if (key === lastPausedKeyRef.current) return
        lastPausedKeyRef.current = key
        setDbgBottomOpen(true)
        setDbgBottomTab('debug')
        if (loc.sourceFile?.relativePath) {
          void openSourceFile(project, loc.sourceFile.moduleName || '', loc.sourceFile.relativePath, loc.line || 0)
        } else {
          void openSourceLocation(project, loc.className, debugState.frames?.[0]?.file || '', loc.line || 0)
        }
      }, [inDebugMode, debugState?.paused, debugState?.location?.className, debugState?.location?.line, debugState?.location?.sourceFile?.relativePath, debugState?.thread, project?.directory])

      const DEBUG_KEYMAPS = {
        idea: { cont: 'F9', next: 'F8', step: 'F7', stepOut: 'Shift+F8', contLabel: 'F9', nextLabel: 'F8', stepLabel: 'F7', stepOutLabel: '⇧F8' },
        eclipse: { cont: 'F8', next: 'F6', step: 'F5', stepOut: 'F7', contLabel: 'F8', nextLabel: 'F6', stepLabel: 'F5', stepOutLabel: 'F7' },
      }
      const km = DEBUG_KEYMAPS[debugKeymap] || DEBUG_KEYMAPS.idea

      useEffect(() => {
        if (!project || project.framework === 'frontend' || activeTab !== 'debug' || modalMode) return
        function onKeyDown(event) {
          if (event.key === 'Escape' && hoverInspect) {
            event.preventDefault()
            setHoverInspect(null)
            return
          }
          if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'f') {
            if (openSource && !openSource.notFound) {
              event.preventDefault()
              setCodeSearchOpen(true)
          clearTimeout(focusTimer.current)
          focusTimer.current = setTimeout(() => {
                codeFindInputRef.current?.focus()
                codeFindInputRef.current?.select()
              }, 20)
            }
            return
          }
          const tag = event.target?.tagName
          if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return
          if (!debugState?.paused || debugBusy) return
          if (debugKeymap === 'eclipse') {
            if (event.key === 'F6' && !event.shiftKey) { event.preventDefault(); void debugAct('next') }
            else if (event.key === 'F7' && !event.shiftKey) { event.preventDefault(); void debugAct('step-up') }
            else if (event.key === 'F5' && !event.shiftKey) { event.preventDefault(); void debugAct('step') }
            else if (event.key === 'F8' && !event.shiftKey) { event.preventDefault(); void debugAct('cont') }
          } else {
            if (event.key === 'F8' && !event.shiftKey) { event.preventDefault(); void debugAct('next') }
            else if (event.key === 'F8' && event.shiftKey) { event.preventDefault(); void debugAct('step-up') }
            else if (event.key === 'F7' && !event.shiftKey) { event.preventDefault(); void debugAct('step') }
            else if (event.key === 'F9' && !event.shiftKey) { event.preventDefault(); void debugAct('cont') }
          }
        }
        window.addEventListener?.('keydown', onKeyDown)
        return () => window.removeEventListener?.('keydown', onKeyDown)
      }, [activeTab, project?.directory, project?.framework, modalMode, openSource, debugState?.paused, debugBusy, debugKeymap, Boolean(hoverInspect)])

      if (!inDebugMode) return null
      const dbgStateView = debugState || {
        connected: false,
        attaching: false,
        paused: false,
        debugPort: runtime?.debugPort || null,
        thread: '',
        location: null,
        frames: [],
        locals: [],
        localsWarning: '',
        breakpoints: [],
        consoleLines: [],
        lastThreadDump: null,
        error: '',
      }
      const dbgBps = dbgStateView.breakpoints || []
      const bpCountByModule = new Map()
      const bpCountByFile = new Map()
      for (const bp of dbgBps) {
        if (bp.moduleName) bpCountByModule.set(bp.moduleName, (bpCountByModule.get(bp.moduleName) || 0) + 1)
        if (bp.moduleName && bp.relativePath) {
          const fKey = `${bp.moduleName}::${bp.relativePath}`
          bpCountByFile.set(fKey, (bpCountByFile.get(fKey) || 0) + 1)
        }
      }

      const renderDbgTreeLeaf = (file, showSub = false) => {
        const isCur = openSource && !openSource.notFound && openSource.id === file.id
        const fileBpCnt = bpCountByFile.get(file.id) || 0
        return h('button', {
          key: file.id,
          type: 'button',
          className: 'f10-dbg-tree-row',
          'data-selected': isCur ? 'true' : 'false',
          title: `${file.moduleName} / ${file.relativePath}`,
          onClick: () => {
            void openSourceFile(project, file.moduleName, file.relativePath)
            setMobileListOpen(false)
          },
        },
        h('span', { className: 'f10-dbg-tree-c', 'aria-hidden': true }, 'C'),
        h('span', { className: 'f10-dbg-tree-label' }, `${file.className}.java`),
        showSub ? h('span', { className: 'f10-dbg-tree-sub', title: `${file.moduleName} · ${file.packageName}` }, file.packageName || file.moduleName) : null,
        fileBpCnt > 0 ? h('span', { className: 'f10-dbg-tree-bp', title: `${fileBpCnt} 个断点` }) : null,
        fileBpCnt > 1 ? h('span', { className: 'f10-dbg-tree-cnt' }, String(fileBpCnt)) : null)
      }

      const debugSidebar = inDebugMode ? h('aside', {
        className: 'f10-sidebar',
        'data-open': mobileListOpen ? 'true' : 'false',
        'aria-label': '工程源码二级菜单',
      },
      h('div', { className: 'f10-side-subhead' },
        h('div', { className: 'f10-side-subback' },
          h('button', {
            type: 'button',
            className: 'f10-btn f10-btn--sm',
            title: '返回一级工程列表与运行日志',
            onClick: () => {
              setActiveTab('logs')
              setMobileListOpen(false)
            },
          }, icon('back'), '返回工程列表'),
          h('button', {
            type: 'button',
            className: 'f10-mini-btn f10-mini-btn--ghost',
            disabled: sourceListLoading,
            title: '重新扫描模块与源码',
            onClick: () => {
              if (sourceQuery.trim()) void loadSourceList(project, sourceQuery)
              else void loadSourceTree(project)
            },
          }, icon('refresh'))),
        h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '6px' } },
          h('span', {
            style: { fontSize: '12.5px', fontWeight: 700, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
            title: project.directory,
          }, project.name || '工程源码'),
          h('span', { className: 'f10-badge' }, `${sourceTree.rootCount || sourceFiles.rootCount || 0} 模块`)),
        h('div', { className: 'f10-search' },
          icon('search'),
          h('input', {
            type: 'search',
            'aria-label': '搜类名、包名或模块',
            placeholder: '搜类名 / 包名 / 模块…',
            value: sourceQuery,
            onChange: event => {
              const next = event.target.value
              sourceRequests.cancel('list')
              setSourceQuery(next)
              setSourceListLoading(false)
              if (!next.trim() && !sourceTree.modules.length) void loadSourceTree(project)
            },
          }))),
      h('div', { className: 'f10-dbg-tree' },
        sourceListLoading
          ? h('div', { style: { padding: '8px', fontSize: '12px', color: 'var(--f10-faint)' } }, '正在扫描源码…')
          : (sourceQuery.trim()
            ? (sourceFiles.files.length
              ? sourceFiles.files.map(file => renderDbgTreeLeaf(file, true))
              : h('div', { style: { padding: '8px', fontSize: '12px', color: 'var(--f10-faint)' } }, '未找到匹配的 Java 源码文件。'))
            : (sourceTree.modules.length
              ? sourceTree.modules.map(mod => {
                const modOpen = Boolean(sourceTreeExp.modules[mod.moduleName])
                const modData = sourceTree.packagesByModule[mod.moduleName]
                const modBpCnt = bpCountByModule.get(mod.moduleName) || 0
                return h('div', { key: mod.moduleName },
                  h('button', {
                    type: 'button',
                    className: 'f10-dbg-tree-row',
                    'data-empty': !mod.hasFiles ? 'true' : 'false',
                    title: mod.hasFiles ? `模块：${mod.moduleName}` : `${mod.moduleName}（无 .java 源码）`,
                    onClick: () => {
                      if (!mod.hasFiles) return
                      const nextOpen = !modOpen
                      setSourceTreeExp(prev => ({
                        ...prev,
                        modules: { ...prev.modules, [mod.moduleName]: nextOpen },
                      }))
                      if (nextOpen && !modData) void loadModulePackages(project, mod.moduleName)
                    },
                  },
                  h('span', { className: 'f10-dbg-tree-caret', 'data-open': modOpen ? 'true' : 'false' }, icon('chevron')),
                  icon('folder'),
                  h('span', { className: 'f10-dbg-tree-label', style: { fontWeight: 700 } }, mod.moduleName),
                  !mod.hasFiles ? h('span', { className: 'f10-dbg-tree-cnt' }, '空') : null,
                  modData ? h('span', { className: 'f10-dbg-tree-cnt' }, String(modData.fileCount)) : null,
                  modBpCnt > 0 ? h('span', { className: 'f10-dbg-tree-bp', title: `含 ${modBpCnt} 个断点` }) : null),
                  modOpen ? h('div', { className: 'f10-dbg-tree-group' },
                    sourceTreeLoadingMod === mod.moduleName && !modData
                      ? h('div', { style: { padding: '4px 6px', fontSize: '11.5px', color: 'var(--f10-faint)' } }, '加载包结构…')
                      : (modData?.packages?.length
                        ? modData.packages.map(pkg => {
                          const pKey = `${mod.moduleName}::${pkg.packageName}`
                          const pkgOpen = Boolean(sourceTreeExp.pkgs[pKey])
                          return h('div', { key: pKey },
                            h('button', {
                              type: 'button',
                              className: 'f10-dbg-tree-row',
                              title: pkg.packageName,
                              onClick: () => setSourceTreeExp(prev => ({
                                ...prev,
                                pkgs: { ...prev.pkgs, [pKey]: !pkgOpen },
                              })),
                            },
                            h('span', { className: 'f10-dbg-tree-caret', 'data-open': pkgOpen ? 'true' : 'false' }, icon('chevron')),
                            icon('pkg'),
                            h('span', { className: 'f10-dbg-tree-label' }, pkg.packageName),
                            h('span', { className: 'f10-dbg-tree-cnt' }, String(pkg.files.length))),
                            pkgOpen ? h('div', { className: 'f10-dbg-tree-group' },
                              pkg.files.map(file => renderDbgTreeLeaf(file, false))) : null)
                        })
                        : h('div', { style: { padding: '4px 6px', fontSize: '11.5px', color: 'var(--f10-faint)' } }, '该模块暂无 Java 文件'))) : null)
              })
              : h('div', { style: { padding: '8px', fontSize: '12px', color: 'var(--f10-faint)' } }, '未扫描到 Java 源码根目录。'))),
        (sourceQuery.trim() && sourceFiles.truncated) || sourceTree.legacyFallback
          ? h('div', { style: { padding: '6px 8px', fontSize: '11px', color: 'var(--f10-warn)' } },
            sourceTree.legacyFallback
              ? '当前按兼容模式聚合前 400 个类；重启 DSH 后支持按模块懒加载全工程源码。'
              : '匹配结果较多仅显示前 400 项，请输入更精确的关键字。') : null)) : null

      const dbg = dbgStateView
      const bps = dbgBps
      const bpByClassLine = new Set(bps.map(bp => `${bp.className}:${bp.line}`))
      const pausedLoc = dbg.paused ? dbg.location : null
      const activeFrameIdx = Number.isInteger(dbg.activeFrameIndex) ? dbg.activeFrameIndex : 0
      const activeFrame = (dbg.frames || [])[activeFrameIdx] || null
      const pausedMatchesOpen = Boolean(
        pausedLoc && openSource && !openSource.notFound
        && (openSource.fqcn === pausedLoc.className
          || String(pausedLoc.className || '').startsWith(openSource.fqcn + '$')
          || (pausedLoc.sourceFile?.relativePath && pausedLoc.sourceFile.relativePath === openSource.relativePath)),
      )
      const activeFrameMatchesOpen = Boolean(
        dbg.paused && openSource && !openSource.notFound && (
          (activeFrame && (
            openSource.fqcn === activeFrame.className
            || String(activeFrame.className || '').startsWith(openSource.fqcn + '$')
            || (activeFrame.file && (openSource.relativePath === activeFrame.file || openSource.relativePath?.endsWith('/' + activeFrame.file)))
          ))
          || (activeFrameIdx === 0 && pausedMatchesOpen)
        ),
      )
      const activeHighlightLine = (activeFrameMatchesOpen && activeFrame?.line)
        ? activeFrame.line
        : (pausedMatchesOpen && activeFrameIdx === 0 ? (pausedLoc?.line || 0) : 0)
      const dbgLocalsMap = new Map()
      for (const item of dbg.locals || []) {
        if (item?.name) dbgLocalsMap.set(item.name, item.value)
      }
      const handleCodeMouseOver = event => {
        if (!dbg.paused) return
        const target = event.target?.closest?.('.f10-j-id[data-expr]')
        if (!target) return
        if (hoverCloseTimerRef.current) clearTimeout(hoverCloseTimerRef.current)
        if (hoverAnchorElRef.current === target && hoverInspect) return
        hoverAnchorElRef.current = target
        if (hoverTimerRef.current) clearTimeout(hoverTimerRef.current)
        hoverTimerRef.current = setTimeout(() => {
          const expr = target.getAttribute?.('data-expr')
          const rect = target.getBoundingClientRect?.()
          if (expr && rect) void openInspectPopup(expr, rect, { silentOnError: true })
        }, 260)
      }
      const handleCodeMouseOut = event => {
        const related = event.relatedTarget
        if (related?.closest?.('.f10-dbg-pop')) return
        if (related && hoverAnchorElRef.current?.contains?.(related)) return
        if (hoverTimerRef.current) clearTimeout(hoverTimerRef.current)
        hoverAnchorElRef.current = null
        if (hoverCloseTimerRef.current) clearTimeout(hoverCloseTimerRef.current)
        hoverCloseTimerRef.current = setTimeout(() => setHoverInspect(null), 220)
      }
      const handleCodeMouseUp = () => {
        if (!dbg.paused) return
        const sel = typeof window !== 'undefined' ? window.getSelection?.() : null
        if (!sel || sel.isCollapsed) return
        const selText = String(sel.toString() || '').trim()
        if (!selText || selText.length > 120 || /[\r\n;]/.test(selText) || !/[A-Za-z_$]/.test(selText)) return
        const range = sel.rangeCount > 0 ? sel.getRangeAt(0) : null
        const rect = range?.getBoundingClientRect?.()
        if (rect) void openInspectPopup(selText, rect, { silentOnError: false })
      }
      const findNeedle = codeSearchOpen ? codeSearchQuery.trim().toLowerCase() : ''
      const matchingLineNos = []
      if (findNeedle && openSource?.lines?.length) {
        for (let i = 0; i < openSource.lines.length; i++) {
          if (openSource.lines[i].toLowerCase().includes(findNeedle)) matchingLineNos.push(i + 1)
        }
      }
      const safeMatchIdx = matchingLineNos.length ? ((codeMatchIdx % matchingLineNos.length) + matchingLineNos.length) % matchingLineNos.length : 0
      const activeFindLine = matchingLineNos.length ? matchingLineNos[safeMatchIdx] : 0

      function jumpToFindOffset(delta) {
        if (!matchingLineNos.length) return
        const nextIdx = ((safeMatchIdx + delta) % matchingLineNos.length + matchingLineNos.length) % matchingLineNos.length
        setCodeMatchIdx(nextIdx)
        const targetLine = matchingLineNos[nextIdx]
        clearTimeout(scrollTimer.current)
        scrollTimer.current = setTimeout(() => {
          const el = codeViewRef.current?.querySelector(`[data-line="${targetLine}"]`)
          if (el) el.scrollIntoView({ block: 'center', behavior: 'smooth' })
        }, 10)
      }

      const mainContent = h('div', { className: 'f10-main' },
        h('div', { className: 'f10-mobile-bar' },
          h('button', {
            type: 'button',
            className: 'f10-btn f10-btn--sm',
            onClick: () => setMobileListOpen(open => !open),
          }, mobileListOpen ? '收起源码树' : `源码树 (${sourceTree.rootCount || sourceFiles.rootCount || 0} 模块)`),
          h('button', {
            type: 'button',
            className: 'f10-btn f10-btn--sm',
            onClick: () => setActiveTab('logs'),
          }, icon('back'), '退出调试')),

        h('header', { className: 'f10-dbg-topbar' },
          h('div', { className: 'f10-dbg-topbar-left' },
            h('button', {
              type: 'button',
              className: 'f10-btn f10-btn--sm',
              title: '退出调试模式，返回运行日志与常规面板',
              onClick: () => { setActiveTab('logs'); setMobileListOpen(false) },
            }, icon('back'), '退出调试'),
            h('button', {
              type: 'button',
              className: 'f10-btn f10-btn--sm',
              title: sidebarCollapsed ? '展开左侧工程源码树' : '收起左侧源码树，代码全屏显示',
              onClick: () => setSidebarCollapsed(c => !c),
            }, icon('panelLeft'), sidebarCollapsed ? '展开源码树' : '收起树'),
            h('span', { className: 'f10-badge ' + frameworkBadgeClass(project.framework) }, frameworkLabels[project.framework] || 'F10'),
            h('span', { className: 'f10-dbg-topbar-title', title: project.directory }, project.name || project.displayName),
            h('span', { className: 'f10-status', role: 'status' },
              h('span', { className: 'f10-dot', 'data-state': appStatus }),
              dbg.paused ? `暂停 (${dbg.thread || 'thread'})`
                : dbg.connected ? `已挂载 :${dbg.debugPort || runtime?.debugPort}`
                  : (states[appStatus] || appStatus))),

          h('div', { className: 'f10-dbg-actions' },
            !appActive ? h('button', {
              type: 'button',
              className: 'f10-btn f10-btn--sm f10-btn--primary',
              disabled: busy || pendingSelection || Boolean(runtime?.installing) || f9Building,
              title: '以开启 JDWP 调试端口的方式启动后端服务',
              onClick: () => {
                const dbgPref = resolveProjectDebugPref(runtimeStore, project.directory, globalDefaultDebugPort)
                const portVal = Number(debugPortInput) || dbgPref.preferredPort
                const autoPort = !dbgPref.locked && (!String(debugPortInput || '').trim() || portVal === globalDefaultDebugPort)
                setDebugEnabledInput(true)
                actions.savePreference(project.directory, { debugEnabled: true })
                void act('start', { openLogs: false, debug: true, debugSuspend: false, debugPort: portVal, autoDebugPort: autoPort })
              },
            }, icon('play'), '启动调试') : null,
            appActive && !runtime?.debug ? h('button', {
              type: 'button',
              className: 'f10-btn f10-btn--sm f10-btn--primary',
              disabled: busy || appStatus === 'stopping' || f9Building,
              onClick: () => {
                const dbgPref = resolveProjectDebugPref(runtimeStore, project.directory, globalDefaultDebugPort)
                const portVal = Number(debugPortInput) || dbgPref.preferredPort
                const autoPort = !dbgPref.locked && (!String(debugPortInput || '').trim() || portVal === globalDefaultDebugPort)
                setDebugEnabledInput(true)
                actions.savePreference(project.directory, { debugEnabled: true })
                void act('restart', { debug: true, debugSuspend: false, debugPort: portVal, autoDebugPort: autoPort })
              },
            }, icon('restart'), `以调试重启 (:${debugPortInput || globalDefaultDebugPort})`) : null,
            appActive && runtime?.debugPort && !dbg.connected ? h('button', {
              type: 'button',
              className: 'f10-btn f10-btn--sm f10-btn--primary',
              disabled: debugBusy || dbg.attaching,
              onClick: () => {
                manualDetachedRef.current.delete(project.directory)
                void debugAct('attach', { port: runtime.debugPort })
              },
            }, icon('debug'), dbg.attaching ? '自动挂载中…' : `连接调试器 (:${runtime.debugPort})`) : null,
            dbg.connected ? h('div', { className: 'f10-dbg-actions' },
              h('button', {
                type: 'button', className: 'f10-btn f10-btn--sm f10-btn--primary',
                disabled: debugBusy || !dbg.paused, onClick: () => { void debugAct('cont') },
                title: `继续运行到下一个断点 (${km.cont})`,
              }, icon('play'), `继续 (${km.contLabel})`),
              h('button', {
                type: 'button', className: 'f10-btn f10-btn--sm',
                disabled: debugBusy || !dbg.paused, onClick: () => { void debugAct('next') },
                title: `单步跳过当前行 (${km.next})`,
              }, icon('stepOver'), `跳过 (${km.nextLabel})`),
              h('button', {
                type: 'button', className: 'f10-btn f10-btn--sm',
                disabled: debugBusy || !dbg.paused, onClick: () => { void debugAct('step') },
                title: `步入方法内部 (${km.step})`,
              }, icon('stepInto'), `步入 (${km.stepLabel})`),
              h('button', {
                type: 'button', className: 'f10-btn f10-btn--sm',
                disabled: debugBusy || !dbg.paused, onClick: () => { void debugAct('step-up') },
                title: `跳出当前方法 (${km.stepOut})`,
              }, icon('stepOut'), `跳出 (${km.stepOutLabel})`),
              h('button', {
                type: 'button', className: 'f10-btn f10-btn--sm f10-btn--danger',
                disabled: debugBusy,
                onClick: () => {
                  if (debugRunKey) manualDetachedRef.current.set(project.directory, debugRunKey)
                  void debugAct('detach')
                },
                title: '放行已暂停线程并安全断开 jdb',
              }, icon('close'), '断开')) : null,
            h('button', {
              type: 'button',
              className: 'f10-btn f10-btn--sm',
              title: debugKeymap === 'idea'
                ? '当前使用 IDEA 快捷键 (F7 步入 / F8 跳过 / ⇧F8 跳出 / F9 继续)，点击切换为 Eclipse (F5/F6/F7/F8)'
                : '当前使用 Eclipse 快捷键 (F5 步入 / F6 跳过 / F7 跳出 / F8 继续)，点击切换为 IDEA (F7/F8/⇧F8/F9)',
              onClick: () => setDebugKeymap(prev => (prev === 'idea' ? 'eclipse' : 'idea')),
            }, `键位: ${debugKeymap === 'idea' ? 'IDEA' : 'Eclipse'}`),
            runButtons)),

        h('div', { className: 'f10-dbg-wrap' },
          (actionError || connectionError || runtime?.error || debugError || dbg.error)
            ? h('div', { role: 'alert', className: 'f10-notice f10-notice--error' },
              h('span', null, debugError || dbg.error || actionError || connectionError || runtime?.error)) : null,

          h('div', { className: 'f10-dbg-editor' },
            h('div', { className: 'f10-dbg-pane-head' },
              h('div', { className: 'f10-dbg-head-left' },
                openSource
                  ? (openSource.notFound
                    ? h('span', { style: { color: 'var(--f10-warn)' } }, `未定位本地源码：${openSource.fqcn}`)
                    : h('div', { className: 'f10-dbg-crumb', title: `${openSource.moduleName} / ${openSource.relativePath}` },
                      h('span', null, openSource.moduleName),
                      h('span', null, '›'),
                      openSource.packageName ? h('span', null, openSource.packageName) : null,
                      openSource.packageName ? h('span', null, '›') : null,
                      h('strong', null, `${openSource.className}.java`)))
                  : h('span', { style: { color: 'var(--f10-faint)', fontWeight: 500 } }, '从左侧源码树选择 Java 类，点击代码行号设断点')),
              h('div', { className: 'f10-dbg-find' },
                openSource && !openSource.notFound && codeSearchOpen ? h('div', { className: 'f10-dbg-find' },
                  h('input', {
                    ref: codeFindInputRef,
                    type: 'search',
                    placeholder: '页内找方法/文本…',
                    value: codeSearchQuery,
                    onChange: event => { setCodeSearchQuery(event.target.value); setCodeMatchIdx(0) },
                    onKeyDown: event => {
                      if (event.key === 'Enter') {
                        event.preventDefault()
                        jumpToFindOffset(event.shiftKey ? -1 : 1)
                      } else if (event.key === 'Escape') {
                        setCodeSearchOpen(false)
                      }
                    },
                  }),
                  findNeedle ? h('span', { style: { fontSize: '11px', color: 'var(--f10-faint)', whiteSpace: 'nowrap' } },
                    matchingLineNos.length ? `${safeMatchIdx + 1}/${matchingLineNos.length}` : '0') : null,
                  h('button', {
                    type: 'button', className: 'f10-mini-btn f10-mini-btn--ghost',
                    disabled: !matchingLineNos.length, title: '上一处 (Shift+Enter)',
                    onClick: () => jumpToFindOffset(-1),
                  }, '↑'),
                  h('button', {
                    type: 'button', className: 'f10-mini-btn f10-mini-btn--ghost',
                    disabled: !matchingLineNos.length, title: '下一处 (Enter)',
                    onClick: () => jumpToFindOffset(1),
                  }, '↓'),
                  h('button', {
                    type: 'button', className: 'f10-mini-btn f10-mini-btn--ghost',
                    title: '关闭查找',
                    onClick: () => setCodeSearchOpen(false),
                  }, '×')) : null,
                openSource && !openSource.notFound && !codeSearchOpen ? h('button', {
                  type: 'button', className: 'f10-mini-btn f10-mini-btn--ghost',
                  title: '页内查找方法或文本 (Ctrl+F)',
                  onClick: () => {
                    setCodeSearchOpen(true)
                    clearTimeout(focusTimer.current)
                    focusTimer.current = setTimeout(() => codeFindInputRef.current?.focus(), 20)
                  },
                }, icon('search'), '查找') : null,
                pausedLoc && !pausedMatchesOpen ? h('button', {
                  type: 'button',
                  className: 'f10-mini-btn f10-mini-btn--start',
                  onClick: () => {
                    if (pausedLoc.sourceFile?.relativePath) {
                      void openSourceFile(project, pausedLoc.sourceFile.moduleName || '', pausedLoc.sourceFile.relativePath, pausedLoc.line || 0)
                    } else {
                      void openSourceLocation(project, pausedLoc.className, dbg.frames?.[0]?.file || '', pausedLoc.line || 0)
                    }
                  },
                }, `跳回暂停行 (:${pausedLoc.line})`) : null)),
            sourceLoading ? h('div', { style: { padding: '16px', color: 'var(--f10-faint)' } }, '正在读取源码…')
              : (!openSource ? h('div', { style: { padding: '24px 28px', color: 'var(--f10-faint)', fontSize: '12.5px', lineHeight: 1.9 } },
                h('div', { style: { fontWeight: 700, color: 'var(--f10-ink)', marginBottom: '6px' } }, '二级沉浸式源码断点工作区：'),
                h('div', null, '1. 左侧已切换为本工程源码树，可按「模块 → 包 → 类」展开，或直接输入类名全工程搜索；'),
                h('div', null, '2. 点击左侧代码行号打红点设断点（支持启动前预设；按 Ctrl+F 可快速页内定位方法）；'),
                h('div', null, '3. 点顶部「启动调试」并访问接口触发断点后，下方调试抽屉自动展开；'),
                h('div', null, '4. 暂停时可左右对照调用栈与变量、直接表达式求值，支持快捷键 F7(步入) / F8(跳过) / F9(继续)。'))
                : (openSource.notFound ? h('div', { style: { padding: '18px', color: 'var(--f10-warn)', fontSize: '12.5px' } },
                  `当前暂停在 ${openSource.fqcn} (${openSource.file || ''})，未在本工程及其关联源码模块中找到对应 .java 文件（可能位于第三方 JAR 包中），请点击顶部「跳出 / 跳过」或展开下方调用栈选择本工程栈帧。`)
                  : h('div', {
                    className: 'f10-dbg-code' + (dbg.paused ? ' f10-dbg-code--paused' : ''),
                    ref: codeViewRef,
                    onMouseOver: handleCodeMouseOver,
                    onMouseOut: handleCodeMouseOut,
                    onMouseUp: handleCodeMouseUp,
                  },
                  (openSource.lines || []).map((lineText, idx) => {
                    const lineNo = idx + 1
                    const hasBp = bpByClassLine.has(`${openSource.fqcn}:${lineNo}`)
                    const isPausedLine = activeHighlightLine === lineNo
                    const isFindLine = Boolean(activeFindLine && activeFindLine === lineNo)
                    const cls = 'f10-dbg-line'
                      + (hasBp ? ' f10-dbg-line--bp' : '')
                      + (isPausedLine ? ' f10-dbg-line--paused' : '')
                      + (isFindLine ? ' f10-dbg-line--find' : '')
                    let inlineEntries = []
                    if (dbg.paused && activeFrameMatchesOpen && activeHighlightLine > 0 && dbgLocalsMap.size > 0
                      && lineNo >= Math.max(1, activeHighlightLine - 25) && lineNo <= activeHighlightLine) {
                      for (const id of extractLineIdentifiers(lineText)) {
                        if (dbgLocalsMap.has(id)) {
                          inlineEntries.push([id, dbgLocalsMap.get(id)])
                          if (inlineEntries.length >= 4) break
                        }
                      }
                    }
                    return h('div', {
                      key: lineNo,
                      'data-line': lineNo,
                      className: cls,
                    },
                    h('span', {
                      className: 'f10-dbg-gutter',
                      role: 'button',
                      title: hasBp ? `点击取消第 ${lineNo} 行断点` : `点击在第 ${lineNo} 行设置断点`,
                      onClick: event => {
                        event.stopPropagation()
                        toggleLineBreakpoint(lineNo)
                      },
                    },
                    h('span', { className: 'f10-dbg-bp-dot' }),
                    isPausedLine ? '▶' : '',
                    String(lineNo)),
                    h('span', { className: 'f10-dbg-src' }, renderJavaLine(lineText, findNeedle, { interactive: Boolean(dbg.paused) })),
                    inlineEntries.length ? h('span', {
                      className: 'f10-dbg-inline',
                      title: '点击查看详细变量值',
                      onClick: event => {
                        const rect = event.currentTarget.getBoundingClientRect?.() || { left: 120, top: 120, bottom: 140 }
                        void openInspectPopup(inlineEntries[0][0], rect, { silentOnError: false })
                      },
                    }, inlineEntries.map(([k, v]) => `${k} = ${formatInlineValue(v)}`).join(', ')) : null)
                  }))))),

          h('div', { className: 'f10-dbg-bottom' + (dbgBottomOpen ? '' : ' f10-dbg-bottom--collapsed') },
            h('div', { className: 'f10-dbg-toolhead' },
              h('div', { className: 'f10-dbg-subtabs', role: 'tablist' },
                h('button', {
                  type: 'button', role: 'tab', className: 'f10-dbg-subtab',
                  'aria-selected': (dbgBottomOpen && dbgBottomTab === 'debug') ? 'true' : 'false',
                  onClick: () => {
                    if (dbgBottomOpen && dbgBottomTab === 'debug') setDbgBottomOpen(false)
                    else { setDbgBottomTab('debug'); setDbgBottomOpen(true) }
                  },
                }, '调试器', (dbg.frames || []).length ? h('span', { className: 'f10-badge' }, String(dbg.frames.length)) : null),
                h('button', {
                  type: 'button', role: 'tab', className: 'f10-dbg-subtab',
                  'aria-selected': (dbgBottomOpen && dbgBottomTab === 'breakpoints') ? 'true' : 'false',
                  onClick: () => {
                    if (dbgBottomOpen && dbgBottomTab === 'breakpoints') setDbgBottomOpen(false)
                    else { setDbgBottomTab('breakpoints'); setDbgBottomOpen(true) }
                  },
                }, `断点 (${bps.length})`),
                h('button', {
                  type: 'button', role: 'tab', className: 'f10-dbg-subtab',
                  'aria-selected': (dbgBottomOpen && dbgBottomTab === 'console') ? 'true' : 'false',
                  onClick: () => {
                    if (dbgBottomOpen && dbgBottomTab === 'console') setDbgBottomOpen(false)
                    else { setDbgBottomTab('console'); setDbgBottomOpen(true) }
                  },
                }, '控制台与快照')),
              h('div', { className: 'f10-dbg-actions' },
                appActive && runtime?.debugPort ? h('button', {
                  type: 'button', className: 'f10-btn f10-btn--sm',
                  disabled: debugBusy,
                  onClick: () => {
                    setDbgBottomOpen(true)
                    setDbgBottomTab('console')
                    setInspectorLogTab('dump')
                    void debugAct('thread-dump', { port: runtime.debugPort })
                  },
                  title: '使用 JDK jstack 抓取当前应用所有线程栈快照',
                }, icon('bolt'), '线程快照') : null,
                bps.length > 0 ? h('button', {
                  type: 'button', className: 'f10-btn f10-btn--sm',
                  disabled: debugBusy,
                  onClick: () => { void debugAct('clear-breakpoints') },
                }, icon('trash'), `清空断点 (${bps.length})`) : null,
                h('button', {
                  type: 'button', className: 'f10-btn f10-btn--sm',
                  onClick: () => { void copyDebugForAi() },
                  title: '复制断点、调用栈、局部变量和线程快照给 AI',
                }, icon('copy'), '复制现场给 AI'),
                h('button', {
                  type: 'button', className: 'f10-btn f10-btn--sm',
                  title: dbgBottomOpen ? '收起调试面板，放大代码区域' : '展开调试面板',
                  onClick: () => setDbgBottomOpen(o => !o),
                }, dbgBottomOpen ? '▼ 收起' : '▲ 展开'))),

            dbgBottomOpen ? h('div', { className: 'f10-dbg-bottom-body' },
              dbgBottomTab === 'debug' ? h('div', { className: 'f10-dbg-split' },
                h('div', { className: 'f10-dbg-col' },
                  h('div', { className: 'f10-dbg-col-head' },
                    h('span', null, `调用栈 Frames (${(dbg.frames || []).length})`),
                    dbg.thread ? h('span', null, dbg.thread) : null),
                  h('div', { className: 'f10-dbg-scroll' },
                    (dbg.frames || []).length ? dbg.frames.map((fr, idx) => h('button', {
                      key: idx,
                      type: 'button',
                      className: 'f10-dbg-row-btn',
                      'data-active': activeFrameIdx === idx ? 'true' : 'false',
                      onClick: () => {
                        void openSourceLocation(project, fr.className, fr.file || '', fr.line || 0)
                        if (dbg.paused && activeFrameIdx !== idx) {
                          void debugAct('select-frame', { frameIndex: idx })
                        }
                      },
                      title: `${fr.className}.${fr.method} (${fr.file}:${fr.line})`,
                    },
                    h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
                      `[${fr.index}] ${fr.className.split('.').slice(-2).join('.')}.${fr.method}`),
                    h('span', { style: { color: 'var(--f10-faint)', flex: 'none' } }, `:${fr.line}`)))
                      : h('span', { style: { color: 'var(--f10-faint)' } }, dbg.connected ? '未暂停（命中断点后显示调用栈）。' : '尚未挂载调试器。'))),

                h('div', { className: 'f10-dbg-col' },
                  h('div', { className: 'f10-dbg-col-head' },
                    h('span', null, `局部变量与参数 (${(dbg.locals || []).length})`),
                    h('div', { className: 'f10-input-group', style: { flex: '0 1 280px' } },
                      h('input', {
                        type: 'text',
                        style: { minHeight: '23px', height: '23px', fontSize: '11.5px' },
                        placeholder: dbg.paused ? '表达式求值 (print)，如 user.getId()' : '断点暂停后可求值…',
                        disabled: !dbg.paused || debugBusy,
                        value: evalExprInput,
                        onChange: event => setEvalExprInput(event.target.value),
                        onKeyDown: event => {
                          if (event.key === 'Enter' && evalExprInput.trim()) {
                            void debugAct('eval', { expr: evalExprInput.trim() })
                          }
                        },
                      }),
                      h('button', {
                        type: 'button',
                        className: 'f10-btn f10-btn--sm f10-btn--primary',
                        style: { minHeight: '23px', padding: '1px 10px', whiteSpace: 'nowrap', flex: 'none' },
                        disabled: !dbg.paused || debugBusy || !evalExprInput.trim(),
                        onClick: () => { void debugAct('eval', { expr: evalExprInput.trim() }) },
                      }, '求值'))),
                  h('div', { className: 'f10-dbg-scroll' },
                    evalResult ? h('div', { className: 'f10-dbg-eval-res' }, `${evalResult.expr} = ${evalResult.result}`) : null,
                    dbg.localsWarning ? h('span', { style: { color: 'var(--f10-warn)' } }, dbg.localsWarning) : null,
                    (dbg.locals || []).length ? dbg.locals.map((item, idx) => {
                      const canExpand = isObjectRefValue(item.value)
                      const expState = expandedLocals[item.name]
                      return h('div', { key: idx, className: 'f10-dbg-kv', style: { flexDirection: 'column', gap: '2px' } },
                        canExpand
                          ? h('button', {
                            type: 'button',
                            className: 'f10-dbg-kv-btn',
                            onClick: () => { void toggleLocalExpand(item) },
                            title: expState?.open ? '收起字段' : '点击展开对象内部字段',
                          },
                          h('span', { className: 'f10-dbg-k' }, `${expState?.open ? '▾ ' : '▸ '}${item.name}`),
                          h('span', { className: 'f10-dbg-v' }, item.value))
                          : h('div', { style: { display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: '8px', width: '100%' } },
                            h('span', { className: 'f10-dbg-k' }, item.name),
                            h('span', { className: 'f10-dbg-v' }, item.value)),
                        expState?.open ? h('div', { className: 'f10-dbg-kv-children' },
                          expState.loading ? h('span', { style: { color: 'var(--f10-faint)' } }, '正在读取字段…') : null,
                          expState.error ? h('span', { style: { color: 'var(--f10-warn)' } }, expState.error) : null,
                          (expState.fields || []).length
                            ? expState.fields.map((f, fi) => h('div', { key: fi, style: { display: 'flex', justifyContent: 'space-between', gap: '8px' } },
                              h('span', { className: 'f10-dbg-k' }, f.name),
                              h('span', { className: 'f10-dbg-v' }, f.value)))
                            : (!expState.loading && !expState.error ? h('span', { style: { color: 'var(--f10-faint)' } }, expState.value || '(无字段)') : null)) : null)
                    })
                      : (!dbg.localsWarning ? h('span', { style: { color: 'var(--f10-faint)' } }, dbg.paused ? '当前栈帧无局部变量。' : '暂停在断点时在此对照显示参数与局部变量。') : null))))
                : (dbgBottomTab === 'breakpoints' ? h('div', { className: 'f10-dbg-scroll' },
                  bps.length ? bps.map(bp => h('div', {
                    key: bp.id,
                    style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' },
                  },
                  h('button', {
                    type: 'button',
                    className: 'f10-dbg-row-btn',
                    onClick: () => {
                      if (bp.relativePath) void openSourceFile(project, bp.moduleName || '', bp.relativePath, bp.line)
                      else void openSourceLocation(project, bp.className, '', bp.line)
                    },
                    title: `${bp.className}:${bp.line}`,
                  },
                  h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
                    `${bp.className}:${bp.line}`),
                  h('span', {
                    className: 'f10-badge ' + (bp.error ? 'f10-badge--warn' : bp.verified ? 'f10-badge--ok' : ''),
                    title: bp.error || '',
                  }, bp.error ? '失败' : bp.verified ? '已生效' : bp.deferred ? '待类加载' : '待连接')),
                  h('button', {
                    type: 'button',
                    className: 'f10-mini-btn f10-mini-btn--ghost',
                    title: '删除此断点',
                    onClick: () => { void debugAct('remove-breakpoint', { id: bp.id, className: bp.className, line: bp.line }) },
                  }, '×')))
                    : h('span', { style: { color: 'var(--f10-faint)' } }, '暂无断点，点击代码行号添加断点。'))
                  : h('div', { style: { display: 'flex', flexDirection: 'column', flex: '1 1 auto', minHeight: 0 } },
                    h('div', { className: 'f10-dbg-col-head' },
                      h('div', { style: { display: 'flex', gap: '6px' } },
                        h('button', {
                          type: 'button',
                          className: 'f10-mini-btn ' + (inspectorLogTab === 'console' ? 'f10-mini-btn--start' : 'f10-mini-btn--ghost'),
                          onClick: () => setInspectorLogTab('console'),
                        }, 'JDB 输出'),
                        h('button', {
                          type: 'button',
                          className: 'f10-mini-btn ' + (inspectorLogTab === 'dump' ? 'f10-mini-btn--start' : 'f10-mini-btn--ghost'),
                          onClick: () => setInspectorLogTab('dump'),
                        }, '线程快照')),
                      inspectorLogTab === 'console' && (dbg.consoleLines || []).length > 0 ? h('button', {
                        type: 'button', className: 'f10-mini-btn f10-mini-btn--ghost',
                        onClick: () => { void debugAct('clear-console') },
                      }, '清空') : null),
                    h('div', { className: 'f10-dbg-scroll f10-dbg-scroll--code' },
                      inspectorLogTab === 'dump'
                        ? (dbg.lastThreadDump ? `${dbg.lastThreadDump.capturedAt || ''} (PID ${dbg.lastThreadDump.pid || '?'})\n${dbg.lastThreadDump.output || ''}` : '点击上方「线程快照」抓包。')
                        : ((dbg.consoleLines || []).length ? dbg.consoleLines.join('\n') : '等待调试器输出…'))))) : null)))

      const inspectPopNode = hoverInspect ? h('div', {
        className: 'f10-dbg-pop',
        role: 'dialog',
        'aria-label': `变量检视 ${hoverInspect.expr}`,
        style: { left: `${hoverInspect.x}px`, top: `${hoverInspect.y}px` },
        onMouseEnter: () => {
          if (hoverCloseTimerRef.current) clearTimeout(hoverCloseTimerRef.current)
        },
        onMouseLeave: () => {
          hoverCloseTimerRef.current = setTimeout(() => setHoverInspect(null), 220)
        },
      },
      h('div', { className: 'f10-dbg-pop-head' },
        h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px', minWidth: 0, flex: '1 1 auto' } },
          hoverInspect.history?.length ? h('button', {
            type: 'button',
            className: 'f10-mini-btn f10-mini-btn--ghost',
            title: '返回上一层表达式',
            onClick: () => {
              const prevExpr = hoverInspect.history[hoverInspect.history.length - 1]
              const nextHist = hoverInspect.history.slice(0, -1)
              void openInspectPopup(prevExpr, { left: hoverInspect.x, top: hoverInspect.y, bottom: hoverInspect.y - 6 }, { history: nextHist })
            },
          }, '←') : null,
          h('strong', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, hoverInspect.expr)),
        h('div', { style: { display: 'flex', alignItems: 'center', gap: '4px', flex: 'none' } },
          (hoverInspect.value || hoverInspect.summary) ? h('button', {
            type: 'button',
            className: 'f10-mini-btn f10-mini-btn--ghost',
            title: '复制检视结果',
            onClick: () => {
              void navigator.clipboard?.writeText?.(`${hoverInspect.expr} = ${hoverInspect.value || hoverInspect.summary}`)
            },
          }, icon('copy')) : null,
          h('button', {
            type: 'button',
            className: 'f10-mini-btn f10-mini-btn--ghost',
            'aria-label': '关闭变量检视',
            onClick: () => setHoverInspect(null),
          }, '×'))),
      h('div', { className: 'f10-dbg-pop-body f10-scroller' },
        hoverInspect.loading ? h('span', { style: { color: 'var(--f10-faint)' } }, '正在读取变量详情…') : null,
        hoverInspect.error ? h('span', { style: { color: 'var(--f10-warn)' } }, hoverInspect.error) : null,
        !hoverInspect.loading && !hoverInspect.error
          ? h('div', { className: 'f10-dbg-pop-val' }, hoverInspect.fields?.length ? hoverInspect.summary : (hoverInspect.value || hoverInspect.summary || '(无值)'))
          : null,
        hoverInspect.fields?.length ? hoverInspect.fields.map((f, i) => {
          const drillable = isObjectRefValue(f.value)
          return h('button', {
            key: `${f.name}-${i}`,
            type: 'button',
            className: 'f10-dbg-pop-field' + (drillable ? ' f10-dbg-pop-field--link' : ''),
            disabled: !drillable,
            title: drillable ? `点击展开 ${hoverInspect.expr}.${f.name}` : undefined,
            onClick: () => {
              if (!drillable) return
              const nextExpr = `${hoverInspect.expr}.${f.name}`
              void openInspectPopup(nextExpr, { left: hoverInspect.x, top: hoverInspect.y, bottom: hoverInspect.y - 6 }, {
                history: [...(hoverInspect.history || []), hoverInspect.expr],
              })
            },
          },
          h('span', { className: 'f10-dbg-k' }, (drillable ? '▸ ' : '') + f.name),
          h('span', { className: 'f10-dbg-v' }, f.value))
        }) : null,
        hoverInspect.truncated ? h('span', { style: { fontSize: '11px', color: 'var(--f10-faint)' } }, '字段较多，仅展示前 60 项') : null)) : null

      return h(React.Fragment, null, inspectPopNode, sidebarCollapsed ? null : debugSidebar, mainContent)
    }
