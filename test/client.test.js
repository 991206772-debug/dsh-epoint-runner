import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { runInNewContext } from 'node:vm'

async function loadPanel(fetch, initialPrefs = {}, schedule = () => 0, updateEffects = false) {
  const state = []
  const effects = []
  const pendingEffects = []
  let nextState = 0
  let nextEffect = 0
  let mounted = false
  let plugin
  let mainSlot
  const react = {
    createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
    useState(initial) {
      const index = nextState++
      if (!(index in state)) state[index] = typeof initial === 'function' ? initial() : initial
      return [state[index], value => { state[index] = typeof value === 'function' ? value(state[index]) : value }]
    },
    useMemo: compute => compute(),
    useRef: current => react.useState(() => ({ current }))[0],
    useEffect(effect, deps) {
      const index = nextEffect++
      if (mounted && !updateEffects) return
      const previous = effects[index]
      if (!previous || !deps || deps.some((value, i) => !Object.is(value, previous.deps?.[i]))) {
        pendingEffects.push(() => {
          previous?.cleanup?.()
          effects[index] = { deps, cleanup: effect() }
        })
      }
    },
  }
  const source = await readFile(new URL('../client.js', import.meta.url), 'utf8')
  let prefs = JSON.stringify(initialPrefs)
  runInNewContext(source, {
    window: {
      __ModuleLoader__: { load: ({ factory }) => { plugin = factory(() => react) } },
      addEventListener() {},
    },
    document: { createElement: () => ({}), head: { appendChild() {} } },
    localStorage: { getItem: () => prefs, setItem: (_key, value) => { prefs = value } },
    fetch, AbortController, URLSearchParams,
    setTimeout: schedule,
    clearTimeout() {},
    setInterval: () => 0,
    clearInterval() {},
  })
  plugin.apply({
    effect() {},
    slots: {
      inject: (_scope, register) => register(),
      register: ({ name }, render) => { if (name === 'main') mainSlot = render },
    },
  })
  const { type: Panel, props } = mainSlot()
  const render = () => {
    nextState = 0
    nextEffect = 0
    const tree = Panel(props)
    mounted = true
    for (const effect of pendingEffects.splice(0)) effect()
    return tree
  }
  render.unmount = () => {
    for (const effect of effects.splice(0)) effect?.cleanup?.()
    state.length = 0
    mounted = false
  }
  return render
}

function findElement(node, match) {
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findElement(child, match)
      if (found) return found
    }
  } else if (node && typeof node === 'object') {
    if (match(node)) return node
    return findElement(node.children, match)
  }
}

test('log polling sends each stream cursor and displays the retained and new lines exactly once', async () => {
  const project = { directory: 'demo', framework: 'f10', name: 'demo', port: 8380 }
  const replies = [
    { logs: ['old', 'retained'], logKeep: 0, logCursor: 'a:2' },
    { logs: ['new'], logKeep: 1, logCursor: 'a:3' },
    { logs: [], logKeep: 2, logCursor: 'a:3' },
    { logs: ['restarted'], logKeep: 0, logCursor: 'b:1' },
    { logs: ['legacy full response'] },
  ]
  const queries = []
  let poll
  const render = await loadPanel(async url => {
    queries.push(new URL(url, 'http://localhost').searchParams)
    const runtime = replies[queries.length - 1]
    return Response.json({ projects: [project], selected: project.directory, runtime,
      frontendRuntime: { logs: [], logKeep: 0, logCursor: 'frontend:0' } })
  }, { viewMode: 'app', selected: project.directory }, (callback, delay) => {
    if (delay === 1100) poll = callback
  })
  render()
  await new Promise(resolve => setImmediate(resolve))
  function lines() {
    const region = findElement(render(), node => node.props['aria-label'] === '运行日志')
    return Array.from(region.children[0], line => line.children[0])
  }
  assert.deepEqual(lines(), ['old', 'retained'])
  await poll()
  assert.equal(queries[1].get('logCursor'), 'a:2')
  assert.equal(queries[1].get('frontendLogCursor'), 'frontend:0')
  assert.deepEqual(lines(), ['retained', 'new'])
  await poll()
  assert.deepEqual(lines(), ['retained', 'new'])
  await poll()
  assert.deepEqual(lines(), ['restarted'])
  await poll()
  assert.deepEqual(lines(), ['legacy full response'])
})

test('returning to the panel shows the last view while refreshing and resumes its log cursor', async () => {
  const project = { directory: 'demo', framework: 'f10', name: 'demo', port: 8380 }
  const requests = []
  const autoAttach = []
  const nextResponse = Promise.withResolvers()
  const render = await loadPanel(async (url, options) => {
    if (url.startsWith('/api/f10-runner/system/ports?')) return Response.json({ ports: [] })
    assert.ok(url.startsWith('/api/f10-runner/state?'))
    const query = new URL(url, 'http://localhost').searchParams
    requests.push({ cursor: query.get('logCursor'), signal: options.signal })
    if (requests.length === 1) {
      const runtime = {
        status: 'starting', active: true, debug: true, debugPort: 5005, debugAddress: '127.0.0.1:5005',
        logs: ['old log'], logKeep: 0, logCursor: 'run:1',
      }
      return Response.json({
        projects: [{ ...project, runtime }], selected: project.directory, runtime, debugSummary: { breakpointCount: 1 },
      })
    }
    return nextResponse.promise
  }, { viewMode: 'app', selected: project.directory }, (callback, delay) => {
    if (delay === 180) autoAttach.push(callback)
  }, true)
  const tick = () => new Promise(resolve => setImmediate(resolve))

  render()
  await tick()
  assert.ok(findElement(render(), node => node.children.includes('old log')))
  assert.equal(autoAttach.length, 1)
  render.unmount()

  const restored = render()
  assert.equal(requests[0].signal.aborted, true)
  assert.ok(findElement(restored, node => node.children.includes('old log')))
  assert.ok(findElement(restored, node => node.children.includes('正在刷新状态…')))
  assert.equal(requests[1].cursor, 'run:1')
  assert.equal(autoAttach.length, 1)

  const runtime = { status: 'running', active: true, logs: ['new log'], logKeep: 1, logCursor: 'run:2' }
  nextResponse.resolve(Response.json({ projects: [{ ...project, runtime }], selected: project.directory, runtime }))
  await tick()
  const region = findElement(render(), node => node.props['aria-label'] === '运行日志')
  assert.deepEqual(Array.from(region.children[0], line => line.children[0]), ['old log', 'new log'])
})

