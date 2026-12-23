import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import registerTest from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'

// client-build.test.js 只复用渲染器，避免重复注册面板用例。
const main = import.meta.main ?? (process.argv[1] === fileURLToPath(import.meta.url))
const test = main ? registerTest : () => {}

export function createRenderer(updateEffects = true) {
  const REACT_EL = Symbol('react.element')
  const counts = new Map()
  const subscriptions = new Set()
  let instances = new Map()
  let current
  let root
  let nextId = 0

  function assertValidChild(child) {
    if (child == null || typeof child === 'boolean' || typeof child === 'string' || typeof child === 'number') return
    if (Array.isArray(child)) {
      for (const item of child) assertValidChild(item)
      return
    }
    if (typeof child === 'object' && child.$$typeof === REACT_EL) return
    throw new Error('Objects are not valid as a React child (found: object with keys {' + Object.keys(child).join(', ') + '})')
  }

  function hook() {
    return current.hooks[current.index++] ??= {}
  }

  function changed(previous, deps) {
    return !deps || previous?.length !== deps.length || deps.some((value, i) => !Object.is(value, previous[i]))
  }

  function scheduleEffect(slot, effect, deps) {
    if (!changed(slot.deps, deps)) return
    current.effects.push(() => {
      slot.cleanup?.()
      slot.deps = deps
      slot.cleanup = effect()
    })
  }

  const react = {
    Fragment: Symbol.for('react.fragment'),
    Component: class {
      constructor(props) { this.props = props }
      setState(patch) {
        const update = typeof patch === 'function' ? patch(this.state, this.props) : patch
        this.state = { ...this.state, ...update }
      }
    },
    createElement(type, props, ...children) {
      for (const child of children) assertValidChild(child)
      return { $$typeof: REACT_EL, type, props: props || {}, children }
    },
    useState(initial) {
      const slot = hook()
      if (!slot.set) {
        slot.value = typeof initial === 'function' ? initial() : initial
        slot.set = value => { slot.value = typeof value === 'function' ? value(slot.value) : value }
      }
      return [slot.value, slot.set]
    },
    useRef(value) {
      return hook().ref ??= { current: value }
    },
    useMemo(compute, deps) {
      const slot = hook()
      if (changed(slot.deps, deps)) {
        slot.value = compute()
        slot.deps = deps
      }
      return slot.value
    },
    useCallback(callback, deps) {
      return react.useMemo(() => callback, deps)
    },
    useEffect(effect, deps) {
      const slot = hook()
      if (updateEffects || !current.mounted) scheduleEffect(slot, effect, deps)
    },
    useLayoutEffect(effect, deps) {
      scheduleEffect(hook(), effect, deps)
    },
    useSyncExternalStore(subscribe, getSnapshot) {
      const owner = current
      const slot = hook()
      slot.snapshot = getSnapshot
      slot.value = getSnapshot()
      scheduleEffect(slot, () => {
        const unsubscribe = subscribe(() => {
          if (owner.mounted && !Object.is(slot.value, slot.snapshot())) render(root, owner)
        })
        subscriptions.add(slot)
        return () => {
          subscriptions.delete(slot)
          unsubscribe()
        }
      }, [subscribe])
      return slot.value
    },
  }

  function render(element, notified) {
    root = element
    const next = new Map()
    function visit(node, parent, index = 0) {
      const key = node?.props?.key
      const path = parent + '/' + (key == null ? index : 'k' + encodeURIComponent(key))
      if (Array.isArray(node)) return node.map((child, i) => visit(child, path, i))
      if (node == null || typeof node !== 'object') return node
      assertValidChild(node)
      const { type, props, children } = node
      if (typeof type !== 'function') {
        return { ...node, children: children.map((child, i) => visit(child, path + ':' + String(type), i)) }
      }

      let instance = instances.get(path)
      if (instance?.type !== type) instance = { type, id: nextId++, hooks: [] }
      next.set(path, instance)
      const childPath = path + ':' + instance.id
      const input = children.length ? { ...props, children: children.length === 1 ? children[0] : children } : props
      function invoke() {
        current = instance
        instance.index = 0
        instance.effects = []
        counts.set(type, (counts.get(type) || 0) + 1)
        if (type.prototype instanceof react.Component) {
          instance.component ??= new type(input)
          instance.component.props = input
          return instance.component.render()
        }
        return type(input)
      }

      // 订阅通知只刷新对应实例及其产生的新子树。显式 render 仍重新执行根组件。
      if (!notified || notified === instance || instance.element !== node) {
        instance.output = invoke()
        instance.element = node
      }
      if (!type.getDerivedStateFromError && !instance.component?.componentDidCatch) {
        return visit(instance.output, childPath)
      }
      try {
        return visit(instance.output, childPath)
      } catch (error) {
        for (const child of next.keys()) {
          if (child.startsWith(childPath + '/')) next.delete(child)
        }
        const boundary = instance.component
        if (type.getDerivedStateFromError) boundary.setState(type.getDerivedStateFromError(error))
        boundary.componentDidCatch?.(error, { componentStack: '\n    at ' + type.name })
        instance.output = invoke()
        return visit(instance.output, childPath)
      }
    }

    const tree = visit(element, 'root')
    for (const [path, instance] of instances) {
      if (next.get(path) === instance) continue
      instance.mounted = false
      for (const slot of instance.hooks) slot.cleanup?.()
      instance.component?.componentWillUnmount?.()
    }
    instances = next
    render.current = tree
    for (const instance of instances.values()) {
      instance.mounted = true
      for (const effect of instance.effects.splice(0)) effect()
    }
    return tree
  }
  render.react = react
  render.subscriptionCount = () => subscriptions.size
  render.props = type => [...instances.values()].filter(instance => instance.type.name === type)
    .map(instance => instance.element.props)
  render.count = type => typeof type === 'string'
    ? [...counts].reduce((n, [component, count]) => n + (component.name === type ? count : 0), 0)
    : counts.get(type) || 0
  render.unmount = () => render(null)
  return render
}

export async function loadPanel(fetch, initialPrefs = {}, schedule = () => 0, updateEffects = false, timers = {}) {
  const renderer = createRenderer(updateEffects)
  let plugin
  let mainSlot
  let conversationSlot
  const source = await readFile(new URL('../client.js', import.meta.url), 'utf8')
  let prefs = JSON.stringify(initialPrefs)
  let clipboard = ''
  const windowListeners = new Map()
  runInNewContext(source, {
    window: {
      __ModuleLoader__: { load: ({ factory }) => { plugin = factory(() => renderer.react) } },
      addEventListener(type, listener) {
        if (!windowListeners.has(type)) windowListeners.set(type, new Set())
        windowListeners.get(type).add(listener)
      },
      removeEventListener(type, listener) { windowListeners.get(type)?.delete(listener) },
    },
    console: { error: (_message, error) => { throw error } },
    document: {
      createElement: () => ({}), head: { appendChild() {} },
      get hidden() { return timers.document?.hidden },
      addEventListener: timers.document?.addEventListener,
      removeEventListener: timers.document?.removeEventListener,
    },
    Date: timers.Date || Date,
    localStorage: { getItem: () => prefs, setItem: (_key, value) => { prefs = value } },
    navigator: { clipboard: { writeText: async text => { clipboard = text } } },
    fetch, AbortController, URLSearchParams,
    setTimeout: schedule,
    clearTimeout: timers.clearTimeout || (() => {}),
    setInterval: timers.setInterval || (() => 0),
    clearInterval: timers.clearInterval || (() => {}),
  })
  plugin.apply({
    effect() {},
    slots: {
      inject: (_scope, register) => register(),
      register: ({ name }, render) => {
        if (name === 'main') mainSlot = render
        if (name === 'conversation.view') conversationSlot = render
      },
    },
  })
  const render = () => renderer(mainSlot())
  render.sessions = ids => renderer(ids.map(sessionId => conversationSlot({ sessionId })))
  render.current = () => renderer.current
  render.props = renderer.props
  render.subscriptionCount = renderer.subscriptionCount
  render.unmount = renderer.unmount
  render.count = renderer.count
  render.dispatchWindowEvent = (type, event) => {
    for (const listener of windowListeners.get(type) || []) listener(event)
  }
  render.readPrefs = () => JSON.parse(prefs)
  render.readClipboard = () => clipboard
  return render
}

