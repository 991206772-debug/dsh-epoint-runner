import assert from 'node:assert/strict'
import test from 'node:test'
import { findElement, loadPanel, textContent } from './client.test.js'

const tick = () => new Promise(resolve => setImmediate(resolve))
const project = name => ({ name, directory: name, groupPath: name + '-group', groupName: name + '-group',
  framework: 'f10', port: 8080, runtime: { status: 'idle', active: false } })
const apps = [project('A'), project('B')]
const config = port => ({ framework: 'f10', application: { port }, jdbc: {}, frame: {}, gradle: {} })
const row = (tree, name) => findElement(tree, n => n.props.className === 'f10-item' && n.props['data-selected'] === 'false'
  && findElement(n, child => child.props.className === 'f10-item-name' && child.children.includes(name)))
const button = (tree, label) => findElement(tree, n => n.type === 'button' && n.children.includes(label))
const visit = tree => findElement(tree, n => n.type === 'input' && n.props.placeholder?.includes('/epoint-web/frame/login'))
async function click(render, label) {
  const target = button(render(), label)
  assert.ok(target && !target.props.disabled, label)
  target.props.onClick({ stopPropagation() {} })
  render()
  await tick()
}

const views = ['Panel', 'Sidebar', 'FolderView', 'ApplicationView', 'LogView', 'ConfigurationView',
  'RawConfigView', 'MonitorBar', 'MonitorModal', 'DebugView', 'ElapsedTimer', 'UpdateNotice',
  'StartupNotifications', 'StartupTimeline', 'KillPortDialog']
async function checkPoll(render, poll, ...changed) {
  const before = new Map(views.map(view => [view, render.count(view)]))
  await poll()
  await tick()
  for (const view of views) {
    assert.equal(render.count(view) - before.get(view), changed.includes(view) ? 1 : 0, view + ' render delta')
  }
}

test('polls isolate log streams, metrics and unchanged snapshots in each mounted view', async t => {
  let poll, cpu = 1, cursor = 0, frontendCursor = 0, sample = 0
  const render = await loadPanel(async url => {
    const { pathname, searchParams } = new URL(url, 'http://localhost')
    if (pathname.endsWith('/system/ports')) return Response.json({ ports: [] })
    if (pathname.endsWith('/config')) return Response.json(config(8080))
    assert.ok(pathname.endsWith('/state'))
    function page(id, end, key) {
      const logKeep = Number(searchParams.get(key)?.split(':')[1] || 0)
      return { status: 'running', active: true, logs: Array.from({ length: end - logKeep }, (_, i) => id + (logKeep + i)),
        logKeep, logCursor: id + ':' + end }
    }
    const runtime = page('backend', cursor, 'logCursor')
    const frontendRuntime = page('web', frontendCursor, 'frontendLogCursor')
    return Response.json({ projects: [{ ...apps[0], runtime, frontendRuntime }], selected: 'A', runtime, frontendRuntime,
      envSummary: { defaultDebugPort: 5005 }, configFilesMap: { f10: [] }, groupSettings: {}, hiddenApps: [],
      folders: [{ path: 'A-group', name: 'A-group', appDirs: ['A'] }], debugSummary: { connected: false },
      systemMetrics: { cpuPercent: cpu, memPercent: cpu + 5, sampledAt: String(++sample) }, activeRuns: [{ directory: 'A' }] })
  }, { selected: 'A', viewMode: 'app' }, (fn, ms) => { if (ms === 1100) poll = fn }, true)
  t.after(render.unmount)
  render()
  await tick()
  render()
  for (const name of ['Panel', 'Sidebar', 'ApplicationView', 'LogView', 'MonitorBar']) assert.ok(render.count(name), name)
  const [{ runtimeStore: store }] = render.props('Sidebar')
  const parts = [store.catalog, store.summaries, store.runtime('A'), store.frontendRuntime('A'),
    store.debugSummary('A'), store.metrics, store.logs('A', 'backend'), store.logs('A', 'frontend')]
  const snapshots = parts.map(part => part.getSnapshot())
  assert.equal('runtime' in snapshots[0].projects[0], false)
  assert.equal('logs' in snapshots[1].A.runtime, false)
  assert.equal('logCursor' in snapshots[2], false)
  assert.equal('logKeep' in snapshots[3], false)
  await checkPoll(render, poll)
  parts.forEach((part, i) => assert.equal(part.getSnapshot(), snapshots[i]))
  cursor++
  await checkPoll(render, poll, 'LogView')
  parts.forEach((part, i) => assert.equal(Object.is(part.getSnapshot(), snapshots[i]), i !== 6))
  const oldLines = store.logs('A', 'backend').getSnapshot().logs
  assert.match(textContent(render.current()), /backend0/)
  await checkPoll(render, poll)
  assert.equal(store.logs('A', 'backend').getSnapshot().logs, oldLines)
  frontendCursor++
  await checkPoll(render, poll)
  assert.deepEqual(Array.from(store.logs('A', 'frontend').getSnapshot().logs), ['web0'])
  cpu++
  await checkPoll(render, poll, 'MonitorBar')
  parts.slice(0, 5).forEach((part, i) => assert.equal(part.getSnapshot(), snapshots[i]))
  assert.match(textContent(render.current()), /CPU 2%/)
  await click(render, '应用配置')
  render()
  assert.ok(render.count('ConfigurationView'))
  cursor++
  await checkPoll(render, poll)
  cpu++
  await checkPoll(render, poll, 'MonitorBar')
  findElement(render(), n => n.props.title === '返回所属文件夹全局总览').props.onClick()
  render()
  assert.ok(render.count('FolderView'))
  cursor++
  await checkPoll(render, poll)
  cpu++
  await checkPoll(render, poll, 'MonitorBar')
  findElement(render(), n => n.props.title === '打开运行监控与端口排查面板').props.onClick()
  render()
  await tick()
  assert.ok(render.count('MonitorModal'))
  cpu++
  await checkPoll(render, poll, 'MonitorBar', 'MonitorModal')
})