test('a failed refresh preserves the current view and a different workspace loads its own view', async () => {
  const workspaces = [{ id: 'one', title: 'Workspace One' }, { id: 'two', title: 'Workspace Two' }]
  const secondWorkspace = Promise.withResolvers()
  const firstApp = { directory: 'one-app', framework: 'f10', name: 'First app', port: 8380 }
  const secondApp = { directory: 'two-app', framework: 'f10', name: 'Second app', port: 8381 }
  const requests = []
  const render = await loadPanel(async url => {
    if (url.startsWith('/api/f10-runner/system/ports?')) return Response.json({ ports: [] })
    assert.ok(url.startsWith('/api/f10-runner/state?'))
    const query = new URL(url, 'http://localhost').searchParams
    requests.push([query.get('workspace'), query.get('logCursor')])
    if (requests.length === 1) return Response.json({
      workspaces, projects: [firstApp], selected: firstApp.directory, runtime: { logs: ['first log'], logCursor: 'one:1' },
    })
    if (requests.length === 2) return Response.json({ error: '无法刷新状态' }, { status: 503 })
    return secondWorkspace.promise
  }, { workspace: 'one', viewMode: 'app', selected: firstApp.directory }, () => 0, true)
  const tick = () => new Promise(resolve => setImmediate(resolve))

  render()
  await tick()
  render()
  render.unmount()
  render()
  await tick()
  const failed = render()
  assert.ok(findElement(failed, node => node.children.includes('first log')))
  assert.ok(findElement(failed, node => node.children.includes('状态待更新')))
  assert.ok(findElement(failed, node => node.children.includes('无法刷新状态')))

  findElement(failed, node => node.props['aria-label'] === '筛选工作区').props.onChange({ target: { value: 'two' } })
  const loading = render()
  assert.ok(findElement(loading, node => node.children.includes('正在扫描工作区…')))
  assert.equal(findElement(loading, node => node.children.includes('first log')), undefined)
  assert.ok(findElement(loading, node => node.type === 'option' && node.props.value === 'two'))
  assert.deepEqual(requests, [['one', ''], ['one', 'one:1'], ['two', '']])

  secondWorkspace.resolve(Response.json({
    workspaces, projects: [secondApp], selected: secondApp.directory, runtime: { logs: ['second log'] },
  }))
  await tick()
  assert.ok(findElement(render(), node => node.children.includes('second log')))
})

test('log polling requests a fresh page when a delta has no retained lines to merge', async () => {
  const project = { directory: 'demo', framework: 'f10', name: 'demo', port: 8380 }
  const cursors = []
  let poll
  const render = await loadPanel(async url => {
    assert.ok(url.startsWith('/api/f10-runner/state?'))
    cursors.push(new URL(url, 'http://localhost').searchParams.get('logCursor'))
    const runtime = cursors.length === 1
      ? { logs: ['new'], logKeep: 1, logCursor: 'run:2' }
      : { logs: ['old', 'new'], logKeep: 0, logCursor: 'run:2' }
    return Response.json({ projects: [project], selected: project.directory, runtime })
  }, { viewMode: 'app', selected: project.directory }, (callback, delay) => {
    if (delay === 1100) poll = callback
  })
  render()
  await new Promise(resolve => setImmediate(resolve))
  const initial = render()
  assert.ok(findElement(initial, node => node.children.includes('new')))
  assert.equal(findElement(initial, node => node.props.role === 'alert'), undefined)
  await poll()
  const region = findElement(render(), node => node.props['aria-label'] === '运行日志')
  assert.deepEqual(cursors, ['', ''])
  assert.deepEqual(Array.from(region.children[0], line => line.children[0]), ['old', 'new'])
})

test('environment quick fill saves typed paths and fills unchanged invalid entries', async () => {
  const previousGradle = 'missing-gradle.cmd'
  const typedGradle = 'my-gradle.cmd'
  const previousMaven = 'missing-maven.cmd'
  const detectedMaven = 'scanned-maven.cmd'
  const settings = { f10: { gradleLauncher: previousGradle }, f9: { mavenBin: previousMaven } }
  const resolved = {
    f10: { gradleLauncher: { status: 'invalid', manual: previousGradle } },
    f9: { mavenBin: { status: 'invalid', manual: previousMaven } },
  }
  const saved = []
  const render = await loadPanel(async (url, options) => {
    if (url.startsWith('/api/f10-runner/state?')) {
      return Response.json({ envSummary: { missingItems: [{ key: 'f10.gradleLauncher' }, { key: 'f9.mavenBin' }] } })
    }
    if (url === '/api/f10-runner/settings/scan') {
      return Response.json({ f10Gradle: [{ path: 'scanned-gradle.cmd' }], f9Maven: [{ path: detectedMaven }] })
    }
    if (url === '/api/f10-runner/settings') {
      if (options?.method === 'POST') saved.push(JSON.parse(options.body))
      return Response.json({ settings: saved.at(-1) || settings, resolved })
    }
    assert.fail(`Unexpected request ${url}`)
  })
  const tick = () => new Promise(resolve => setImmediate(resolve))
  const click = label => {
    const button = findElement(render(), node => node.type === 'button' && node.children.includes(label))
    assert.ok(button, `button ${label} is visible`)
    button.props.onClick()
  }

  render()
  await tick()
  click('环境')
  await tick()
  click('扫描本机目录')
  await tick()
  const field = findElement(render(), node => node.props['data-env-key'] === 'f10.gradleLauncher')
  const input = findElement(field, node => node.type === 'input')
  input.props.onChange({ target: { value: typedGradle } })
  click('一键填入缺失项并保存')
  await tick()

  assert.deepEqual(saved, [{ f10: { gradleLauncher: typedGradle }, f9: { mavenBin: detectedMaven } }])
})

test('F9 panel applies force refresh to the next Maven action only', async () => {
  const project = {
    framework: 'f9', name: 'epoint-web', directory: 'D:\\ws\\epoint-web', port: 8080,
    maven: { relatedModules: [{ name: 'parent', packaging: 'pom' }, { name: 'business', packaging: 'jar' }] },
  }
  const actions = []
  const runtime = { status: 'idle', active: false }
  const render = await loadPanel(async (url, options) => {
    if (url.startsWith('/api/f10-runner/state?')) {
      return Response.json({ projects: [project], selected: project.directory, runtime })
    }
    if (url === '/api/f10-runner/action') {
      actions.push(JSON.parse(options.body))
      if (actions.length === 1) return Response.json({ error: '端口已被占用' }, { status: 409 })
      return Response.json({
        project,
        runtime: actions.length === 2 ? { ...runtime, status: 'failed' } : runtime,
        updateSnapshotsApplied: actions.length === 3,
      })
    }
    assert.fail(`Unexpected request ${url}`)
  }, { viewMode: 'app', selected: project.directory })
  const tick = () => new Promise(resolve => setImmediate(resolve))
  const refresh = () => findElement(render(), node => node.type === 'label' && node.children.includes('强制刷新依赖 (-U)'))?.children[0]
  const click = label => {
    const button = findElement(render(), node => node.type === 'button' && node.children.some(child => child?.children?.includes(label)))
    assert.ok(button, `button ${label} is visible`)
    button.props.onClick({ stopPropagation() {} })
  }

  render()
  await tick()
  assert.ok(findElement(render(), node => node.children.includes('含 1 个源码模块 (business)')))
  assert.equal(refresh()?.props.checked, false)
  refresh().props.onChange({ target: { checked: true } })
  click('同步模块')
  await tick()
  assert.equal(refresh()?.props.checked, true)
  click('启动')
  await tick()
  assert.equal(refresh()?.props.checked, true)

  findElement(render(), node => node.props.title === '返回所属文件夹全局总览').props.onClick()
  const card = findElement(render(), node => node.props.className === 'f10-ov-card')
  const folderStart = findElement(card, node => node.type === 'button' && node.children.includes('启动'))
  assert.ok(folderStart)
  folderStart.props.onClick()
  await tick()
  findElement(render(), node => node.props.className === 'f10-ov-name').props.onClick()
  assert.equal(refresh()?.props.checked, false)
  click('启动')
  await tick()
  assert.deepEqual(actions.map(action => [action.action, action.updateSnapshots]), [
    ['sync-modules', true], ['start', true], ['start', true], ['start', undefined],
  ])
})

