import assert from 'node:assert/strict'
import test from 'node:test'
import { setImmediate as tick } from 'node:timers/promises'
import { withFolderStartup } from '../folder-startup.js'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createAppPrefsStore } from '../app-prefs.js'

const projects = ['f9', 'f10', 'frontend'].map((framework, i) => ({
  framework, directory: framework, groupPath: 'group', name: framework, port: 8100 + i,
  url: 'http://localhost:' + (8100 + i) + '/', contextPath: '/',
}))
const plan = { projects, folderPath: 'group' }
const entry = (directory, options) => ({ directory, options })
const running = { active: true, status: 'running' }
const edge = (from, to) => ({ from, to })

function setup(t, extra = {}) {
  const states = {}
  const events = []
  const launch = async (app, options) => {
    events.push([app.directory, options])
    states[app.directory] = running
  }
  const runner = withFolderStartup({
    status: dir => states[dir] || { active: false, status: 'idle' },
    list: () => [],
    start: launch,
    restart: launch,
    stop: dir => { delete states[dir] },
    portInUse: async () => false,
    dispose() {},
    ...extra,
  }, { probe: async () => true, detach: async dir => events.push(['detach', dir]), intervalMs: 1, ...extra })
  t.after(() => runner.dispose())
  return { runner, events, states }
}