test('compact polling preserves catalog identity, incremental logs, activity and the restored workspace view', async t => {
  const requests = []
  let poll, cpu = 1, line = 1, running = false, hold = false
  const render = await loadPanel(async url => {
    const { pathname, searchParams } = new URL(url, 'http://localhost')
    if (pathname.endsWith('/system/ports')) return Response.json({ ports: [] })
    assert.ok(pathname.endsWith('/state'))
    requests.push(searchParams)
    if (hold) return new Promise(() => {})
    const logKeep = Number(searchParams.get('logCursor')?.split(':')[1] || 0)
    const summary = { status: 'running', active: true }
    const other = running ? summary : apps[1].runtime
    const activity = { path: 'A-group', activeCount: running ? 2 : 1, events: running ? [{ message: 'B ready' }] : [] }
    const dynamic = {
      catalogVersion: 'v1', selected: 'A', frontendRuntime: null, debugSummary: { connected: false },
      runtime: { ...summary, logs: Array.from({ length: line - logKeep }, (_, i) => 'line-' + (logKeep + i)),
        logKeep, logCursor: 'stream:' + line },
      systemMetrics: { cpuPercent: cpu, memPercent: 10 }, activeRuns: [{ directory: 'A' }],
    }
    if (requests.length === 1) return Response.json({
      ...dynamic, projects: [{ ...apps[0], runtime: summary }, { ...apps[1], groupPath: 'A-group' }],
      workspaces: [{ id: 'one', title: 'one' }], envSummary: { defaultDebugPort: 5101 },
      folders: [{ ...activity, name: 'both', appDirs: ['A', 'B'] }], appPrefs: {}, groupSettings: {}, configFilesMap: { f10: [] },
    })
    return Response.json({ ...dynamic, compact: true, folderActivity: [activity],
      projectSummaries: { A: { runtime: summary, frontendRuntime: null }, B: { runtime: other, frontendRuntime: null } } })
  }, { workspace: 'one', selected: 'A', viewMode: 'app' }, (fn, ms) => { if (ms === 1100) poll = fn }, true)
  t.after(render.unmount)
  render()
  await tick()
  render()
  const [{ runtimeStore: store }] = render.props('Sidebar')
  const catalog = store.catalog.getSnapshot()
  assert.equal(requests[0].has('catalogVersion'), false)
  line++
  await checkPoll(render, poll, 'LogView')
  assert.equal(requests.at(-1).get('mode'), 'compact')
  assert.equal(requests.at(-1).get('catalogVersion'), 'v1')
  assert.equal(requests.at(-1).get('logCursor'), 'stream:1')
  cpu++
  await checkPoll(render, poll, 'MonitorBar')
  await checkPoll(render, poll)
  running = true
  await poll()
  await tick()
  assert.equal(store.catalog.getSnapshot(), catalog)
  assert.equal(store.getTree().projectByDir.get('B').runtime.status, 'running')
  assert.equal(store.getTree().assembledFolders[0].activeCount, 2)
  assert.equal(store.folderActivity.getSnapshot()[0].events[0].message, 'B ready')
  hold = true
  render.unmount()
  render()
  const [{ runtimeStore: restored }] = render.props('Sidebar')
  assert.equal(restored.catalog.getSnapshot().restored, true)
  assert.equal(restored.catalog.getSnapshot().envSummary.defaultDebugPort, 5101)
  assert.equal(restored.getTree().assembledFolders[0].apps.length, 2)
  assert.equal(restored.runtime('B').getSnapshot().active, true)
  assert.deepEqual(Array.from(restored.logs('A', 'backend').getSnapshot().logs), ['line-0', 'line-1'])
  assert.equal(requests.at(-1).has('catalogVersion'), false)
})