test('F9 defaults to a serial reactor and sends the saved build mode from both app and folder views', async () => {
  const project = {
    framework: 'f9', name: 'epoint-web', directory: 'D:\\ws\\epoint-web', port: 8080,
    maven: {
      relatedModules: [{ name: 'asset', packaging: 'jar' }, { name: 'bidcheck', packaging: 'jar' }],
      syncReactor: { directory: 'D:\\ws', moduleArgs: ['asset', 'bidcheck'] },
    },
  }
  const actions = []
  const runtime = { status: 'idle', active: false }
  const render = await loadPanel(async (url, options) => {
    if (url.startsWith('/api/f10-runner/state?')) return Response.json({ projects: [project], selected: project.directory, runtime })
    if (url === '/api/f10-runner/action') {
      actions.push(JSON.parse(options.body))
      return Response.json({ project, runtime })
    }
    assert.fail('Unexpected request ' + url)
  }, { viewMode: 'app', selected: project.directory })
  const tick = () => new Promise(resolve => setImmediate(resolve))
  const mode = () => findElement(render(), node => node.type === 'select' && node.props.id === 'f10-module-sync-mode')
  render()
  await tick()
  assert.equal(mode()?.props.value, 'reactor')
  mode().props.onChange({ target: { value: 'parallel' } })
  const sync = findElement(render(), node => node.type === 'button' && node.children.some(child => child?.children?.includes('同步模块')))
  sync.props.onClick({ stopPropagation() {} })
  await tick()
  findElement(render(), node => node.props.title === '返回所属文件夹全局总览').props.onClick()
  const card = findElement(render(), node => node.props.className === 'f10-ov-card')
  findElement(card, node => node.type === 'button' && node.children.includes('启动')).props.onClick()
  await tick()
  assert.deepEqual(actions.map(action => [action.action, action.moduleSyncMode]), [['sync-modules', 'parallel'], ['start', 'parallel']])
})

test('F9 saves JRebel from the launch bar and applies changes on startup or restart', async () => {
  const project = {
    framework: 'f9', name: 'epoint-web', directory: 'demo', port: 8081,
    maven: { hasRebelXml: true },
  }
  const config = { framework: 'f9', application: {}, jdbc: {}, frame: {}, maven: project.maven }
  let runtime = { status: 'idle', active: false }
  let poll
  const actions = []
  const render = await loadPanel(async (url, options) => {
    if (url.startsWith('/api/f10-runner/state?')) {
      return Response.json({ projects: [project], selected: project.directory, runtime })
    }
    if (url.startsWith('/api/f10-runner/config?')) return Response.json(config)
    if (url.startsWith('/api/f10-runner/system/ports?')) return Response.json({ ports: [] })
    if (url === '/api/f10-runner/action') {
      const { action, jrebel } = JSON.parse(options.body)
      actions.push({ action, jrebel })
      if (action === 'hot-compile') {
        runtime.javaChangesPending = false
      } else {
        runtime = {
          status: 'running', active: true, jrebel, hotloadReady: false,
          jrebelModules: [{ name: 'service', monitored: true }, { name: 'common', monitored: false }],
        }
      }
      return Response.json({ project, runtime })
    }
    assert.fail(`Unexpected request ${url}`)
  }, { viewMode: 'app', selected: project.directory }, (callback, delay) => {
    if (delay === 1100) poll = callback
  }, true)
  const tick = () => new Promise(resolve => setImmediate(resolve))
  const button = label => findElement(render(), node => node.type === 'button'
    && node.children.some(child => child === label || child?.children?.includes(label)))
  const click = label => {
    const item = button(label)
    assert.ok(item && !item.props.disabled, `button ${label} is enabled`)
    item.props.onClick({ stopPropagation() {} })
  }
  const textVisible = value => Boolean(findElement(render(), node => node.children.includes(value)))
  const checkbox = () => {
    const bar = findElement(render(), node => node.props.className === 'f10-subbar')
    return findElement(bar, node => node.type === 'label' && node.children.includes('JRebel 热加载'))?.children[0]
  }

  render()
  await tick()
  assert.equal(checkbox()?.props.checked, false)
  assert.equal(button('热编译'), undefined)
  click('项目配置')
  render()
  await tick()
  assert.equal(textVisible('rebel.xml：已检测到'), true)
  checkbox().props.onChange({ target: { checked: true } })
  assert.deepEqual(actions, [])

  findElement(render(), node => node.props.title === '返回所属文件夹全局总览').props.onClick()
  const card = findElement(render(), node => node.props.className === 'f10-ov-card')
  findElement(card, node => node.type === 'button' && node.children.includes('启动')).props.onClick()
  await tick()
  findElement(render(), node => node.props.className === 'f10-ov-name').props.onClick()
  assert.deepEqual(actions, [{ action: 'start', jrebel: true }])
  assert.equal(checkbox()?.props.checked, true)
  assert.equal(textVisible('JRebel 等待热加载就绪'), true)
  assert.equal(textVisible('JRebel 就绪'), false)

  runtime.hotloadReady = true
  await poll()
  assert.equal(textVisible('JRebel 就绪'), true)
  const coverage = findElement(render(), node => node.children.includes('源码模块已监控 1/2'))
  assert.match(coverage?.props.title, /service · 已监控\ncommon · 未确认监控/)

  runtime.javaChangesPending = true
  await poll()
  assert.equal(actions.length, 1)
  click('热编译 · 有改动')
  await tick()
  assert.equal(actions.at(-1).action, 'hot-compile')
  assert.ok(button('热编译'))

  runtime.compileState = { status: 'ok', message: 'JRebel 已确认重载', reloadedClasses: ['demo.Service'] }
  await poll()
  const compileResult = findElement(render(), node => node.children.includes('JRebel 已确认重载'))
  assert.equal(compileResult?.props.title, 'demo.Service')

  assert.equal(checkbox()?.props.disabled, false)
  checkbox().props.onChange({ target: { checked: false } })
  assert.equal(textVisible('JRebel · 重启后停用'), true)
  assert.equal(textVisible('JRebel 就绪'), true)
  assert.equal(actions.length, 2)
  click('重启')
  await tick()
  assert.deepEqual(actions.at(-1), { action: 'restart', jrebel: false })
  assert.equal(textVisible('JRebel 就绪'), false)

  checkbox().props.onChange({ target: { checked: true } })
  assert.equal(textVisible('JRebel · 重启后启用'), true)
  assert.equal(button('热编译')?.props.disabled, true)
  click('重启')
  await tick()
  assert.deepEqual(actions.at(-1), { action: 'restart', jrebel: true })
})