test('联启从独立文件继承各应用偏好，按实际前端端口预检，单次选项优先于应用与组', async t => {
  const root = await mkdtemp(join(tmpdir(), 'folder prefs-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const filePath = join(root, 'app-prefs.json')
  const store = createAppPrefsStore({ filePath })
  await store.patch('f9', { jrebel: false, syncModules: false, moduleSyncMode: 'legacy', jvmMemoryOptions: '' })
  await store.patch('frontend', { frontendPort: 8103, customFrontendPort: true, customVisitPath: '/ui' })
  const appPrefsMap = await createAppPrefsStore({ filePath }).getScoped(projects)
  const ports = []
  const { runner, events } = setup(t, { portInUse: async port => { ports.push(port); return false } })
  await runner.startFolder({ ...plan, appPrefsMap, group: { f9: { moduleSyncMode: 'reactor', jvmMemoryOptions: '-Xmx1g' } },
    stages: [[entry('f9', { moduleSyncMode: 'parallel' }), entry('frontend')]] })
  await tick()
  assert.deepEqual(ports, [8100, 8103])
  assert.equal(events[0][1].moduleSyncMode, 'parallel')
  assert.equal(events[0][1].jvmMemoryOptions, '')
  assert.equal(events[0][1].syncModules, false)
  assert.equal(events[0][1].jrebel, false)
  assert.equal(events[1][1].port, 8103)
  assert.equal(events[1][1].customVisitPath, undefined)
})

test('混合组默认跳过后续重复端口，首步并行，等待 F9 自定义探针再启动前端', async t => {
  const ready = Promise.withResolvers()
  const probe = { path: '/ready', method: 'GET', expect: 'ok' }
  const { runner, events } = setup(t, { probe: async (app, config) => {
    assert.equal(config.path, probe.path)
    return ready.promise
  } })
  const group = { f9: { javaHome: 'group-jdk' }, startup: { appOptions: { f9: { probe, skipJars: ['a.jar'] } } } }
  const result = await runner.startFolder({ ...plan, group, projects: [...projects, { ...projects[0], directory: 'dup' }] })
  assert.deepEqual(result, { started: true, folderPath: 'group', stageCount: 2, appCount: 3 })
  await tick()
  assert.deepEqual(events.map(e => e[0]), ['f9', 'f10'])
  assert.equal(events[0][1].javaHome, 'group-jdk')
  assert.equal(events[0][1].f9Probe.path, '/ready')
  assert.deepEqual(events[0][1].skipJars, ['a.jar'])
  assert.equal(events[1][1].javaHome, undefined)
  assert.match(runner.status('frontend').startupMessage, /等待第 1 步完成.*f9.*f10/)
  ready.resolve(true)
  await tick()
  assert.equal(events.at(-1)[0], 'frontend')
  assert.equal(runner.status('frontend').status, 'running')
})

test('保存的阶段、禁用项、复用和重启，显式参数优先', async t => {
  const { runner, events, states } = setup(t)
  states.f9 = running
  await runner.startFolder({ ...plan, group: { startup: { stages: [['f9'], ['frontend'], ['f10']], disabled: ['frontend'] } } })
  await tick()
  assert.deepEqual(events.map(e => e[0]), ['f10'])
  await runner.startFolder({ ...plan, group: { f9: { javaHome: 'group' } }, restart: true,
    stages: [[entry('f9', { javaHome: 'explicit' })]] })
  await tick()
  assert.deepEqual(events.slice(1).map(e => e[0]), ['detach', 'f9'])
  assert.equal(events.at(-1)[1].javaHome, 'explicit')
})

test('整组预检在任何进程启动前拒绝跨组、重复、冲突和无效的末步配置', async t => {
  const { runner, events } = setup(t, { portInUse: async port => port === 9999 })
  const outside = { ...projects[0], directory: 'other', groupPath: 'other' }
  for (const [last, error] of [
    [entry('other'), /范围|文件夹/], [entry('f10'), /重复/],
    [entry('frontend', { port: 8101 }), /8101/], [entry('frontend', { port: 9999 }), /frontend.*9999/],
    [entry('f9', { debug: true, debugPort: 8101 }), /8101/],
    [entry('f9', { debug: true, debugPort: 9999 }), /f9.*9999/],
    [entry('f9', { jvmMemoryOptions: '-javaagent:a' }), /JVM|内存/],
    [{ directory: 'f9', probe: { path: 'http://bad' } }, /路径/],
    [{ directory: 'f9', skipJars: ['*.jar'] }, /JAR/],
  ]) {
    await assert.rejects(runner.startFolder({ ...plan, projects: [...projects, outside], stages: [[entry('f10')], [last]] }), error)
  }
  assert.equal(events.length, 0)
})

test('单停、整组取消和首步异常都阻止后续启动', async t => {
  for (const action of ['stop', 'cancel', 'fail']) {
    const ready = Promise.withResolvers()
    const { runner, events } = setup(t, { probe: () => ready.promise })
    await runner.startFolder(plan)
    await tick()
    if (action === 'stop') await runner.stop('f9')
    if (action === 'cancel') runner.cancelFolder('group')
    if (action === 'fail') ready.reject(new Error('检查失败'))
    else ready.resolve(true)
    await tick()
    assert.equal(runner.status('frontend').active, false)
    if (action !== 'cancel') assert.match(runner.status('frontend').error, /f9/)
    assert.equal(events.length, 2)
  }
})

test('连线只等待直接前置，独立慢节点不阻塞其他分支，多前置全部就绪才启动', async t => {
  const ready = Promise.withResolvers()
  const { runner, events } = setup(t, { probe: () => ready.promise })
  const join = { ...projects[1], name: 'join', directory: 'join', port: 8110 }
  await runner.startFolder({ ...plan, projects: [...projects, join],
    stages: [[entry('join')], [entry('f9'), entry('f10')], [entry('frontend')]],
    edges: [edge('F10/', 'frontend'), edge('frontend', 'join'), edge('f9', 'join'), edge('F9', 'JOIN')] })
  await tick()
  assert.deepEqual(events.slice(0, 2).map(e => e[0]).sort(), ['f10', 'f9'])
  assert.deepEqual(events.slice(2).map(e => e[0]), ['frontend'])
  assert.equal(runner.status('join').startupMessage, '等待前置就绪（f9）')
  ready.resolve(true)
  await tick()
  assert.deepEqual(events.slice(2).map(e => e[0]), ['frontend', 'join'])
  assert.equal(runner.status('join').status, 'running')
})

test('显式空连线全并行，仅传阶段时仍按旧阶段等待', async t => {
  for (const edges of [[], undefined]) {
    const ready = Promise.withResolvers()
    const { runner, events } = setup(t, { probe: () => ready.promise })
    const group = { startup: { edges: [edge('frontend', 'f9')] } }
    await runner.startFolder({ ...plan, group, edges, stages: [[entry('f9')], [entry('frontend')]] })
    await tick()
    assert.deepEqual(events.map(e => e[0]), edges ? ['f9', 'frontend'] : ['f9'])
    ready.resolve(true)
    await tick()
    assert.equal(runner.status('frontend').status, 'running')
  }
})

test('持久化连线跳过禁用节点，复用或重启已运行前置并等待探针', async t => {
  for (const restart of [false, true]) {
    const ready = Promise.withResolvers()
    const { runner, states, events } = setup(t, { probe: () => ready.promise })
    states.f9 = running
    const group = { startup: { disabled: ['f10'], stages: [['frontend', 'f9', 'f10']],
      edges: [edge('f10', 'frontend'), edge('f9', 'frontend')] } }
    await runner.startFolder({ ...plan, group, restart })
    await tick()
    assert.deepEqual(events.map(e => e[0]), restart ? ['detach', 'f9'] : [])
    assert.match(runner.status('frontend').startupMessage, /等待前置就绪（f9）/)
    ready.resolve(true)
    await tick()
    assert.equal(events.at(-1)[0], 'frontend')
  }
})

test('启动前拒绝无效连线、未参与节点和端口冲突', async t => {
  const { runner, events } = setup(t)
  const disabled = { startup: { disabled: ['f10'] } }
  for (const [params, error] of [
    [{ edges: null }, /启动连线配置无效/],
    [{ edges: [edge('f9', 'F9/')] }, /自身/],
    [{ edges: [edge('f9', 'frontend'), edge('frontend', 'f9')] }, /循环/],
    [{ edges: [edge('f9', 'f10')], group: disabled }, /连线/],
    [{ edges: [edge('f9', 'f10')], stages: [[entry('f9')]] }, /连线/],
    [{ group: { startup: { edges: [edge('other', 'frontend')] } } }, /连线/],
    [{ edges: [], stages: [[entry('f9'), entry('frontend', { port: 8100 })]] }, /冲突/],
  ]) {
    await assert.rejects(runner.startFolder({ ...plan, ...params }), error)
  }
  assert.equal(events.length, 0)
})

test('连线模式单停或启动失败立即取消所有等待节点', async t => {
  for (const stop of [true, false]) {
    const ready = Promise.withResolvers()
    const { runner, events } = setup(t, { probe: () => ready.promise })
    await runner.startFolder({ ...plan, edges: [edge('f9', 'f10'), edge('f10', 'frontend')] })
    await tick()
    if (stop) {
      await runner.stop('f9')
      ready.resolve(true)
    } else ready.reject(new Error('探针失败'))
    await tick()
    assert.deepEqual(events.map(e => e[0]), ['f9'])
    for (const dir of ['f10', 'frontend']) assert.match(runner.status(dir).error, /f9.*取消/)
  }
})

test('重叠工作区不能重复编排同一目录，失败预检保留原任务', async t => {
  const ready = Promise.withResolvers()
  const { runner } = setup(t, { probe: () => ready.promise })
  await runner.startFolder(plan)
  await tick()
  await assert.rejects(runner.startFolder({
    folderPath: 'nested', projects: [{ ...projects[2], groupPath: 'nested' }],
  }), /正在/)
  assert.match(runner.status('frontend').startupMessage, /等待第 1 步/)
  ready.resolve(true)
  await tick()
})

test('显式 stages 与 edges 允许包含尚未落盘移出旧 disabled 的联启应用', async t => {
  const { runner, events } = setup(t)
  const group = { startup: { disabled: ['f10'], stages: [['f9']], edges: [] } }
  await runner.startFolder({
    ...plan,
    group,
    stages: [[entry('f9')], [entry('f10')]],
    edges: [edge('f9', 'f10')],
  })
  await tick()
  assert.deepEqual(events.map(e => e[0]), ['f9', 'f10'])
})

test('文件夹联启等待就绪容忍短暂重连抖动，清空日志可清除联启失败态', async t => {
  let refreshes = 0
  const { runner, events } = setup(t, {
    refresh: async () => { if (++refreshes <= 2) throw new Error('后台重连中') },
  })
  await runner.startFolder({ ...plan, stages: [[entry('f9')], [entry('frontend')]] })
  for (let i = 0; i < 60 && events.length < 2; i++) await new Promise(r => setTimeout(r, 5))
  assert.deepEqual(events.map(e => e[0]), ['f9', 'frontend'])
  assert.ok(refreshes >= 3)

  const failing = setup(t, { refresh: async () => { throw new Error('后台重连中') } })
  await failing.runner.startFolder({ ...plan, stages: [[entry('f9')], [entry('frontend')]] })
  for (let i = 0; i < 60 && failing.runner.status('f9').status !== 'failed'; i++) await new Promise(r => setTimeout(r, 5))
  assert.equal(failing.runner.status('f9').status, 'failed')
  await failing.runner.clearLogs('f9', 'backend')
  assert.notEqual(failing.runner.status('f9').status, 'failed')
})