export function textContent(node) {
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

export function findElement(node, match) {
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
  click('全局配置')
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

test('F9 failure recovery confirms the scope and stops only the failed process before rebuilding', async () => {
  const project = { directory: 'demo', name: 'demo', framework: 'f9', port: 8080, maven: { relatedModules: [] } }
  let runtime = { status: 'failed', active: true, startedAtMs: 101, error: '启动失败：找不到类 demo.OldAction$1' }
  const actions = []
  const stopped = Promise.withResolvers()
  const render = await loadPanel(async (url, options) => {
    if (url.startsWith('/api/f10-runner/state?')) return Response.json({ projects: [project], selected: project.directory, runtime })
    if (url.startsWith('/api/f10-runner/system/ports?')) return Response.json({ ports: [] })
    if (url === '/api/f10-runner/action') {
      const payload = JSON.parse(options.body)
      actions.push(payload.action)
      if (payload.action === 'stop') {
        await stopped.promise
        runtime = { status: 'stopped', active: false }
      }
      return Response.json({ project, runtime })
    }
    assert.fail(url)
  }, { viewMode: 'app', selected: project.directory }, () => 0, true)
  const tick = () => new Promise(resolve => setImmediate(resolve))
  const button = label => findElement(render(), n => n.type === 'button' && hasText(n, label))
  render()
  await tick()
  assert.match(textContent(render()), /demo\.OldAction\$1/)
  const recover = button('停止并重编…')
  assert.ok(recover)
  recover.props.onClick()
  assert.deepEqual(actions, [])
  assert.match(textContent(render()), /先停止/)
  button('确认重建').props.onClick()
  await tick()
  assert.deepEqual(actions, ['stop'])
  stopped.resolve()
  await tick()
  assert.deepEqual(actions, ['stop', 'clean-modules'])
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
  findElement(render(), node => node.type === 'button' && node.children.includes('应用配置')).props.onClick()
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

async function folderSuitePanel(options = {}) {
  const folder = options.folder || 'D:\\ws\\ycwrck'
  const mkApp = (name, port, framework = 'f9', extra = {}) => ({
    name, port, framework, groupPath: folder, groupName: 'ycwrck',
    directory: folder + '\\' + name, workspaceRoot: 'D:\\ws',
    runtime: { status: 'idle', active: false }, maven: {}, ...extra,
  })
  const soa = mkApp('soa', 8082, 'f9')
  const base = mkApp('base', 8081, 'f9', { startupHints: [{ directory: soa.directory, reason: '组织服务' }] })
  const web = mkApp('web', 8080, 'f9', { startupHints: [{ directory: base.directory, reason: '引用 /base' }] })
  const ui = mkApp('ui', 5173, 'frontend', { web: { depsInstalled: true, packageManager: 'pnpm', bundler: 'vite' } })
  const foreign = { ...mkApp('other', 9090, 'f9'), groupPath: 'D:\\ws\\other', groupName: 'other', directory: 'D:\\ws\\other\\other' }
  const apps = options.apps || [soa, base, web, ui, foreign]
  if (options.customize) options.customize({ soa, base, web, ui, foreign, apps })
  let groupSettings = options.groupSettings || {}
  let groupConfigApps = options.groupConfigApps || [
    { directory: soa.directory, name: 'soa', framework: 'f9', port: 8082, contextPath: '/soa', url: 'http://localhost:8082/soa', jdbcUrl: 'jdbc:mysql://192.168.1.10:3306/db_a', jdbcSummary: { type: 'mysql', host: '192.168.1.10', port: 3306, database: 'db_a', label: 'MySQL · 192.168.1.10:3306/db_a' }, redisSetting: 'redis://127.0.0.1:6379' },
    { directory: web.directory, name: 'web', framework: 'f9', port: 8080, contextPath: '/web', url: 'http://localhost:8080/web', jdbcUrl: 'jdbc:mysql://192.168.1.10:3306/db_b', jdbcSummary: { type: 'mysql', host: '192.168.1.10', port: 3306, database: 'db_b', label: 'MySQL · 192.168.1.10:3306/db_b' }, redisSetting: 'redis://127.0.0.1:6379' },
    { directory: ui.directory, name: 'ui', framework: 'frontend', port: 5173, contextPath: '/', url: 'http://localhost:5173/', jdbcSummary: null },
  ]
  const calls = { actions: [], groupSaves: [], groupConfigPosts: [], openDirs: [], configPosts: [] }
  const render = await loadPanel(async (url, opts) => {
    if (url.startsWith('/api/f10-runner/state?')) {
      const qProj = new URL(url, 'http://localhost').searchParams.get('project')
      const selApp = apps.find(a => a.directory === qProj) || apps.find(a => a.directory === (options.selected || web.directory)) || web
      return Response.json({ projects: apps, ...(options.folders ? { folders: options.folders } : {}), selected: selApp.directory, runtime: selApp.runtime, groupSettings, configFilesMap: options.configFilesMap, background: options.background })
    }
    if (url.startsWith('/api/f10-runner/system/ports?')) return Response.json({ ports: [] })
    if (url.startsWith('/api/f10-runner/group-config?')) return Response.json({ folderPath: folder, apps: groupConfigApps })
    if (url === '/api/f10-runner/group-config') {
      const body = JSON.parse(opts.body)
      calls.groupConfigPosts.push(body)
      groupConfigApps = groupConfigApps.map(a => a.jdbcUrl && a.jdbcUrl.includes(body.fromHostPort) ? { ...a, jdbcUrl: a.jdbcUrl.replace(body.fromHostPort, body.toHostPort) } : a)
      return Response.json({ updated: [{ directory: soa.directory, name: 'soa' }, { directory: web.directory, name: 'web' }], apps: groupConfigApps })
    }
    if (url === '/api/f10-runner/group-settings') {
      const body = JSON.parse(opts.body)
      calls.groupSaves.push(body)
      const key = folder.toLowerCase()
      groupSettings = { ...groupSettings, [key]: { f9: body.f9, startup: body.startup } }
      return Response.json({ groupKey: key, groupSettings: groupSettings[key], settings: {}, resolved: {} })
    }
    if (url === '/api/f10-runner/open-dir') {
      const body = JSON.parse(opts.body)
      calls.openDirs.push(body)
      return Response.json({ opened: true, path: body.path })
    }
    if (url === '/api/f10-runner/action') {
      const body = JSON.parse(opts.body)
      calls.actions.push(body)
      if (body.action === 'start-folder' || body.action === 'restart-folder') {
        return Response.json({ started: true, folderPath: body.folderPath, stageCount: body.stages.length, appCount: body.stages.reduce((n, s) => n + s.length, 0) })
      }
      if (body.action === 'stop-folder') return Response.json({ stopped: true })
      return Response.json({ runtime: { status: 'starting', active: true } })
    }
    if (url.startsWith('/api/f10-runner/config?')) {
      const sp = new URL(url, 'http://localhost').searchParams
      if (sp.get('file')) return Response.json({ content: 'key=val', file: sp.get('file') })
      return Response.json({
        framework: 'f9',
        application: { port: 8080, contextPath: '/web' },
        jdbc: { url: '', username: '', password: '', initialSize: '', minIdle: '', maxActive: '' },
        frame: { redisSetting: '', epointStartInit: '', workflowCacheEnable: '', enableSoaFlag: '', soaAddress: '' },
        maven: { hasRebelXml: false },
        files: [
          { id: 'jdbc.properties', label: '数据库', exists: true },
          { id: 'rabbitmq.properties', label: 'RabbitMQ', exists: false },
        ],
      })
    }
    if (url === '/api/f10-runner/config') {
      const body = JSON.parse(opts.body)
      calls.configPosts.push(body)
      return Response.json({ project: body.project, config: body, writtenFiles: options.writtenFiles ?? [] })
    }
    if (url.startsWith('/api/f10-runner/settings')) {
      if (opts.method === 'POST') calls.settings = JSON.parse(opts.body)
      return Response.json({
        settings: calls.settings || { f10: {}, f9: {}, frontend: {}, defaults: { debugPort: 5005 } },
        resolved: options.settingsResolved || {},
      })
    }
    assert.fail('Unexpected request ' + url)
  }, { viewMode: options.viewMode || 'folder', selectedFolder: folder, selected: options.selected || web.directory, ...(options.prefs || {}) }, () => 0, true)
  const tick = () => new Promise(resolve => setImmediate(resolve))
  const byText = (tag, label) => findElement(render(), n => n.type === tag && hasText(n, label))
  const clickText = async label => {
    const btn = byText('button', label)
    assert.ok(btn && !btn.props.disabled, 'button enabled: ' + label)
    await btn.props.onClick({ stopPropagation() {}, preventDefault() {} })
    render()
    await tick()
  }
  render()
  await tick()
  return { render, tick, calls, soa, base, web, ui, foreign, folder, byText, clickText }
}

test('侧栏快捷开关可直接切换退出后保持运行，全局配置首位展示开关与降级定位', async () => {
  // 默认关闭时，侧栏底部直接提供「退出 DSH 后保持运行」开关，不弹降级警告
  const idle = await folderSuitePanel({
    background: { mode: 'local', keepRunning: false, message: '未找到独立 Node.js 22' },
    settingsResolved: { defaults: { nodePath: { status: 'missing', message: '未找到独立 Node.js 22' } } },
  })
  assert.doesNotMatch(textContent(idle.render()), /仅本次 DSH 有效/)
  const sideBarLabel = findElement(idle.render(), node => node.props?.className === 'f10-side-keepbar-label')
  assert.ok(sideBarLabel)
  const sideSwitch = findElement(sideBarLabel, node => node.type === 'input' && node.props.role === 'switch')
  assert.equal(sideSwitch.props.checked, false)
  sideSwitch.props.onChange({ target: { checked: true } })
  await idle.tick()
  assert.deepEqual(idle.calls.settings, { patchDefaults: { keepRunningOnExit: true } })

  // 全局配置弹窗中「运行行为与通用偏好」置顶展示，且缺失提示随开关态切换样式
  idle.calls.settings = null
  await idle.clickText('全局配置')
  const firstCard = findElement(idle.render(), node => typeof node.props?.className === 'string' && node.props.className.includes('f10-cfg-card'))
  assert.match(textContent(firstCard), /运行行为与通用偏好/)
  const modalSwitchRow = findElement(idle.render(), node => node.props?.className === 'f10-switch-row')
  const modalSwitch = findElement(modalSwitchRow, node => node.type === 'input' && node.props.role === 'switch')
  assert.equal(modalSwitch.props.checked, false)
  const quietHint = findElement(idle.render(), node => typeof node.props.className === 'string' && node.props.className.includes('f10-env-hint') && textContent(node).includes('如需开启退出后保持运行'))
  assert.ok(quietHint)
  assert.doesNotMatch(quietHint.props.className, /f10-env-hint--warn/)
  modalSwitch.props.onChange({ target: { checked: true } })
  const warnAfterCheck = findElement(idle.render(), node => typeof node.props.className === 'string' && node.props.className.includes('f10-env-hint--warn') && textContent(node).includes('仅本次 DSH 有效'))
  assert.match(warnAfterCheck.props.className, /f10-field--full/)
  const nodeField = findElement(idle.render(), node => node.props['data-env-key'] === 'defaults.nodePath')
  findElement(nodeField, node => node.type === 'input').props.onChange({ target: { value: process.execPath } })
  await idle.clickText('保存并生效')
  assert.deepEqual(idle.calls.settings.defaults, { debugPort: 5005, keepRunningOnExit: true, nodePath: process.execPath })
  assert.equal(idle.calls.actions.length, 0)

  // 开启保活但缺少独立运行环境时，侧栏底栏显示「仅本次 DSH 有效」并点击直达 nodePath
  const degraded = await folderSuitePanel({
    background: { mode: 'local', keepRunning: true, message: '未找到独立 Node.js 22' },
    settingsResolved: { defaults: { nodePath: { status: 'missing', message: '未找到独立 Node.js 22' } } },
  })
  assert.match(textContent(degraded.render()), /仅本次 DSH 有效/)
  await degraded.clickText('仅本次 DSH 有效')
  assert.match(findElement(degraded.render(), node => node.props['data-env-key'] === 'defaults.nodePath').props.className, /f10-env-field--focus/)
})

test('folder dual-tab puts workflow canvas on primary tab, applies recommended edges, saves group settings and triggers start-folder', async () => {
  const { render, calls, soa, base, web, ui, folder, clickText } = await folderSuitePanel()
  assert.ok(findElement(render(), n => n.type === 'button' && n.props.role === 'tab' && hasText(n, '运行与联启')))
  assert.ok(findElement(render(), n => n.type === 'button' && n.props.role === 'tab' && hasText(n, '环境与配置')))
  assert.match(textContent(render()), /本文件夹实时动态（暂无）/)
  assert.equal(findElement(render(), n => String(n.props.className || '').includes('f10-ov-card') && hasText(n, 'other')), undefined)
  assert.equal(findElement(render(), n => String(n.props.className || '').includes('f10-flow-node') && hasText(n, 'other')), undefined)
  assert.match(textContent(render()), /soa.*base.*web/)
  // 白名单语义：默认 ui 在底部「可添加应用」托盘，点击「采纳全部推荐」只将 soa -> base -> web 加入画布，ui 保持在托盘
  await clickText('采纳全部推荐')
  await clickText('保存项目配置')
  assert.equal(calls.groupSaves.length, 1)
  assert.deepEqual(calls.groupSaves[0].startup.edges, [
    { from: soa.directory, to: base.directory },
    { from: base.directory, to: web.directory },
  ])
  assert.deepEqual(calls.groupSaves[0].startup.stages, [[soa.directory], [base.directory], [web.directory]])
  assert.deepEqual(calls.groupSaves[0].startup.disabled, [ui.directory])

  assert.match(textContent(render()), /第 1 步 · 先启动/)
  assert.match(textContent(render()), /第 2 步 · 等待 soa 就绪/)
  assert.match(textContent(render()), /未加入联启 \(1\)/)
  await clickText('联动启动 (3)')
  assert.equal(calls.actions[0].action, 'start-folder')
  assert.equal(calls.actions[0].folderPath, folder)
  assert.deepEqual(calls.actions[0].edges, [
    { from: soa.directory, to: base.directory },
    { from: base.directory, to: web.directory },
  ])
  assert.equal(calls.actions[0].stages.length, 3)
  assert.deepEqual(calls.actions[0].stages.map(s => s.map(x => x.directory)), [[soa.directory], [base.directory], [web.directory]])
})

test('folder project config migrates legacy localStorage f9Startup, validates probe/skipJars and saves group toolchain', async () => {
  const folder = 'D:\\ws\\ycwrck'
  const { render, calls, web, clickText } = await folderSuitePanel({
    folder,
    prefs: {
      projectPrefs: {
        [folder + '\\base']: { f9Startup: { dependsOn: [folder + '\\soa'] } },
        [folder + '\\web']: { f9Startup: { dependsOn: [folder + '\\base'], probe: { path: 'bad', expect: 'ok' } } },
      },
    },
  })
  assert.match(textContent(render()), /已检测到旧启动依赖/)
  await clickText('保存项目配置')
  assert.match(textContent(render()), /检查路径/)
  assert.equal(calls.groupSaves.length, 0)

  const webNode = findElement(render(), n => String(n.props.className || '').includes('f10-flow-node') && n.props['data-dag-dir'] === web.directory)
  assert.ok(webNode)
  webNode.props.onClick()
  assert.match(textContent(render()), /当前选中：web · 就绪检查与跳过 JAR 扫描/)
  const probePath = findElement(render(), n => n.type === 'input' && n.props.placeholder === '/rest/health')
  probePath.props.onChange({ target: { value: '/rest/health' } })
  await clickText('环境与配置')
  const jdkInput = findElement(render(), n => n.type === 'input' && n.props.placeholder === '留空继承全局 JDK 8')
  jdkInput.props.onChange({ target: { value: 'C:\\jdk8' } })
  assert.match(textContent(render()), /本组覆写/)
  await clickText('保存项目配置')
  assert.equal(calls.groupSaves.length, 1)
  assert.equal(calls.groupSaves[0].f9.javaHome, 'C:\\jdk8')
  assert.deepEqual(calls.groupSaves[0].startup.appOptions[web.directory].probe, { path: '/rest/health', method: 'GET', expect: 'ok' })
})

test('folder project config loads group-config table and replaces db host in batch', async () => {
  const { render, calls, clickText } = await folderSuitePanel()
  await clickText('环境与配置')
  assert.match(textContent(render()), /192\.168\.1\.10:3306/)
  const toInput = findElement(render(), n => n.type === 'input' && n.props.placeholder === '例如 10.0.0.10:3306')
  toInput.props.onChange({ target: { value: '10.2.3.4:3307' } })
  await clickText('批量替换 (2)')
  assert.deepEqual(calls.groupConfigPosts[0], {
    session: '',
    workspace: '',
    folderPath: 'D:\\ws\\ycwrck',
    mode: 'replace-db-host',
    fromHostPort: '192.168.1.10:3306',
    toHostPort: '10.2.3.4:3307',
  })
  assert.match(textContent(render()), /已批量更新 2 个应用的数据库地址/)
})

test('context menus work for folder, app, empty sidebar and pass through native inputs', async () => {
  const { render, calls, folder, tick } = await folderSuitePanel()
  let prevented = false
  const folderHead = findElement(render(), n => n.props.className === 'f10-folder-head' && hasText(n, 'ycwrck'))
  folderHead.props.onContextMenu({ clientX: 80, clientY: 90, target: { tagName: 'DIV', closest: () => null }, preventDefault() { prevented = true }, stopPropagation() {} })
  assert.equal(prevented, true)
  const openDirItem = findElement(render(), n => n.type === 'button' && n.props.role === 'menuitem' && hasText(n, '在资源管理器中打开'))
  assert.ok(openDirItem)
  openDirItem.props.onClick()
  await tick()
  assert.deepEqual(calls.openDirs, [{ session: '', workspace: '', path: folder }])

  let inputPrevented = false
  folderHead.props.onContextMenu({ clientX: 10, clientY: 10, target: { tagName: 'INPUT', closest: sel => sel.includes('input') ? {} : null }, preventDefault() { inputPrevented = true }, stopPropagation() {} })
  assert.equal(inputPrevented, false)

  const sideList = findElement(render(), n => String(n.props.className || '').includes('f10-list'))
  sideList.props.onContextMenu({ clientX: 40, clientY: 400, target: { tagName: 'DIV', closest: () => null }, preventDefault() {}, stopPropagation() {} })
  assert.ok(findElement(render(), n => n.props.role === 'menuitem' && hasText(n, '端口冲突与运行监控')))
  assert.ok(findElement(render(), n => n.props.role === 'menuitem' && hasText(n, '重新扫描全部工作区')))
})

test('single-app config uses sticky save, shows local-only notice on writtenFiles:[], marks missing raw files and collapses absent stacks in global settings', async () => {
  const { render, tick, clickText } = await folderSuitePanel({ viewMode: 'app', writtenFiles: [] })
  assert.ok(findElement(render(), n => n.type === 'button' && n.props.role === 'tab' && hasText(n, '应用配置')))
  await clickText('应用配置')
  assert.match(textContent(render()), /所属项目组「ycwrck」启动顺序/)
  const saveBtn = findElement(render(), n => n.type === 'button' && hasText(n, '保存配置'))
  assert.equal(saveBtn.props.disabled, true)
  const visitInput = findElement(render(), n => n.type === 'input' && String(n.props.placeholder || '').includes('/epoint-web/frame/login'))
  visitInput.props.onChange({ target: { value: '/custom' } })
  await clickText('保存配置')
  assert.match(textContent(render()), /仅更新了本机偏好，未修改工程源文件/)

  visitInput.props.onChange({ target: { value: '/unsaved' } })
  const soaRow = findElement(render(), n => n.props.className === 'f10-item' && hasText(n, 'soa'))
  soaRow.props.onClick()
  assert.match(textContent(render()), /当前有未保存的配置修改/)
  await clickText('放弃修改并切换')

  await clickText('配置文件')
  assert.match(textContent(render()), /rabbitmq\.properties · RabbitMQ（未创建）/)

  await clickText('全局配置')
  await tick()
  const dlg = findElement(render(), n => n.props.role === 'dialog' && n.props['aria-label'] === '全局配置')
  assert.ok(dlg)
  assert.equal(textContent(findElement(dlg, n => n.type === 'h3')), '全局配置')
  assert.ok(findElement(dlg, n => n.type === 'details' && textContent(n).includes('F10 运行与调试环境') && textContent(n).includes('当前工作区未检测到')))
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
  click('应用配置')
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
  click('立即编译')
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

test('hot compile highlights changes, locks immediately, retries failures and preserves edits made during compilation', async () => {
  const app = { framework: 'f9', name: 'service', directory: 'service', port: 8081, maven: {} }
  const runtime = { status: 'running', active: true, jrebel: true, hotloadReady: true, javaChangesPending: false }
  const other = { ...app, name: 'other', directory: 'other', port: 8082, runtime: { ...runtime, javaChangesPending: true } }
  let poll
  let now = Date.parse('2026-01-01T00:00:00Z')
  const timers = new Map()
  const actions = []
  const render = await loadPanel(async (url, opts) => {
    if (url.startsWith('/api/f10-runner/state?')) {
      return Response.json({ projects: [{ ...app, runtime }, other], selected: app.directory, runtime })
    }
    if (url.startsWith('/api/f10-runner/system/ports?')) return Response.json({ ports: [] })
    if (url === '/api/f10-runner/action') {
      const body = JSON.parse(opts.body)
      assert.equal(body.action, 'hot-compile')
      const request = Promise.withResolvers()
      actions.push(request)
      return request.promise
    }
    assert.fail('Unexpected request ' + url)
  }, { viewMode: 'app', selected: app.directory }, (fn, delay) => {
    if (delay === 1100) poll = fn
    timers.set(fn, delay)
    return fn
  }, true, { Date: class extends Date { static now() { return now } }, clearTimeout: fn => timers.delete(fn) })
  const tick = () => new Promise(resolve => setImmediate(resolve))
  const button = label => findElement(render(), n => n.type === 'button' && hasText(n, label))
  const row = name => findElement(render(), n => n.props.className === 'f10-item' && hasText(n, name))
  const finish = async (status, pending) => {
    runtime.compiling = false
    runtime.javaChangesPending = pending
    runtime.compileState = { mode: 'classes', status, finishedAt: new Date(now).toISOString(),
      message: status === 'ok' ? '已完成本次编译' : 'Service.java 编译失败' }
    actions.at(-1).resolve(Response.json({ runtime }))
    await tick()
  }
  render()
  await tick()
  assert.equal(button('热编译')?.props['data-compile'], 'idle')
  assert.ok(hasText(row('other'), '待编译'))
  assert.equal(hasText(row('service'), '待编译'), false)
  runtime.javaChangesPending = true
  runtime.javaChangedFiles = ['service/demo/Action.java', 'related-module/demo/Service.java']
  await poll()
  const pending = button('立即编译')
  assert.ok(pending && !pending.props.disabled)
  assert.equal(pending.props['data-compile'], 'pending')
  const badge = findElement(row('service'), n => n.type === 'span' && hasText(n, '待编译'))
  for (const file of runtime.javaChangedFiles) {
    assert.ok(pending.props.title.includes(file))
    assert.ok(badge.props.title.includes(file))
  }
  assert.ok(hasText(row('service'), '待编译'))
  pending.props.onClick({ stopPropagation() {} })
  pending.props.onClick({ stopPropagation() {} })
  assert.equal(actions.length, 1)
  assert.equal(button('编译中…').props.disabled, true)
  assert.equal(button('编译中…').props['aria-busy'], true)
  assert.equal(button('编译中…').props['data-compile'], 'running')
  assert.equal(hasText(row('service'), '待编译'), false)
  await finish('failed', true)
  assert.match(button('重新编译').props.title, /Service.java 编译失败/)
  assert.ok(button('重新编译').props.title.includes('related-module/demo/Service.java'))
  assert.equal(button('重新编译').props['data-compile'], 'failed')
  assert.ok(textContent(render()).includes('Service.java 编译失败'))
  button('重新编译').props.onClick({ stopPropagation() {} })
  now += 500
  await finish('ok', true)
  assert.ok(button('立即编译'))
  assert.doesNotMatch(textContent(render()), /已完成本次编译/)
  assert.equal(button('编译完成'), undefined)
  assert.ok(hasText(row('service'), '待编译'))
  button('立即编译').props.onClick({ stopPropagation() {} })
  now += 500
  await finish('ok', false)
  assert.equal(button('编译完成')?.props['data-compile'], 'ok')
  assert.equal(hasText(row('service'), '待编译'), false)
  const timeout = [...timers].find(([, delay]) => delay === 3000)
  assert.ok(timeout)
  now += 3000
  timeout[0]()
  assert.ok(button('热编译'))
  await poll()
  assert.equal(button('编译完成'), undefined)
  assert.ok(hasText(row('other'), '待编译'))
  runtime.compileState = { mode: 'sync', status: 'ok', finishedAt: new Date(now).toISOString() }
  await poll()
  assert.ok(button('热编译'))
  runtime.compileState = { mode: 'classes', status: 'failed', finishedAt: new Date(now).toISOString(), message: '上次运行编译失败' }
  runtime.startedAtMs = now + 1000
  await poll()
  assert.ok(button('热编译'))
  assert.doesNotMatch(textContent(render()), /上次运行编译失败/)
  render.unmount()
})

test('only class compilation drives hot compile feedback, including F10 and the debug toolbar', async () => {
  const app = { framework: 'f10', name: 'demo', directory: 'demo', port: 8080 }
  const runtime = { active: true, status: 'running', compiling: true, compileState: { mode: 'jar', status: 'running' } }
  let poll
  const render = await loadPanel(async url => {
    if (url.startsWith('/api/f10-runner/state?')) return Response.json({ projects: [app], selected: app.directory, runtime })
    if (url.startsWith('/api/f10-runner/system/ports?')) return Response.json({ ports: [] })
    if (url.startsWith('/api/f10-runner/debug/')) return Response.json({})
    assert.fail('Unexpected request ' + url)
  }, { viewMode: 'app', selected: app.directory }, (fn, delay) => { if (delay === 1100) poll = fn }, true)
  const button = label => findElement(render(), n => n.type === 'button' && hasText(n, label))
  render()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(button('热编译')?.props.disabled, true)
  assert.equal(button('编译中…'), undefined)
  runtime.compileState = { mode: 'classes', status: 'running' }
  await poll()
  assert.equal(button('编译中…')?.props.disabled, true)
  button('断点调试').props.onClick({ stopPropagation() {} })
  assert.equal(button('编译中…')?.props.disabled, true)
  runtime.compiling = false
  runtime.compileState = { mode: 'classes', status: 'failed', message: 'Gradle 编译失败' }
  await poll()
  assert.equal(button('重新编译')?.props.disabled, false)
  runtime.compileState = { mode: 'jar', status: 'ok', finishedAt: new Date().toISOString() }
  await poll()
  assert.ok(button('热编译'))
  render.unmount()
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
  await click('应用配置')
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

test('supports F10 paired backend+frontend parallel start and folder-level start-folder for multi-backend F9 groups', async () => {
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
        groupSettings: {
          'd:\\ws\\multi': {
            f9: {},
            startup: { edges: [{ from: f9A.directory, to: f9B.directory }], stages: [[f9A.directory], [f9B.directory]], disabled: [], appOptions: {} },
          },
        },
      })
    }
    if (url === '/api/f10-runner/action') {
      const body = JSON.parse(options.body)
      actions.push(body)
      if (body.action === 'start-folder') return Response.json({ started: true, folderPath: body.folderPath, stageCount: body.stages.length, appCount: 2 })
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
  assert.ok(findElement(multiBox, node => node.type === 'button' && node.children.includes('联启')), 'configured multi-F9 group shows linked start')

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

  findElement(multiBox, node => node.type === 'button' && node.children.includes('联启')).props.onClick({ stopPropagation() {} })
  await tick()
  assert.equal(actions[2].action, 'start-folder')
  assert.equal(actions[2].folderPath, 'D:\\ws\\multi')
})

test('folder overview triggers start-folder and displays action errors cleanly', async () => {
  const folder = 'D:\\ws\\app'
  const backend = { directory: folder + '\\web', groupPath: folder, name: 'web', framework: 'f10', port: 8380 }
  const frontend = { directory: folder + '\\ui', groupPath: folder, name: 'ui', framework: 'frontend', port: 5173,
    web: { depsInstalled: true, matchedBackendPort: 8380 } }
  const actions = []
  const error = '应用端口 8380 已被占用'
  let failNext = true
  const render = await loadPanel(async (url, options) => {
    if (url.startsWith('/api/f10-runner/state?')) return Response.json({
      projects: [backend, frontend],
      selected: backend.directory,
      groupSettings: {
        [folder.toLowerCase()]: {
          f9: {},
          startup: { edges: [], stages: [[backend.directory, frontend.directory]], disabled: [], appOptions: {} },
        },
      },
    })
    if (url === '/api/f10-runner/action') {
      const body = JSON.parse(options.body)
      actions.push(body)
      if (failNext) return Response.json({ error }, { status: 409 })
      return Response.json({ started: true, folderPath: body.folderPath, stageCount: body.stages.length, appCount: 2 })
    }
    assert.fail('Unexpected request ' + url)
  }, { viewMode: 'folder', selectedFolder: folder })
  render()
  await new Promise(resolve => setImmediate(resolve))
  const startAllBtn = () => findElement(render(), node => node.type === 'button' && hasText(node, '并行联启 (2)'))
  assert.ok(startAllBtn())
  startAllBtn().props.onClick()
  await new Promise(resolve => setImmediate(resolve))

  assert.equal(actions[0].action, 'start-folder')
  assert.deepEqual(actions[0].edges, [])
  assert.equal(actions[0].stages.length, 1)
  assert.ok(findElement(render(), node => node.props.role === 'alert' && textContent(node).includes(error)))

  failNext = false
  startAllBtn().props.onClick()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(actions[1].action, 'start-folder')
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

  const pairBtn = findElement(render(), node => node.type === 'button' && node.children.includes('补启'))
  assert.ok(pairBtn, 'shows partial start when frontend is running and backend is idle')
  pairBtn.props.onClick({ stopPropagation() {} })
  await tick()

  assert.equal(actions.length, 1)
  assert.equal(actions[0].project, f10App.directory)
  assert.equal(actions[0].target, 'backend')
})

test('moves folder remove into context/more menu, disables while running, and confirms before removing idle folder', async () => {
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

  assert.equal(findElement(render(), node => node.type === 'button' && node.props.className === 'f10-folder-del'), undefined, 'permanent trash icon removed from folder header')
  const openFolderMenu = () => {
    const moreBtn = findElement(render(), node => node.type === 'button' && node.props['aria-label'] === '更多操作 953')
    assert.ok(moreBtn)
    moreBtn.props.onClick({ preventDefault() {}, stopPropagation() {}, currentTarget: { getBoundingClientRect: () => ({ left: 100, bottom: 80 }) } })
  }
  openFolderMenu()
  const rmItemRunning = findElement(render(), node => node.type === 'button' && node.props.role === 'menuitem' && textContent(node).includes('移出文件夹'))
  assert.ok(rmItemRunning)
  assert.equal(rmItemRunning.props.disabled, true, 'remove item is disabled while apps are running')

  const stopAppBtn = findElement(render(), node => node.type === 'button' && String(node.props.className || '').includes('f10-mini-btn--stop') && node.children.includes('停止'))
  assert.ok(stopAppBtn)
  stopAppBtn.props.onClick({ stopPropagation() {} })
  await tick()

  openFolderMenu()
  const rmItemIdle = findElement(render(), node => node.type === 'button' && node.props.role === 'menuitem' && textContent(node).includes('移出文件夹'))
  assert.equal(rmItemIdle.props.disabled, false, 'remove item is enabled after stopping')
  rmItemIdle.props.onClick()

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

  // Save button is softly disabled when no changes exist, leaving localStorage clean
  const cfgTab = findElement(render(), n => n.type === 'button' && n.props?.role === 'tab' && n.children.includes('应用配置'))
  cfgTab.props.onClick()
  render()
  await tick()
  assert.equal(findElement(render(), n => n.type === 'button' && n.children.includes('保存配置')).props.disabled, true)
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
  findElement(render(), n => n.type === 'button' && n.props?.role === 'tab' && n.children.includes('应用配置')).props.onClick()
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

test('omits unset app-level moduleSyncMode and jvmMemoryOptions so group F9 overrides are inherited across start, restart and start-folder', async () => {
  const folder = 'D:\\ws\\ycwrck'
  const panel = await folderSuitePanel({
    folder,
    groupSettings: {
      [folder.toLowerCase()]: {
        f9: { moduleSyncMode: 'parallel', jvmMemoryOptions: '-Xms1024m -Xmx2048m' },
        startup: { stages: [[folder + '\\soa'], [folder + '\\web']], disabled: [], appOptions: {} },
      },
    },
    customize({ web }) {
      web.runtime = { status: 'running', active: true }
    },
  })
  // 1. Folder start-folder omits unset moduleSyncMode & jvmMemoryOptions per app
  findElement(panel.render(), n => n.type === 'button' && hasText(n, '补启联启')).props.onClick()
  await panel.tick()
  const folderStart = panel.calls.actions.at(-1)
  assert.equal(folderStart.action, 'start-folder')
  for (const stage of folderStart.stages) {
    for (const item of stage) {
      assert.equal(item.options.moduleSyncMode, undefined)
      assert.equal(item.options.jvmMemoryOptions, undefined)
    }
  }
  // 2. Single-app start and restart also omit unset fields so backend inheritF9Options takes effect
  findElement(panel.render(), n => n.type === 'button' && n.props.className === 'f10-ov-name' && hasText(n, 'soa')).props.onClick()
  panel.render()
  await panel.tick()
  const headActions = () => findElement(panel.render(), n => n.props.className === 'f10-head-actions')
  findElement(headActions(), n => n.type === 'button' && hasText(n, '启动')).props.onClick({ stopPropagation() {} })
  await panel.tick()
  assert.equal(panel.calls.actions.at(-1).moduleSyncMode, undefined)
  assert.equal(panel.calls.actions.at(-1).jvmMemoryOptions, undefined)

  // Switch to running app `web` and restart: still omits jvmMemoryOptions because group defines one
  findElement(panel.render(), n => n.props.role === 'button' && n.props.className === 'f10-item' && hasText(n, 'web')).props.onClick()
  panel.render()
  await panel.tick()
  findElement(headActions(), n => n.type === 'button' && hasText(n, '重启')).props.onClick({ stopPropagation() {} })
  await panel.tick()
  assert.equal(panel.calls.actions.at(-1).action, 'restart')
  assert.equal(panel.calls.actions.at(-1).moduleSyncMode, undefined)
  assert.equal(panel.calls.actions.at(-1).jvmMemoryOptions, undefined)
})

test('DAG suggestions exclude isolated sfbsso and accepting one dashed edge preserves remaining recommendations', async () => {
  const folder = 'D:\\ws\\zwfw'
  const mk = (name, port, framework = 'f9', extra = {}) => ({
    name, port, framework, groupPath: folder, groupName: 'zwfw',
    directory: folder + '\\' + name, workspaceRoot: 'D:\\ws',
    runtime: { status: 'idle', active: false }, maven: {}, ...extra,
  })
  const soa = mk('zwbg-soa', 8082)
  const web = mk('epoint-zwfwbase-web', 8080, 'f9', {
    startupHints: [{ directory: soa.directory, reason: 'SOA 服务' }],
  })
  const sso = mk('sfbsso', 8085)
  const ui = mk('zwfw-ui', 5173, 'frontend', {
    web: { depsInstalled: true, packageManager: 'pnpm', matchedBackendPort: 8080, proxyMismatch: false },
  })
  const { render } = await folderSuitePanel({ folder, apps: [soa, web, sso, ui] })

  const sugBar = findElement(render(), n => String(n.props.className || '').includes('f10-suggest-bar'))
  assert.ok(sugBar)
  const sugText = textContent(sugBar)
  assert.match(sugText, /zwbg-soa → epoint-zwfwbase-web → zwfw-ui/)
  assert.doesNotMatch(sugText, /sfbsso/, 'isolated sfbsso must never be concatenated into recommendation chain')

  // sfbsso 未涉及推荐依赖，保持在下方「可添加应用」托盘而非主工作流拓扑连线区
  const trayZone = findElement(render(), n => String(n.props.className || '').includes('f10-flow-tray-section') && textContent(n).includes('可添加应用'))
  assert.ok(trayZone && textContent(trayZone).includes('sfbsso'))

  // 单点采纳一条推荐虚线：zwbg-soa -> epoint-zwfwbase-web（自动将两端加入画布并转为实线）
  const firstRecEdge = findElement(render(), n => n.type === 'g'
    && n.props['data-edge-kind'] === 'suggested'
    && n.props['data-edge-from'] === soa.directory
    && n.props['data-edge-to'] === web.directory)
  assert.ok(firstRecEdge, 'first suggested dashed edge is rendered')
  firstRecEdge.props.onClick({ stopPropagation() {} })

  const afterOne = render()
  const confirmedEdge = findElement(afterOne, n => n.type === 'g'
    && n.props['data-edge-kind'] === 'confirmed'
    && n.props['data-edge-from'] === soa.directory
    && n.props['data-edge-to'] === web.directory)
  const remainingRec = findElement(afterOne, n => n.type === 'g'
    && n.props['data-edge-kind'] === 'suggested'
    && n.props['data-edge-from'] === web.directory
    && n.props['data-edge-to'] === ui.directory)
  assert.ok(confirmedEdge, 'clicked dashed edge turned solid')
  assert.ok(findElement(confirmedEdge, n => n.type === 'path' && n.props.className === 'f10-flow-edge-arrow'), 'renders crisp hand-drawn arrow')
  assert.equal(findElement(afterOne, n => n.type === 'button' && textContent(n) === '已连'), undefined, 'solid edge stays clean without obstructing pill')
  assert.ok(remainingRec, 'other unaccepted dashed recommendation remains visible')
})

test('folder with zero dependencies displays honestly as parallel in both overview and config without fake step 1', async () => {
  const folder = 'D:\\ws\\gxzj-parent'
  const appA = {
    name: 'epoint-gxzj-web', port: 8090, framework: 'f9', groupPath: folder, groupName: 'gxzj-parent',
    directory: folder + '\\epoint-gxzj-web', workspaceRoot: 'D:\\ws', runtime: { status: 'idle', active: false }, maven: {},
  }
  const appB = {
    name: 'epoint-gxzj-api', port: 8091, framework: 'f9', groupPath: folder, groupName: 'gxzj-parent',
    directory: folder + '\\epoint-gxzj-api', workspaceRoot: 'D:\\ws', runtime: { status: 'idle', active: false }, maven: {},
  }
  const { render, calls, clickText } = await folderSuitePanel({
    folder,
    apps: [appA, appB],
    groupSettings: { [folder.toLowerCase()]: { f9: {}, startup: { edges: [], stages: [[appA.directory, appB.directory]], disabled: [], appOptions: {} } } },
  })

  const ovText = textContent(render())
  assert.match(ovText, /联启清单 · 并行启动 \(2\)/)
  assert.doesNotMatch(ovText, /第 1 步 · 先启动/)
  assert.ok(findElement(render(), n => n.type === 'button' && hasText(n, '并行联启 (2)')))
  assert.match(ovText, /画布内并行启动/)
  assert.equal(findElement(render(), n => n.props.className === 'f10-flow-number'), undefined, 'no step badge on independent apps')
  assert.ok(findElement(render(), n => n.type === 'svg' && n.props.className === 'f10-flow-symbol'), 'restores flowSymbol icon on cards')

  await clickText('并行联启 (2)')
  assert.equal(calls.actions[0].action, 'start-folder')
  assert.deepEqual(calls.actions[0].edges, [])
  assert.equal(calls.actions[0].stages.length, 1)
})

test('DAG handles self-drop silently, guards cycles, disconnects solid edges, and supports context menu connect/disconnect', async () => {
  const folder = 'D:\\ws\\pair'
  const a = {
    name: 'svc-a', port: 8081, framework: 'f9', groupPath: folder, groupName: 'pair',
    directory: folder + '\\svc-a', workspaceRoot: 'D:\\ws', runtime: { status: 'idle', active: false }, maven: {},
  }
  const b = {
    name: 'svc-b', port: 8082, framework: 'f9', groupPath: folder, groupName: 'pair',
    directory: folder + '\\svc-b', workspaceRoot: 'D:\\ws', runtime: { status: 'idle', active: false }, maven: {},
  }
  const { render } = await folderSuitePanel({ folder, apps: [a, b] })

  // 默认全新未配置组：两个应用都在底部「可添加应用」托盘，画布为空，绝不自动全启
  assert.match(textContent(render()), /联启画布为空/)
  const nodeByDir = dir => findElement(render(), n => n.props['data-dag-dir'] === dir)
  // 点击托盘应用即可加入联启画布
  nodeByDir(a.directory).props.onClick()
  nodeByDir(b.directory).props.onClick()
  const portBtn = (dir, side) => findElement(nodeByDir(dir), n => n.props.className === 'f10-flow-pin' && n.props['data-pin'] === side)

  // 1) 轻点句柄进入点选连线，再点自身 -> 静默取消不报错
  portBtn(a.directory, 'out').props.onPointerDown({ button: 0, clientX: 10, clientY: 10, stopPropagation() {} })
  render.dispatchWindowEvent('pointerup', { clientX: 10, clientY: 10 })
  assert.match(textContent(render()), /正在从「svc-a」连线：点击下游卡片完成连线，按 Esc 取消/)
  nodeByDir(a.directory).props.onClick()
  assert.doesNotMatch(textContent(render()), /正在从「svc-a」连线/)
  assert.doesNotMatch(textContent(render()), /不能连接应用自身/)

  // 2) Esc 取消点选模式
  portBtn(a.directory, 'out').props.onPointerDown({ button: 0, clientX: 10, clientY: 10, stopPropagation() {} })
  render.dispatchWindowEvent('pointerup', { clientX: 10, clientY: 10 })
  render() // 触发 React effect 注册 Escape 监听
  render.dispatchWindowEvent('keydown', { key: 'Escape', preventDefault() {} })
  assert.doesNotMatch(textContent(render()), /正在从「svc-a」连线/)

  // 3) 点选建立 a -> b，再尝试反向 b -> a 提示循环依赖但不成环
  portBtn(a.directory, 'out').props.onPointerDown({ button: 0, clientX: 10, clientY: 10, stopPropagation() {} })
  render.dispatchWindowEvent('pointerup', { clientX: 10, clientY: 10 })
  nodeByDir(b.directory).props.onClick()
  const solid = findElement(render(), n => n.type === 'g' && n.props['data-edge-kind'] === 'confirmed' && n.props['data-edge-from'] === a.directory && n.props['data-edge-to'] === b.directory)
  assert.ok(solid, 'confirmed edge a -> b created')

  portBtn(b.directory, 'out').props.onPointerDown({ button: 0, clientX: 10, clientY: 10, stopPropagation() {} })
  render.dispatchWindowEvent('pointerup', { clientX: 10, clientY: 10 })
  nodeByDir(a.directory).props.onClick()
  assert.match(textContent(render()), /循环依赖/)
  assert.equal(findElement(render(), n => n.type === 'g' && n.props['data-edge-from'] === b.directory && n.props['data-edge-to'] === a.directory), undefined)

  // 4) 点击实线直接断开
  solid.props.onClick({ stopPropagation() {} })
  assert.equal(findElement(render(), n => n.type === 'g' && n.props['data-edge-kind'] === 'confirmed'), undefined)

  // 5) 节点右键菜单一步建连与断连
  nodeByDir(a.directory).props.onContextMenu({ clientX: 50, clientY: 60, target: { tagName: 'DIV', closest: () => null }, preventDefault() {}, stopPropagation() {} })
  const connectItem = findElement(render(), n => n.type === 'button' && n.props.role === 'menuitem' && hasText(n, '设为「svc-b」前置'))
  assert.ok(connectItem)
  connectItem.props.onClick()
  assert.ok(findElement(render(), n => n.type === 'g' && n.props['data-edge-kind'] === 'confirmed' && n.props['data-edge-from'] === a.directory && n.props['data-edge-to'] === b.directory))

  nodeByDir(a.directory).props.onContextMenu({ clientX: 50, clientY: 60, target: { tagName: 'DIV', closest: () => null }, preventDefault() {}, stopPropagation() {} })
  const disconnectItem = findElement(render(), n => n.type === 'button' && n.props.role === 'menuitem' && hasText(n, '断开 svc-a → svc-b'))
  assert.ok(disconnectItem)
  disconnectItem.props.onClick()
  assert.equal(findElement(render(), n => n.type === 'g' && n.props['data-edge-kind'] === 'confirmed'), undefined)
})

test('overview groups connected DAG layers separately from independent apps and restart-folder sends edges + stages', async () => {
  const folder = 'D:\\ws\\mixed'
  const soa = {
    name: 'zwbg-soa', port: 8082, framework: 'f9', groupPath: folder, groupName: 'mixed',
    directory: folder + '\\zwbg-soa', workspaceRoot: 'D:\\ws', runtime: { status: 'running', active: true }, maven: {},
  }
  const web = {
    name: 'epoint-zwfwbase-web', port: 8080, framework: 'f9', groupPath: folder, groupName: 'mixed',
    directory: folder + '\\epoint-zwfwbase-web', workspaceRoot: 'D:\\ws', runtime: { status: 'running', active: true }, maven: {},
  }
  const sso = {
    name: 'sfbsso', port: 8085, framework: 'f9', groupPath: folder, groupName: 'mixed',
    directory: folder + '\\sfbsso', workspaceRoot: 'D:\\ws', runtime: { status: 'running', active: true }, maven: {},
  }
  const savedEdges = [{ from: soa.directory, to: web.directory }]
  const { render, calls, clickText } = await folderSuitePanel({
    folder,
    apps: [soa, web, sso],
    groupSettings: {
      [folder.toLowerCase()]: {
        f9: {},
        startup: { edges: savedEdges, stages: [[soa.directory, sso.directory], [web.directory]], disabled: [], appOptions: {} },
      },
    },
  })

  const ovText = textContent(render())
  assert.match(ovText, /第 1 步 · 先启动/)
  assert.match(ovText, /第 2 步 · 等待 zwbg-soa 就绪/)
  assert.match(ovText, /前置：zwbg-soa/)
  assert.match(ovText, /联启画布内并行 \(1\)/)

  await clickText('联动重启')
  assert.equal(calls.actions[0].action, 'restart-folder')
  assert.deepEqual(calls.actions[0].edges, savedEdges)
  assert.equal(calls.actions[0].stages.length, 2)
})

test('legacy multi-stage group settings normalized with empty edges preserve order and disabled apps do not keep start-all active', async () => {
  const folder = 'D:\\ws\\legacy-stages'
  const a = {
    name: 'svc-a', port: 8081, framework: 'f9', groupPath: folder, groupName: 'legacy-stages',
    directory: folder + '\\svc-a', workspaceRoot: 'D:\\ws', runtime: { status: 'running', active: true }, maven: {},
  }
  const b = {
    name: 'svc-b', port: 8082, framework: 'f9', groupPath: folder, groupName: 'legacy-stages',
    directory: folder + '\\svc-b', workspaceRoot: 'D:\\ws', runtime: { status: 'running', active: true }, maven: {},
  }
  const c = {
    name: 'svc-c', port: 8083, framework: 'f9', groupPath: folder, groupName: 'legacy-stages',
    directory: folder + '\\svc-c', workspaceRoot: 'D:\\ws', runtime: { status: 'idle', active: false }, maven: {},
  }
  // 模拟服务端 normalizeGroup 读入旧配置后补出 edges: [] 且盘符小写
  const { render, clickText } = await folderSuitePanel({
    folder,
    apps: [a, b, c],
    groupSettings: {
      [folder.toLowerCase()]: {
        f9: {},
        startup: {
          edges: [],
          stages: [['d:/ws/legacy-stages/svc-a'], ['d:\\ws\\legacy-stages\\svc-b']],
          disabled: ['d:\\ws\\legacy-stages\\svc-c'],
          appOptions: {},
        },
      },
    },
  })

  // 1) 旧多阶段配置无损还原为 svc-a → svc-b，而不会丢失为并行
  const ovText = textContent(render())
  assert.match(ovText, /第 1 步 · 先启动/)
  assert.match(ovText, /第 2 步 · 等待 svc-a 就绪/)
  assert.match(ovText, /未加入联启 \(1\)/)

  // 2) 已加入联启画布的 svc-a、svc-b 均在运行中，即使托盘的 svc-c 未启动，头部主按钮应禁用
  const startAllBtn = findElement(render(), n => n.type === 'button' && hasText(n, '联动启动 (2)'))
  assert.ok(startAllBtn)
  assert.equal(startAllBtn.props.disabled, true)

  // 3) 跨区拖拽（从托盘或画布拖拽时全视口 overlay SVG 正常渲染）
  const nodeC = findElement(render(), n => n.props?.['data-dag-dir'] === c.directory)
  assert.ok(nodeC)
  const outPortC = findElement(nodeC, n => n.type === 'button' && n.props.className === 'f10-flow-pin' && n.props['data-pin'] === 'out')
  outPortC.props.onPointerDown({
    button: 0, clientX: 120, clientY: 360, stopPropagation() {},
    currentTarget: { getBoundingClientRect: () => ({ left: 110, top: 344, width: 20, height: 32 }) },
  })
  render.dispatchWindowEvent('pointermove', { clientX: 280, clientY: 160 })
  const overlaySvg = findElement(render(), n => n.type === 'svg' && String(n.props.className || '').includes('f10-flow-overlay'))
  assert.ok(overlaySvg)
  const tempPath = findElement(overlaySvg, n => n.type === 'path' && n.props.className === 'f10-flow-temp-line')
  assert.ok(tempPath)
  assert.match(tempPath.props.d, /^M 120 360 C /)
  render.dispatchWindowEvent('pointerup', { clientX: 280, clientY: 160 })
})

test('single-app start checks workflow prerequisites with modal confirmation and skips prompt when already running', async () => {
  const folder = 'D:\\ws\\ycwrck'
  const soa = {
    name: 'zwbg-soa', port: 8089, framework: 'f9', groupPath: folder, groupName: 'ycwrck',
    directory: folder + '\\zwbg-soa', workspaceRoot: 'D:\\ws', runtime: { status: 'idle', active: false }, maven: {},
  }
  const web = {
    name: 'epoint-zwfwbase-web', port: 8081, framework: 'f9', groupPath: folder, groupName: 'ycwrck',
    directory: folder + '\\epoint-zwfwbase-web', workspaceRoot: 'D:\\ws', runtime: { status: 'idle', active: false }, maven: {},
  }
  const sso = {
    name: 'sfbsso', port: 8055, framework: 'f9', groupPath: folder, groupName: 'ycwrck',
    directory: folder + '\\sfbsso', workspaceRoot: 'D:\\ws', runtime: { status: 'idle', active: false }, maven: {},
  }
  const edges = [{ from: soa.directory, to: web.directory }]
  const { render, calls, clickText } = await folderSuitePanel({
    folder,
    apps: [soa, web, sso],
    groupSettings: {
      [folder.toLowerCase()]: {
        f9: {},
        startup: { edges, stages: [[soa.directory], [web.directory]], disabled: [sso.directory], appOptions: {} },
      },
    },
  })

  // 1) zwbg-soa 未启动时，点击 epoint-zwfwbase-web 的启动按钮 -> 弹出居中确认弹窗（不擅自拉起）
  const webCard = findElement(render(), n => String(n.props.className || '').includes('f10-ov-card') && hasText(n, 'epoint-zwfwbase-web'))
  findElement(webCard, n => n.type === 'button' && hasText(n, '启动')).props.onClick()
  assert.equal(calls.actions.length, 0)
  const dlg = findElement(render(), n => n.props.role === 'alertdialog')
  assert.ok(dlg, 'shows centered modal confirmation when prerequisite is not running')
  assert.match(textContent(dlg), /前置依赖尚未启动.*zwbg-soa.*:8089/)

  // 2) 选择「按序联启（推荐）」-> 仅联启 zwbg-soa -> epoint-zwfwbase-web 子图，绝不包含托盘中的 sfbsso
  await clickText('按序联启（推荐）')
  assert.equal(calls.actions.length, 1)
  assert.equal(calls.actions[0].action, 'start-folder')
  assert.deepEqual(calls.actions[0].edges, edges)
  assert.deepEqual(calls.actions[0].stages.map(s => s.map(x => x.directory)), [[soa.directory], [web.directory]])

  // 3) 再次触发并选择「仅单独启动」-> 仅发送单应用 start
  const webCard2 = findElement(render(), n => String(n.props.className || '').includes('f10-ov-card') && hasText(n, 'epoint-zwfwbase-web'))
  findElement(webCard2, n => n.type === 'button' && hasText(n, '启动')).props.onClick()
  await clickText('仅单独启动')
  assert.equal(calls.actions.length, 2)
  assert.equal(calls.actions[1].action, 'start')
  assert.equal(calls.actions[1].project, web.directory)

  // 4) 当前置 zwbg-soa 已处于 running 时，直接单启无弹窗打扰
  soa.runtime = { status: 'running', active: true }
  const panelRunning = await folderSuitePanel({
    folder,
    apps: [soa, web, sso],
    groupSettings: {
      [folder.toLowerCase()]: {
        f9: {},
        startup: { edges, stages: [[soa.directory], [web.directory]], disabled: [sso.directory], appOptions: {} },
      },
    },
  })
  const webCardReady = findElement(panelRunning.render(), n => String(n.props.className || '').includes('f10-ov-card') && hasText(n, 'epoint-zwfwbase-web'))
  findElement(webCardReady, n => n.type === 'button' && hasText(n, '启动')).props.onClick()
  await panelRunning.tick()
  assert.equal(findElement(panelRunning.render(), n => n.props.role === 'alertdialog'), undefined)
  assert.equal(panelRunning.calls.actions[0].action, 'start')
  assert.equal(panelRunning.calls.actions[0].project, web.directory)
})

test('unsaved edits show centered alertdialog with one-click save-and-switch and flow CSS overrides 14px svg rule', async () => {
  const css = await readFile(new URL('../client-src/panel.css', import.meta.url), 'utf8')
  assert.match(css, /\.f10-panel \.f10-flow-lines\s*\{[^}]*width:\s*100%;\s*height:\s*100%;/)
  assert.match(css, /\.f10-panel \.f10-flow-overlay\s*\{[^}]*width:\s*100vw;\s*height:\s*100vh;/)
  assert.match(css, /\.f10-panel \.f10-flow-pin\s*\{[^}]*border:\s*0;[^}]*background:\s*transparent;/)
  assert.match(css, /\.f10-panel \.f10-flow-pin::before\s*\{[^}]*box-sizing:\s*border-box;[^}]*aspect-ratio:\s*1;[^}]*border-radius:\s*50%;/)
  assert.match(css, /\.f10-panel \.f10-flow-symbol\s*\{[^}]*width:\s*16px;\s*height:\s*16px;/)
  assert.match(css, /\.f10-body--scroll>\*\s*\{[^}]*flex-shrink:\s*0;/)
  assert.match(css, /\.f10-events-card\s*\{[^}]*flex:\s*0 0 auto;/)
  assert.match(css, /\.f10-flow-shell\s*\{[^}]*flex:\s*0 0 auto;/)
  assert.match(css, /\.f10-flow-canvas\s*\{[^}]*overflow-x:\s*auto;[^}]*overflow-y:\s*hidden;/)
  assert.match(css, /\.f10-flow-tray-section\.f10-flow-tray-dock\s*\{[^}]*flex-direction:\s*row;/)
  assert.match(css, /\.f10-flow-card-tools\s*\{[^}]*border:\s*0;/)

  const { render, calls, clickText } = await folderSuitePanel()
  await clickText('采纳全部推荐')
  // 点击左侧其他文件夹触发未保存拦截弹窗
  const otherFolderBtn = findElement(render(), n => n.props.className === 'f10-folder-main' && hasText(n, 'other'))
  otherFolderBtn.props.onClick()
  const dlg = findElement(render(), n => n.props.role === 'alertdialog')
  assert.ok(dlg, 'renders centered alertdialog instead of subtle top bar')
  assert.match(textContent(dlg), /有未保存的配置修改/)
  await clickText('保存并切换')
  assert.equal(calls.groupSaves.length, 1)
  assert.equal(findElement(render(), n => n.props.role === 'alertdialog'), undefined)
  assert.match(textContent(render()), /D:\\ws\\other/)
})

test('workflow cards support free dragging, keyboard grip nudging, and auto-layout reset without changing backend schema', async () => {
  const folder = 'D:\\ws\\drag'
  const a = {
    name: 'svc-a', port: 8081, framework: 'f9', groupPath: folder, groupName: 'drag',
    directory: folder + '\\svc-a', workspaceRoot: 'D:\\ws', runtime: { status: 'idle', active: false }, maven: {},
  }
  const b = {
    name: 'svc-b', port: 8082, framework: 'f9', groupPath: folder, groupName: 'drag',
    directory: folder + '\\svc-b', workspaceRoot: 'D:\\ws', runtime: { status: 'idle', active: false }, maven: {},
  }
  const { render, clickText } = await folderSuitePanel({
    folder,
    apps: [a, b],
    groupSettings: {
      [folder.toLowerCase()]: {
        f9: {},
        startup: { edges: [{ from: a.directory, to: b.directory }], stages: [[a.directory], [b.directory]], disabled: [], appOptions: {} },
      },
    },
  })
  const autoBtn = () => findElement(render(), n => n.type === 'button' && hasText(n, '自动整理'))
  assert.equal(autoBtn().props.disabled, true, 'auto-layout button disabled before manual drag')

  const nodeA = () => findElement(render(), n => String(n.props.className || '').includes('f10-flow-node--placed') && n.props['data-dag-dir'] === a.directory)
  const initialLeft = parseInt(nodeA().props.style.left, 10)
  nodeA().props.onPointerDown({ button: 0, clientX: 50, clientY: 60, target: { closest: () => null } })
  render.dispatchWindowEvent('pointermove', { clientX: 110, clientY: 95 })
  render.dispatchWindowEvent('pointerup', { clientX: 110, clientY: 95 })
  const movedLeft = parseInt(nodeA().props.style.left, 10)
  assert.equal(movedLeft, initialLeft + 60)
  assert.equal(autoBtn().props.disabled, false, 'auto-layout button enabled after manual drag')

  // 聚焦拖柄可用方向键微调
  const grip = findElement(nodeA(), n => n.type === 'button' && n.props.className === 'f10-flow-grip')
  grip.props.onKeyDown({ key: 'ArrowRight', preventDefault() {}, stopPropagation() {} })
  assert.equal(parseInt(nodeA().props.style.left, 10), movedLeft + 18)

  // 一键自动整理恢复默认坐标
  await clickText('自动整理')
  assert.equal(parseInt(nodeA().props.style.left, 10), initialLeft)
  assert.equal(autoBtn().props.disabled, true)
})

test('folder log tabs prioritize started apps, failures and queued apps without switching the selected log', async () => {
  const groupSettings = {}
  const { render, tick, clickText } = await folderSuitePanel({
    groupSettings,
    customize({ soa, web, base, ui, apps }) {
      soa.runtime = { status: 'starting', active: true, startupMessage: '等待 soa 就绪' }
      web.runtime = { status: 'starting', active: true, startupMessage: '等待前置就绪（soa）' }
      ui.runtime = { status: 'failed', active: false }
      const db = { ...soa, name: 'db', directory: soa.groupPath + '\\db', port: 8083, runtime: { status: 'running', active: true } }
      apps.splice(0, apps.length, web, base, ui, soa, db)
      groupSettings[soa.groupPath.toLowerCase()] = { startup: { stages: [[db.directory], [soa.directory], [web.directory]] } }
    },
  })
  const card = findElement(render(), n => String(n.props.className).includes('f10-ov-card') && hasText(n, 'soa'))
  findElement(card, n => n.type === 'button' && hasText(n, '日志')).props.onClick()
  await tick()
  const tabs = () => Array.from(findElement(render(), n => n.props['aria-label'] === '切换应用日志').children.flat())
  assert.deepEqual(tabs().map(textContent), ['db', 'soa', 'ui', 'web', 'base'])
  assert.equal(textContent(tabs().find(t => t.props['aria-selected'] === 'true')), 'soa')
  tabs().at(-1).props.onClick()
  await tick()
  assert.equal(textContent(tabs().find(t => t.props['aria-selected'] === 'true')), 'base')
  assert.deepEqual(tabs().map(textContent), ['db', 'soa', 'ui', 'web', 'base'])
  await clickText('运行中 (1)')
  assert.ok(findElement(render(), n => n.props.className === 'f10-item' && hasText(n, 'db')))
  assert.equal(findElement(render(), n => n.props.className === 'f10-item' && !hasText(n, 'db')), undefined)
  assert.ok(findElement(render(), n => n.type === 'button' && hasText(n, '全停') && !n.props.disabled))
})

test('saved workflow keeps excluded apps in the tray even when previewing recommendations and launching', async () => {
  const groupSettings = {}
  const { render, calls, clickText, soa, web, base } = await folderSuitePanel({
    groupSettings,
    customize({ soa, base, web, apps }) {
      apps.splice(0, apps.length, web, base, soa)
      web.startupHints = []
      groupSettings[soa.groupPath.toLowerCase()] = { startup: {
        edges: [{ from: soa.directory, to: web.directory }], stages: [[soa.directory], [web.directory]], disabled: [base.directory],
      } }
    },
  })
  const checkCanvas = () => {
    assert.ok(findElement(render(), n => n.props['aria-label'] === '加入联启画布 ' + base.name))
    assert.ok(hasText(render(), '可添加应用 (1)'))
    assert.equal(findElement(render(), n => n.props['data-edge-kind'] === 'suggested'), undefined)
    assert.equal(findElement(render(), n => n.props['data-dag-dir'] === base.directory && String(n.props.className).includes('placed')), undefined)
  }
  assert.doesNotMatch(textContent(render()), /自动匹配到联启链路|采纳全部推荐|全部应用已加入画布/)
  checkCanvas()
  await clickText('查看推荐 (1)')
  assert.match(textContent(render()), /soa → base/)
  checkCanvas()
  await clickText('联动启动 (2)')
  assert.deepEqual(calls.actions[0].stages.map(stage => stage.map(a => a.directory)), [[soa.directory], [web.directory]])
  assert.equal(calls.groupSaves.length, 0)
  await clickText('采纳全部推荐')
  assert.ok(hasText(render(), '可添加应用 (0)'))
  await clickText('保存项目配置')
  assert.equal(calls.groupSaves[0].startup.edges.length, 2)
})

test('saving a partial workflow immediately collapses remaining hints, including after reopening', async () => {
  const { render, calls, folder, clickText } = await folderSuitePanel()
  const suggested = findElement(render(), n => n.type === 'g' && n.props['data-edge-kind'] === 'suggested')
  suggested.props.onClick({ stopPropagation() {} })
  await clickText('保存项目配置')
  assert.ok(hasText(render(), '查看推荐 (1)'))
  assert.ok(hasText(render(), '可添加应用 (2)'))
  const saved = calls.groupSaves[0].startup
  render.unmount()
  for (const startup of [saved, { stages: [], edges: [], disabled: [] }]) {
    const panel = await folderSuitePanel({ groupSettings: { [folder.toLowerCase()]: { startup } } })
    assert.doesNotMatch(textContent(panel.render()), /采纳全部推荐|检测到推荐依赖|发现推荐/)
    assert.equal(findElement(panel.render(), n => n.props['data-edge-kind'] === 'suggested'), undefined)
    panel.render.unmount()
  }
})

test('ignored workflow hints stay collapsed per folder and new hints are available on demand', async () => {
  const first = await folderSuitePanel()
  await first.clickText('忽略推荐')
  const prefs = first.render.readPrefs()
  first.render.unmount()
  const next = await folderSuitePanel({ prefs })
  assert.doesNotMatch(textContent(next.render()), /采纳全部推荐|检测到推荐依赖|发现推荐/)
  await next.clickText('查看推荐 (2)')
  assert.ok(hasText(next.render(), '采纳全部推荐'))
  assert.equal(next.calls.groupSaves.length, 0)
  const changed = await folderSuitePanel({ prefs, customize({ ui }) { ui.web.matchedBackendPort = 8080 } })
  assert.ok(hasText(changed.render(), '查看推荐 (3)'))
  assert.ok(hasText(changed.render(), '有新推荐'))
  assert.equal(hasText(changed.render(), '采纳全部推荐'), false)
  const other = await folderSuitePanel({ folder: 'D:\\ws\\other-group', prefs: { ...prefs, selectedFolder: 'D:\\ws\\other-group' } })
  assert.ok(hasText(other.render(), '采纳全部推荐'))
})

test('workflow cards distinguish actively starting nodes from queued waiting nodes', async () => {
  const folder = 'D:\\ws\\wait-demo'
  const soa = {
    name: 'zwbg-soa', port: 8089, framework: 'f9', groupPath: folder, groupName: 'wait-demo',
    directory: folder + '\\zwbg-soa', workspaceRoot: 'D:\\ws',
    runtime: { status: 'starting', active: true, startupMessage: '等待 zwbg-soa 就绪' }, maven: {},
  }
  const web = {
    name: 'epoint-zwfwbase-web', port: 8081, framework: 'f9', groupPath: folder, groupName: 'wait-demo',
    directory: folder + '\\epoint-zwfwbase-web', workspaceRoot: 'D:\\ws',
    runtime: { status: 'starting', active: true, startupMessage: '等待前置就绪（zwbg-soa）' }, maven: {},
  }
  const { render } = await folderSuitePanel({
    folder,
    apps: [soa, web],
    groupSettings: {
      [folder.toLowerCase()]: {
        f9: {},
        startup: { edges: [{ from: soa.directory, to: web.directory }], stages: [[soa.directory], [web.directory]], disabled: [], appOptions: {} },
      },
    },
  })
  const nodeOf = dir => findElement(render(), n => String(n.props.className || '').includes('f10-flow-node--placed') && n.props['data-dag-dir'] === dir)
  const soaNode = nodeOf(soa.directory)
  const webNode = nodeOf(web.directory)
  assert.equal(soaNode.props['data-status'], 'starting')
  assert.match(textContent(soaNode), /正在启动/)
  assert.equal(webNode.props['data-status'], 'waiting')
  assert.match(textContent(webNode), /等待 zwbg-soa/)
  assert.doesNotMatch(textContent(webNode), /正在启动/)
  const webOv = findElement(render(), n => String(n.props.className || '').includes('f10-ov-card') && hasText(n, 'epoint-zwfwbase-web'))
  assert.equal(webOv.props['data-state'], 'waiting')
  assert.doesNotMatch(textContent(nodeOf(soa.directory)), /等待 zwbg-soa 就绪/)
  assert.doesNotMatch(textContent(webOv), /等待前置就绪（zwbg-soa）/)
  const sidebarItem = findElement(render(), n => n.props.className === 'f10-item' && hasText(n, web.name))
  assert.match(textContent(sidebarItem), /等待 zwbg-soa 就绪/)
  assert.doesNotMatch(textContent(sidebarItem), /正在启动/)
  assert.ok(findElement(sidebarItem, n => n.props['data-state'] === 'waiting'))
  assert.ok(hasText(sidebarItem, '停止'))
  assert.ok(hasText(render(), '运行中 (0)'))
  const title = findElement(render(), n => n.props.className === 'f10-head-title')
  assert.match(textContent(title), /1 启动中1 等待中/)
  assert.doesNotMatch(textContent(title), /运行中|全部未启动/)
})

test('folder secondary drawers open logs, node/app config, and events history without leaving group view', async () => {
  const folder = 'D:\\ws\\drawers'
  const soa = {
    name: 'zwbg-soa', port: 8089, framework: 'f9', groupPath: folder, groupName: 'drawers',
    directory: folder + '\\zwbg-soa', workspaceRoot: 'D:\\ws',
    runtime: { status: 'running', active: true, logs: ['soa line 1'], logCursor: 's1:1' }, maven: {},
  }
  const web = {
    name: 'epoint-zwfwbase-web', port: 8081, framework: 'f9', groupPath: folder, groupName: 'drawers',
    directory: folder + '\\epoint-zwfwbase-web', workspaceRoot: 'D:\\ws',
    runtime: { status: 'idle', active: false }, maven: {},
  }
  const events = [
    { id: 'e2', time: '2026-12-22T05:35:00Z', framework: 'f9', appName: 'zwbg-soa', appDir: soa.directory, level: 'ok', text: '启动就绪' },
    { id: 'e1', time: '2026-12-22T05:34:00Z', framework: 'f9', appName: 'zwbg-soa', appDir: soa.directory, level: 'info', text: '正在同步 1 个源码模块' },
  ]
  const { render, clickText, tick } = await folderSuitePanel({
    folder,
    apps: [soa, web],
    folders: [{ path: folder, name: 'drawers', appDirs: [soa.directory, web.directory], activeCount: 1, events }],
    groupSettings: {
      [folder.toLowerCase()]: {
        f9: {},
        startup: { edges: [{ from: soa.directory, to: web.directory }], stages: [[soa.directory], [web.directory]], disabled: [], appOptions: {} },
      },
    },
  })

  // 1) 实时动态折叠成单行摘要条，点击摘要条的「全部 (2)」打开历史弹层
  const strip = findElement(render(), n => n.props.className === 'f10-events-strip')
  assert.ok(strip)
  assert.match(textContent(strip), /启动就绪/)
  findElement(strip, n => n.type === 'button' && hasText(n, '全部 (2)')).props.onClick()
  await tick()
  assert.ok(findElement(render(), n => n.props.className === 'f10-events-modal'))

  // 2) 点击历史里的「看日志」唤起底部实时日志抽屉，不离开项目组
  const modal = findElement(render(), n => n.props.className === 'f10-events-modal')
  findElement(modal, n => n.type === 'button' && hasText(n, '看日志')).props.onClick()
  await tick()
  const logDrawer = findElement(render(), n => String(n.props.className || '').includes('f10-log-drawer'))
  assert.ok(logDrawer, 'opens bottom log drawer')
  assert.equal(findElement(render(), n => n.props.className === 'f10-events-modal'), undefined)
  assert.ok(findElement(render(), n => String(n.props.className || '').includes('f10-flow-shell')), 'stays on folder workflow view')

  // 3) 点击运行列表「配置」打开右侧配置抽屉，不离开项目组
  const webCard = findElement(render(), n => String(n.props.className || '').includes('f10-ov-card') && hasText(n, 'epoint-zwfwbase-web'))
  findElement(webCard, n => n.type === 'button' && hasText(n, '配置')).props.onClick()
  await tick()
  const sideDrawer = findElement(render(), n => n.props.className === 'f10-side-drawer')
  assert.ok(sideDrawer, 'opens right config drawer')
  assert.match(textContent(sideDrawer), /当前选中：epoint-zwfwbase-web · 就绪检查与跳过 JAR 扫描/)
  assert.ok(findElement(render(), n => String(n.props.className || '').includes('f10-flow-shell')), 'stays on folder workflow view')

  // 4) Escape 优先关闭右侧配置抽屉，再按一次关闭底部日志抽屉
  render.dispatchWindowEvent('keydown', { key: 'Escape', preventDefault() {} })
  assert.equal(findElement(render(), n => n.props.className === 'f10-side-drawer'), undefined)
  assert.ok(findElement(render(), n => String(n.props.className || '').includes('f10-log-drawer')))
  render.dispatchWindowEvent('keydown', { key: 'Escape', preventDefault() {} })
  assert.equal(findElement(render(), n => String(n.props.className || '').includes('f10-log-drawer')), undefined)
})