test('F9 uses saved project JVM memory options for start and clears them on restart', async () => {
  const project = { framework: 'f9', name: 'epoint-web', directory: 'demo', port: 8081, maven: {} }
  const config = { framework: 'f9', application: {}, jdbc: {}, frame: {}, maven: project.maven }
  let runtime = { status: 'idle', active: false }
  const actions = []
  const saved = []
  let poll
  let memFreeBytes = 1024 ** 3
  const render = await loadPanel(async (url, options) => {
    if (url.startsWith('/api/f10-runner/state?')) {
      return Response.json({ projects: [project], selected: project.directory, runtime, systemMetrics: { memFreeBytes } })
    }
    if (url.startsWith('/api/f10-runner/config?')) return Response.json(config)
    if (url.startsWith('/api/f10-runner/system/ports?')) return Response.json({ ports: [] })
    if (url === '/api/f10-runner/config') {
      saved.push(JSON.parse(options.body).jvmMemoryOptions)
      return Response.json({ config })
    }
    if (url === '/api/f10-runner/action') {
      const { action, jvmMemoryOptions } = JSON.parse(options.body)
      actions.push([action, jvmMemoryOptions])
      runtime = { status: 'running', active: true }
      return Response.json({ project, runtime })
    }
    assert.fail('Unexpected request ' + url)
  }, { viewMode: 'app', selected: project.directory }, (callback, delay) => {
    if (delay === 1100) poll = callback
  }, true)
  const tick = () => new Promise(resolve => setImmediate(resolve))
  const button = label => findElement(render(), node => node.type === 'button'
    && node.children.some(child => child === label || child?.children?.includes(label)))
  const click = async label => {
    const item = button(label)
    assert.ok(item && !item.props.disabled, 'button ' + label + ' is enabled')
    await item.props.onClick({ stopPropagation() {} })
    render()
    await tick()
  }
  const input = id => findElement(render(), node => node.props.id === 'f10-jvm-' + id)
  const set = (id, value) => input(id).props.onChange({ target: { value } })
  const preset = '-Xms2048m -Xmx4096m'
  render()
  await tick()
  await click('项目配置')
  assert.equal(input('memory-mode')?.props.value, 'inherit')
  assert.equal(input('heap-initial'), undefined)
  set('memory-mode', 'custom')
  set('heap-initial', '2048')
  set('heap-max', '4096')
  set('memory-mode', 'advanced')
  assert.equal(input('memory-options')?.props.value, preset)
  set('memory-options', '-Xms2g -Xmx4g')
  set('memory-mode', 'custom')
  assert.equal(input('heap-initial')?.props.value, '2048')
  assert.equal(input('heap-max')?.props.value, '4096')
  await click('保存配置')
  assert.deepEqual(saved, [preset])
  await click('启动')
  assert.deepEqual(actions, [['start', preset]])

  await click('运行日志')
  runtime.jvmMemoryAdvice = {
    reason: 'metaspace-gc', fullGcCount: 3, pauseMs: 6000,
    options: { metaspaceMb: 512 }, minFreeMb: 2048,
  }
  await poll()
  assert.equal(button('填入建议值'), undefined)
  assert.ok(findElement(render(), node => node.children.some(child => typeof child === 'string' && child.includes('本机当前可用 1.0 GB'))))
  memFreeBytes = 4 * 1024 ** 3
  await poll()
  await click('填入建议值')
  assert.equal(input('heap-initial')?.props.value, '2048')
  assert.equal(input('heap-max')?.props.value, '4096')
  assert.equal(input('metaspace')?.props.value, '512')
  assert.deepEqual(saved, [preset])
  assert.deepEqual(actions, [['start', preset]])
  await click('保存配置')
  assert.deepEqual(saved, [preset, preset + ' -XX:MetaspaceSize=512m'])

  set('memory-mode', 'inherit')
  await click('保存配置')
  await click('重启')
  assert.deepEqual(saved, [preset, preset + ' -XX:MetaspaceSize=512m', ''])
  assert.deepEqual(actions, [['start', preset], ['restart', '']])
})

test('shows persisted startup timing before the first run in a new session', async () => {
  const project = { framework: 'f9', name: 'epoint-web', directory: 'D:\\ws\\epoint-web', port: 8080 }
  const runtime = {
    status: 'idle', active: false, stages: [],
    lastTiming: {
      lastDurationMs: 1500, bestDurationMs: 1200,
      lastStages: [{ id: 'boot', label: '启动 Maven / Tomcat', durationMs: 1200 }],
    },
  }
  const render = await loadPanel(async url => {
    assert.ok(url.startsWith('/api/f10-runner/state?'))
    return Response.json({ projects: [project], selected: project.directory, runtime })
  }, { viewMode: 'app', selected: project.directory })

  render()
  await new Promise(resolve => setImmediate(resolve))
  const history = findElement(render(), node => node.props['aria-label'] === '启动阶段耗时时间轴')
  assert.ok(findElement(history, node => node.children.includes('上次启动 1.5秒')))
  assert.ok(findElement(history, node => node.children.includes('启动 Maven / Tomcat')))
})

test('renders compact monitor footer bar with memory alert and opens wide monitor modal', async () => {
  const projectA = {
    framework: 'f9',
    name: 'epoint-gxzj-web',
    directory: 'D:\\ws\\group-a\\epoint-gxzj-web',
    groupPath: 'D:\\ws\\group-a',
    groupName: 'group-a',
    port: 8090,
    runtime: { status: 'idle', active: false },
  }
  const projectB = {
    framework: 'f9',
    name: 'epoint-gxzj-web-b',
    directory: 'D:\\ws\\group-b\\epoint-gxzj-web',
    groupPath: 'D:\\ws\\group-b',
    groupName: 'group-b',
    port: 8090,
    runtime: { status: 'idle', active: false },
  }
  const runningApp = {
    framework: 'f10',
    name: 'audit-permit-web',
    directory: 'D:\\ws\\group-a\\audit-permit-web',
    groupPath: 'D:\\ws\\group-a',
    groupName: 'group-a',
    port: 8080,
    runtime: {
      status: 'running',
      active: true,
      readyDurationMs: 12000,
      stages: [{ id: 'boot', label: '服务已就绪', status: 'running' }],
    },
  }
  const render = await loadPanel(async url => {
    if (url.startsWith('/api/f10-runner/state?')) {
      return Response.json({
        projects: [projectA, projectB, runningApp],
        selected: runningApp.directory,
        runtime: runningApp.runtime,
        systemMetrics: {
          cpuPercent: 66,
          cpuCores: 16,
          memPercent: 95,
          memUsedBytes: 30.4 * (1024 ** 3),
          memTotalBytes: 32.0 * (1024 ** 3),
        },
      })
    }
    if (url.startsWith('/api/f10-runner/system/ports?')) {
      return Response.json({
        ports: [
          {
            port: 8090,
            role: 'backend',
            projectDirectory: projectA.directory,
            projectName: 'epoint-gxzj-web',
            sharedCount: 2,
            state: 'conflict',
            conflictPid: 1234,
            conflictProcess: 'wslrelay.exe',
          },
          {
            port: 8080,
            role: 'backend',
            projectDirectory: runningApp.directory,
            projectName: 'audit-permit-web',
            sharedCount: 1,
            state: 'managed',
          },
        ],
        summary: { total: 2, conflictCount: 1, managedCount: 1, idleCount: 0 },
        scannedAt: '2026-12-02T06:20:00.000Z',
      })
    }
    assert.fail(`Unexpected request ${url}`)
  }, {}, () => 0, true)
  const tick = () => new Promise(resolve => setImmediate(resolve))

  render()
  await tick()
  render()
  await tick()
  const footer = findElement(render(), node => node.type === 'footer' && node.props.className === 'f10-mon')
  assert.ok(footer, 'compact monitor footer bar is rendered')
  assert.ok(findElement(footer, node => node.children.includes('CPU 66%')))
  assert.ok(findElement(footer, node => String(node.props.className || '').includes('f10-mon-pill--bad') && node.children.includes('内存 95% 高')))
  assert.equal(findElement(footer, node => node.type === 'progress'), undefined, 'no unlabeled progress bar in sidebar footer')
  assert.equal(findElement(footer, node => node.children.includes('活动简报')), undefined, 'no redundant active drawer in sidebar')

  const trigger = findElement(footer, node => node.type === 'button' && String(node.props.className || '').includes('f10-mon-trigger'))
  assert.ok(trigger)
  trigger.props.onClick()
  render()
  await tick()

  const dialog = findElement(render(), node => node.props.role === 'dialog' && node.props['aria-label'] === '运行监控与端口排查')
  assert.ok(dialog, 'wide monitor dialog opens')
  assert.ok(String(dialog.props.className).includes('f10-modal--wide'))
  assert.equal(dialog.type, 'dialog')
  assert.equal(dialog.props['aria-modal'], 'true')
  assert.ok(findElement(dialog, node => node.children.includes('16 核')))
  assert.ok(findElement(dialog, node => node.children.includes('30.4 GB / 32.0 GB')))

  const portsTabBtn = findElement(dialog, node => node.type === 'button' && node.props.role === 'tab' && node.children.includes('端口排查'))
  assert.ok(portsTabBtn)
  const servicesTabBtn = findElement(dialog, node => node.props.role === 'tab' && node.children.includes('服务状态'))
  for (const [tab, selected] of [[portsTabBtn, true], [servicesTabBtn, false]]) {
    const controlled = tab.props['aria-controls']
    assert.ok(controlled)
    const panel = findElement(dialog, node => node.props.role === 'tabpanel' && node.props.id === controlled)
    assert.ok(panel)
    assert.equal(panel.props['aria-labelledby'], tab.props.id)
    assert.equal(Boolean(panel.props.hidden), !selected)
    assert.equal(tab.props.tabIndex, selected ? 0 : -1)
  }
  assert.ok(findElement(dialog, node => node.children.includes('等 2 个工程共用')))
  assert.ok(findElement(dialog, node => node.children.includes('外部占用：wslrelay.exe (PID 1234)')))
  assert.ok(findElement(dialog, node => node.type === 'button' && node.children.includes('释放端口')))

  servicesTabBtn.props.onClick()
  const services = render()
  assert.ok(findElement(services, node => node.children.includes('audit-permit-web')))
  assert.ok(findElement(services, node => node.children.includes('12秒')))

  const closeBtn = findElement(dialog, node => node.type === 'button' && node.children.includes('关闭'))
  closeBtn.props.onClick()
  assert.equal(findElement(render(), node => node.props.role === 'dialog' && node.props['aria-label'] === '运行监控与端口排查'), undefined)

  const footerAfter = findElement(render(), node => node.type === 'footer' && node.props.className === 'f10-mon')
  const triggerAfter = findElement(footerAfter, node => node.type === 'button' && String(node.props.className || '').includes('f10-mon-trigger--warn'))
  assert.ok(triggerAfter && triggerAfter.children.includes('端口冲突 (1)'))
})

