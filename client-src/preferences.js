    const PREFS_KEY = 'f10_runner_prefs_v1'

    function readPrefs() {
      try {
        if (typeof localStorage === 'undefined') return {}
        return JSON.parse(localStorage.getItem(PREFS_KEY) || '{}') || {}
      } catch {
        return {}
      }
    }

    function writePrefs(patch) {
      try {
        if (typeof localStorage === 'undefined') return
        const next = { ...readPrefs(), ...patch }
        localStorage.setItem(PREFS_KEY, JSON.stringify(next))
        return true
      } catch {
        // ignore storage failures
      }
    }

    function readProjectPrefs() {
      return readPrefs().projectPrefs || {}
    }

    function readDagLayout(gKey) {
      if (!gKey) return {}
      const raw = readPrefs().dagLayouts?.[gKey]
      if (!raw || typeof raw !== 'object') return {}
      const clean = {}
      for (const [dir, pos] of Object.entries(raw)) {
        const x = Number(pos?.x)
        const y = Number(pos?.y)
        if (Number.isFinite(x) && Number.isFinite(y)) clean[dir] = { x: Math.round(x), y: Math.round(y) }
      }
      return clean
    }

    function writeDagLayout(gKey, positions) {
      if (!gKey) return
      const cur = readPrefs().dagLayouts
      const nextLayouts = (cur && typeof cur === 'object') ? { ...cur } : {}
      const entries = positions && typeof positions === 'object' ? Object.entries(positions) : []
      if (!entries.length) {
        delete nextLayouts[gKey]
      } else {
        const clean = {}
        for (const [dir, pos] of entries) {
          const x = Number(pos?.x)
          const y = Number(pos?.y)
          if (Number.isFinite(x) && Number.isFinite(y)) clean[dir] = { x: Math.round(x), y: Math.round(y) }
        }
        if (Object.keys(clean).length) nextLayouts[gKey] = clean
        else delete nextLayouts[gKey]
      }
      writePrefs({ dagLayouts: nextLayouts })
    }

    function readProjectPref(runtimeStore, directory) {
      const server = runtimeStore.catalog.getSnapshot()?.appPrefs
      return server?.[directory] ?? readProjectPrefs()[directory] ?? {}
    }

    function postAppPrefs(path, body) {
      return json('/app-prefs' + path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-F10-Action': '1' },
        body: JSON.stringify(body),
      })
    }

    function scopedAppPrefs(records, projects) {
      const byKey = new Map(Object.entries(records).map(([dir, prefs]) => [groupKeyFor(dir), prefs]))
      const scoped = {}
      for (const { directory } of projects) {
        const record = byKey.get(groupKeyFor(directory))
        if (record) scoped[directory] = record
      }
      return scoped
    }

    async function migrateAppPrefs(view, session, workspace, attempted) {
      if (!view.appPrefs) return
      const local = readPrefs()
      const migrated = new Set(local.migratedDirs || [])
      const projects = view.projects || []
      const projectPrefs = scopedAppPrefs(local.projectPrefs || {}, projects)
      for (const dir of Object.keys(projectPrefs)) {
        const key = groupKeyFor(dir)
        if (attempted.has(key) || migrated.has(key)) delete projectPrefs[dir]
      }
      const f9Defaults = !attempted.has('defaults') && !local.migratedF9Defaults && local.f9Defaults
      if (!Object.keys(projectPrefs).length && !f9Defaults) return
      const result = await postAppPrefs('/import', { session, workspace, projectPrefs, ...(f9Defaults ? { f9Defaults } : {}) })
      const confirmed = new Set((result.imported || []).map(groupKeyFor))
      view.appPrefs = scopedAppPrefs(result.appPrefs || view.appPrefs, projects)
      const done = new Set(readPrefs().migratedDirs || [])
      for (const dir of Object.keys(projectPrefs)) {
        const key = groupKeyFor(dir)
        attempted.add(key)
        if (confirmed.has(key) || view.appPrefs[dir]) done.add(key)
      }
      if (f9Defaults) attempted.add('defaults')
      writePrefs({ migratedDirs: [...done], ...(f9Defaults ? { migratedF9Defaults: true } : {}) })
      return result.errors?.[0]?.message
    }

    function readF9Prefs(runtimeStore, projectDir, targetProject = null) {
      const defaults = runtimeStore.catalog.getSnapshot()?.appPrefs ? {} : readPrefs().f9Defaults || {}
      const proj = readProjectPref(runtimeStore, projectDir)
      const jrebelJar = proj.jrebelJar ?? defaults.jrebelJar ?? ''
      const effectiveJrebelJar = jrebelJar || targetProject?.maven?.toolchain?.jrebelJar || ''
      const hasAnyRebelXml = Boolean(
        targetProject?.maven?.hasRebelXml || targetProject?.maven?.relatedModules?.some(m => m.hasRebelXml),
      )
      const hasCustomModuleSyncMode = ['reactor', 'parallel', 'legacy'].includes(proj.moduleSyncMode)
      return {
        syncModules: proj.syncModules !== undefined ? Boolean(proj.syncModules) : true,
        moduleSyncMode: hasCustomModuleSyncMode ? proj.moduleSyncMode : (runtimeStore.catalog.getSnapshot()?.appPrefs ? '' : 'reactor'),
        hasCustomMemory: typeof proj.jvmMemoryOptions === 'string',
        hasCustomModuleSyncMode,
        jrebel: proj.jrebel !== undefined ? Boolean(proj.jrebel) : Boolean(effectiveJrebelJar && hasAnyRebelXml),
        javaHome: proj.javaHome ?? defaults.javaHome ?? '',
        mavenBin: proj.mavenBin ?? defaults.mavenBin ?? '',
        mavenSettings: proj.mavenSettings ?? defaults.mavenSettings ?? '',
        jvmMemoryOptions: typeof proj.jvmMemoryOptions === 'string' ? proj.jvmMemoryOptions : '',
        jrebelJar,
      }
    }

    function resolveProjectDebugPref(runtimeStore, projectDir, defaultPort) {
      const p = readProjectPref(runtimeStore, projectDir)
      const portNum = Number(p.debugPort)
      const validSaved = Number.isInteger(portNum) && portNum >= 1 && portNum <= 65535 ? portNum : null
      const locked = Boolean(
        validSaved && (p.customDebugPort === true || (p.customDebugPort === undefined && validSaved !== defaultPort)),
      )
      return {
        debugEnabled: p.debugEnabled !== undefined ? Boolean(p.debugEnabled) : true,
        locked,
        preferredPort: locked ? validSaved : defaultPort,
      }
    }

    function resolveProjectFrontendPref(runtimeStore, projectDir, discoveredPort = null) {
      const p = readProjectPref(runtimeStore, projectDir)
      const portNum = Number(p.frontendPort)
      const validSaved = Number.isInteger(portNum) && portNum >= 1 && portNum <= 65535 ? portNum : null
      const disc = Number.isInteger(Number(discoveredPort)) && Number(discoveredPort) >= 1 && Number(discoveredPort) <= 65535
        ? Number(discoveredPort) : null
      const locked = Boolean(
        validSaved && (p.customFrontendPort === true || (p.customFrontendPort === undefined && (!disc || validSaved !== disc))),
      )
      const mismatch = Boolean(locked && disc && validSaved !== disc)
      return {
        locked,
        preferredPort: locked ? validSaved : disc,
        savedPort: locked ? validSaved : null,
        discoveredPort: disc,
        mismatch,
      }
    }

    function saveLocalProjectPref(projectDir, patch) {
      const current = readProjectPrefs()
      const prefs = { ...current[projectDir] }
      for (const [key, value] of Object.entries(patch)) prefs[key] = value ?? ''
      writePrefs({ projectPrefs: { ...current, [projectDir]: prefs } })
    }

    function useApplicationPreferences(project, globalDefaultDebugPort, runtimeStore, actions) {
      function currentPrefs() {
        const prefs = readProjectPref(runtimeStore, project.directory)
        const debug = resolveProjectDebugPref(runtimeStore, project.directory, globalDefaultDebugPort)
        const frontend = resolveProjectFrontendPref(runtimeStore, project.directory, project.port)
        return {
          ...readF9Prefs(runtimeStore, project.directory, project),
          revision: prefs.revision || 0,
          profile: project.profiles?.includes(prefs.startupProfile) ? prefs.startupProfile : '',
          debugEnabled: debug.debugEnabled,
          debugPort: debug.locked ? String(debug.preferredPort) : '',
          frontendPort: frontend.preferredPort ? String(frontend.preferredPort) : '',
          customVisitPath: prefs.customVisitPath || '',
        }
      }
      const [initial] = useState(currentPrefs)
      const baseline = useRef(initial)
      const [profile, setProfile] = useState(initial.profile)
      const [debugEnabledInput, setDebugEnabledInput] = useState(initial.debugEnabled)
      const [debugPortInput, setDebugPortInput] = useState(initial.debugPort)
      const [frontendPortInput, setFrontendPortInput] = useState(initial.frontendPort)
      const [customVisitInput, setCustomVisitInput] = useState(initial.customVisitPath)
      const [syncModulesInput, setSyncModulesInput] = useState(initial.syncModules)
      const [moduleSyncModeInput, setModuleSyncModeInput] = useState(initial.moduleSyncMode)
      const [jrebelInput, setJrebelInput] = useState(initial.jrebel)
      const [javaHomeInput, setJavaHomeInput] = useState(initial.javaHome)
      const [mavenBinInput, setMavenBinInput] = useState(initial.mavenBin)
      const [mavenSettingsInput, setMavenSettingsInput] = useState(initial.mavenSettings)
      const [jrebelJarInput, setJrebelJarInput] = useState(initial.jrebelJar)
      function memoryForm(prefs) {
        const memory = readF9MemoryForm(prefs.jvmMemoryOptions)
        if (runtimeStore.catalog.getSnapshot().appPrefs && prefs.hasCustomMemory && !prefs.jvmMemoryOptions) {
          memory.mode = 'empty'
        }
        return { ...memory, directory: project.directory }
      }
      const [jvmMemoryForm, setJvmMemoryForm] = useState(() => memoryForm(initial))
      const [, setPrefsRevision] = useState(0)
      const previousPort = useRef(project.port)
      useEffect(() => {
        if (project.framework !== 'frontend' || previousPort.current === project.port) return
        const oldPort = previousPort.current
        previousPort.current = project.port
        const next = resolveProjectFrontendPref(runtimeStore, project.directory, project.port)
        setFrontendPortInput(value => value === String(oldPort ?? '') && !next.locked
          ? String(next.preferredPort ?? '') : value)
      }, [project.directory, project.framework, project.port])

      function reloadPrefs() {
        const next = currentPrefs()
        baseline.current = next
        setProfile(next.profile)
        setDebugEnabledInput(next.debugEnabled)
        setDebugPortInput(next.debugPort)
        setFrontendPortInput(next.frontendPort)
        setCustomVisitInput(next.customVisitPath)
        setSyncModulesInput(next.syncModules)
        setModuleSyncModeInput(next.moduleSyncMode)
        setJrebelInput(next.jrebel)
        setJavaHomeInput(next.javaHome)
        setMavenBinInput(next.mavenBin)
        setMavenSettingsInput(next.mavenSettings)
        setJrebelJarInput(next.jrebelJar)
        setJvmMemoryForm(memoryForm(next))
      }

      function resetFrontendPortOverride(targetProject) {
        if (!targetProject) return
        actions.savePreference(targetProject.directory, { frontendPort: null, customFrontendPort: false })
        if (project?.directory === targetProject.directory) {
          setFrontendPortInput(targetProject.port ? String(targetProject.port) : '')
        }
        setPrefsRevision(n => n + 1)
      }

      return {
        baseline, reloadPrefs,
        directory: project.directory, profile, setProfile, debugEnabledInput, setDebugEnabledInput,
        debugPortInput, setDebugPortInput, frontendPortInput, setFrontendPortInput, customVisitInput, setCustomVisitInput,
        syncModulesInput, setSyncModulesInput, moduleSyncModeInput, setModuleSyncModeInput, jrebelInput, setJrebelInput,
        javaHomeInput, setJavaHomeInput, mavenBinInput, setMavenBinInput, mavenSettingsInput, setMavenSettingsInput,
        jrebelJarInput, setJrebelJarInput, jvmMemoryForm, setJvmMemoryForm, resetFrontendPortOverride,
      }
    }