test('catalog changes, force refresh, scope changes and old servers use full snapshots', async t => {
  const calls = []
  let poll, version = 'v1', revision = 0
  const render = await loadPanel(async (url, options) => {
    if (url.includes('/system/ports')) return Response.json({ ports: [] })
    if (url.endsWith('/app-prefs')) {
      revision++
      return Response.json({ revision, prefs: { ...JSON.parse(options.body).patch, revision } })
    }
    const query = new URL(url, 'http://localhost').searchParams
    calls.push([query.get('workspace'), query.get('mode'), query.get('catalogVersion'), query.get('refresh')])
    return Response.json({ ...(version && { compact: false, catalogVersion: version }), selected: 'A',
      projects: apps, workspaces: [{ id: 'one', title: 'one' }, { id: 'two', title: 'two' }],
      appPrefs: { A: { revision, debugEnabled: false } }, groupSettings: { group: { version } } })
  }, { workspace: 'one', selected: 'A', viewMode: 'app' }, (fn, ms) => { if (ms === 1100) poll = fn }, true)
  t.after(render.unmount)
  render()
  await tick()
  render()
  const [{ runtimeStore: store }] = render.props('Sidebar')
  await store.savePreference('A', { debugEnabled: true })
  store.saveGroup('group', { version: 'local' })
  assert.equal(store.catalog.getSnapshot().appPrefs.A.debugEnabled, true)
  version = 'v2'
  await poll()
  assert.deepEqual(calls.at(-1), ['one', 'compact', 'v1', null])
  assert.equal(store.catalog.getSnapshot().groupSettings.group.version, 'v2')
  assert.equal(store.catalog.getSnapshot().appPrefs.A.debugEnabled, false)
  await poll()
  assert.deepEqual(calls.at(-1), ['one', 'compact', 'v2', null])
  findElement(render(), n => n.props.title === '重新扫描工作区').props.onClick()
  render()
  await tick()
  assert.deepEqual(calls.at(-1), ['one', null, null, '1'])
  findElement(render(), n => n.props['aria-label'] === '筛选工作区').props.onChange({ target: { value: 'two' } })
  render()
  await tick()
  assert.equal(calls.at(-1)[0], 'two')
  assert.equal(calls.at(-1)[2], null)
  version = null
  await poll()
  await poll()
  assert.deepEqual(calls.at(-1), ['two', null, null, null])
})

test('按可见目录迁移一次，保留回滚数据，服务端优先且相同快照不重绘', async t => {
  const legacy = { A: { debugEnabled: true, customVisitPath: '/old' }, B: { debugEnabled: true } }
  const f9Defaults = { mavenBin: 'legacy Maven' }
  const imports = []
  const appPrefs = { a: { directory: 'A', revision: 2, debugEnabled: false, customVisitPath: '/server' } }
  let poll, visible = [apps[0]]
  const render = await loadPanel(async (url, options) => {
    if (url.includes('/system/ports')) return Response.json({ ports: [] })
    if (url.includes('/state?')) return Response.json({ projects: visible, selected: 'A', appPrefs })
    assert.ok(url.endsWith('/app-prefs/import'))
    assert.equal(options.headers['X-F10-Action'], '1')
    const payload = JSON.parse(options.body)
    imports.push(payload)
    const imported = Object.keys(payload.projectPrefs)
    if (imported.includes('B')) appPrefs.B = { directory: 'B', revision: 1, debugEnabled: true }
    return Response.json({ imported, skipped: [], errors: [], appPrefs })
  }, { selected: 'A', viewMode: 'app', projectPrefs: legacy, f9Defaults }, (fn, ms) => { if (ms === 1100) poll = fn }, true)
  t.after(render.unmount)
  render()
  await tick()
  render()
  assert.equal(imports.length, 1)
  assert.deepEqual(imports[0].projectPrefs, { A: legacy.A })
  assert.deepEqual(imports[0].f9Defaults, f9Defaults)
  const [{ runtimeStore: store }] = render.props('Sidebar')
  const catalog = store.catalog.getSnapshot()
  assert.equal(catalog.appPrefs.A.customVisitPath, '/server')
  const debug = findElement(render(), node => node.type === 'label' && node.props.title?.includes('启动时默认开放'))
  assert.equal(findElement(debug, node => node.type === 'input').props.checked, false)
  await checkPoll(render, poll)
  assert.equal(store.catalog.getSnapshot(), catalog)
  visible = apps
  await poll()
  await tick()
  assert.equal(imports.length, 2)
  assert.deepEqual(imports[1].projectPrefs, { B: legacy.B })
  assert.equal(imports[1].f9Defaults, undefined)
  assert.deepEqual(render.readPrefs().projectPrefs, legacy)
  assert.deepEqual(render.readPrefs().f9Defaults, f9Defaults)
  assert.deepEqual(render.readPrefs().migratedDirs, ['a', 'b'])
  await checkPoll(render, poll)
  assert.equal(imports.length, 2)
})