test('opening the monitor requests one fresh port scan', async () => {
  const project = { directory: 'demo', name: 'demo', framework: 'f10', port: 8380 }
  const scans = []
  const render = await loadPanel(async url => {
    if (url.startsWith('/api/f10-runner/state?')) return Response.json({ projects: [project], selected: project.directory })
    if (url.startsWith('/api/f10-runner/system/ports?')) {
      scans.push(new URL(url, 'http://localhost').searchParams.get('refresh'))
      return Response.json({ ports: [] })
    }
    assert.fail('Unexpected request ' + url)
  }, {}, () => 0, true)
  const tick = () => new Promise(resolve => setImmediate(resolve))
  render()
  await tick()
  const tree = render()
  await tick()
  assert.deepEqual(scans, [null])
  findElement(tree, node => node.props.title === '打开运行监控与端口排查面板').props.onClick()
  render()
  await tick()
  assert.deepEqual(scans, [null, '1'])
})

test('monitor counts failed services separately and closes when retry opens their logs', async () => {
  const project = {
    directory: 'demo', name: 'demo', framework: 'f10', port: 8380, defaultProfile: 'local-dev',
    profiles: ['local-dev'], runtime: { status: 'failed', active: false },
  }
  const actions = []
  const render = await loadPanel(async (url, options) => {
    if (url.startsWith('/api/f10-runner/state?')) return Response.json({
      projects: [project], selected: project.directory, runtime: project.runtime,
    })
    if (url.startsWith('/api/f10-runner/system/ports?')) return Response.json({ ports: [] })
    if (url === '/api/f10-runner/action') {
      actions.push(JSON.parse(options.body))
      return Response.json({ runtime: { status: 'starting', active: true, logs: ['starting'] } })
    }
    assert.fail('Unexpected request ' + url)
  })
  const tick = () => new Promise(resolve => setImmediate(resolve))
  render()
  await tick()
  const trigger = findElement(render(), node => node.props.title === '打开运行监控与端口排查面板')
  assert.ok(trigger.children.includes('监控 (0运·0占·1失败)'))
  trigger.props.onClick()
  const isMonitor = node => node.props['aria-label'] === '运行监控与端口排查'
  const dialog = findElement(render(), isMonitor)
  assert.ok(findElement(dialog, node => node.props.role === 'tab' && node.children.includes('服务状态')
    && findElement(node, child => child.children.includes('(0 运行 · 1 失败)'))))
  findElement(dialog, node => node.props['aria-label'] === '重试启动 demo').props.onClick()
  await tick()
  const tree = render()
  assert.equal(findElement(tree, isMonitor), undefined)
  assert.ok(findElement(tree, node => node.props['aria-label'] === '运行日志'))
  assert.deepEqual(actions.map(({ action, profile }) => [action, profile]), [['start', '']])
})

test('supports F10 paired backend+frontend parallel start and skips multi-backend F9 groups', async () => {
  const f10App = {
    framework: 'f10',
    name: 'epoint-web',
    directory: 'D:\\ws\\953\\epoint-web',
    groupPath: 'D:\\ws\\953',
    groupName: '953',
    port: 8380,
    profiles: ['dev'],
    defaultProfile: 'dev',
    runtime: { status: 'idle', active: false },
  }
  const feApp = {
    framework: 'frontend',
    name: 'vue-web',
    directory: 'D:\\ws\\953\\vue-web',
    groupPath: 'D:\\ws\\953',
    groupName: '953',
    port: 5173,
    web: { depsInstalled: true, packageManager: 'pnpm', matchedBackendPort: 8380 },
    runtime: { status: 'idle', active: false },
  }
  const f9A = {
    framework: 'f9',
    name: 'f9-a',
    directory: 'D:\\ws\\multi\\f9-a',
    groupPath: 'D:\\ws\\multi',
    groupName: 'multi',
    port: 8080,
    runtime: { status: 'idle', active: false },
  }
  const f9B = {
    framework: 'f9',
    name: 'f9-b',
    directory: 'D:\\ws\\multi\\f9-b',
    groupPath: 'D:\\ws\\multi',
    groupName: 'multi',
    port: 8081,
    runtime: { status: 'idle', active: false },
  }
  const actions = []
  const render = await loadPanel(async (url, options) => {
    if (url.startsWith('/api/f10-runner/state?')) {
      return Response.json({
        projects: [f10App, feApp, f9A, f9B],
        selected: f10App.directory,
        runtime: f10App.runtime,
      })
    }
    if (url === '/api/f10-runner/action') {
      const body = JSON.parse(options.body)
      actions.push(body)
      const proj = body.project === f10App.directory ? f10App : feApp
      return Response.json({
        project: proj,
        runtime: { status: 'starting', active: true, port: proj.port },
      })
    }
    assert.fail(`Unexpected request ${url}`)
  }, { viewMode: 'app', selected: f10App.directory })
  const tick = () => new Promise(resolve => setImmediate(resolve))

  render()
  await tick()

  const tree = render()
  const f10Box = findElement(tree, node => node.props.className === 'f10-folder-box' && findElement(node, c => c.children?.includes('953')))
  const multiBox = findElement(tree, node => node.props.className === 'f10-folder-box' && findElement(node, c => c.children?.includes('multi')))
  assert.ok(findElement(f10Box, node => node.type === 'button' && node.children.includes('联启')), 'F10+frontend group shows paired start')
  assert.equal(findElement(multiBox, node => node.type === 'button' && node.children.includes('联启')), undefined, 'multi-F9 group does not show paired start')

  const detailPairBtn = findElement(tree, node => node.type === 'button' && node.children.includes('启动含前端'))
  assert.ok(detailPairBtn, 'F10 detail header shows paired start button')
  detailPairBtn.props.onClick()
  await tick()

  assert.equal(actions.length, 2)
  assert.deepEqual(actions.map(a => [a.target, a.project, a.action]), [
    ['backend', f10App.directory, 'start'],
    ['frontend', feApp.directory, 'start'],
  ])
  assert.equal(findElement(render(), node => node.type === 'button' && node.children.includes('启动含前端')), undefined)
})

