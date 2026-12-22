    const h = React.createElement
    const { useEffect, useMemo, useRef, useState, useSyncExternalStore } = React
    const API = '/api/f10-runner'
    const LOG_VIEWS = [['app', '应用日志'], ['gc', 'GC 日志'], ['all', '全部日志']]
    const UPDATE_POLL_MS = 15 * 60 * 1000
    const UPDATE_SNOOZE_MS = 24 * 60 * 60 * 1000
    const JVM_MEMORY_FIELDS = [
      { key: 'initialMb', id: 'heap-initial', flag: '-Xms', label: '启动时的堆（MB）', min: 2 },
      { key: 'maxMb', id: 'heap-max', flag: '-Xmx', label: '堆上限（MB）', min: 3 },
      { key: 'metaspaceMb', id: 'metaspace', flag: '-XX:MetaspaceSize=', label: '类加载回收阈值（MB）', min: 1 },
    ]
    const states = {
      idle: '尚未启动',
      starting: '正在启动',
      'waiting-debugger': '等待调试器',
      running: '运行中',
      stopping: '正在停止',
      stopped: '已停止',
      failed: '失败',
    }

    const frameworkLabels = {
      f10: 'F10',
      f9: 'F9',
      frontend: '前端',
    }

    const ICONS = {
      play: 'M7 5.5 18.5 12 7 18.5z',
      debug: 'M8 6a4 4 0 0 1 8 0v1h-8V6zM6 9h12v4a6 6 0 0 1-12 0V9zM12 9v10M4 11h2M18 11h2M4 15h2.5M17.5 15H20M5 7l2 2M19 7l-2 2',
      restart: 'M20 12a8 8 0 1 1-2.3-5.7M20 4v5h-5',
      stop: 'M6.5 6.5h11v11h-11z',
      search: 'M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14zM16 16l4 4',
      copy: 'M9 9h10v10H9zM5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1',
      warning: 'M12 3 2 20h20L12 3zM12 9v5m0 2.8v.3',
      workflow: 'M3 4h6v6H3zM15 14h6v6h-6zM9 7h5a4 4 0 0 1 4 4v3M3 17h7M7 14l3 3-3 3',
      layout: 'M3 4h7v6H3zM14 4h7v6h-7zM3 14h7v6H3zM14 14h7v6h-7z',
      link: 'M9 12h6M7 8H6a4 4 0 0 0 0 8h1M17 8h1a4 4 0 0 1 0 8h-1',
      external: 'M14 5h5v5M10 14 19 5M19 13v5a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1h5',
      refresh: 'M4 12a8 8 0 0 1 14.9-4M20 4v5h-5M20 12a8 8 0 0 1-14.9 4M4 20v-5h5',
      trash: 'M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3',
      db: 'M12 4c4.4 0 8 1.3 8 3s-3.6 3-8 3-8-1.3-8-3 3.6-3 8-3zM4 7v5c0 1.7 3.6 3 8 3s8-1.3 8-3V7M4 12v5c0 1.7 3.6 3 8 3s8-1.3 8-3v-5',
      eye: 'M2 12s3.5-6 10-6 10 6 10 6-3.5 6-10 6-10-6-10-6zM12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6z',
      save: 'M5 4h11l3 3v13H5zM8 4v5h7V4M8 20v-6h8v6',
      web: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM3.6 9h16.8M3.6 15h16.8M12 3a13 13 0 0 1 0 18M12 3a13 13 0 0 0 0 18',
      bolt: 'M13 2 4 14h7l-1 8 9-12h-7z',
      download: 'M12 4v11M7.5 11.5 12 16l4.5-4.5M5 20h14',
      folder: 'M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z',
      chevron: 'm9 6 6 6-6 6',
      plus: 'M12 5v14M5 12h14',
      close: 'M6 6l12 12M18 6 6 18',
      back: 'M15 18l-6-6 6-6',
      pause: 'M8 5v14M16 5v14',
      stepOver: 'M5 14a7 7 0 0 1 13-3M15 7l4 4-4 1M4 18h16',
      stepInto: 'M12 4v11M8 11l4 4 4-4M5 19h14',
      stepOut: 'M12 15V4M8 8l4-4 4 4M5 19h14',
      fold: 'M7 4l5 5 5-5M7 20l5-5 5 5',
      unfold: 'M7 9l5-5 5 5M7 15l5 5 5-5',
      panelLeft: 'M4 4h16a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1zM9 4v16',
      pkg: 'M12 3l8 4.5v9L12 21l-8-4.5v-9L12 3zM12 12l8-4.5M12 12v9M12 12L4 7.5',
      settings: 'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM19.4 15a1.6 1.6 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.6 1.6 0 0 0-1.8-.3 1.6 1.6 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.6 1.6 0 0 0-1-1.5 1.6 1.6 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.6 1.6 0 0 0 .3-1.8 1.6 1.6 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.6 1.6 0 0 0 1.5-1 1.6 1.6 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.6 1.6 0 0 0 1.8.3h.1a1.6 1.6 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.6 1.6 0 0 0 1 1.5 1.6 1.6 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.6 1.6 0 0 0-.3 1.8v.1a1.6 1.6 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.6 1.6 0 0 0-1.5 1z',
      more: 'M5 12h.01M12 12h.01M19 12h.01',
      arrowLeft: 'M19 12H5m6-6-6 6 6 6',
      arrowRight: 'M5 12h14m-6-6 6 6-6 6',
      folderOpen: 'M3 8a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v1H5l-2 7zM5 11h16l-2 8H3z',
      sliders: 'M4 6h9m4 0h3M15 4v4M4 12h3m4 0h9M9 10v4M4 18h11m4 0h1M17 16v4',
      undo: 'M3 10h11a5 5 0 1 1 0 10h-3M3 10l4-4M3 10l4 4',
      ban: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM5.6 5.6l12.8 12.8',
      swap: 'M7 7h13m-4-4 4 4-4 4M17 17H4m4-4-4 4 4 4',
      check: 'M5 13l4 4L19 7',
      file: 'M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9zM14 3v6h6',
      layers: 'M12 3 2 8l10 5 10-5-10-5zM2 13l10 5 10-5M2 17.5 12 22l10-4.5',
      grip: 'M9 6h.01M15 6h.01M9 12h.01M15 12h.01M9 18h.01M15 18h.01',
    }

    function icon(name) {
      const path = ICONS[name]
      return path ? h('svg', { viewBox: '0 0 24 24', 'aria-hidden': true }, h('path', { d: path })) : null
    }

    function isGcLog(line) {
      // JDK 8 的时间戳可选。新版 JVM 用 [gc]、[gc,heap] 等标签。
      return (/^\s*(?:\d{4}-\d\d-\d\dT[\d:.+-]+Z?:\s*)?(?:\d+(?:\.\d+)?:\s*)?\[(?:Full )?GC(?:--)?\s+(?:\(|\[|\d|pause\b|remark\b|cleanup\b|concurrent-)/.test(line)
        || /^\s*(?:\[[^\]]+\])*\[gc(?:,[\w-]+)*\s*\]/.test(line))
        && !line.includes('OutOfMemoryError')
    }

    const exceptionHeader = /^\s*(?:Exception in thread "[^"]+"\s+)?(?:[\w$]+\.)*[\w$]*(?:Exception|Error)(?::|$)/

    function isError(line) {
      return /\b(?:ERROR|FATAL|SEVERE|BUILD FAILED|BUILD FAILURE)\b|^\s*Caused by:|\b\w+(?:Exception|Error):/i.test(line)
        || exceptionHeader.test(line)
    }

    function filterLogs(logs, view, errorsOnly, text) {
      const matches = index => !text || logs[index].toLowerCase().includes(text)
      const visible = []
      let trace = []
      function finishTrace() {
        if (trace.some(matches)) visible.push(...trace)
        trace = []
      }
      for (let i = 0; i < logs.length; i++) {
        const line = logs[i]
        // 穿插在异常里的 GC 记录不应截断调用栈。
        if ((view !== 'all' || errorsOnly) && isGcLog(line) !== (view === 'gc')) continue
        if (!errorsOnly) {
          if (matches(i)) visible.push(i)
        } else if (trace.length && (exceptionHeader.test(line)
          || /^\s*(?:at\s+\S+\(|Caused by:|Suppressed:|\.\.\. \d+ (?:more|common frames omitted))/.test(line))) {
          trace.push(i)
        } else {
          if (trace.length) finishTrace()
          if (isError(line)) trace.push(i)
        }
      }
      finishTrace()
      return { lines: visible.map(i => logs[i]), lastIndex: visible.at(-1) ?? -1 }
    }

    function mergeLogPage(previous, current) {
      if (!current?.logKeep) return current
      const oldLines = previous?.logs
      if (!Array.isArray(oldLines) || current.logKeep > oldLines.length) {
        return { ...current, logCursor: '' }
      }
      if (!current.logs.length && current.logKeep === oldLines.length) {
        return { ...current, logs: oldLines }
      }
      return { ...current, logs: oldLines.slice(-current.logKeep).concat(current.logs) }
    }

    function normKey(dirPath) {
      return String(dirPath || '').trim().replace(/[\\/]+$/, '').toLowerCase()
    }

    function groupKeyFor(folderPath) {
      return normKey(folderPath).replaceAll('/', '\\')
    }

    function getGroupSetting(groupSettings, folderPath) {
      if (!groupSettings || !folderPath) return null
      const k1 = normKey(folderPath)
      const k2 = k1.replaceAll('/', '\\')
      const k3 = k1.replaceAll('\\', '/')
      return groupSettings[k2] || groupSettings[k1] || groupSettings[k3] || null
    }

    function extractDbHostPort(jdbcUrl) {
      const m = /(?:jdbc:[^:]+:\/\/|\/\/)([^/?;:@\s]+(?::\d+)?)/i.exec(String(jdbcUrl || ''))
      return m ? m[1] : ''
    }

    function appDbHostPort(app) {
      const s = app?.jdbcSummary
      if (s?.host) {
        const hostText = s.host.includes(':') && !s.host.startsWith('[') ? `[${s.host}]` : s.host
        return s.port ? `${hostText}:${s.port}` : hostText
      }
      return extractDbHostPort(app?.jdbcUrl)
    }

    function extractMostCommonDbHost(apps) {
      const counts = new Map()
      for (const app of apps || []) {
        const hp = appDbHostPort(app)
        if (hp) counts.set(hp, (counts.get(hp) || 0) + 1)
      }
      let best = ''
      let max = 0
      for (const [hp, c] of counts) {
        if (c > max) { best = hp; max = c }
      }
      return best
    }

    function matchesDbHostFilter(app, rawFilter) {
      const needle = String(rawFilter || '').trim().toLowerCase()
      if (!needle) return false
      const hp = appDbHostPort(app).toLowerCase()
      if (hp && (hp === needle || hp.startsWith(needle + ':'))) return true
      return Boolean(app?.jdbcUrl && app.jdbcUrl.toLowerCase().includes(needle))
    }

    function compactJdbcLabel(jdbcUrl, fallback = '') {
      const fb = typeof fallback === 'string' ? fallback.trim() : (typeof fallback?.label === 'string' ? fallback.label.trim() : '')
      if (fb) return fb
      const raw = String(jdbcUrl || '').trim()
      if (!raw) return ''
      const m = /^jdbc:([a-z0-9]+):(?:thin:@)?(?:\/\/)?([^/?;\s]+)(?:\/([^?;\s]+))?/i.exec(raw)
      if (!m) return raw.length > 48 ? raw.slice(0, 46) + '…' : raw
      const kind = m[1].toLowerCase() === 'mysql' ? 'MySQL'
        : m[1].toLowerCase() === 'oracle' ? 'Oracle'
          : m[1].toLowerCase() === 'postgresql' ? 'PostgreSQL'
            : m[1].toLowerCase() === 'sqlserver' ? 'SQLServer'
              : m[1].toLowerCase() === 'dm' ? '达梦'
                : m[1].toUpperCase()
      return `${kind} ${m[2]}${m[3] ? '/' + m[3] : ''}`
    }

    function validateProbeAndSkipJars(appName, port, opts = {}) {
      const res = {}
      const { path = '', method = 'GET', expect = '', proxyPort = '' } = opts.probe || {}
      const p = String(path || '').trim()
      const exp = String(expect || '').trim()
      const px = proxyPort === '' || proxyPort == null ? '' : String(proxyPort).trim()
      if (p || exp || px) {
        if (p.length > 512 || !/^\/[A-Za-z0-9_.~/-]*$/.test(p) || p.includes('//') || p.split('/').some(s => s === '.' || s === '..')) {
          return { error: appName + ' 的检查路径应以 / 开头，填写应用内路径，不含域名和查询参数。' }
        }
        if (!exp || exp.length > 256) {
          return { error: '请为 ' + appName + ' 填写成功响应包含的文本，最多 256 字。' }
        }
        const proxy = Number(px)
        if (px && (!Number.isInteger(proxy) || proxy < 1 || proxy > 65535 || proxy === Number(port))) {
          return { error: '本机代理端口需为 1–65535 的整数，且不能与应用端口相同。' }
        }
        res.probe = { path: p, method: method === 'POST' ? 'POST' : 'GET', expect: exp, ...(px ? { proxyPort: proxy } : {}) }
      }
      if (opts.jarText !== undefined || Array.isArray(opts.skipJars)) {
        const rawList = opts.jarText !== undefined
          ? String(opts.jarText).split(/[\s,，]+/).filter(Boolean)
          : (opts.skipJars || []).map(x => String(x || '').trim()).filter(Boolean)
        const dedup = [...new Set(rawList)]
        if (dedup.some(jar => !/^[a-z0-9_][a-z0-9._+-]*\.jar$/i.test(jar))) {
          return { error: '请填写完整的 JAR 文件名，不支持路径或通配符。' }
        }
        if (dedup.length > 0 || opts.keepEmptySkipJars) res.skipJars = dedup
      }
      return { value: res }
    }

    function edgeKey(from, to) {
      return `${from}\0${to}`
    }

    function wouldEdgeCreateCycle(edges, from, to) {
      if (!from || !to || from === to) return true
      const adj = new Map()
      for (const e of edges || []) {
        if (!e?.from || !e?.to || e.from === e.to) continue
        if (!adj.has(e.from)) adj.set(e.from, [])
        adj.get(e.from).push(e.to)
      }
      // Check if `from` is already reachable from `to`
      const stack = [to]
      const visited = new Set([to])
      while (stack.length) {
        const cur = stack.pop()
        if (cur === from) return true
        for (const nxt of adj.get(cur) || []) {
          if (!visited.has(nxt)) {
            visited.add(nxt)
            stack.push(nxt)
          }
        }
      }
      return false
    }

    function normalizeDagEdgeList(rawEdges, validDirs) {
      const result = []
      const seen = new Set()
      for (const raw of rawEdges || []) {
        const from = String(raw?.from || '').trim()
        const to = String(raw?.to || '').trim()
        if (!from || !to || from === to) continue
        if (validDirs && (!validDirs.has(from) || !validDirs.has(to))) continue
        const key = edgeKey(from, to)
        if (seen.has(key)) continue
        if (wouldEdgeCreateCycle(result, from, to)) continue
        seen.add(key)
        result.push({ from, to })
      }
      return result
    }

    function computeWorkflowTopology(activeDirs, edges, byDir = new Map()) {
      const dirSet = new Set(activeDirs || [])
      const validEdges = normalizeDagEdgeList(edges, dirSet)
      const incoming = new Map()
      const outgoing = new Map()
      const connectedSet = new Set()
      for (const d of dirSet) {
        incoming.set(d, [])
        outgoing.set(d, [])
      }
      for (const e of validEdges) {
        connectedSet.add(e.from)
        connectedSet.add(e.to)
        incoming.get(e.to).push(e.from)
        outgoing.get(e.from).push(e.to)
      }
      const sortDirs = dirs => dirs.slice().sort((a, b) => {
        const aa = byDir.get(a)
        const ab = byDir.get(b)
        const fa = aa?.framework === 'frontend' ? 1 : 0
        const fb = ab?.framework === 'frontend' ? 1 : 0
        if (fa !== fb) return fa - fb
        const na = String(aa?.name || a)
        const nb = String(ab?.name || b)
        return na.localeCompare(nb)
      })
      const connectedDirs = sortDirs([...connectedSet])
      const independentDirs = sortDirs([...dirSet].filter(d => !connectedSet.has(d)))
      const depthMap = new Map()
      const visiting = new Set()
      const depthOf = dir => {
        if (depthMap.has(dir)) return depthMap.get(dir)
        if (visiting.has(dir)) return 0
        visiting.add(dir)
        let d = 0
        for (const dep of incoming.get(dir) || []) d = Math.max(d, depthOf(dep) + 1)
        visiting.delete(dir)
        depthMap.set(dir, d)
        return d
      }
      const layers = []
      for (const d of connectedDirs) {
        const col = depthOf(d)
        ;(layers[col] ||= []).push(d)
      }
      const cleanLayers = layers.filter(l => Array.isArray(l) && l.length > 0).map(sortDirs)
      return {
        validEdges,
        incoming,
        outgoing,
        connectedDirs,
        independentDirs,
        layers: cleanLayers,
        depthMap,
      }
    }

    function deriveStagesFromEdges(enabledDirs, edges, byDir = new Map()) {
      const active = [...new Set((enabledDirs || []).filter(Boolean))]
      if (!active.length) return []
      const topo = computeWorkflowTopology(active, edges, byDir)
      if (!topo.validEdges.length) {
        return [topo.independentDirs]
      }
      const stages = topo.layers.map(l => [...l])
      // 独立并行节点并入第 1 步，避免在只看 stages 的旧版兼容路径中干等无关依赖
      if (topo.independentDirs.length) {
        if (stages.length) stages[0] = [...stages[0], ...topo.independentDirs]
        else stages.push([...topo.independentDirs])
      }
      return stages.filter(s => s.length > 0)
    }

    function buildWorkflowChainLabels(edges, byDir = new Map()) {
      if (!Array.isArray(edges) || !edges.length) return []
      const inDeg = new Map()
      const outMap = new Map()
      const nodes = new Set()
      for (const e of edges) {
        if (!e?.from || !e?.to || e.from === e.to) continue
        nodes.add(e.from)
        nodes.add(e.to)
        if (!outMap.has(e.from)) outMap.set(e.from, [])
        outMap.get(e.from).push(e.to)
        inDeg.set(e.to, (inDeg.get(e.to) || 0) + 1)
        if (!inDeg.has(e.from)) inDeg.set(e.from, 0)
      }
      const nameOf = dir => byDir.get(dir)?.name || dir
      const sources = [...nodes]
        .filter(d => (inDeg.get(d) || 0) === 0)
        .sort((a, b) => nameOf(a).localeCompare(nameOf(b)))
      const chains = []
      const seenChains = new Set()
      const dfs = (cur, path) => {
        const nexts = (outMap.get(cur) || [])
          .filter(n => !path.includes(n))
          .sort((a, b) => nameOf(a).localeCompare(nameOf(b)))
        if (!nexts.length) {
          if (path.length >= 2) {
            const label = path.map(nameOf).join(' → ')
            if (!seenChains.has(label)) {
              seenChains.add(label)
              chains.push(label)
            }
          }
          return
        }
        for (const nxt of nexts) dfs(nxt, [...path, nxt])
      }
      for (const s of sources) dfs(s, [s])
      return chains
    }

    function computeSuggestedWorkflowEdges(folderApps) {
      if (!Array.isArray(folderApps) || !folderApps.length) {
        return { edges: [], chainLabels: [], chainLabel: '', hasSuggestions: false }
      }
      const byDir = new Map(folderApps.map(a => [a.directory, a]))
      const backends = folderApps.filter(a => a.framework !== 'frontend')
      const frontends = folderApps.filter(a => a.framework === 'frontend')
      const candidates = []
      const seen = new Set()
      const addCandidate = (from, to, reason, warning = '') => {
        if (!from || !to || from === to) return
        if (!byDir.has(from) || !byDir.has(to)) return
        const key = edgeKey(from, to)
        if (seen.has(key)) return
        seen.add(key)
        candidates.push({
          from,
          to,
          reason: String(reason || '').trim(),
          ...(warning ? { warning: String(warning) } : {}),
        })
      }
      // 1. 后端 startupHints（含 SOA、*service、SSO 识别）
      for (const app of backends) {
        for (const hint of app.startupHints || []) {
          if (!hint?.directory) continue
          const fromApp = byDir.get(hint.directory)
          if (!fromApp || fromApp.framework === 'frontend' || fromApp.directory === app.directory) continue
          addCandidate(fromApp.directory, app.directory, hint.reason || '引用依赖', hint.warning || '')
        }
      }
      // 2. 前端代理端口在本组唯一匹配且无 proxyMismatch
      for (const fe of frontends) {
        const matchedPort = Number(fe.web?.matchedBackendPort)
        if (!Number.isInteger(matchedPort) || matchedPort <= 0 || fe.web?.proxyMismatch) continue
        const matches = backends.filter(b => Number(b.port) === matchedPort)
        if (matches.length === 1) {
          addCandidate(matches[0].directory, fe.directory, '前端代理')
        }
      }
      // 剔除会构成环路的建议边
      const edges = []
      for (const cand of candidates) {
        if (!wouldEdgeCreateCycle(edges, cand.from, cand.to)) {
          edges.push(cand)
        }
      }
      const chainLabels = buildWorkflowChainLabels(edges, byDir)
      return {
        edges,
        chainLabels,
        chainLabel: chainLabels.join('；'),
        hasSuggestions: edges.length > 0,
      }
    }

    function computeSuggestedGroupStages(folderApps) {
      const sug = computeSuggestedWorkflowEdges(folderApps)
      if (!sug.hasSuggestions) return { stages: [], chainLabel: '', chainLabels: [], hasHints: false, edges: [] }
      const byDir = new Map((folderApps || []).map(a => [a.directory, a]))
      const topo = computeWorkflowTopology((folderApps || []).map(a => a.directory), sug.edges, byDir)
      return {
        edges: sug.edges,
        stages: topo.layers,
        chainLabels: sug.chainLabels,
        chainLabel: sug.chainLabel,
        hasHints: true,
      }
    }

    function getNodeWaitingLabel(app) {
      const rt = app?.runtime || {}
      if (rt.status !== 'starting') return ''
      const msg = String(rt.startupMessage || '').trim()
      const prereq = /^等待前置就绪[（(]([^）)]+)[）)]$/.exec(msg)
      if (prereq) return `等待 ${prereq[1]} 就绪`
      const stepWait = /^等待第\s*\d+\s*步完成[（(]([^）)]+)[）)]$/.exec(msg)
      if (stepWait) return `等待 ${stepWait[1]} 就绪`
      if (/^等待\s+/.test(msg) && !msg.endsWith('就绪')) return msg
      return ''
    }

    function appDisplayStatus(app) {
      return getNodeWaitingLabel(app) ? 'waiting' : (app.runtime?.status || 'idle')
    }

    function hasPendingJavaChanges(runtime, pendingMode) {
      return runtime.active && runtime.status !== 'stopping' && runtime.jrebel
        && runtime.javaChangesPending && !runtime.compiling && !pendingMode
    }

    function javaChangeHint(runtime, message) {
      if (!runtime.javaChangedFiles?.length) return message
      return [message, ...runtime.javaChangedFiles].join('\n')
    }

    function currentCompileState(runtime) {
      const result = runtime.compileState
      if (result?.mode === 'classes' && Date.parse(result.finishedAt) < runtime.startedAtMs) return null
      return result
    }

    function activeBuildMode(runtime, pendingMode) {
      return pendingMode || (runtime.compiling ? (runtime.compileState?.mode || 'classes') : '')
    }

    function hotCompileAction(runtime, mode, expiredAt = 0) {
      const idle = { state: 'idle', label: '热编译', glyph: 'bolt' }
      if (mode === 'classes') return { state: 'running', label: '编译中…', glyph: 'refresh' }
      if (mode) return idle
      const result = currentCompileState(runtime)
      if (result?.mode === 'classes' && result.status === 'failed') {
        return { state: 'failed', label: '重新编译', glyph: 'refresh', title: javaChangeHint(runtime, result.message) }
      }
      if (hasPendingJavaChanges(runtime, mode)) {
        return { state: 'pending', label: '立即编译', glyph: 'bolt', title: javaChangeHint(runtime, '检测到 Java 源码改动，点击热编译') }
      }
      if (result?.mode === 'classes' && result.status === 'ok') {
        const until = Date.parse(result.finishedAt) + 3000
        if (until > Date.now() && until !== expiredAt) {
          return { state: 'ok', label: '编译完成', glyph: 'check', title: result.message, until }
        }
      }
      return idle
    }

    function shouldShowStartupMessage(app, waitingLabel = '') {
      const msg = String(app?.runtime?.startupMessage || '').trim()
      if (!msg) return false
      if (waitingLabel) return false
      const name = String(app?.name || '').trim()
      if (name && msg === `等待 ${name} 就绪`) return false
      return true
    }

    function flowSymbol(framework) {
      const fw = framework === 'frontend' ? 'frontend' : (framework === 'f9' ? 'f9' : 'f10')
      return h('svg', { className: 'f10-flow-symbol', 'data-fw': fw, viewBox: '0 0 20 20', fill: 'none', 'aria-hidden': true },
        fw === 'frontend' ? [
          h('rect', { key: 'win', x: 2.25, y: 3.5, width: 15.5, height: 13, rx: 2.4, fill: 'currentColor', fillOpacity: 0.14 }),
          h('path', { key: 'bar', d: 'M2.5 7.2h15M5.2 5.35h.01M7.6 5.35h.01M8.2 10.6l-1.9 1.75 1.9 1.75M11.8 10.6l1.9 1.75-1.9 1.75' }),
        ] : fw === 'f9' ? [
          h('rect', { key: 'r1', x: 2.5, y: 3.5, width: 15, height: 5.5, rx: 1.8, fill: 'currentColor', fillOpacity: 0.14 }),
          h('rect', { key: 'r2', x: 2.5, y: 11, width: 15, height: 5.5, rx: 1.8, fill: 'currentColor', fillOpacity: 0.14 }),
          h('path', { key: 'd1', d: 'M5.5 6.25h.01M8 6.25h.01M12.5 6.25h2M5.5 13.75h.01M8 13.75h.01M12.5 13.75h2' }),
        ] : [
          h('path', { key: 'top', d: 'M10 2.5 17 6.2 10 9.9 3 6.2Z', fill: 'currentColor', fillOpacity: 0.18 }),
          h('path', { key: 'mid', d: 'M3 10l7 3.7L17 10M3 13.8l7 3.7 7-3.7' }),
        ])
    }

    function collectPrereqAncestors(edges, targetDir) {
      if (!targetDir || !Array.isArray(edges) || !edges.length) return []
      const rev = new Map()
      for (const e of edges) {
        if (!e?.from || !e?.to || e.from === e.to) continue
        if (!rev.has(e.to)) rev.set(e.to, [])
        rev.get(e.to).push(e.from)
      }
      const visited = new Set()
      const queue = [...(rev.get(targetDir) || [])]
      for (const d of queue) visited.add(d)
      while (queue.length) {
        const cur = queue.shift()
        for (const prev of rev.get(cur) || []) {
          if (prev !== targetDir && !visited.has(prev)) {
            visited.add(prev)
            queue.push(prev)
          }
        }
      }
      return [...visited]
    }

    const DAG_LAYOUT = {
      nodeW: 244,
      nodeH: 92,
      colGap: 76,
      rowGap: 22,
      padX: 34,
      padY: 26,
      minW: 640,
      minH: 148,
      pinGapOut: 6,
      pinGapIn: 10,
    }

    function layoutWorkflowDag(canvasDirs, confirmedEdges, suggestedEdges, byDir = new Map(), customPositions = null) {
      const canvasSet = new Set(canvasDirs || [])
      const confirmed = normalizeDagEdgeList(confirmedEdges, canvasSet)
      const confirmedKeys = new Set(confirmed.map(e => edgeKey(e.from, e.to)))
      const suggested = []
      const previewNodeSet = new Set(canvasSet)
      const tempEdges = [...confirmed]
      for (const s of suggestedEdges || []) {
        if (!s?.from || !s?.to || s.from === s.to) continue
        if (!byDir.has(s.from) || !byDir.has(s.to)) continue
        const key = edgeKey(s.from, s.to)
        if (confirmedKeys.has(key)) continue
        if (wouldEdgeCreateCycle(tempEdges, s.from, s.to)) continue
        suggested.push(s)
        tempEdges.push({ from: s.from, to: s.to })
        previewNodeSet.add(s.from)
        previewNodeSet.add(s.to)
      }
      const displayEdges = [
        ...confirmed.map(e => ({ ...e, kind: 'confirmed', key: edgeKey(e.from, e.to) })),
        ...suggested.map(e => ({ ...e, kind: 'suggested', key: edgeKey(e.from, e.to) })),
      ]
      const topo = computeWorkflowTopology([...previewNodeSet], displayEdges, byDir)
      const independentCanvasDirs = topo.independentDirs.filter(d => canvasSet.has(d))
      const previewOnlyDirs = new Set(topo.connectedDirs.filter(d => !canvasSet.has(d)))
      const { nodeW, nodeH, colGap, rowGap, padX, padY, minW, minH, pinGapOut, pinGapIn } = DAG_LAYOUT
      const readCustomPos = dir => {
        if (!customPositions) return null
        const raw = customPositions instanceof Map ? customPositions.get(dir) : customPositions[dir]
        const x = Number(raw?.x)
        const y = Number(raw?.y)
        return Number.isFinite(x) && Number.isFinite(y) ? { x: Math.round(x), y: Math.round(y) } : null
      }
      const positions = new Map()
      let width = minW
      let height = minH

      if (topo.layers.length > 0) {
        const colCount = topo.layers.length
        const maxRows = topo.layers.reduce((m, l) => Math.max(m, l.length), 0)
        const calcW = padX * 2 + colCount * nodeW + Math.max(0, colCount - 1) * colGap
        const calcH = padY * 2 + maxRows * nodeH + Math.max(0, maxRows - 1) * rowGap
        width = Math.max(minW, calcW)
        height = Math.max(minH, calcH)
        const offsetX = Math.max(0, (width - calcW) / 2)
        topo.layers.forEach((layer, colIdx) => {
          const colH = layer.length * nodeH + Math.max(0, layer.length - 1) * rowGap
          const startY = (height - colH) / 2
          const autoX = offsetX + padX + colIdx * (nodeW + colGap)
          layer.forEach((dir, rowIdx) => {
            const custom = readCustomPos(dir)
            const x = custom ? custom.x : Math.round(autoX)
            const y = custom ? custom.y : Math.round(startY + rowIdx * (nodeH + rowGap))
            width = Math.max(width, x + nodeW + 30)
            height = Math.max(height, y + nodeH + 30)
            positions.set(dir, {
              x,
              y,
              colIdx,
              rowIdx,
              step: colIdx + 1,
              isCustom: Boolean(custom),
            })
          })
        })
      } else if (independentCanvasDirs.length > 0) {
        const perRow = Math.min(independentCanvasDirs.length, 3)
        const rows = Math.ceil(independentCanvasDirs.length / perRow)
        const hGap = 40
        const calcW = padX * 2 + perRow * nodeW + Math.max(0, perRow - 1) * hGap
        const calcH = padY * 2 + rows * nodeH + Math.max(0, rows - 1) * rowGap
        width = Math.max(minW, calcW)
        height = Math.max(minH, calcH)
        independentCanvasDirs.forEach((dir, idx) => {
          const colIdx = idx % perRow
          const rowIdx = Math.floor(idx / perRow)
          const rowCount = Math.min(perRow, independentCanvasDirs.length - rowIdx * perRow)
          const rowW = rowCount * nodeW + Math.max(0, rowCount - 1) * hGap
          const startX = (width - rowW) / 2
          const gridH = rows * nodeH + Math.max(0, rows - 1) * rowGap
          const startY = (height - gridH) / 2
          const custom = readCustomPos(dir)
          const x = custom ? custom.x : Math.round(startX + colIdx * (nodeW + hGap))
          const y = custom ? custom.y : Math.round(startY + rowIdx * (nodeH + rowGap))
          width = Math.max(width, x + nodeW + 30)
          height = Math.max(height, y + nodeH + 30)
          positions.set(dir, {
            x,
            y,
            colIdx,
            rowIdx,
            step: null,
            isCustom: Boolean(custom),
          })
        })
      }
      const renderedEdges = displayEdges.map(edge => {
        const pFrom = positions.get(edge.from)
        const pTo = positions.get(edge.to)
        if (!pFrom || !pTo) return null
        const x1 = pFrom.x + nodeW + pinGapOut
        const y1 = pFrom.y + nodeH / 2
        const x2 = pTo.x - pinGapIn
        const y2 = pTo.y + nodeH / 2
        const dx = x2 - x1
        const colSpan = pTo.colIdx - pFrom.colIdx
        let cx1
        let cy1
        let cx2
        let cy2
        if (dx < 18) {
          const swing = Math.max(58, Math.abs(y2 - y1) * 0.35 + 48)
          const midY = (y1 + y2) / 2
          cx1 = x1 + swing
          cy1 = y1 + (y2 >= y1 ? 42 : -42)
          cx2 = x2 - swing
          cy2 = midY
        } else if (colSpan > 1 && Math.abs(y2 - y1) < 36) {
          const arcY = Math.max(14, Math.min(y1, y2) - (nodeH / 2 + 24))
          cx1 = x1 + Math.max(44, dx * 0.24)
          cy1 = arcY
          cx2 = x2 - Math.max(44, dx * 0.24)
          cy2 = arcY
        } else {
          const bend = Math.max(36, dx * 0.48)
          cx1 = x1 + bend
          cy1 = y1
          cx2 = x2 - bend
          cy2 = y2
        }
        const d = `M ${x1} ${y1} C ${cx1} ${cy1}, ${cx2} ${cy2}, ${x2} ${y2}`
        const midX = 0.125 * x1 + 0.375 * cx1 + 0.375 * cx2 + 0.125 * x2
        const midY = 0.125 * y1 + 0.375 * cy1 + 0.375 * cy2 + 0.125 * y2
        const arrowAngle = Math.atan2(y2 - cy2, x2 - cx2) * 180 / Math.PI
        return { ...edge, x1, y1, x2, y2, cx1, cy1, cx2, cy2, d, midX, midY, arrowAngle }
      }).filter(Boolean)

      return {
        confirmed,
        suggested,
        displayEdges: renderedEdges,
        layers: topo.layers,
        connectedDirs: topo.connectedDirs,
        independentDirs: independentCanvasDirs,
        previewOnlyDirs,
        positions,
        width,
        height,
      }
    }

    function deriveGroupStartup(folderApps, groupStartup, legacyProjectPrefs = {}) {
      const apps = Array.isArray(folderApps) ? folderApps : []
      const allDirs = apps.map(a => a.directory)
      const byDir = new Map(apps.map(a => [a.directory, a]))
      const dirByNorm = new Map(apps.map(a => [groupKeyFor(a.directory), a.directory]))
      const canonicalDir = d => (byDir.has(d) ? d : (dirByNorm.get(groupKeyFor(d)) || ''))
      const validDirs = new Set(allDirs)
      const appOptions = {}
      if (groupStartup && (Array.isArray(groupStartup.edges) || Array.isArray(groupStartup.stages) || Array.isArray(groupStartup.disabled))) {
        const rawDisabled = new Set((groupStartup.disabled || []).map(canonicalDir).filter(Boolean))
        const cleanedStages = []
        const stageDirs = new Set()
        for (const rawStage of groupStartup.stages || []) {
          if (!Array.isArray(rawStage)) continue
          const st = []
          for (const rawDir of rawStage) {
            const d = canonicalDir(rawDir)
            if (d && !rawDisabled.has(d) && !stageDirs.has(d)) {
              st.push(d)
              stageDirs.add(d)
            }
          }
          if (st.length) cleanedStages.push(st)
        }
        const mappedEdges = Array.isArray(groupStartup.edges)
          ? groupStartup.edges.map(e => ({ from: canonicalDir(e?.from), to: canonicalDir(e?.to) }))
          : []
        const edgeDirs = new Set()
        for (const e of mappedEdges) {
          if (e.from && e.to && e.from !== e.to && !rawDisabled.has(e.from) && !rawDisabled.has(e.to)) {
            edgeDirs.add(e.from)
            edgeDirs.add(e.to)
          }
        }
        // 白名单语义：只有明确在服务端 stages 或 edges 中的应用属于画布区联启清单，其余（含新增工程）留在下方托盘
        const canvasSet = new Set([...stageDirs, ...edgeDirs])
        const canvasDirs = allDirs.filter(d => canvasSet.has(d))
        const disabled = allDirs.filter(d => !canvasSet.has(d))
        let edges = normalizeDagEdgeList(mappedEdges, canvasSet)
        let source = 'saved'
        // 兼容旧版 settings.json：后端 normalizeGroup 会把缺失的 edges 补成 []，
        // 而新版 0 连线保存生成的 stages 长度恒 <= 1，因此仅当 edges 为空且存在多阶段 stages 时无损还原相邻阶段依赖
        if (!edges.length && cleanedStages.length > 1) {
          const derived = []
          for (let i = 0; i < cleanedStages.length - 1; i++) {
            for (const from of cleanedStages[i]) {
              for (const to of cleanedStages[i + 1]) {
                derived.push({ from, to })
              }
            }
          }
          edges = normalizeDagEdgeList(derived, canvasSet)
          source = 'saved-legacy'
        }
        const rawOpts = groupStartup.appOptions || {}
        for (const [rawDir, opt] of Object.entries(rawOpts)) {
          const dir = canonicalDir(rawDir)
          if (!dir || !validDirs.has(dir) || !opt) continue
          appOptions[dir] = {
            ...(opt.probe ? { probe: { ...opt.probe } } : {}),
            ...(Array.isArray(opt.skipJars) ? { skipJars: [...opt.skipJars], jarText: opt.skipJars.join(', ') } : {}),
          }
        }
        const stages = deriveStagesFromEdges(canvasDirs, edges, byDir)
        return { canvasDirs, edges, stages, disabled, appOptions, source }
      }

      // 兼容迁移：若服务端尚未保存组级配置，检查旧 localStorage f9Startup.dependsOn，精确提取为有向边并仅将相关应用加入联启画布
      let hasLegacy = false
      const legacyEdges = []
      const legacyDirs = new Set()
      for (const app of apps) {
        const legacy = legacyProjectPrefs?.[app.directory]?.f9Startup
        if (!legacy) continue
        if (legacy.probe || (Array.isArray(legacy.skipJars) && legacy.skipJars.length)) {
          hasLegacy = true
          legacyDirs.add(app.directory)
          appOptions[app.directory] = {
            ...(legacy.probe ? { probe: { ...legacy.probe } } : {}),
            ...(Array.isArray(legacy.skipJars) ? { skipJars: [...legacy.skipJars], jarText: legacy.skipJars.join(', ') } : {}),
          }
        }
        const deps = (legacy.dependsOn || []).map(canonicalDir).filter(d => d && d !== app.directory)
        if (deps.length) {
          hasLegacy = true
          legacyDirs.add(app.directory)
          for (const dep of deps) {
            legacyDirs.add(dep)
            legacyEdges.push({ from: dep, to: app.directory })
          }
        }
      }
      if (hasLegacy) {
        const canvasDirs = allDirs.filter(d => legacyDirs.has(d))
        const canvasSet = new Set(canvasDirs)
        const disabled = allDirs.filter(d => !canvasSet.has(d))
        const edges = normalizeDagEdgeList(legacyEdges, canvasSet)
        const stages = deriveStagesFromEdges(canvasDirs, edges, byDir)
        return { canvasDirs, edges, stages, disabled, appOptions, source: 'legacy' }
      }

      // 默认状态（白名单）：全部应用在下方「可添加应用」托盘，不自动全选文件夹
      return { canvasDirs: [], edges: [], stages: [], disabled: allDirs, appOptions, source: 'default' }
    }

    function isNativeContextMenuEvent(event) {
      const target = event?.target
      if (target?.closest?.('input, textarea, select, [contenteditable="true"], [contenteditable=""]')) return true
      const tag = String(target?.tagName || '').toLowerCase()
      if (tag === 'input' || tag === 'textarea' || tag === 'select' || target?.isContentEditable) return true
      const sel = typeof window !== 'undefined' ? window.getSelection?.()?.toString?.()?.trim() : ''
      return Boolean(sel)
    }

    function formatIsoTime(iso) {
      if (!iso) return ''
      try {
        const d = new Date(iso)
        return [d.getHours(), d.getMinutes(), d.getSeconds()].map(n => String(n).padStart(2, '0')).join(':')
      } catch {
        return ''
      }
    }

    function formatMemGb(bytes) {
      const n = Number(bytes)
      if (!Number.isFinite(n) || n <= 0) return ''
      return `${(n / (1024 ** 3)).toFixed(1)} GB`
    }

    function formatDurationLabel(ms) {
      if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return ''
      const sec = ms / 1000
      if (sec < 60) {
        return sec < 10 ? `${sec.toFixed(1)}秒` : `${Math.floor(sec)}秒`
      }
      const m = Math.floor(sec / 60)
      const rem = Math.floor(sec % 60)
      return `${m}分${String(rem).padStart(2, '0')}秒`
    }

    function getRunElapsedMs(rt, nowMs) {
      if (!rt) return null
      if (rt.status === 'running' && typeof rt.readyDurationMs === 'number') return rt.readyDurationMs
      if ((rt.status === 'stopped' || rt.status === 'failed') && rt.endedAtMs && rt.startedAtMs) {
        return Math.max(0, rt.endedAtMs - rt.startedAtMs)
      }
      if (rt.active && rt.startedAtMs) return Math.max(0, nowMs - rt.startedAtMs)
      return null
    }

    function getStageDurationMs(st, nowMs) {
      if (!st) return null
      if (st.status === 'running' && st.startedAtMs) return Math.max(0, nowMs - st.startedAtMs)
      return typeof st.durationMs === 'number' ? st.durationMs : null
    }

    function f9StartupPlan(root, projects, edits = {}, suggest = false) {
      const scope = app => normKey(app.workspaceRoot || app.workspaceId || app.groupPath).replaceAll('/', '\\')
      const apps = new Map(projects.filter(app => app.framework === 'f9' && scope(app) === scope(root))
        .map(app => [app.directory, app]))
      const saved = readProjectPrefs()
      const config = dir => edits[dir] || saved[dir]?.f9Startup || {}
      const ports = new Map()
      const depths = new Map()
      const stack = []
      const nodes = []
      const stages = []
      const warnings = new Set()
      const additions = {}
      let error = ''
      function visit(app) {
        const dir = app.directory
        if (depths.has(dir)) return depths.get(dir)
        if (stack.some(p => p.directory === dir)) throw new Error('循环依赖：' + [...stack, app].map(p => p.name).join(' → '))
        const port = Number(app.port)
        if (port && ports.has(port)) throw new Error('端口 ' + port + ' 冲突，' + ports.get(port) + ' 和 ' + app.name + ' 不能同时启动。')
        if (port) ports.set(port, app.name)
        stack.push(app)
        const prefs = config(dir)
        const dependsOn = new Set(prefs.dependsOn || [])
        for (const hint of app.startupHints || []) {
          if (suggest && apps.has(hint.directory) && !dependsOn.has(hint.directory)) {
            dependsOn.add(hint.directory)
            additions[dir] = { ...prefs, dependsOn: [...dependsOn] }
          }
          if (dependsOn.has(hint.directory) && hint.warning) warnings.add(hint.warning)
        }
        let depth = 0
        for (const dependency of dependsOn) {
          const child = apps.get(dependency)
          if (!child) throw new Error(app.name + ' 的前置应用不在当前工作区，请移除或重新添加：' + dependency)
          depth = Math.max(depth, visit(child) + 1)
        }
        stack.pop()
        depths.set(dir, depth)
        ;(stages[depth] ||= []).push(app)
        const node = { directory: dir, dependsOn: [...dependsOn] }
        const { path = '', method = 'GET', expect = '', proxyPort = '' } = prefs.probe || {}
        if (path || expect || proxyPort) {
          if (path.length > 512 || !/^\/[A-Za-z0-9_.~/-]*$/.test(path) || path.includes('//') || path.split('/').some(s => s === '.' || s === '..')) {
            throw new Error(app.name + ' 的检查路径应以 / 开头，填写应用内路径，不含域名和查询参数。')
          }
          if (!expect.trim() || expect.length > 256) throw new Error('请为 ' + app.name + ' 填写成功响应包含的文本，最多 256 字。')
          const proxy = Number(proxyPort)
          if (proxyPort && (!Number.isInteger(proxy) || proxy < 1 || proxy > 65535 || proxy === port)) {
            throw new Error('本机代理端口需为 1–65535 的整数，且不能与应用端口相同。')
          }
          node.probe = { path, method, expect, ...(proxyPort ? { proxyPort: proxy } : {}) }
        }
        if (prefs.jarText !== undefined || prefs.skipJars) {
          node.skipJars = [...new Set((prefs.jarText ?? prefs.skipJars.join(',')).split(/[\s,，]+/).filter(Boolean))]
          if (node.skipJars.some(jar => !/^[a-z0-9_][a-z0-9._+-]*\.jar$/i.test(jar))) {
            throw new Error('请填写完整的 JAR 文件名，不支持路径或通配符。')
          }
        }
        nodes.push(node)
        return depth
      }
      try { visit(root) } catch (e) { error = e.message }
      return { nodes, stages, warnings: [...warnings], additions, apps, config, current: config(root.directory),
        layout: saved[root.directory]?.f9StartupLayout || {}, error }
    }

    function readF9MemoryForm(options = '') {
      const raw = options.trim()
      const values = {}
      let mode = raw ? 'custom' : 'inherit'
      for (const argument of raw.match(/\S+/g) || []) {
        const field = JVM_MEMORY_FIELDS.find(item => argument.startsWith(item.flag))
        const size = field && /^(\d+)([kmg]?)$/i.exec(argument.slice(field.flag.length))
        const units = { '': 1 / (1024 ** 2), k: 1 / 1024, m: 1, g: 1024 }
        const mb = size ? Number(size[1]) * units[size[2].toLowerCase()] : NaN
        if (!Number.isSafeInteger(mb) || mb <= 0 || values[field.key] !== undefined) {
          mode = 'advanced'
          break
        }
        values[field.key] = String(mb)
      }
      const form = { mode, values, raw }
      return { ...form, saved: writeF9MemoryForm(form) }
    }

    function writeF9MemoryForm({ mode, values, raw }) {
      if (mode === 'inherit' || mode === 'empty') return ''
      if (mode === 'advanced') return raw.trim()
      return JVM_MEMORY_FIELDS
        .filter(field => values[field.key])
        .map(field => field.flag + values[field.key] + 'm')
        .join(' ')
    }

    function resolveEffectiveUrl(app, runtime, customVisitPath) {
      if (!app) return ''
      const isFe = app.framework === 'frontend'
      const rawDefault = (isFe ? (runtime?.url || app.url) : app.url) || ''
      const custom = typeof customVisitPath === 'string' ? customVisitPath.trim() : ''
      if (!custom) return rawDefault
      if (/^https?:\/\//i.test(custom)) return custom
      let origin = ''
      try {
        if (rawDefault) origin = new URL(rawDefault).origin
      } catch {
        origin = ''
      }
      if (!origin && app.port) origin = 'http://localhost:' + app.port
      if (!origin) return rawDefault
      return origin + (custom.startsWith('/') ? custom : '/' + custom)
    }

    function frameworkBadgeClass(framework) {
      if (framework === 'f9') return 'f10-badge--f9'
      if (framework === 'frontend') return 'f10-badge--fe'
      return 'f10-badge--f10'
    }

    function field(label, control, fullWidth = false, key, codeKey = '') {
      return h('label', { key, className: 'f10-field' + (fullWidth ? ' f10-field--full' : '') },
        h('span', { className: 'f10-field-label' },
          h('span', null, label),
          codeKey ? h('span', { className: 'f10-key-tag' }, codeKey) : null),
        control)
    }

    function stateWeight(status) {
      if (status === 'running') return 0
      if (status === 'waiting-debugger' || status === 'starting' || status === 'stopping') return 1
      if (status === 'failed') return 2
      return 3
    }

    function parseRgbLuminance(color) {
      const m = /^rgba?\(\s*(\d+(?:\.\d+)?)\s*[,\s]\s*(\d+(?:\.\d+)?)\s*[,\s]\s*(\d+(?:\.\d+)?)(?:\s*[,/]\s*(\d+(?:\.\d+)?))?\s*\)$/i.exec(String(color || '').trim())
      if (!m) return null
      const alpha = m[4] == null ? 1 : Number(m[4])
      if (alpha < 0.2) return null
      return 0.299 * Number(m[1]) + 0.587 * Number(m[2]) + 0.114 * Number(m[3])
    }

    function readExplicitTheme(el) {
      if (!el) return ''
      const attr = el.getAttribute?.('data-theme') || el.getAttribute?.('data-color-mode')
      if (attr) return /dark/i.test(attr) ? 'dark' : /light/i.test(attr) ? 'light' : ''
      const cls = el.className && String(el.className)
      const hit = /(?:^|\s)(dark|light)(?:\s|$)/i.exec(cls || '')
      return hit ? hit[1].toLowerCase() : ''
    }

    function prefersDarkTheme(panelEl) {
      if (typeof document !== 'undefined') {
        const root = document.documentElement
        const body = document.body
        const hostEls = [panelEl?.parentElement, body, root].filter(Boolean)
        for (const el of hostEls) {
          const explicit = readExplicitTheme(el)
          if (explicit) return explicit === 'dark'
        }
        try {
          if (panelEl) {
            const panelStyle = getComputedStyle(panelEl)
            if (panelStyle.getPropertyValue('--dsw-alias-bg-layer-1').trim()) {
              const lum = parseRgbLuminance(panelStyle.backgroundColor)
              if (lum !== null) return lum < 128
            }
          }
          for (const el of hostEls) {
            const scheme = getComputedStyle(el).getPropertyValue('color-scheme').trim()
            if (/^dark(?:\s|$)/i.test(scheme)) return true
            if (/^light(?:\s|$)/i.test(scheme)) return false
          }
        } catch {
          // ignore computed style errors
        }
      }
      try {
        return typeof window !== 'undefined' && Boolean(window.matchMedia?.('(prefers-color-scheme: dark)').matches)
      } catch {
        return false
      }
    }

    function findSiblingFrontendWithVar(backendProj, projects) {
      if (!backendProj || backendProj.framework === 'frontend') return null
      const gKey = normKey(backendProj.groupPath)
      return projects.find(p => p.framework === 'frontend' && normKey(p.groupPath) === gKey && p.web?.hasBackendUrlVar) || null
    }

    function findSiblingBackendForFrontend(feProj, projects) {
      if (!feProj || feProj.framework !== 'frontend') return null
      const gKey = normKey(feProj.groupPath)
      const backends = projects.filter(p => p.framework !== 'frontend' && normKey(p.groupPath) === gKey && p.port)
      if (backends.length === 1) return backends[0]
      if (backends.length > 1 && feProj.web?.matchedBackendPort) {
        return backends.find(b => b.port === feProj.web.matchedBackendPort) || backends[0]
      }
      return backends[0] || null
    }

    function pairCandidates(apps) {
      const frontends = apps.filter(app => app.framework === 'frontend' && app.f10Frontend?.primary !== false)
      const primary = frontends.filter(app => app.f10Frontend?.primary)
      return primary.length ? primary : frontends
    }

    function findPairedFrontendForF10(f10Proj, projects) {
      if (!f10Proj || f10Proj.framework !== 'f10') return null
      const gKey = normKey(f10Proj.groupPath)
      const frontends = pairCandidates(projects.filter(p => normKey(p.groupPath) === gKey))
      if (frontends.length === 1) return frontends[0]
      if (frontends.length > 1 && f10Proj.port) {
        const matched = frontends.filter(fe => fe.web?.matchedBackendPort === f10Proj.port)
        if (matched.length === 1) return matched[0]
      }
      return null
    }

    function resolveF10FrontendPair(folderApps) {
      if (!Array.isArray(folderApps) || folderApps.length < 2) return null
      const f10Backends = folderApps.filter(a => a.framework === 'f10')
      const otherBackends = folderApps.filter(a => a.framework !== 'frontend' && a.framework !== 'f10')
      const frontends = pairCandidates(folderApps)
      if (f10Backends.length === 1 && otherBackends.length === 0 && frontends.length === 1) {
        return { backend: f10Backends[0], frontend: frontends[0] }
      }
      return null
    }