test('应用栏保存串行传递版本，配置增量更新后立即可读，旧草稿不能覆盖外部修改', async t => {
  const app = { ...apps[0], framework: 'f9', profiles: ['dev'], maven: { relatedModules: [] } }
  const cfg = { framework: 'f9', application: {}, jdbc: {}, frame: {}, maven: app.maven }
  const writes = [], actions = []
  let poll, prefs = { directory: 'A', revision: 1, debugEnabled: false }
  const render = await loadPanel(async (url, options) => {
    if (url.includes('/system/ports')) return Response.json({ ports: [] })
    if (url.includes('/state?')) return Response.json({ projects: [app], selected: 'A', appPrefs: { A: prefs },
      groupSettings: { 'a-group': { f9: { moduleSyncMode: 'parallel', jvmMemoryOptions: '-Xmx1g' } } } })
    if (url.includes('/config?')) return Response.json(cfg)
    if (url.endsWith('/config')) return Response.json({ config: cfg, writtenFiles: [] })
    const body = JSON.parse(options.body)
    if (url.endsWith('/action')) {
      actions.push(body)
      return Response.json({ runtime: app.runtime })
    }
    assert.ok(url.endsWith('/app-prefs'))
    assert.equal(options.headers['X-F10-Action'], '1')
    writes.push(body)
    assert.equal(body.directory, 'A')
    assert.equal(body.expectedRevision, prefs.revision)
    prefs = { ...prefs, ...body.patch, revision: prefs.revision + 1 }
    return Response.json({ directory: 'A', prefs, revision: prefs.revision })
  }, { selected: 'A', viewMode: 'app' }, (fn, ms) => { if (ms === 1100) poll = fn }, true)
  t.after(render.unmount)
  render()
  await tick()
  const select = () => findElement(render(), n => n.props.id === 'f10-profile-select')
  select().props.onChange({ target: { value: 'dev' } })
  const label = findElement(render(), node => node.type === 'label' && node.props.title?.includes('启动时默认开放'))
  findElement(label, node => node.type === 'input').props.onChange({ target: { checked: true } })
  await tick()
  render()
  const [{ runtimeStore: store }] = render.props('Sidebar')
  assert.deepEqual(writes.map(body => body.expectedRevision), [1, 2])
  assert.deepEqual(writes.map(body => body.patch), [{ startupProfile: 'dev' }, { debugEnabled: true }])
  assert.equal(store.catalog.getSnapshot().appPrefs.A.revision, 3)
  await click(render, '应用配置')
  visit(render()).props.onChange({ target: { value: '/new' } })
  await click(render, '保存配置')
  assert.deepEqual(writes[2].patch, { customVisitPath: '/new' })
  assert.equal(store.catalog.getSnapshot().appPrefs.A.customVisitPath, '/new')
  assert.equal(render.readPrefs().projectPrefs, undefined)
  await click(render, '启动')
  assert.equal(actions[0].moduleSyncMode, undefined)
  assert.equal(actions[0].jvmMemoryOptions, undefined)
  await click(render, '应用配置')
  const mode = findElement(render(), node => node.props.id === 'f10-module-sync-mode')
  assert.equal(mode.props.value, '')
  mode.props.onChange({ target: { value: 'reactor' } })
  const rebelLabel = findElement(render(), node => node.type === 'label' && node.props.title === '启动或重启时应用此设置')
  findElement(rebelLabel, node => node.type === 'input').props.onChange({ target: { checked: true } })
  await tick()
  await click(render, '保存配置')
  assert.deepEqual(writes.slice(3).map(item => item.patch), [{ jrebel: true }, { moduleSyncMode: 'reactor' }])
  visit(render()).props.onChange({ target: { value: '/stale' } })
  render()
  await tick()
  prefs = { ...prefs, customVisitPath: '/elsewhere', revision: 7 }
  await poll()
  await tick()
  assert.equal(store.catalog.getSnapshot().appPrefs.A.revision, 7)
  assert.equal(visit(render()).props.value, '/stale')
  await click(render, '保存配置')
  assert.equal(writes.length, 5, JSON.stringify(writes))
  assert.match(textContent(render()), /其他面板/)
})