test('paired start shows the failed service error even when its request returns HTTP 200', async () => {
  const folder = 'D:\\ws\\app'
  const backend = { directory: folder + '\\web', groupPath: folder, name: 'web', framework: 'f10', port: 8380 }
  const frontend = { directory: folder + '\\ui', groupPath: folder, name: 'ui', framework: 'frontend', port: 5173,
    web: { depsInstalled: true, matchedBackendPort: 8380 } }
  const error = '应用端口 8380 已被占用'
  const render = await loadPanel(async (url, options) => {
    if (url.startsWith('/api/f10-runner/state?')) return Response.json({ projects: [backend, frontend], selected: backend.directory })
    if (url === '/api/f10-runner/action') {
      const { target } = JSON.parse(options.body)
      return Response.json({
        runtime: target === 'backend' ? { status: 'failed', active: false, error } : { status: 'starting', active: true },
      })
    }
    assert.fail('Unexpected request ' + url)
  }, { viewMode: 'folder', selectedFolder: folder })
  render()
  await new Promise(resolve => setImmediate(resolve))
  findElement(render(), node => node.type === 'button' && node.children.includes('前后端一起启动')).props.onClick()
  await new Promise(resolve => setImmediate(resolve))

  const tree = render()
  assert.ok(findElement(tree, node => node.props.role === 'alert'
    && node.children.some(child => typeof child === 'string' && child.includes(error) && child.includes('已启动 前端 ui'))))
  assert.equal(findElement(tree, node => node.children.includes('前后端已并行启动')), undefined)
  assert.ok(findElement(tree, node => node.props['data-state'] === 'failed'))
})

test('paired start skips frontend without deps and starts only the idle side when one is running', async () => {
  const f10App = {
    framework: 'f10',
    name: 'epoint-web',
    directory: 'D:\\ws\\953\\epoint-web',
    groupPath: 'D:\\ws\\953',
    groupName: '953',
    port: 8380,
    runtime: { status: 'idle', active: false },
  }
  const feNoDeps = {
    framework: 'frontend',
    name: 'vue-web',
    directory: 'D:\\ws\\953\\vue-web',
    groupPath: 'D:\\ws\\953',
    groupName: '953',
    port: 5173,
    web: { depsInstalled: false, packageManager: 'pnpm', matchedBackendPort: 8380 },
    runtime: { status: 'idle', active: false },
  }
  const actions = []
  let depsReady = false
  const render = await loadPanel(async (url, options) => {
    if (url.startsWith('/api/f10-runner/state?')) {
      return Response.json({
        projects: [f10App, { ...feNoDeps, web: { ...feNoDeps.web, depsInstalled: depsReady } }],
        selected: f10App.directory,
        runtime: f10App.runtime,
      })
    }
    if (url === '/api/f10-runner/action') {
      const body = JSON.parse(options.body)
      actions.push(body)
      const proj = body.project === f10App.directory ? f10App : feNoDeps
      return Response.json({ project: proj, runtime: { status: 'starting', active: true, port: proj.port } })
    }
    assert.fail(`Unexpected request ${url}`)
  })
  const tick = () => new Promise(resolve => setImmediate(resolve))

  render()
  await tick()

  const pairBtn1 = findElement(render(), node => node.type === 'button' && node.children.includes('联启'))
  assert.ok(pairBtn1)
  pairBtn1.props.onClick({ stopPropagation() {} })
  await tick()

  assert.deepEqual(actions, [{ action: 'start', target: 'backend', session: '', workspace: '', project: f10App.directory, profile: '', debug: true, debugSuspend: false, debugPort: 5005, autoDebugPort: true }])
  assert.ok(findElement(render(), node => Array.isArray(node.children) && node.children.some(c => typeof c === 'string' && c.includes('已跳过启动'))))
})

test('paired start only starts the idle side when one side is already running', async () => {
  const f10App = {
    framework: 'f10',
    name: 'epoint-web',
    directory: 'D:\\ws\\953\\epoint-web',
    groupPath: 'D:\\ws\\953',
    groupName: '953',
    port: 8380,
    runtime: { status: 'idle', active: false },
  }
  const feRunning = {
    framework: 'frontend',
    name: 'vue-web',
    directory: 'D:\\ws\\953\\vue-web',
    groupPath: 'D:\\ws\\953',
    groupName: '953',
    port: 5173,
    web: { depsInstalled: true, packageManager: 'pnpm', matchedBackendPort: 8380 },
    runtime: { status: 'running', active: true, port: 5173 },
  }
  const actions = []
  const render = await loadPanel(async (url, options) => {
    if (url.startsWith('/api/f10-runner/state?')) {
      return Response.json({
        projects: [f10App, feRunning],
        selected: feRunning.directory,
        runtime: feRunning.runtime,
      })
    }
    if (url === '/api/f10-runner/action') {
      const body = JSON.parse(options.body)
      actions.push(body)
      return Response.json({ project: f10App, runtime: { status: 'starting', active: true, port: f10App.port } })
    }
    assert.fail(`Unexpected request ${url}`)
  })
  const tick = () => new Promise(resolve => setImmediate(resolve))

  render()
  await tick()

  const pairBtn = findElement(render(), node => node.type === 'button' && node.children.includes('联启'))
  assert.ok(pairBtn, 'shows paired start when frontend is running and backend is idle')
  pairBtn.props.onClick({ stopPropagation() {} })
  await tick()

  assert.equal(actions.length, 1)
  assert.equal(actions[0].project, f10App.directory)
  assert.equal(actions[0].target, 'backend')
})

