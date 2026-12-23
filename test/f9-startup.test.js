import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { PassThrough } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { withF9Startup, checkF9Ready } from '../f9-startup.js'
import { createRunner } from '../runner.js'

function suite(t, overrides = {}) {
  const projects = ['soa', 'base', 'search', 'portal', 'tools'].map((name, i) => ({
    directory: '/workspace/' + name, workspaceRoot: '/workspace', framework: 'f9', name,
    port: 8400 + i, contextPath: '/' + name, profiles: ['dev'], url: 'http://localhost:' + (8400 + i) + '/' + name,
  }))
  const [soa, base, search, portal, tools] = projects
  const entries = projects.map(({ directory }) => ({ directory, dependsOn: [], options: { profile: 'dev', jrebel: true } }))
  entries[1].dependsOn = [soa.directory]
  entries[2].dependsOn = [soa.directory]
  entries[3].dependsOn = [base.directory, search.directory]
  entries[4].dependsOn = [base.directory]
  const runs = new Map(), calls = [], stops = [], ready = new Set()
  const launch = async (app, opts) => {
    calls.push({ name: app.name, opts })
    runs.set(app.directory, { ...app, active: true, target: 'backend', status: 'running', selectedProfile: 'dev' })
  }
  const runner = withF9Startup({
    status: d => runs.get(d) ?? { active: false, status: 'idle' },
    list: () => [...runs.values()],
    start: launch, restart: launch, portInUse: async () => false,
    async stop(dir) { if (runs.delete(dir)) stops.push(dir) },
    dispose() {}, appendStartupLog() {},
  }, {
    verifyRoute: async () => {}, inspect: async app => app,
    probe: async app => ready.has(app.name), intervalMs: 3, timeoutMs: 1500,
    ...overrides,
  })
  t.after(() => runner.dispose())
  const start = (project = portal, plan = entries.slice(0, 4), restart = false) =>
    runner.startPlan({ project, entries: plan, projects, options: { debug: true, profile: 'dev' }, restart })
  return { runner, projects, entries, start, ready, stops, runs, calls, soa, base, portal, tools }
}

async function until(matcher) {
  for (let count = 0; count < 200; count++) {
    if (matcher()) return
    await delay(5)
  }
  assert.fail('启动状态没有如期变化')
}

test('同一层并行、菱形依赖只启动一次，探测通过后才启动下一层，重启只影响目标', async t => {
  const { runner, start, ready, calls, entries, portal, base, soa, stops } = suite(t)
  entries[0].skipJars = ['util-1.jar']
  await start()
  await until(() => calls.length === 1)
  assert.equal(runner.status(portal.directory).status, 'starting')
  assert.match(runner.status(portal.directory).startupMessage, /base|soa/)
  assert.ok(runner.list().some(item => item.directory === portal.directory && item.active))
  assert.deepEqual(calls.map(c => c.name), ['soa'])
  assert.equal(calls[0].opts.jrebel, true)
  assert.deepEqual(calls[0].opts.skipJars, ['util-1.jar'])
  ready.add('soa')
  await until(() => calls.length === 3)
  assert.deepEqual(calls.slice(1).map(c => c.name).sort(), ['base', 'search'])
  ready.add('base')
  await until(() => runner.status(base.directory).status === 'running')
  assert.equal(calls.length, 3)
  ready.add('search')
  ready.add('portal')
  await until(() => runner.status(portal.directory).status === 'running')
  assert.equal(calls[3].opts.debug, true)
  await start(portal, entries.slice(0, 4), true)
  await until(() => calls.length === 5)
  assert.equal(calls[4].name, 'portal')
  assert.equal(runner.status(soa.directory).status, 'running')
  assert.deepEqual(stops, [])
})

test('F9 前置节点解析自己的应用偏好和项目组，保持显式选项且不等待调试器', async t => {
  const { runner, projects, entries, ready, calls, base, soa } = suite(t)
  soa.groupPath = 'shared'
  entries[0].options = { syncModules: true, debugSuspend: true }
  ready.add('soa')
  ready.add('base')
  await runner.startPlan({ project: base, projects, entries: entries.slice(0, 2), options: { profile: 'dev' },
    appPrefsMap: { [soa.directory]: { startupProfile: 'dev', syncModules: false, jrebel: false, javaHome: 'app' } },
    groups: { shared: { f9: { javaHome: 'group', moduleSyncMode: 'parallel' } } } })
  await until(() => calls.length === 2)
  const { opts } = calls[0]
  assert.equal(opts.profile, 'dev')
  assert.equal(opts.syncModules, true)
  assert.equal(opts.jrebel, false)
  assert.equal(opts.javaHome, 'app')
  assert.equal(opts.moduleSyncMode, 'parallel')
  assert.equal(opts.debugSuspend, false)
})