test('已显式清空的内存参数可以重新切回继承组设置', async t => {
  const app = { ...apps[0], framework: 'f9', maven: {} }
  const cfg = { framework: 'f9', application: {}, jdbc: {}, frame: {}, maven: app.maven }
  const writes = []
  let prefs = { directory: 'A', revision: 1, jvmMemoryOptions: '' }
  const render = await loadPanel(async (url, options) => {
    if (url.includes('/system/ports')) return Response.json({ ports: [] })
    if (url.includes('/state?')) return Response.json({ projects: [app], selected: 'A', appPrefs: { A: prefs },
      groupSettings: { 'a-group': { f9: { jvmMemoryOptions: '-Xmx1g' } } } })
    if (url.includes('/config?')) return Response.json(cfg)
    if (url.endsWith('/config')) return Response.json({ config: cfg, writtenFiles: [] })
    assert.ok(url.endsWith('/app-prefs'))
    const { patch } = JSON.parse(options.body)
    writes.push(patch)
    prefs = { directory: 'A', revision: prefs.revision + 1 }
    if (patch.jvmMemoryOptions !== null) prefs.jvmMemoryOptions = patch.jvmMemoryOptions
    return Response.json({ directory: 'A', prefs, revision: prefs.revision })
  }, { selected: 'A', viewMode: 'app' }, undefined, true)
  t.after(render.unmount)
  render()
  await tick()
  await click(render, '应用配置')
  const mode = () => findElement(render(), node => node.props.id === 'f10-jvm-memory-mode')
  assert.equal(mode().props.value, 'empty')
  for (const value of ['inherit', 'empty']) {
    mode().props.onChange({ target: { value } })
    await click(render, '保存配置')
    assert.equal(mode().props.value, value)
  }
  assert.deepEqual(writes, [{ jvmMemoryOptions: null }, { jvmMemoryOptions: '' }])
})

test('新版面板锁定、重置前端端口，未锁定时启动请求跟随工程探测', async t => {
  const app = { ...apps[0], framework: 'frontend', port: 5174, web: { depsInstalled: true } }
  const cfg = { framework: 'frontend', frontend: { ...app.web, port: app.port }, files: [] }
  const writes = [], actions = []
  let prefs
  const render = await loadPanel(async (url, options) => {
    if (url.includes('/system/ports')) return Response.json({ ports: [] })
    if (url.includes('/state?')) return Response.json({ projects: [app], selected: 'A', appPrefs: { A: prefs } })
    if (url.includes('/config?')) return Response.json(cfg)
    if (url.endsWith('/config')) return Response.json({ config: cfg, writtenFiles: [] })
    const body = JSON.parse(options.body)
    if (url.endsWith('/action')) {
      actions.push(body)
      return Response.json({ runtime: app.runtime })
    }
    assert.ok(url.endsWith('/app-prefs'))
    writes.push(body.patch)
    prefs = { ...body.patch, directory: 'A', revision: writes.length }
    return Response.json({ directory: 'A', prefs, revision: prefs.revision })
  }, { selected: 'A', viewMode: 'app' }, undefined, true)
  t.after(render.unmount)
  render()
  await tick()
  await click(render, '应用配置')
  findElement(render(), n => n.type === 'input' && n.props.value === '5174').props.onChange({ target: { value: '5188' } })
  await click(render, '保存配置')
  assert.deepEqual(writes, [{ frontendPort: 5188, customFrontendPort: true }])
  await click(render, '切回工程端口 :5174')
  assert.deepEqual(writes[1], { frontendPort: null, customFrontendPort: false })
  await click(render, '启动')
  assert.equal(actions[0].port, undefined)
  assert.equal(writes.length, 2)
})