test('disables folder remove while running and confirms before removing idle folder', async () => {
  const app = {
    framework: 'f10',
    name: 'epoint-web',
    directory: 'D:\\ws\\953\\epoint-web',
    groupPath: 'D:\\ws\\953',
    groupName: '953',
    port: 8380,
    runtime: { status: 'running', active: true },
  }
  const removedBodies = []
  const render = await loadPanel(async (url, options) => {
    if (url.startsWith('/api/f10-runner/state?')) {
      return Response.json({
        projects: [app],
        selected: app.directory,
        runtime: app.runtime,
      })
    }
    if (url === '/api/f10-runner/folders') {
      removedBodies.push(JSON.parse(options.body))
      return Response.json({ removed: [{ path: 'D:\\ws\\953', source: 'scanned' }] })
    }
    if (url === '/api/f10-runner/action') {
      return Response.json({ project: app, runtime: { status: 'stopped', active: false } })
    }
    assert.fail(`Unexpected request ${url}`)
  })
  const tick = () => new Promise(resolve => setImmediate(resolve))

  render()
  await tick()

  const delBtnRunning = findElement(render(), node => node.type === 'button' && node.props.className === 'f10-folder-del')
  assert.ok(delBtnRunning, 'permanent trash button is rendered in folder header')
  assert.equal(delBtnRunning.props.disabled, true, 'folder trash button is disabled while apps are running')

  const stopAppBtn = findElement(render(), node => node.type === 'button' && String(node.props.className || '').includes('f10-mini-btn--stop') && node.children.includes('停止'))
  assert.ok(stopAppBtn)
  stopAppBtn.props.onClick({ stopPropagation() {} })
  await tick()

  const delBtnIdle = findElement(render(), node => node.type === 'button' && node.props.className === 'f10-folder-del')
  assert.equal(delBtnIdle.props.disabled, false, 'folder trash button is enabled after stopping')
  delBtnIdle.props.onClick({ stopPropagation() {} })

  const confirmDialog = findElement(render(), node => node.type === 'dialog' && node.props['aria-labelledby'] === 'f10-rm-folder-dlg-title')
  assert.ok(confirmDialog)
  assert.ok(findElement(confirmDialog, node => node.type === 'h3' && node.props.id === confirmDialog.props['aria-labelledby']))
  assert.ok(findElement(confirmDialog, node => Array.isArray(node.children) && node.children.some(c => typeof c === 'string' && c.includes('即将从列表移出文件夹「953」'))))
  confirmDialog.props.onClose({ currentTarget: { returnValue: 'confirm' } })
  await tick()

  assert.deepEqual(removedBodies, [{ action: 'remove', session: '', workspace: '', paths: ['D:\\ws\\953'] }])
})

test('provides prominent debug button, gutter-only breakpoints, inline values, frame switch, and IDEA/Eclipse keymap toggle', async () => {
  const project = {
    framework: 'f10',
    name: 'epoint-web',
    directory: 'D:\\ws\\953\\epoint-web',
    groupPath: 'D:\\ws\\953',
    groupName: '953',
    port: 8380,
    runtime: { status: 'idle', active: false },
  }
  const sourceRes = {
    moduleName: 'epoint-web',
    relativePath: 'com/demo/UserAction.java',
    packageName: 'com.demo',
    className: 'UserAction',
    fqcn: 'com.demo.UserAction',
    lines: [
      'package com.demo;',
      'public class UserAction {',
      '  public void save(int id, String name) {',
      '    int total = id + 1;',
      '    System.out.println(total);',
      '  }',
      '}',
    ],
  }
  const debugStatePaused = {
    connected: true,
    attaching: false,
    paused: true,
    debugPort: 5005,
    thread: 'http-nio-8380-exec-1',
    activeFrameIndex: 0,
    location: {
      kind: 'breakpoint',
      className: 'com.demo.UserAction',
      method: 'save',
      line: 5,
      sourceFile: { moduleName: 'epoint-web', relativePath: 'com/demo/UserAction.java' },
    },
    frames: [
      { index: 1, className: 'com.demo.UserAction', method: 'save', file: 'UserAction.java', line: 5 },
      { index: 2, className: 'com.demo.Dispatcher', method: 'dispatch', file: 'Dispatcher.java', line: 22 },
    ],
    locals: [
      { group: 'arg', name: 'id', value: '7' },
      { group: 'local', name: 'total', value: '8' },
    ],
    breakpoints: [{ id: 'com.demo.UserAction:5', className: 'com.demo.UserAction', line: 5, verified: true }],
    consoleLines: [],
  }

  const actions = []
  const debugActions = []
  const render = await loadPanel(async (url, options) => {
    if (url.startsWith('/api/f10-runner/state?')) {
      return Response.json({
        projects: [project],
        selected: project.directory,
        runtime: project.runtime,
      })
    }
    if (url === '/api/f10-runner/action') {
      const body = JSON.parse(options.body)
      actions.push(body)
      return Response.json({
        project,
        runtime: { status: 'running', active: true, debug: true, debugPort: 5005, debugAddress: '127.0.0.1:5005' },
      })
    }
    if (url.startsWith('/api/f10-runner/debug/state?')) {
      return Response.json({ debug: debugStatePaused })
    }
    if (url.startsWith('/api/f10-runner/debug/sources?')) {
      const u = new URL('http://localhost' + url)
      if (u.searchParams.get('mode') === 'tree') {
        return Response.json({ rootCount: 1, modules: [{ moduleName: 'epoint-web', hasFiles: true }] })
      }
      return Response.json(sourceRes)
    }
    if (url === '/api/f10-runner/debug/action') {
      const body = JSON.parse(options.body)
      debugActions.push(body)
      if (body.action === 'select-frame') {
        return Response.json({ debug: { ...debugStatePaused, activeFrameIndex: body.frameIndex } })
      }
      return Response.json({ debug: debugStatePaused })
    }
    assert.fail(`Unexpected request ${url}`)
  }, { viewMode: 'app', selected: project.directory })
  const tick = () => new Promise(resolve => setImmediate(resolve))

  render()
  await tick()

  const debugEntryBtn = findElement(render(), node => node.type === 'button' && node.children.includes('调试'))
  assert.ok(debugEntryBtn, 'top bar displays prominent debug button')
  debugEntryBtn.props.onClick()
  await tick()

  assert.equal(actions.length, 1)
  assert.equal(actions[0].debug, true)

  // 点击连接调试器获得暂停上下文，进入 IDEA 默认键位标注
  const attachBtn = findElement(render(), node => node.type === 'button' && node.children.includes('连接调试器 (:5005)'))
  assert.ok(attachBtn)
  attachBtn.props.onClick()
  await tick()

  const dbgTree = render()
  assert.ok(findElement(dbgTree, node => node.type === 'button' && node.children.includes('继续 (F9)')))
  assert.ok(findElement(dbgTree, node => node.type === 'button' && node.children.includes('跳过 (F8)')))
  assert.ok(findElement(dbgTree, node => node.type === 'button' && node.children.includes('步入 (F7)')))

  // 切换至 Eclipse 键位
  const keymapBtn = findElement(dbgTree, node => node.type === 'button' && node.children.includes('键位: IDEA'))
  assert.ok(keymapBtn)
  keymapBtn.props.onClick()

  const eclipseTree = render()
  assert.ok(findElement(eclipseTree, node => node.type === 'button' && node.children.includes('继续 (F8)')))
  assert.ok(findElement(eclipseTree, node => node.type === 'button' && node.children.includes('跳过 (F6)')))
  assert.ok(findElement(eclipseTree, node => node.type === 'button' && node.children.includes('步入 (F5)')))

  // 点击「跳回暂停行 (:5)」加载源码并验证行尾内联值 + 仅行号槽可设断点
  const jumpBtn = findElement(eclipseTree, node => node.type === 'button' && node.children.includes('跳回暂停行 (:5)'))
  assert.ok(jumpBtn)
  jumpBtn.props.onClick()
  await tick()

  const pausedTree = render()
  const line4 = findElement(pausedTree, node => node.props?.['data-line'] === 4)
  assert.ok(line4, 'source line 4 is rendered')
  assert.equal(line4.props.onClick, undefined, 'clicking code line body does not toggle breakpoint')
  const gutter4 = findElement(line4, node => node.props?.className === 'f10-dbg-gutter')
  assert.ok(gutter4?.props.onClick, 'only gutter toggles breakpoint')
  const inline4 = findElement(line4, node => node.props?.className === 'f10-dbg-inline')
  assert.ok(inline4 && inline4.children.some(c => typeof c === 'string' && c.includes('total = 8')), 'inline variable value is shown on line')

  // 点击内联变量弹出检视浮层
  inline4.props.onClick({ currentTarget: { getBoundingClientRect: () => ({ left: 100, top: 100, bottom: 120 }) } })
  const popTree = render()
  const popDialog = findElement(popTree, node => node.props?.className === 'f10-dbg-pop')
  assert.ok(popDialog && findElement(popDialog, node => node.children?.includes('total')))

  gutter4.props.onClick({ stopPropagation() {} })
  await tick()
  assert.ok(debugActions.some(a => a.action === 'set-breakpoint' && a.line === 4))

  // 展开底部调试器面板并点击调用栈第 2 帧触发 select-frame
  const dbgSubTab = findElement(render(), node => node.type === 'button' && node.props?.role === 'tab' && node.children.includes('调试器'))
  assert.ok(dbgSubTab)
  dbgSubTab.props.onClick()

  const frame2Btn = findElement(render(), node => node.type === 'button' && node.props?.className === 'f10-dbg-row-btn' && node.props?.['data-active'] === 'false')
  assert.ok(frame2Btn)
  frame2Btn.props.onClick()
  await tick()
  assert.ok(debugActions.some(a => a.action === 'select-frame' && a.frameIndex === 1))
})