test('相同上游并发复用，停止一条链不会终止另一条的服务', async t => {
  const { runner, start, ready, calls, stops, tools, portal, entries } = suite(t)
  await Promise.all([start(), start(tools, [entries[0], entries[1], entries[4]])])
  await until(() => calls.length > 0)
  await runner.stop(portal.directory)
  ready.add('soa')
  ready.add('base')
  ready.add('tools')
  await until(() => runner.status(tools.directory).status === 'running')
  assert.deepEqual(calls.map(c => c.name), ['soa', 'base', 'tools'])
  assert.equal(runner.status(portal.directory).active, false)
  assert.deepEqual(stops, [])
})

test('端口已开但业务仍在初始化，超过两分钟也应继续等到约定超时', async t => {
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  let attempts = 0
  const { runner, start, portal } = suite(t, {
    timeoutMs: 40 * 60_000,
    probe: async app => {
      if (app.name !== 'soa' || attempts++ > 0) return true
      now += 20 * 60_000
      return false
    },
  })
  await start()
  await until(() => runner.status(portal.directory).status !== 'starting')
  assert.equal(runner.status(portal.directory).status, 'running')
})

test('依赖启动失败或业务探测超时，目标不会启动，面板能说明等待的是哪个服务', async t => {
  const { runner, start, calls, portal, soa, stops } = suite(t, { timeoutMs: 30 })
  await start()
  await until(() => runner.status(portal.directory).status === 'failed')
  assert.match(runner.status(portal.directory).error, /soa.*超时/)
  assert.deepEqual(calls.map(c => c.name), ['soa'])
  assert.equal(runner.status(soa.directory).active, true)
  assert.equal(runner.list().find(item => item.directory === soa.directory).status, 'failed')
  await runner.stop(soa.directory)
  assert.deepEqual(stops, [soa.directory])
  assert.equal(runner.status(soa.directory).active, false)
})

test('启动失败保留 Maven 完整日志和增量游标，未启动的目标单独说明依赖失败原因', async t => {
  const { runner, start, calls, portal, soa, runs } = suite(t)
  await start()
  await until(() => calls.length === 1)
  const logs = ['[ERROR] Cannot resolve artifact com.test:dependency:jar:1.0']
  Object.assign(runs.get(soa.directory), { active: false, status: 'failed', error: 'Maven 退出', logs, logCursor: 'run:1' })
  await until(() => runner.status(portal.directory).status === 'failed')
  const result = runner.status(soa.directory, true)
  assert.deepEqual(result.logs, logs)
  assert.equal(result.logCursor, 'run:1')
  assert.match(runner.status(portal.directory, true).logs.join('\n'), /soa.*Maven 退出/)
})

test('预检拒绝循环、越界、缺失、重复、同端口和非本机探测，不执行启动', async t => {
  const { projects, entries, start, calls, portal } = suite(t)
  entries[0].dependsOn = [portal.directory]
  await assert.rejects(start(), /循环/)
  entries[0].dependsOn = []
  await assert.rejects(start(portal, entries.slice(1, 4)), /缺失|缺少|未找到/)
  await assert.rejects(start(portal, [...entries.slice(0, 4), entries[0]]), /重复/)
  projects[0].workspaceRoot = '/elsewhere'
  await assert.rejects(start(), /工作区/)
  projects[0].workspaceRoot = '/workspace'
  projects[0].port = projects[1].port
  await assert.rejects(start(), /端口/)
  projects[0].port = 8400
  for (const path of ['http://other/', '/../../escape', '//other/', '/foo?password=x']) {
    entries[0].probe = { path, method: 'GET', expect: 'ok' }
    await assert.rejects(start(), /路径/)
  }
  assert.deepEqual(calls, [])
})

test('拒绝复用未知端口及启动后配置已变的进程；代理预检不通过时不启动任何应用', async t => {
  const first = suite(t)
  first.runs.set(first.soa.directory, { ...first.soa, active: true, target: 'backend', port: 8500, status: 'running' })
  await assert.rejects(first.start(), /不一致|端口/)
  const second = suite(t, { verifyRoute: async () => { throw new Error('代理异常') } })
  await assert.rejects(second.start(), /代理异常/)
  assert.equal(second.calls.length, 0)
  const third = suite(t)
  third.runs.set('/foreign', { ...third.portal, directory: '/foreign', target: 'backend', active: true, status: 'starting' })
  await assert.rejects(third.start(), /端口/)
  assert.deepEqual(third.calls, [])
})