test('a late config response is aborted and cannot replace the new application form', async t => {
  const slow = Promise.withResolvers()
  let first, second
  const render = await loadPanel(async (url, { signal }) => {
    const { pathname, searchParams } = new URL(url, 'http://localhost')
    const selected = searchParams.get('project')
    if (pathname.endsWith('/state')) return Response.json({ projects: apps, selected })
    if (pathname.endsWith('/system/ports')) return Response.json({ ports: [] })
    assert.ok(pathname.endsWith('/config'))
    if (selected === 'A') {
      first = signal
      return slow.promise
    }
    second = signal
    return Response.json(config(8200))
  }, { selected: 'A', viewMode: 'app' }, undefined, true)
  t.after(render.unmount)
  render()
  await tick()
  await click(render, '应用配置')
  assert.equal(first?.aborted, false)
  row(render(), 'B').props.onClick()
  render()
  await tick()
  assert.equal(first.aborted, true)
  assert.equal(second.aborted, false)
  const port = () => findElement(render(), n => n.type === 'input' && String(n.props.value) === '8200')
  assert.ok(port())
  slow.resolve(Response.json(config(8100)))
  await tick()
  assert.ok(port())
  assert.equal(findElement(render(), n => n.type === 'input' && String(n.props.value) === '8100'), undefined)
  render.unmount()
  assert.equal(second.aborted, true)
})

test('structured and raw drafts survive tab changes and save together before switching apps', async t => {
  const writes = []
  const render = await loadPanel(async (url, options) => {
    const { pathname, searchParams } = new URL(url, 'http://localhost')
    if (pathname.endsWith('/state')) return Response.json({ projects: apps, selected: searchParams.get('project') })
    if (pathname.endsWith('/system/ports')) return Response.json({ ports: [] })
    assert.ok(pathname.endsWith('/config'))
    if (options?.method === 'POST') {
      const body = JSON.parse(options.body)
      writes.push(body)
      return Response.json({ config: body, content: body.content })
    }
    return Response.json(searchParams.has('file') ? { content: 'before' } : config(8100))
  }, { selected: 'A', viewMode: 'app' }, undefined, true)
  t.after(render.unmount)
  render()
  await tick()
  await click(render, '应用配置')
  visit(render()).props.onChange({ target: { value: '/new-entry' } })
  await click(render, '配置文件')
  const raw = () => findElement(render(), n => n.props['aria-label'] === '配置文件内容')
  raw().props.onChange({ target: { value: 'changed' } })
  await click(render, '运行日志')
  await click(render, '应用配置')
  assert.equal(visit(render()).props.value, '/new-entry')
  await click(render, '配置文件')
  assert.equal(raw().props.value, 'changed')
  const dialog = () => findElement(render(), n => n.props.role === 'alertdialog')
  assert.equal(dialog(), undefined)
  row(render(), 'B').props.onClick()
  assert.equal(dialog().props['aria-modal'], 'true')
  await click(render, '继续编辑')
  assert.equal(raw().props.value, 'changed')
  row(render(), 'B').props.onClick()
  assert.ok(button(dialog(), '放弃修改并切换'))
  await click(render, '保存并切换')
  assert.equal(dialog(), undefined)
  assert.deepEqual(writes.map(w => [w.project, w.content]), [['A', undefined], ['A', 'changed']])
  assert.equal(render.readPrefs().projectPrefs.A.customVisitPath, '/new-entry')
  assert.ok(findElement(render(), n => n.type === 'h2' && n.children.includes('B')))
})

test('an overlapping reload in one mounted editor rejects the older result even when fetch ignores abort', async t => {
  const requests = []
  const render = await loadPanel(async (url, { signal }) => {
    if (url.includes('/state?')) return Response.json({ projects: apps, selected: 'A' })
    if (url.includes('/system/ports?')) return Response.json({ ports: [] })
    assert.ok(url.includes('/config?'))
    const deferred = Promise.withResolvers()
    requests.push({ ...deferred, signal })
    return deferred.promise
  }, { selected: 'A', viewMode: 'app' }, undefined, true)
  t.after(render.unmount)
  render()
  await tick()
  await click(render, '应用配置')
  await click(render, '运行日志')
  await click(render, '应用配置')
  assert.equal(requests.length, 2)
  assert.equal(requests[0].signal.aborted, true)
  assert.equal(requests[1].signal.aborted, false)
  requests[1].resolve(Response.json(config(8081)))
  await tick()
  visit(render()).props.onChange({ target: { value: '/in-progress' } })
  requests[0].resolve(Response.json(config(8082)))
  await tick()
  assert.equal(visit(render()).props.value, '/in-progress')
  assert.ok(findElement(render(), n => n.type === 'input' && n.props.value === 8081))
  assert.equal(button(render(), '保存配置').props.disabled, false)
})

