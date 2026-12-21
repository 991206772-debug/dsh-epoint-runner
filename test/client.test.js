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
  let clipboard = ''
  const windowListeners = new Map()
  runInNewContext(source, {
    window: {
      __ModuleLoader__: { load: ({ factory }) => { plugin = factory(() => react) } },
      addEventListener(type, listener) {
        if (!windowListeners.has(type)) windowListeners.set(type, new Set())
        windowListeners.get(type).add(listener)
      },
      removeEventListener(type, listener) { windowListeners.get(type)?.delete(listener) },
    },
    document: { createElement: () => ({}), head: { appendChild() {} } },
    localStorage: { getItem: () => prefs, setItem: (_key, value) => { prefs = value } },
    navigator: { clipboard: { writeText: async text => { clipboard = text } } },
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
  render.dispatchWindowEvent = (type, event) => {
    for (const listener of windowListeners.get(type) || []) listener(event)
  }
  render.readPrefs = () => JSON.parse(prefs)
  render.readClipboard = () => clipboard
  return render
}

function textContent(node) {
  if (node == null || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textContent).join('')
  return textContent(node.children)
}

function hasText(node, text) {
  if (node === text) return true
  if (!node || typeof node !== 'object') return false
  return (node.children || []).some(child => hasText(child, text))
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

const youngGc = '[GC (Allocation Failure)  1408262K->929007K(1579008K), 0.1309378 secs]'
const lockerGc = '[GC (GCLocker Initiated GC)  1432630K->939059K(1581584K), 0.2105145 secs]'

async function logPanel(logs, prefs = {}, framework = 'f9', pages = []) {
  const project = { directory: 'demo', framework, name: 'demo', port: 8380 }
  let poll
  let runtime = { logs, logKeep: 0, logCursor: 'run:' + logs.length }
  const render = await loadPanel(async url => {
    if (url.startsWith('/api/f10-runner/system/ports?')) return Response.json({ ports: [] })
    const view = { projects: [project], selected: project.directory, runtime }
    runtime = pages.shift() || runtime
    return Response.json(view)
  }, { viewMode: 'app', selected: project.directory, ...prefs }, (callback, delay) => {
    if (delay === 1100) poll = callback
  }, true)
  render()
  await new Promise(resolve => setImmediate(resolve))
  const region = () => findElement(render(), node => node.props['aria-label'] === '运行日志')
  const button = label => findElement(render(), node => node.type === 'button' && node.children.includes(label))
  const toggle = label => findElement(render(), node => node.type === 'label' && node.children.includes(label)).children[0]
  const search = value => findElement(render(), node => node.props['aria-label'] === '搜索日志').props.onChange({ target: { value } })
  const lines = () => Array.from(region().children[0], line => line.children[0])
  return { render, region, button, toggle, search, lines, poll: () => poll() }
}

test('log views separate JVM output, remember the selection and copy only matching lines', async () => {
  const gc = [youngGc, lockerGc,
    '2026-12-21T11:05:28.287+0800: 0.290: [Full GC (Ergonomics) 10000K->8000K(524288K), 2.0 secs]',
    '[0.221s][info][gc,start    ] GC(4) Pause Young (Normal)',
    '[0.223s][info][gc] GC(4) Pause Young (Normal) 33M->4M(128M) 2.2ms']
  const app = ['INFO register SentinelWebInterceptor', 'INFO payload ' + youngGc,
    'java.lang.OutOfMemoryError: GC overhead limit exceeded', '    at demo.Service.save(Service.java:12)']
  const logs = [gc[0], app[0], ...gc.slice(1), ...app.slice(1)]
  const panel = await logPanel(logs)
  assert.deepEqual(panel.lines(), app)
  assert.equal(panel.button('应用日志').props['aria-pressed'], 'true')
  panel.button('GC 日志').props.onClick()
  assert.deepEqual(panel.lines(), gc)
  panel.search('gclocker')
  assert.deepEqual(panel.lines(), [lockerGc])
  await panel.button('复制').props.onClick()
  assert.equal(panel.render.readClipboard(), lockerGc)
  const restored = await logPanel(logs, panel.render.readPrefs(), 'f10')
  assert.deepEqual(restored.lines(), gc)
  restored.button('全部日志').props.onClick()
  assert.deepEqual(restored.lines(), logs)
  restored.button('应用日志').props.onClick()
  assert.deepEqual(restored.lines(), app)
  const frontend = await logPanel(['Vite ready'], panel.render.readPrefs(), 'frontend')
  assert.deepEqual(frontend.lines(), ['Vite ready'])
  assert.equal(frontend.button('GC 日志'), undefined)
})

test('error filtering preserves Java traces across GC lines and stops at the next record', async () => {
  const trace = ['ERROR save failed', 'java.lang.IllegalStateException', '    at demo.Service.save(Service.java:12)',
    '    Suppressed: java.io.IOException: close', '        at demo.Store.close(Store.java:4)', '        ... 1 more',
    'Caused by: java.lang.OutOfMemoryError: GC overhead limit exceeded', '    at demo.Store.put(Store.java:3)',
    '    ... 2 common frames omitted']
  const panel = await logPanel(['INFO before', ...trace.slice(0, 2), youngGc, ...trace.slice(2), 'INFO after',
    '    at demo.Unrelated.run(Test.java:1)', 'ERROR different failure'])
  panel.toggle('只看错误').props.onChange({ target: { checked: true } })
  assert.deepEqual(panel.lines(), [...trace, 'ERROR different failure'])
  panel.search('Store.put')
  assert.deepEqual(panel.lines(), trace)
  panel.search('')
  panel.button('GC 日志').props.onClick()
  assert.deepEqual(panel.lines(), [youngGc])
  panel.button('全部日志').props.onClick()
  assert.deepEqual(panel.lines(), [...trace, 'ERROR different failure'])
})

test('follow ignores hidden GC even when the buffer rolls over, and follows new visible lines', async () => {
  const panel = await logPanel(['old', 'ready'], {}, 'f9', [
    { logs: [youngGc], logKeep: 2, logCursor: 'run:3' },
    { logs: [lockerGc], logKeep: 2, logCursor: 'run:4' },
    { logs: ['ready', youngGc], logKeep: 1, logCursor: 'run:6' },
    { logs: ['next'], logKeep: 3, logCursor: 'run:7' },
  ])
  const box = { scrollTop: 42, scrollHeight: 500 }
  panel.region().props.ref.current = box
  await panel.poll()
  assert.deepEqual(panel.lines(), ['old', 'ready'])
  assert.equal(box.scrollTop, 42)
  await panel.poll()
  assert.deepEqual(panel.lines(), ['ready'])
  assert.equal(box.scrollTop, 42)
  await panel.poll()
  assert.deepEqual(panel.lines(), ['ready'])
  assert.equal(box.scrollTop, 500)
  panel.toggle('跟随滚动').props.onChange({ target: { checked: false } })
  box.scrollTop = 12
  await panel.poll()
  assert.deepEqual(panel.lines(), ['ready', 'next'])
  assert.equal(box.scrollTop, 12)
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

test('F9 Maven menu follows the selected profiles and offers one-time refresh and confirmed cleaning', async () => {
  const project = {
    framework: 'f9', name: 'epoint-web', directory: 'D:\\ws\\epoint-web', port: 8080,
    profiles: ['micro'],
    maven: { relatedModules: [], profileTopologies: { micro: {
      relatedModules: [
        { name: 'parent', packaging: 'pom', directory: 'D:\\ws' },
        { name: 'business', packaging: 'jar', directory: 'D:\\ws\\business' },
      ],
    } } },
  }
  const actions = []
  let runtime = { status: 'idle', active: false }
  const render = await loadPanel(async (url, options) => {
    if (url.startsWith('/api/f10-runner/state?')) {
      return Response.json({ projects: [project], selected: project.directory, runtime })
    }
    if (url.startsWith('/api/f10-runner/system/ports?')) return Response.json({ ports: [] })
    if (url === '/api/f10-runner/action') {
      const action = JSON.parse(options.body)
      actions.push(action)
      if (action.action === 'sync-modules') return Response.json({ error: '同步失败' }, { status: 400 })
      if (action.action === 'start' && action.updateSnapshots) {
        runtime = { status: 'running', active: true, selectedProfile: action.profile }
      }
      if (action.action === 'restart') runtime = { ...runtime, compiling: true }
      return Response.json({ project, runtime })
    }
    assert.fail(`Unexpected request ${url}`)
  }, { viewMode: 'app', selected: project.directory }, () => 0, true)
  const tick = () => new Promise(resolve => setImmediate(resolve))
  const button = label => {
    const tree = render()
    const lookup = label === '启动' || label === '重启'
      ? findElement(tree, node => node.props.className === 'f10-head-actions') : tree
    return findElement(lookup, node => node.type === 'button' && hasText(node, label))
  }
  const click = label => { assert.ok(button(label), label); button(label).props.onClick({ stopPropagation() {} }) }
  const dialog = () => findElement(render(), node => node.props['aria-labelledby'] === 'f10-maven-clean-title')

  render()
  await tick()
  const trigger = button('依赖与重建 ▾')
  assert.ok(findElement(trigger, node => node.type === 'svg'))
  click('依赖与重建 ▾')
  assert.equal(button('依赖与重建 ▾').props['aria-expanded'], true)
  assert.ok(findElement(render(), node => node.props.id === 'f10-maven-menu'
    && node.children.some(child => child?.props?.className === 'f10-maven-sep' && child?.props?.role === 'separator')))
  assert.equal(button('拉取最新依赖并同步模块'), undefined)
  assert.match(button('拉取最新依赖并启动').props.title, /Maven -U/)
  click('清理缓存并重编…')
  assert.ok(hasText(dialog(), '清理缓存并重新编译'))
  assert.ok(hasText(dialog(), '仅清理编译缓存（target 目录），不会删除源码和配置文件；完成后需手动启动服务。'))
  assert.ok(findElement(dialog(), node => node.type === 'code' && node.props.className === 'f10-maven-cmd' && node.children.includes('clean compile')))
  assert.equal(findElement(dialog(), node => node.type === 'code' && node.children.includes('clean install -DskipTests')), undefined)
  click('取消')
  click('依赖与重建 ▾')
  assert.equal(button('依赖与重建 ▾').props['aria-expanded'], true)
  render.dispatchWindowEvent('keydown', { key: 'Escape', preventDefault() {} })
  assert.equal(button('依赖与重建 ▾').props['aria-expanded'], false)
  click('依赖与重建 ▾')
  assert.equal(button('依赖与重建 ▾').props['aria-expanded'], true)
  render.dispatchWindowEvent('pointerdown', { target: {} })
  assert.equal(button('依赖与重建 ▾').props['aria-expanded'], false)

  findElement(render(), node => node.props.id === 'f10-profile-select').props.onChange({ target: { value: 'micro' } })
  assert.ok(findElement(render(), node => node.children.includes('含 1 个源码模块 (business)')))
  assert.ok(findElement(render(), node => node.type === 'label' && node.children.includes('启动前同步模块')))
  click('依赖与重建 ▾')
  assert.match(button('拉取最新依赖并同步模块').props.title, /Maven -U/)
  click('拉取最新依赖并同步模块')
  await tick()
  assert.equal(button('依赖与重建 ▾').props['aria-expanded'], false)
  click('启动')
  await tick()
  click('依赖与重建 ▾')
  click('清理缓存并重编…')
  const items = []
  ;(function collectLi(node) {
    if (!node || typeof node !== 'object') return
    if (Array.isArray(node)) { node.forEach(collectLi); return }
    if (node.type === 'li') items.push(node)
    ;(node.children || []).forEach(collectLi)
  })(dialog())
  assert.equal(items.length, 3)
  assert.ok(textContent(items[0]).includes('parent') && textContent(items[0]).includes('安装父工程配置') && textContent(items[0]).includes('-N install -DskipTests'))
  assert.ok(textContent(items[1]).includes('business') && textContent(items[1]).includes('清理并重装本地模块') && textContent(items[1]).includes('clean install -DskipTests'))
  assert.ok(textContent(items[2]).includes('清理并重新编译') && textContent(items[2]).includes('micro') && textContent(items[2]).includes('clean compile'))
  assert.ok(findElement(dialog(), node => node.type === 'label' && hasText(node, '同时强制联网拉取最新远程依赖（Maven -U）')))
  const refresh = findElement(dialog(), node => node.type === 'input' && node.props.type === 'checkbox')
  assert.equal(refresh.props.checked, false)
  refresh.props.onChange({ target: { checked: true } })
  click('确认重建')
  await tick()
  assert.equal(dialog(), undefined)
  click('依赖与重建 ▾')
  click('拉取最新依赖并启动')
  await tick()
  click('依赖与重建 ▾')
  const cleanItem = button('清理缓存并重编…')
  assert.equal(cleanItem.props['aria-disabled'], true)
  assert.match(cleanItem.props.title, /需先停止服务/)
  assert.ok(findElement(cleanItem, node => node.props.className === 'f10-maven-item-badge' && hasText(node, '需先停止服务')))
  assert.match(button('拉取最新依赖并重启').props.title, /Maven -U/)
  click('拉取最新依赖并重启')
  await tick()
  assert.equal(button('依赖与重建 ▾').props.disabled, true)
  assert.equal(button('重启').props.disabled, true)
  assert.equal(button('调试').props.disabled, false)
  assert.deepEqual(actions.map(action => [action.action, action.profile, action.updateSnapshots]), [
    ['sync-modules', 'micro', true], ['start', 'micro', undefined], ['clean-modules', 'micro', true],
    ['start', 'micro', true], ['restart', undefined, true],
  ])
  assert.deepEqual(actions[2].expectedModules, ['D:\\ws', 'D:\\ws\\business'])
})

test('F9 clean runs in background for the target project without blocking sibling apps', async () => {
  const f9 = {
    framework: 'f9', name: 'epoint-web', directory: 'D:\\ws\\epoint-web', groupPath: 'D:\\ws', groupName: 'ws', port: 8080,
    maven: { relatedModules: [{ name: 'business', packaging: 'jar', directory: 'D:\\ws\\business' }] },
  }
  const sibling = {
    framework: 'frontend', name: 'web-ui', directory: 'D:\\ws\\web-ui', groupPath: 'D:\\ws', groupName: 'ws', port: 5173,
    web: { depsInstalled: true },
  }
  const runtimes = {
    [f9.directory]: { status: 'idle', active: false },
    [sibling.directory]: { status: 'running', active: true },
  }
  let finishClean
  const actions = []
  const render = await loadPanel(async (url, options) => {
    if (url.startsWith('/api/f10-runner/state?')) {
      return Response.json({
        projects: [
          { ...f9, runtime: runtimes[f9.directory] },
          { ...sibling, runtime: runtimes[sibling.directory] },
        ],
        selected: f9.directory,
        runtime: runtimes[f9.directory],
      })
    }
    if (url.startsWith('/api/f10-runner/system/ports?')) return Response.json({ ports: [] })
    if (url === '/api/f10-runner/action') {
      const action = JSON.parse(options.body)
      actions.push(action)
      if (action.action === 'clean-modules') {
        await new Promise(resolve => { finishClean = resolve })
        return Response.json({ project: f9, runtime: { status: 'idle', active: false, compileState: { status: 'ok', mode: 'clean' } } })
      }
      return Response.json({ project: sibling, runtime: { status: 'stopped', active: false } })
    }
    assert.fail(`Unexpected request ${url}`)
  }, { viewMode: 'app', selected: f9.directory }, () => 0, true)
  const tick = () => new Promise(resolve => setImmediate(resolve))
  const headButton = label => {
    const actionsBar = findElement(render(), node => node.props.className === 'f10-head-actions')
    return findElement(actionsBar, node => node.type === 'button' && hasText(node, label))
  }

  render()
  await tick()
  const mavenBtn = headButton('依赖与重建 ▾')
  mavenBtn.props.ref.current = {
    focus() {},
    getBoundingClientRect: () => ({ right: 330 }),
    closest: () => ({ getBoundingClientRect: () => ({ left: 10 }) }),
  }
  mavenBtn.props.onClick()
  assert.doesNotMatch(findElement(render(), node => node.props.id === 'f10-maven-menu').props.className, /f10-maven-menu--left/)
  mavenBtn.props.onClick()
  mavenBtn.props.ref.current = {
    focus() {},
    getBoundingClientRect: () => ({ right: 270 }),
    closest: () => ({ getBoundingClientRect: () => ({ left: 10 }) }),
  }
  mavenBtn.props.onClick()
  assert.match(findElement(render(), node => node.props.id === 'f10-maven-menu').props.className, /f10-maven-menu--left/)
  findElement(render(), node => node.type === 'button' && hasText(node, '清理缓存并重编…')).props.onClick()
  findElement(render(), node => node.type === 'button' && hasText(node, '确认重建')).props.onClick()

  assert.equal(headButton('重建中…')?.props.disabled, true)
  assert.equal(headButton('启动')?.props.disabled, true)
  assert.equal(headButton('调试')?.props.disabled, true)
  assert.equal(headButton('同步模块')?.props.disabled, true)
  assert.equal(headButton('同步中…'), undefined)
  assert.equal(headButton('移出此应用')?.props.disabled, true)

  findElement(render(), node => node.props.title === '返回所属文件夹全局总览').props.onClick()
  const cards = []
  ;(function walk(node) {
    if (!node || typeof node !== 'object') return
    if (Array.isArray(node)) { for (const child of node) walk(child); return }
    if (node.props?.className === 'f10-ov-card') cards.push(node)
    for (const child of node.children || []) walk(child)
  })(render())
  const f9Card = cards.find(card => findElement(card, node => node.children.includes('epoint-web')))
  const feCard = cards.find(card => findElement(card, node => node.children.includes('web-ui')))
  assert.equal(findElement(f9Card, node => node.type === 'button' && node.children.includes('启动')).props.disabled, true)
  const feStop = findElement(feCard, node => node.type === 'button' && node.children.includes('停止'))
  assert.equal(feStop.props.disabled, false)
  feStop.props.onClick()
  await tick()
  assert.deepEqual(actions.map(action => [action.action, action.project]), [
    ['clean-modules', f9.directory], ['stop', sibling.directory],
  ])
  finishClean()
  await tick()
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
  const config = { framework: 'f9', application: {}, jdbc: {}, maven: {}, frame: {} }
  const render = await loadPanel(async (url, options) => {
    if (url.startsWith('/api/f10-runner/state?')) return Response.json({ projects: [project], selected: project.directory, runtime })
    if (url === '/api/f10-runner/action') {
      actions.push(JSON.parse(options.body))
      return Response.json({ project, runtime })
    }
    if (url.startsWith('/api/f10-runner/config?')) return Response.json(config)
    if (url.startsWith('/api/f10-runner/system/ports?')) return Response.json({ ports: [] })
    if (url === '/api/f10-runner/config') return Response.json({ config })
    assert.fail('Unexpected request ' + url)
  }, { viewMode: 'app', selected: project.directory }, () => 0, true)
  const tick = () => new Promise(resolve => setImmediate(resolve))
  const mode = () => findElement(render(), node => node.type === 'select' && node.props.id === 'f10-module-sync-mode')
  render()
  await tick()
  assert.equal(mode(), undefined)
  findElement(render(), node => node.type === 'button' && node.children.includes('项目配置')).props.onClick()
  render()
  await tick()
  assert.equal(mode()?.props.value, 'reactor')
  mode().props.onChange({ target: { value: 'parallel' } })
  findElement(render(), node => node.type === 'button' && node.children.includes('保存配置')).props.onClick()
  await tick()
  const sync = findElement(render(), node => node.type === 'button' && node.children.some(child => child?.children?.includes('同步模块')))
  sync.props.onClick({ stopPropagation() {} })
  await tick()
  findElement(render(), node => node.props.title === '返回所属文件夹全局总览').props.onClick()
  const card = findElement(render(), node => node.props.className === 'f10-ov-card')
  assert.equal(findElement(card, node => hasText(node, '依赖与重建 ▾')), undefined)
  findElement(card, node => node.type === 'button' && node.children.includes('启动')).props.onClick()
  await tick()
  assert.deepEqual(actions.map(action => [action.action, action.moduleSyncMode]), [['sync-modules', 'parallel'], ['start', 'parallel']])
})

async function startupPanel(initial = {}, customize = () => {}) {
  const app = (name, port) => ({
    name, port, framework: 'f9', maven: {}, directory: 'D:\\ws\\' + name,
    groupPath: 'D:\\ws\\' + name, workspaceRoot: 'D:\\ws',
  })
  const web = app('web', 8080)
  const base = app('base', 8081)
  const soa = app('soa', 8082)
  const audit = app('audit', 8083)
  const foreign = { ...app('other', 8081), workspaceRoot: 'E:\\ws', directory: 'E:\\ws\\other' }
  const projects = [web, base, soa, audit, foreign, { ...app('client', 5173), framework: 'frontend' }]
  web.startupHints = [{ directory: base.directory, reason: '配置引用 /base' }]
  base.startupHints = [{ directory: soa.directory, reason: '组织服务', warning: '代理端口不一致' }]
  customize({ web, base, soa, audit, foreign })
  const config = { framework: 'f9', application: { port: web.port }, jdbc: {}, maven: {}, frame: {} }
  const actions = []
  let runtime = { status: 'idle', active: false }
  const render = await loadPanel(async (url, options) => {
    if (url.startsWith('/api/f10-runner/state?')) return Response.json({ projects, selected: web.directory, runtime })
    if (url.startsWith('/api/f10-runner/config?')) return Response.json(config)
    if (url.startsWith('/api/f10-runner/system/ports?')) return Response.json({ ports: [] })
    if (url === '/api/f10-runner/action') {
      actions.push(JSON.parse(options.body))
      runtime = { status: 'starting', active: true, startupMessage: '等待 base 就绪' }
      return Response.json({ runtime })
    }
    assert.fail('Unexpected request ' + url)
  }, { viewMode: 'app', selected: web.directory, projectPrefs: initial }, () => 0, true)
  const tick = () => new Promise(resolve => setImmediate(resolve))
  const byLabel = label => findElement(render(), n => n.props['aria-label'] === label)
  const button = label => {
    const tree = render()
    const scope = ['启动', '重启'].includes(label) ? findElement(tree, n => n.props.className === 'f10-head-actions') : tree
    return findElement(scope, n => n.type === 'button' && hasText(n, label))
  }
  async function click(label) {
    const item = button(label)
    assert.ok(item && !item.props.disabled, label)
    item.props.onClick({ stopPropagation() {} })
    render()
    await tick()
  }
  render()
  await tick()
  await click('项目配置')
  return { render, actions, byLabel, button, click, tick, web, base, soa, audit }
}

test('F9 startup suggestions preview and save the chain locally, then start it from either entry', async () => {
  const { web, base, soa, audit, render, actions, byLabel, click, tick } = await startupPanel({
    'D:\\ws\\web': { startupProfile: 'local' },
    'D:\\ws\\soa': { jrebel: true, debugEnabled: false, jvmMemoryOptions: '-Xmx2g', syncModules: false },
    'D:\\ws\\base': { jrebel: false, debugPort: 5010, customDebugPort: true, startupProfile: 'dev' },
  }, ({ web, base }) => { web.profiles = ['local']; base.profiles = ['dev'] })
  assert.equal(byLabel('先启动 base')?.props.checked, false)
  for (const name of ['other', 'client', 'web']) assert.equal(byLabel('先启动 ' + name), undefined)
  await click('采用建议')
  assert.equal(byLabel('先启动 base').props.checked, true)
  assert.match(textContent(byLabel('启动顺序')), /soa.*base.*web/)
  assert.match(textContent(render()), /代理端口不一致/)
  assert.equal(render.readPrefs().projectPrefs[base.directory].f9Startup, undefined)
  await click('重新加载')
  assert.equal(byLabel('先启动 base').props.checked, false)
  await click('采用建议')
  byLabel('先启动 audit').props.onChange({ target: { checked: true } })
  await click('保存配置')
  const saved = render.readPrefs().projectPrefs
  assert.deepEqual(saved[base.directory].f9Startup.dependsOn, [soa.directory])
  assert.deepEqual(saved[web.directory].f9Startup.dependsOn, [base.directory, audit.directory])
  assert.equal(saved[base.directory].debugPort, 5010)
  assert.ok(byLabel('查看启动顺序'))
  findElement(render(), node => node.props.title === '返回所属文件夹全局总览').props.onClick()
  const card = findElement(render(), n => n.props.className === 'f10-ov-card' && hasText(n, 'web'))
  findElement(card, n => n.type === 'button' && n.children.includes('启动')).props.onClick()
  await tick()
  const plan = actions[0].f9Startup
  assert.equal(plan.length, 4)
  assert.equal(actions[0].profile, 'local')
  const options = dir => plan.find(item => item.directory === dir).options
  assert.equal(options(soa.directory).jrebel, true)
  assert.equal(options(soa.directory).debug, false)
  assert.equal(options(soa.directory).syncModules, false)
  assert.equal(options(soa.directory).jvmMemoryOptions, '-Xmx2g')
  assert.equal(options(base.directory).profile, 'dev')
  assert.equal(options(base.directory).debugPort, 5010)
  assert.equal(options(base.directory).autoDebugPort, false)
  findElement(render(), node => node.props.className === 'f10-ov-name').props.onClick()
  assert.match(textContent(render()), /等待 base 就绪/)
  await click('重启')
  assert.deepEqual(actions.at(-1).f9Startup.map(node => node.dependsOn), plan.map(node => node.dependsOn))
})

test('F9 startup catches cycles, conflicts and unavailable dependencies, and allows removal', async () => {
  const { byLabel, render, click, actions } = await startupPanel({
    'D:\\ws\\web': { f9Startup: { dependsOn: ['D:\\ws\\removed'] } },
    'D:\\ws\\base': { f9Startup: { dependsOn: ['D:\\ws\\web'] } },
  }, ({ audit }) => { audit.port = 8080 })
  assert.match(textContent(render()), /removed/)
  await click('清空选择')
  const toggle = (name, checked) => byLabel('先启动 ' + name).props.onChange({ target: { checked } })
  toggle('base', true)
  assert.match(textContent(render()), /循环依赖/)
  assert.equal(byLabel('先启动 base').props.checked, false)
  assert.deepEqual(render.readPrefs().projectPrefs['D:\\ws\\web'].f9Startup.dependsOn, ['D:\\ws\\removed'])
  await click('保存配置')
  assert.deepEqual(render.readPrefs().projectPrefs['D:\\ws\\web'].f9Startup.dependsOn, [])
  toggle('audit', true)
  assert.match(textContent(render()), /端口.*8080/)
  await click('清空选择')
  await click('保存配置')
  await click('启动')
  assert.equal(actions[0].f9Startup, undefined)
})

test('F9 startup graph moves cards, wires intermediate steps, rejects cycles and removes lines', async () => {
  const { render, click, byLabel, web, base, soa, actions } = await startupPanel({}, ({ foreign }) => {
    foreign.runtime = { status: 'running', active: true, port: 8081 }
  })
  const card = name => byLabel('配置 ' + name)
  const board = () => byLabel('启动顺序')
  function drag(from, to, pin = 'out') {
    const start = card(from).props.style
    const end = typeof to === 'string' ? card(to).props.style : to
    const event = position => ({ clientX: position.left + 24, clientY: position.top + 24, pointerId: 7, button: 0,
      preventDefault() {}, stopPropagation() {}, currentTarget: { setPointerCapture() {}, getBoundingClientRect: () => ({ left: 0, top: 0 }) },
    })
    const origin = pin ? byLabel('从 ' + from + ' 连线') : card(from)
    origin.props.onPointerDown(event(start))
    board().props.onPointerMove(event(end))
    board().props.onPointerUp(event(end))
  }
  assert.ok(card('web'))
  drag('soa', 'base')
  assert.ok(card('soa').props.style.left < card('base').props.style.left)
  assert.ok(card('base').props.style.left < card('web').props.style.left)
  drag('base', 'web')
  assert.match(textContent(render()), /8081.*other/)
  drag('base', 'soa')
  assert.match(textContent(render()), /循环依赖/)
  assert.equal(byLabel('断开 base → soa'), undefined)
  drag('soa', { left: 72, top: 124 }, '')
  await click('保存配置')
  await click('重新加载')
  assert.equal(card('soa').props.style.left, 72)
  assert.equal(card('soa').props.style.top, 124)
  const prefs = () => render.readPrefs().projectPrefs
  assert.deepEqual(prefs()[base.directory].f9Startup.dependsOn, [soa.directory])
  assert.deepEqual(prefs()[web.directory].f9Startup.dependsOn, [base.directory])
  await click('自动整理')
  assert.notEqual(card('soa').props.style.left, 72)
  byLabel('断开 soa → base').props.onClick()
  await click('保存配置')
  assert.deepEqual(prefs()[base.directory].f9Startup.dependsOn, [])
  await click('启动')
  assert.deepEqual(actions[0].f9Startup.map(n => n.directory), [base.directory, web.directory])
})

test('F9 startup keeps the canvas anchored during drag, and routes long edges above the middle card', async () => {
  const { click, byLabel, soa, web, base, audit } = await startupPanel({}, ({ web, soa }) => {
    web.startupHints.push({ directory: soa.directory, reason: '直接引用' })
  })
  await click('采用建议')
  const edge = name => byLabel('断开 ' + name).children[0].props.d
  const card = app => byLabel('配置 ' + app.name)
  const board = () => byLabel('启动顺序')
  assert.match(edge('soa → web'), /L/)
  assert.doesNotMatch(edge('soa → base'), /L/)
  assert.ok(card(audit).props.style.top > card(base).props.style.top)
  assert.match(card(audit).props.className, /f10-flow-option/)
  assert.equal(card(audit).props.style.height < card(base).props.style.height, true)
  const origin = board().props.style.marginLeft
  assert.equal(origin, '0px')
  const event = { pointerId: 1, button: 0, clientX: 400, clientY: 50, preventDefault() {}, stopPropagation() {},
    currentTarget: { setPointerCapture() {}, getBoundingClientRect: () => ({ left: 0, top: 0 }) } }
  card(web).props.onPointerDown(event)
  board().props.onPointerMove({ ...event, clientX: 510 })
  assert.equal(board().props.style.marginLeft, origin)
  board().props.onPointerUp({ ...event, clientX: 510 })
  assert.equal(board().props.style.marginLeft, origin)
  byLabel('断开 soa → web').props.onClick()
  assert.ok(edge('soa → base'))
  assert.ok(edge('base → web'))
  assert.equal(byLabel('断开 soa → web'), undefined)
  card(soa).props.onKeyDown({ key: 'Enter', preventDefault() {} })
  const set = (name, value) => byLabel(name).props.onChange({ target: { value } })
  set('检查路径', '/health')
  set('成功响应包含', 'ok')
  await click('保存配置')
  await click('重新加载')
  card(soa).props.onKeyDown({ key: 'Enter', preventDefault() {} })
  assert.equal(byLabel('检查路径').props.value, '/health')
})

test('F9 startup only persists reachable changes, and ignores unsaved edits on launch', async () => {
  const { render, click, byLabel, web, base, audit, actions } = await startupPanel()
  await click('采用建议')
  byLabel('先启动 base').props.onChange({ target: { checked: false } })
  byLabel('先启动 audit').props.onChange({ target: { checked: true } })
  await click('保存配置')
  const saved = render.readPrefs().projectPrefs
  assert.equal(saved[base.directory]?.f9Startup, undefined)
  assert.deepEqual(saved[web.directory].f9Startup.dependsOn, [audit.directory])
  await click('清空选择')
  await click('启动')
  assert.deepEqual(actions[0].f9Startup.map(n => n.directory), [audit.directory, web.directory])
})

test('F9 advanced readiness and exact skip rules are validated and never sent to project config', async () => {
  const { byLabel, click, actions, render } = await startupPanel()
  const set = (name, value) => byLabel(name).props.onChange({ target: { value } })
  set('检查路径', 'https://other.invalid')
  set('成功响应包含', '"ready":true')
  await click('保存配置')
  assert.match(textContent(render()), /检查路径.*\//)
  set('检查路径', '/rest/health')
  set('请求方式', 'POST')
  set('本机代理端口', '80')
  set('跳过注解扫描的 JAR', '*.jar')
  await click('保存配置')
  assert.match(textContent(render()), /完整.*文件名/)
  set('跳过注解扫描的 JAR', 'lib-2.jar,lib-2.jar')
  await click('保存配置')
  await click('启动')
  const entry = actions[0].f9Startup[0]
  assert.deepEqual(entry.probe, { method: 'POST', path: '/rest/health', expect: '"ready":true', proxyPort: 80 })
  assert.deepEqual(entry.skipJars, ['lib-2.jar'])
  await click('项目配置')
  set('跳过注解扫描的 JAR', '')
  await click('保存配置')
  await click('重启')
  assert.deepEqual(actions[1].f9Startup[0].skipJars, [])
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

test('F10 module folders expand independently without actions and paired start excludes the portal', async () => {
  const base = { groupPath: 'D:/suite', groupName: 'suite', runtime: { status: 'idle', active: false } }
  const backend = { ...base, directory: 'D:/suite/server', framework: 'f10', name: 'server', port: 8080,
    hotload: { includedBuilds: [{ name: 'orders-parent', directory: 'D:/suite/orders-parent' }] } }
  const frontend = { ...base, directory: 'D:/suite/ui', framework: 'frontend', name: 'ui', port: 5173,
    web: { depsInstalled: true }, f10Frontend: { primary: true, modules: [{ name: 'widgets', directory: 'D:/suite/orders-parent/widgets' }] } }
  const portal = { ...frontend, directory: 'D:/suite/site', name: 'site', f10Frontend: { primary: false, modules: [] } }
  const actions = []
  const render = await loadPanel(async (url, options) => {
    if (url.startsWith('/api/f10-runner/state?')) return Response.json({
      projects: [backend, portal, frontend], selected: backend.directory, runtime: backend.runtime,
    })
    if (url === '/api/f10-runner/action') {
      actions.push(JSON.parse(options.body).project)
      return Response.json({ runtime: { status: 'starting', active: true } })
    }
    assert.fail(url)
  }, { viewMode: 'app', selected: backend.directory })
  const tick = () => new Promise(resolve => setImmediate(resolve))
  render()
  await tick()
  const box = () => findElement(render(), n => n.props.className === 'f10-folder-box')
  const toggle = name => findElement(box(), n => n.props['aria-label'] === name).props.onClick({ stopPropagation() {} })
  assert.doesNotMatch(textContent(box()), /orders-parent|widgets/)
  toggle('展开 server 的子工程')
  assert.match(textContent(box()), /orders-parent/)
  assert.doesNotMatch(textContent(box()), /widgets/)
  toggle('展开 ui 的子工程')
  for (const child of ['orders-parent', 'widgets']) {
    const row = findElement(box(), n => n.type === 'li' && textContent(n) === child)
    assert.ok(row.props.title.endsWith('/' + child))
    assert.equal(findElement(row, n => n.type === 'button' || n.type === 'a' || n.props.role === 'button'), undefined)
  }
  toggle('收起 ui 的子工程')
  assert.doesNotMatch(textContent(box()), /widgets/)
  const search = value => findElement(render(), n => n.props['aria-label'] === '搜索文件夹或应用').props.onChange({ target: { value } })
  search('widgets')
  assert.match(textContent(box()), /widgets/)
  toggle('收起 ui 的子工程')
  assert.doesNotMatch(textContent(box()), /widgets/)
  search('')
  assert.match(textContent(box()), /orders-parent/)
  assert.doesNotMatch(textContent(box()), /widgets/)
  assert.ok(findElement(render(), n => n.type === 'button' && n.children.includes('启动含前端')))
  findElement(box(), n => n.type === 'button' && n.children.includes('联启')).props.onClick({ stopPropagation() {} })
  await tick()
  assert.deepEqual(actions, [backend.directory, frontend.directory])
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

test('does not persist unmodified default frontend port on start/save, follows discovered 5174, and surfaces override mismatch with one-click reset', async () => {
  const feDir = 'D:\\ws\\eui\\frontend'
  let discoveredPort = 5173
  const actions = []
  const tick = () => new Promise(resolve => setImmediate(resolve))

  const render = await loadPanel(async (url, options) => {
    if (url.startsWith('/api/f10-runner/state?')) {
      const fe = {
        framework: 'frontend',
        name: 'frontend',
        directory: feDir,
        groupPath: 'D:\\ws\\eui',
        groupName: 'eui',
        port: discoveredPort,
        url: `http://localhost:${discoveredPort}/`,
        web: { depsInstalled: true, packageManager: 'pnpm', bundler: 'vite', devScript: 'dev' },
        runtime: { status: 'idle', active: false },
      }
      return Response.json({ projects: [fe], selected: feDir, runtime: fe.runtime })
    }
    if (url.startsWith('/api/f10-runner/system/ports?')) return Response.json({ ports: [] })
    if (url.startsWith('/api/f10-runner/config?')) {
      return Response.json({
        framework: 'frontend',
        frontend: { directory: feDir, port: discoveredPort, basePath: '/', backendServerUrl: '', hasBackendUrlVar: false, packageManager: 'pnpm', bundler: 'vite', devScript: 'dev' },
        files: [],
      })
    }
    if (url === '/api/f10-runner/config') {
      return Response.json({
        project: { framework: 'frontend', name: 'frontend', directory: feDir, port: discoveredPort, url: `http://localhost:${discoveredPort}/`, web: { depsInstalled: true } },
        config: { framework: 'frontend', frontend: { directory: feDir, port: discoveredPort, basePath: '/', backendServerUrl: '', hasBackendUrlVar: false, packageManager: 'pnpm', bundler: 'vite', devScript: 'dev' }, files: [] },
      })
    }
    if (url === '/api/f10-runner/action') {
      const body = JSON.parse(options.body)
      actions.push(body)
      return Response.json({ runtime: { status: 'starting', active: true, port: body.port } })
    }
    assert.fail(`Unexpected request ${url}`)
  }, { viewMode: 'app', selected: feDir }, () => 0, true)

  render()
  await tick()

  // 1) Starting with unmodified default 5173 sends 5173, and does NOT write frontendPort into localStorage
  const startBtn = findElement(render(), n => n.type === 'button' && n.children.includes('启动'))
  startBtn.props.onClick({ stopPropagation() {} })
  await tick()
  assert.equal(actions[0].port, 5173)
  assert.equal(render.readPrefs().projectPrefs?.[feDir]?.frontendPort, undefined)

  // Saving config without editing frontend port also leaves localStorage clean
  const cfgTab = findElement(render(), n => n.type === 'button' && n.props?.role === 'tab' && n.children.includes('项目配置'))
  cfgTab.props.onClick()
  render()
  await tick()
  findElement(render(), n => n.type === 'button' && n.children.includes('保存配置')).props.onClick()
  await tick()
  assert.equal(render.readPrefs().projectPrefs?.[feDir]?.frontendPort, undefined)

  // 2) When eui.config.json updates discoveredPort to 5174, panel automatically follows 5174!
  discoveredPort = 5174
  findElement(render(), n => n.type === 'button' && n.props?.title === '重新扫描工作区').props.onClick()
  await tick()
  render()
  await tick()
  const updatedTree = render()
  assert.ok(findElement(updatedTree, n => n.children?.includes('端口 :5174')))

  // Starting now uses 5174 without locking it as an override
  findElement(updatedTree, n => n.type === 'button' && n.children.includes('启动')).props.onClick({ stopPropagation() {} })
  await tick()
  assert.equal(actions[1].port, 5174)
  assert.equal(render.readPrefs().projectPrefs?.[feDir]?.frontendPort, undefined)

  // Switch back to 配置 tab (start opened 日志 tab) and explicitly edit port to 5188
  findElement(render(), n => n.type === 'button' && n.props?.role === 'tab' && n.children.includes('项目配置')).props.onClick()
  render()
  await tick()
  const portInput = findElement(render(), n => n.type === 'input' && n.props?.type === 'number' && n.props?.value === '5174')
  assert.ok(portInput)
  portInput.props.onChange({ target: { value: '5188' } })
  render()
  findElement(render(), n => n.type === 'button' && n.children.includes('保存配置')).props.onClick()
  await tick()
  assert.equal(render.readPrefs().projectPrefs?.[feDir]?.frontendPort, 5188)
  assert.equal(render.readPrefs().projectPrefs?.[feDir]?.customFrontendPort, true)

  const mismatchTree = render()
  assert.match(textContent(mismatchTree), /本地覆盖端口 :5188[\s\S]*:5174/)
  const resetBtn = findElement(mismatchTree, n => n.type === 'button' && n.children.includes('切回工程端口 :5174'))
  assert.ok(resetBtn)
  resetBtn.props.onClick()
  await tick()

  const resetTree = render()
  assert.equal(render.readPrefs().projectPrefs?.[feDir]?.customFrontendPort, false)
  assert.equal(render.readPrefs().projectPrefs?.[feDir]?.frontendPort, '')
  assert.ok(findElement(resetTree, n => n.children?.includes('端口 :5174')))
})

test('preserves legacy saved frontendPort override when it differs from discovered 5174 and exposes mismatch reset', async () => {
  const feDir = 'D:\\ws\\legacy\\frontend'
  const actions = []
  const tick = () => new Promise(resolve => setImmediate(resolve))
  const render = await loadPanel(async (url, options) => {
    if (url.startsWith('/api/f10-runner/state?')) {
      const fe = {
        framework: 'frontend',
        name: 'frontend',
        directory: feDir,
        groupPath: 'D:\\ws\\legacy',
        groupName: 'legacy',
        port: 5174,
        url: 'http://localhost:5174/',
        web: { depsInstalled: true, packageManager: 'pnpm', bundler: 'vite', devScript: 'dev' },
        runtime: { status: 'idle', active: false },
      }
      return Response.json({ projects: [fe], selected: feDir, runtime: fe.runtime })
    }
    if (url.startsWith('/api/f10-runner/system/ports?')) return Response.json({ ports: [] })
    if (url === '/api/f10-runner/action') {
      const body = JSON.parse(options.body)
      actions.push(body)
      if (body.action === 'stop') return Response.json({ runtime: { status: 'idle', active: false } })
      return Response.json({ runtime: { status: 'starting', active: true, port: body.port } })
    }
    assert.fail(`Unexpected request ${url}`)
  }, { viewMode: 'app', selected: feDir, projectPrefs: { [feDir]: { frontendPort: 5173 } } }, () => 0, true)

  render()
  await tick()
  const tree = render()
  // Legacy override 5173 is preserved (not silently wiped) and clear mismatch notice is shown
  assert.equal(render.readPrefs().projectPrefs?.[feDir]?.frontendPort, 5173)
  assert.match(textContent(tree), /本地覆盖端口 :5173[\s\S]*:5174/)

  // Launching keeps honoring the preserved override 5173
  findElement(tree, n => n.type === 'button' && n.children.includes('启动')).props.onClick({ stopPropagation() {} })
  await tick()
  assert.equal(actions[0].port, 5173)

  // Clicking one-click reset clears override immediately, and after stop displays & launches on 5174
  findElement(render(), n => n.type === 'button' && n.children.includes('切回工程端口 :5174')).props.onClick()
  const whileRunningReset = render()
  assert.equal(render.readPrefs().projectPrefs?.[feDir]?.customFrontendPort, false)
  assert.doesNotMatch(textContent(whileRunningReset), /前端端口差异提示/)
  assert.ok(findElement(whileRunningReset, n => n.children?.includes('端口 :5173')))

  findElement(whileRunningReset, n => n.type === 'button' && n.children.includes('停止')).props.onClick({ stopPropagation() {} })
  await tick()
  const afterReset = render()
  assert.ok(findElement(afterReset, n => n.children?.includes('端口 :5174')))
  findElement(afterReset, n => n.type === 'button' && n.children.includes('启动')).props.onClick({ stopPropagation() {} })
  await tick()
  assert.equal(actions.at(-1).port, 5174)
})