test('已在运行的应用复用后退出，另一分支刚就绪也不能拉起目标', async t => {
  const { runner, start, calls, portal, runs, base, ready } = suite(t)
  runs.set(base.directory, { ...base, active: true, target: 'backend', profile: 'dev', status: 'running' })
  ready.add('soa')
  ready.add('base')
  await start()
  await until(() => calls.length === 2 && runner.status(base.directory).status === 'running')
  runs.delete(base.directory)
  ready.add('search')
  await until(() => runner.status(portal.directory).status === 'failed')
  assert.deepEqual(calls.map(c => c.name), ['soa', 'search'])
  assert.match(runner.status(portal.directory).error, /base/)
})

test('上一层仍在初始化时停止中间层，会立即阻止后续应用启动', async t => {
  const { runner, start, calls, portal, base } = suite(t)
  await start()
  await until(() => calls.length === 1)
  await runner.stop(base.directory)
  await until(() => runner.status(portal.directory).status === 'failed')
  assert.match(runner.status(portal.directory).error, /base.*取消/)
  assert.deepEqual(calls.map(c => c.name), ['soa'])
})

test('读取环境时停止再启动，旧请求不能启动进程或清除新请求', async t => {
  const { projects, entries, soa } = suite(t)
  soa.maven = { toolchain: { javaHome: 'D:\\Mock JDK', mavenBin: 'D:\\Mock Maven\\bin\\mvn.cmd' } }
  const waits = []
  let spawned = 0
  const runner = withF9Startup(createRunner({
    checkMavenLauncher: async () => {}, checkJavaHome: async () => {},
    portBusy: async () => false, listening: async () => true,
    getEnvironment() {
      const pending = Promise.withResolvers()
      waits.push(pending)
      return pending.promise
    },
    async spawnTerminal() {
      spawned++
      throw new Error('模拟进程错误')
    },
  }), { inspect: async app => app, intervalMs: 3 })
  t.after(() => runner.dispose())
  const begin = () => runner.startPlan({ project: soa, projects, entries: [entries[0]], options: {} })
  await begin()
  await until(() => waits.length === 1)
  await runner.stop(soa.directory)
  await begin()
  await until(() => waits.length === 2)
  waits[0].resolve(null)
  await delay(20)
  assert.equal(spawned, 0)
  assert.equal(runner.status(soa.directory).status, 'starting')
  waits[1].resolve(null)
  await until(() => runner.status(soa.directory).status === 'failed')
  assert.equal(spawned, 1)
  assert.match(runner.status(soa.directory).error, /模拟进程错误/)
})

test('共用同一启动中的前置，两个并行应用使用各自调试端口，启动命令不重复', async t => {
  const { projects, entries, portal, tools, soa } = suite(t)
  for (const app of projects) app.maven = { toolchain: { javaHome: 'D:\\Mock JDK', mavenBin: 'D:\\Mock Maven\\bin\\mvn.cmd' } }
  const options = { debug: true, debugPort: 5005, autoDebugPort: true, debugSuspend: false }
  for (const entry of entries) entry.options = options
  entries[0].probe = { path: '/health', method: 'GET', expect: 'ready' }
  const children = new Map()
  const runner = withF9Startup(createRunner({
    checkMavenLauncher: async () => {}, checkJavaHome: async () => {},
    portBusy: async () => false, listening: async () => true,
    httpReady: async (_url, port, probe) => port !== soa.port || probe?.path === '/health',
    async spawnTerminal({ cwd, env }) {
      const { promise, resolve } = Promise.withResolvers()
      const output = new PassThrough()
      assert.equal(children.has(cwd), false)
      children.set(cwd, { output, env })
      return { output, done: promise, async signalForeground() { output.end(); resolve({ exitCode: 130 }) } }
    },
  }), { inspect: async app => app, verifyRoute: async () => {}, probe: async () => true, intervalMs: 3 })
  t.after(() => runner.dispose())
  const begin = (project, entries) => runner.startPlan({ project, projects, entries, options })
  await begin(portal, entries.slice(0, 4))
  await until(() => children.has(soa.directory))
  await begin(tools, [entries[0], entries[1], entries[4]])
  assert.equal(children.size, 1)
  const ready = app => children.get(app.directory).output.write('Starting ProtocolHandler http-bio\n')
  ready(soa)
  await until(() => children.size === 3)
  ready(projects[1])
  ready(projects[2])
  await until(() => children.size === 5)
  ready(portal)
  ready(tools)
  await until(() => projects.every(p => runner.status(p.directory).status === 'running'))
  const ports = projects.map(p => runner.status(p.directory).debugPort)
  assert.deepEqual(ports.sort(), [5005, 5006, 5007, 5008, 5009])
  for (const app of projects) {
    assert.ok(children.get(app.directory).env.MAVEN_OPTS.includes('address=127.0.0.1:' + runner.status(app.directory).debugPort))
  }
})