test('switching folders cancels the slow group table and preserves the new group on late success', async t => {
  const pending = new Map()
  const render = await loadPanel(async (url, { signal }) => {
    if (url.includes('/state?')) return Response.json({ projects: apps, selected: 'A' })
    if (url.includes('/system/ports?')) return Response.json({ ports: [] })
    assert.ok(url.includes('/group-config?'))
    const folderPath = new URL(url, 'http://localhost').searchParams.get('folderPath')
    const deferred = Promise.withResolvers()
    pending.set(folderPath, { ...deferred, signal })
    return deferred.promise
  }, { selectedFolder: 'A-group' }, undefined, true)
  t.after(render.unmount)
  render()
  await tick()
  await click(render, '环境与配置')
  const a = pending.get('A-group')
  assert.equal(a.signal.aborted, false)
  findElement(render(), n => n.props.className === 'f10-folder-main' && textContent(n).includes('B-group')).props.onClick()
  render()
  assert.equal(a.signal.aborted, true)
  await click(render, '环境与配置')
  const b = pending.get('B-group')
  const result = (name, host) => Response.json({ apps: [{ ...project(name), jdbcUrl: 'jdbc:mysql://' + host + ':3306/demo',
    jdbcSummary: { type: 'mysql', host, port: 3306, label: host + ':3306' } }] })
  b.resolve(result('B', 'new-db'))
  await tick()
  assert.match(textContent(render()), /new-db/)
  a.resolve(result('A', 'stale-db'))
  await tick()
  assert.match(textContent(render()), /new-db/)
  assert.doesNotMatch(textContent(render()), /stale-db/)
})

test('leaving the debugger and changing workspace abort source, state and port requests', async t => {
  const slow = []
  const render = await loadPanel(async (url, { signal }) => {
    const { pathname, searchParams } = new URL(url, 'http://localhost')
    const selected = searchParams.get('workspace') || 'A'
    if (pathname.endsWith('/debug/state') || pathname.endsWith('/debug/sources') || pathname.endsWith('/system/ports')) {
      const deferred = Promise.withResolvers()
      slow.push({ ...deferred, signal, pathname })
      return deferred.promise
    }
    assert.ok(pathname.endsWith('/state'))
    return Response.json({ projects: [project(selected)], selected, runtime: { status: 'idle', logs: [] },
      workspaces: [{ id: 'A', title: 'first' }, { id: 'B', title: 'second' }] })
  }, { workspace: 'A', selected: 'A', viewMode: 'app' }, undefined, true)
  t.after(render.unmount)
  render()
  await tick()
  await click(render, '断点调试')
  assert.equal(slow.length, 3)
  assert.ok(slow.every(r => !r.signal.aborted))
  await click(render, '返回工程列表')
  for (const { signal, pathname } of slow) assert.equal(signal.aborted, pathname.includes('/debug/'), pathname)
  findElement(render(), n => n.props['aria-label'] === '筛选工作区').props.onChange({ target: { value: 'B' } })
  render()
  await tick()
  assert.equal(slow.length, 4)
  for (const { signal, pathname, resolve } of slow.slice(0, 3)) {
    assert.equal(signal.aborted, true, pathname)
    resolve(Response.json({ ports: [{ state: 'conflict', port: 8080, conflictProcess: 'old-port' }],
      modules: [{ moduleName: 'old-source' }], debug: { paused: true, location: { className: 'old-file', line: 3 } } }))
  }
  await tick()
  assert.equal(slow[3].signal.aborted, false)
  assert.ok(findElement(render(), n => n.type === 'h2' && n.children.includes('B')))
  assert.doesNotMatch(textContent(render()), /old-port|old-source|old-file/)
  render.unmount()
  assert.equal(slow[3].signal.aborted, true)
})