test('notifies startup success toast with open link, compares against previousTiming, and keeps multi-module debug tree collapsed', async () => {
  const project = {
    framework: 'f9',
    name: 'epoint-web',
    directory: 'D:\\ws\\aicode\\epoint-web',
    groupPath: 'D:\\ws\\aicode',
    groupName: 'aicode',
    port: 8081,
    url: 'http://localhost:8081/epoint-web/',
    runtime: { status: 'starting', active: true, startedAtMs: 1000, stages: [{ id: 'boot', label: '启动 Maven / Tomcat', status: 'running' }] },
  }
  const readyRuntime = {
    status: 'running',
    active: true,
    startedAtMs: 1000,
    readyDurationMs: 120000,
    previousTiming: { lastDurationMs: 135000, bestDurationMs: 110000 },
    lastTiming: { lastDurationMs: 120000, bestDurationMs: 110000 },
    stages: [
      { id: 'pre', label: '环境与端口检查', status: 'ok', durationMs: 100 },
      { id: 'boot', label: '启动 Maven / Tomcat', status: 'ok', durationMs: 119900 },
      { id: 'ready', label: '服务启动成功', status: 'ok', durationMs: 0 },
    ],
  }
  let readyPhase = false
  const render = await loadPanel(async url => {
    if (url.startsWith('/api/f10-runner/state?')) {
      const rt = readyPhase ? readyRuntime : project.runtime
      return Response.json({
        projects: [{ ...project, runtime: rt }],
        selected: project.directory,
        runtime: rt,
      })
    }
    if (url.startsWith('/api/f10-runner/system/ports?')) {
      return Response.json({ ports: [], summary: { total: 0, conflictCount: 0, managedCount: 0, idleCount: 0 }, scannedAt: '' })
    }
    if (url.startsWith('/api/f10-runner/debug/state?')) {
      return Response.json({ debug: { connected: false, paused: false, breakpoints: [], frames: [], locals: [], consoleLines: [] } })
    }
    if (url.startsWith('/api/f10-runner/debug/sources?')) {
      return Response.json({
        rootCount: 3,
        modules: [
          { moduleName: 'epoint-aicode-common', hasFiles: false },
          { moduleName: 'epoint-aicode-api', hasFiles: true },
          { moduleName: 'epoint-aicode-action', hasFiles: true },
        ],
        initialModule: {
          moduleName: 'epoint-aicode-api',
          fileCount: 2,
          packages: [{ packageName: 'com.epoint.api', files: [{ moduleName: 'epoint-aicode-api', packageName: 'com.epoint.api', className: 'DemoApi', relativePath: 'com/epoint/api/DemoApi.java' }] }],
        },
      })
    }
    assert.fail(`Unexpected request ${url}`)
  }, { viewMode: 'app', selected: project.directory }, () => 0, true)
  const tick = () => new Promise(resolve => setImmediate(resolve))

  // 首次渲染：处于 starting 状态，不弹历史提示
  render()
  await tick()
  render()

  // 状态跃迁为 running：刷新后触发状态监听，弹出成功 Toast，并显示启动耗时与上次对比
  readyPhase = true
  const refreshBtn = findElement(render(), node => node.type === 'button' && node.props.title === '重新扫描工作区')
  refreshBtn.props.onClick()
  render()
  await tick()
  render()
  const tree = render()

  const toast = findElement(tree, node => node.props?.className === 'f10-toast')
  assert.ok(toast, 'startup success toast is shown')
  assert.ok(findElement(toast, node => node.children?.includes('epoint-web 启动成功')))
  assert.ok(findElement(toast, node => node.type === 'a' && node.props.href === 'http://localhost:8081/epoint-web/'))
  assert.ok(findElement(tree, node => node.props?.className === 'f10-item-state f10-item-state--accent' && node.children?.includes('启动耗时 2分00秒')))

  const pipe = findElement(tree, node => node.props?.['aria-label'] === '启动阶段耗时时间轴')
  assert.ok(findElement(pipe, node => node.children?.includes('服务启动成功')))
  assert.ok(findElement(pipe, node => node.children?.includes('启动耗时 2分00秒')))
  assert.ok(findElement(pipe, node => node.children?.includes('上次 2分15秒（快 15秒）')))

  // 进入断点调试视图：多模块时默认全部收起 *-api，空模块排在末尾
  const dbgTab = findElement(tree, node => node.type === 'button' && node.props?.role === 'tab' && node.children?.includes('断点调试'))
  dbgTab.props.onClick()
  render()
  await tick()
  const dbgView = render()

  const modRows = []
  const collectMods = node => {
    if (Array.isArray(node)) node.forEach(collectMods)
    else if (node && typeof node === 'object') {
      if (node.props?.className === 'f10-dbg-tree-row' && node.props?.['data-empty'] !== undefined) {
        modRows.push(node)
      }
      collectMods(node.children)
    }
  }
  collectMods(dbgView)
  assert.equal(modRows.length, 3)
  assert.ok(findElement(modRows[2], node => node.children?.includes('epoint-aicode-common')), 'empty module is sorted last')
  assert.equal(findElement(dbgView, node => node.children?.includes('DemoApi.java')), undefined, 'api module packages are collapsed by default in multi-module project')
})