test('默认仅接受应用内重定向到正常页面，定制探测须返回成功文本，拒绝 404、500 和跳转', async t => {
  const server = createServer((req, res) => {
    const redirect = { '/app': '/app/index', '/app/other': '/different', '/app/login': '/app/index' }[req.url]
    if (redirect) res.writeHead(302, { Location: redirect })
    else if (req.url === '/app/fail') res.writeHead(500)
    else if (req.url === '/app/missing') res.writeHead(404)
    res.end(req.method === 'POST' ? 'ready' : 'index')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  const project = { port: server.address().port, contextPath: '/app' }
  assert.equal(await checkF9Ready(project), true)
  assert.equal(await checkF9Ready(project, { path: '/health', method: 'POST', expect: 'ready' }), true)
  for (const path of ['/login', '/other', '/fail', '/missing']) {
    assert.equal(await checkF9Ready(project, { path, method: 'GET', expect: 'index' }), false)
  }
  assert.equal(await checkF9Ready(project, { path: '/health', method: 'GET', expect: 'ready' }), false)
})

test('选填代理端口后，直连和代理都必须返回约定内容', async t => {
  const servers = ['ready', 'login'].map(text => createServer((req, res) => res.end(text)))
  for (const server of servers) {
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    t.after(() => server.close())
  }
  const project = { port: servers[0].address().port, contextPath: '/app' }
  const probe = { path: '/ready', method: 'GET', expect: 'ready', proxyPort: servers[1].address().port }
  assert.equal(await checkF9Ready(project, probe), false)
  servers[1].removeAllListeners('request').on('request', (req, res) => res.end('ready'))
  assert.equal(await checkF9Ready(project, probe), true)
})

test('等待就绪时容忍短暂后台重连，清空日志可清理依赖失败提示并透传 cancelPlans', async t => {
  const projects = [{
    directory: '/workspace/soa', workspaceRoot: '/workspace', framework: 'f9', name: 'soa',
    port: 8400, contextPath: '/soa', profiles: ['dev'], url: 'http://localhost:8400/soa',
  }]
  const runs = new Map()
  let refreshCalls = 0
  let canceledInner = 0
  let clearedInner = 0
  const runner = withF9Startup({
    status: d => runs.get(d) ?? { active: false, status: 'idle' },
    list: () => [...runs.values()],
    start: async app => { runs.set(app.directory, { ...app, active: true, target: 'backend', status: 'running', selectedProfile: 'dev' }) },
    restart: async () => {},
    portInUse: async () => false,
    stop: async d => { runs.delete(d) },
    clearLogs: () => { clearedInner++ },
    cancelPlans: () => { canceledInner++ },
    refresh: async () => { if (++refreshCalls <= 2) throw new Error('后台重连中') },
    dispose() {}, appendStartupLog() {},
  }, { verifyRoute: async () => {}, inspect: async app => app, probe: async () => true, intervalMs: 2, timeoutMs: 1500 })
  t.after(() => runner.dispose())
  await runner.startPlan({
    project: projects[0], projects, entries: [{ directory: projects[0].directory, dependsOn: [], options: { profile: 'dev' } }],
    options: { profile: 'dev' },
  })
  await until(() => runner.status(projects[0].directory).status === 'running')
  assert.ok(refreshCalls >= 3)

  // 连续重连失败超过阈值时报错，清空日志可移除合成的 [F9 依赖] 失败日志
  runs.clear()
  const failing = withF9Startup({
    status: d => runs.get(d) ?? { active: false, status: 'idle' },
    list: () => [...runs.values()],
    start: async app => { runs.set(app.directory, { ...app, active: true, target: 'backend', status: 'starting', selectedProfile: 'dev' }) },
    restart: async () => {}, portInUse: async () => false, stop: async () => {},
    clearLogs: () => { clearedInner++ },
    refresh: async () => { throw new Error('后台重连中') },
    dispose() {}, appendStartupLog() {},
  }, { verifyRoute: async () => {}, inspect: async app => app, probe: async () => true, intervalMs: 2, timeoutMs: 1500 })
  t.after(() => failing.dispose())
  await failing.startPlan({
    project: projects[0], projects, entries: [{ directory: projects[0].directory, dependsOn: [], options: { profile: 'dev' } }],
    options: { profile: 'dev' },
  })
  await until(() => failing.status(projects[0].directory).status === 'failed')
  runs.clear()
  assert.match(failing.status(projects[0].directory, true).logs[0], /\[F9 依赖\]/)
  await failing.clearLogs(projects[0].directory, 'backend')
  assert.equal(failing.status(projects[0].directory, true).status, 'idle')
  assert.equal(clearedInner, 1)
  runner.cancelPlans()
  assert.equal(canceledInner, 1)
})