test('one visible startup clock refreshes only elapsed labels and stops on hide, ready and unmount', async t => {
  let now = 100000
  const intervals = new Set()
  const visibility = new Set()
  let running = false
  let hidden = false
  let poll
  const render = await loadPanel(async url => {
    if (url.includes('/system/ports?')) return Response.json({ ports: [] })
    const runtime = { active: true, status: running ? 'running' : 'starting', startedAtMs: 98000,
      readyDurationMs: running ? 4000 : null, stages: [{ label: 'loading', status: running ? 'ok' : 'running', startedAtMs: 98000 }] }
    return Response.json({ projects: [{ ...apps[0], runtime }], selected: 'A', runtime })
  }, { viewMode: 'app', selected: 'A' }, (fn, delay) => { if (delay === 1100) poll = fn }, true, {
    Date: class extends Date { static now() { return now } },
    setInterval(fn, delay) { assert.equal(delay, 1000); intervals.add(fn); return fn },
    clearInterval(fn) { intervals.delete(fn) },
    document: {
      get hidden() { return hidden },
      addEventListener(type, fn) { if (type === 'visibilitychange') visibility.add(fn) },
      removeEventListener(type, fn) { if (type === 'visibilitychange') visibility.delete(fn) },
    },
  })
  t.after(render.unmount)
  render()
  await tick()
  render()
  assert.equal(intervals.size, 1)
  assert.equal(visibility.size, 1)
  const before = views.map(name => render.count(name))
  now += 1000
  for (const callback of intervals) callback()
  for (const [i, name] of views.entries()) {
    const delta = render.count(name) - before[i]
    if (name === 'ElapsedTimer') assert.ok(delta > 0)
    else assert.equal(delta, 0, name)
  }
  assert.match(textContent(render.current()), /已用时 3.0秒/)
  hidden = true
  for (const callback of visibility) callback()
  assert.equal(intervals.size, 0)
  hidden = false
  for (const callback of visibility) callback()
  assert.equal(intervals.size, 1)
  running = true
  await poll()
  assert.equal(intervals.size, 0)
  assert.equal(visibility.size, 0)
  running = false
  await poll()
  assert.equal(intervals.size, 1)
  render.unmount()
  assert.equal(visibility.size, 0)
  assert.equal(intervals.size, 0)
  assert.equal(render.subscriptionCount(), 0)
})

test('concurrent conversation panels isolate snapshots, cursors, subscriptions and request lifetimes', async t => {
  const requests = []
  const timers = new Set()
  const render = await loadPanel(async (url, { signal }) => {
    const query = new URL(url, 'http://localhost').searchParams
    const session = query.get('session')
    requests.push({ session, signal })
    if (url.includes('/system/ports?')) return Response.json({ ports: [] })
    assert.equal(query.get('workspace'), '')
    assert.equal(query.get('logCursor'), '')
    return Response.json({ projects: [apps[0]], selected: 'A', runtime: { logs: [session], logCursor: session + ':1' } })
  }, { workspace: 'global' }, (fn, ms) => { if (ms === 1100) timers.add(fn); return fn }, true,
  { clearTimeout: fn => timers.delete(fn) })
  t.after(render.unmount)
  render.sessions(['one', 'two'])
  await tick()
  const stores = render.props('FolderView').map(p => p.runtimeStore)
  assert.equal(stores.length, 2)
  assert.notEqual(stores[0], stores[1])
  assert.deepEqual(stores.map(s => s.logs('A', 'backend').getSnapshot().logCursor), ['one:1', 'two:1'])
  assert.equal(timers.size, 2)
  const subscriptions = render.subscriptionCount()
  assert.ok(subscriptions > 0)
  render.sessions(['two'])
  assert.equal(render.subscriptionCount(), subscriptions / 2)
  assert.equal(timers.size, 1)
  assert.equal(render.props('FolderView')[0].runtimeStore, stores[1])
  for (const request of requests) assert.equal(request.signal.aborted, request.session === 'one')
  render.unmount()
  assert.equal(render.subscriptionCount(), 0)
  assert.equal(timers.size, 0)
  assert.ok(requests.every(request => request.signal.aborted))
})

test('saving a raw config file clears rawSaving so consecutive saves succeed', async t => {
  let content = 'a=1'
  const saves = []
  const render = await loadPanel(async (url, options) => {
    if (url.includes('/system/ports')) return Response.json({ ports: [] })
    if (url.includes('/state?')) {
      return Response.json({
        projects: [apps[0]],
        selected: 'A',
        configFilesMap: { f10: [{ id: 'jdbc.properties', label: '数据库配置', exists: true }] },
      })
    }
    if (url.includes('/config?')) return Response.json({ content })
    if (url.endsWith('/config') && options?.method === 'POST') {
      const body = JSON.parse(options.body)
      saves.push(body.content)
      content = body.content
      return Response.json({ content })
    }
    throw new Error('unexpected ' + url)
  }, { selected: 'A', viewMode: 'app' }, () => {}, true)
  t.after(render.unmount)
  render()
  await tick()
  await click(render, '配置文件')
  render()
  await tick()
  const textarea = () => findElement(render(), node => node.type === 'textarea')
  textarea().props.onChange({ target: { value: 'a=2' } })
  render()
  await click(render, '保存文件')
  render()
  await tick()
  textarea().props.onChange({ target: { value: 'a=3' } })
  render()
  await click(render, '保存文件')
  render()
  await tick()
  assert.deepEqual(saves, ['a=2', 'a=3'])
})
