import assert from 'node:assert/strict'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { apply as applyPlugin } from '../index.js'

const apply = (ctx, options) => applyPlugin(ctx, { ...options, runnerFactory: ({ local }) => local })
import { registerRunnerTools } from '../runtime-tools.js'
import { resolveAllowAutoRestart, resolveProjectAllowRestart } from '../allow-restart.js'

function setup(t, { runtime = {}, allowRestart = false, isDebugging = false, portBusy = false,
  framework = 'f9', compile, launchContext } = {}) {
  const project = {
    directory: 'test-app', name: 'Test app', framework,
    url: 'http://localhost:8080/test', port: 8080, profiles: ['test'],
  }
  const definitions = new Map()
  const calls = []
  let state = { status: 'idle', active: false, ...runtime }
  let finish
  let rejectLaunch
  const launch = (action, app, options) => {
    calls.push([action, app.directory, options])
    return new Promise((resolve, reject) => {
      finish = resolve
      rejectLaunch = reject
    })
  }
  registerRunnerTools({
    effect: callback => { t.after(callback()) },
    tools: { register(definition) {
      definitions.set(definition.name, definition)
      return () => definitions.delete(definition.name)
    } },
  }, {
    runner: {
      status: () => state,
      list: () => [],
      portInUse: async () => portBusy,
      start: (app, options) => launch('start', app, options),
      restart: (app, options) => launch('restart', app, options),
      async hotCompile(app, options) {
        calls.push(['hotCompile', app.directory, options])
        return { ...state, compileState: await compile() }
      },
    },
    resolveProject: async (session, dir) => {
      assert.equal(session, 'session-id')
      assert.equal(dir, project.directory)
      return project
    },
    launchContext,
    allowRestart: async () => allowRestart,
    isDebugging: async () => isDebugging,
    checkDb: async () => ({ ok: true, latencyMs: 2 }),
  })
  const call = (name, options = {}, signal) => definitions.get('epoint_runner_' + name)
    .execute({ projectDir: project.directory, ...options }, { agent: { id: 'session-id' }, signal })
  return {
    definitions,
    call,
    calls,
    finish(nextState) { state = nextState; finish(nextState) },
    fail(error, nextState = { status: 'idle', active: false }) { state = nextState; rejectLaunch(error) },
  }
}

test('runner tools start in background and repeated prepare follows the existing launch', async t => {
  const tools = setup(t)
  const first = await tools.call('prepare', { profile: 'test' })
  assert.equal(first.action, 'started')
  assert.equal(first.status, 'starting')
  const repeat = await tools.call('prepare', { profile: 'test' })
  assert.equal(repeat.action, 'waiting')
  assert.equal(first.runId, repeat.runId)
  assert.deepEqual(tools.calls, [['start', 'test-app', { profile: 'test', syncModules: true, debugSuspend: false }]])
  assert.equal((await tools.call('status')).status, 'starting')
  tools.finish({ status: 'running', active: true, startedAt: 'now' })
  await new Promise(resolve => setImmediate(resolve))
  const status = await tools.call('status')
  assert.equal(status.status, 'running')
  assert.equal(status.url, 'http://localhost:8080/test')
  assert.equal(status.runId, first.runId)
})

test('concurrent prepare calls share one start or restart and one runId', async t => {
  for (const running of [false, true]) {
    const tools = setup(t, { runtime: running ? { status: 'running', active: true } : {}, allowRestart: true })
    const [first, second] = await Promise.all([tools.call('prepare'), tools.call('prepare')])
    assert.equal(first.action, running ? 'restarted' : 'started')
    assert.equal(second.action, 'waiting')
    assert.equal(second.runId, first.runId)
    assert.equal(tools.calls.length, 1)
    tools.finish({ status: 'running', active: true })
  }
})

test('a running instance is restarted only with its project permission', async t => {
  const runtime = { status: 'running', active: true, startedAt: 'previous' }
  const denied = setup(t, { runtime })
  const reused = await denied.call('prepare')
  assert.equal(reused.action, 'reused')
  assert.equal(reused.versionVerified, false)
  assert.match(reused.message, /未开启自动重启授权.*手动重启.*严禁手工强杀进程或翻查插件目录/)
  assert.deepEqual(denied.calls, [])

  const allowed = setup(t, { runtime, allowRestart: true })
  const result = await allowed.call('prepare')
  assert.equal(result.action, 'restarted')
  assert.equal((await allowed.call('status')).status, 'starting')
  assert.deepEqual(allowed.calls, [['restart', 'test-app', { syncModules: true, debugSuspend: false }]])
  allowed.finish({ status: 'running', active: true, startedAt: 'next' })

  const debugIdle = setup(t, { runtime: { ...runtime, debug: true }, allowRestart: true, isDebugging: false })
  const restartedDebug = await debugIdle.call('prepare')
  assert.equal(restartedDebug.action, 'restarted')
  debugIdle.finish({ status: 'running', active: true, debug: true, startedAt: 'next-debug' })

  const debuggerAttached = setup(t, { runtime: { ...runtime, debug: true }, allowRestart: true, isDebugging: true })
  const blocked = await debuggerAttached.call('prepare', { forceRestart: true })
  assert.equal(blocked.action, 'reused')
  assert.equal(blocked.versionVerified, false)
  assert.match(blocked.message, /调试器已附加/)
  assert.deepEqual(debuggerAttached.calls, [])

  const compiling = setup(t, { runtime: { ...runtime, compiling: true } })
  assert.match((await compiling.call('prepare')).message, /正在编译/)
  const reuse = await allowed.call('prepare', { forceRestart: false })
  assert.match(reuse.message, /forceRestart/)
  assert.doesNotMatch(reuse.message, /未开启/)
})

test('hot compile uses running backend options and returns only the redacted compile summary', async t => {
  const tools = setup(t, {
    runtime: { active: true, status: 'running', jrebel: true, hotloadReady: true, selectedProfile: 'test',
      logs: ['private-log'], compileState: { status: 'failed' } },
    launchContext: async () => ({ appPrefs: { javaHome: 'custom JDK' }, group: { f9: { mavenBin: 'custom Maven' } } }),
    compile: () => ({ status: 'ok', mode: 'classes', durationMs: 321, message: '编译完成 token=hidden-value',
      targets: ['private-target'] }),
  })
  const schema = tools.definitions.get('epoint_runner_hot_compile').parameters
  assert.deepEqual(schema.required, ['projectDir'])
  assert.equal(schema.properties.profile.type, 'string')
  const result = await tools.call('hot_compile')
  assert.deepEqual(tools.calls, [['hotCompile', 'test-app', {
    profile: 'test', javaHome: 'custom JDK', mavenBin: 'custom Maven', mode: 'classes',
  }]])
  assert.equal(result.ok, true)
  assert.equal(result.compileState.status, 'ok')
  assert.equal(result.compileState.durationMs, 321)
  assert.match(result.compileState.message, /编译完成 token=\[已隐藏\]/)
  assert.doesNotMatch(JSON.stringify(result), /private-|hidden-value/)
})

test('hot compile reports F10 failures and does not claim hot reload without a ready monitor', async t => {
  const opts = { framework: 'f10', runtime: { active: true, status: 'running', profile: 'test' } }
  const tools = setup(t, { ...opts, compile: () => ({
    status: 'failed', mode: 'classes', durationMs: 12, message: '失败 password=hidden-value',
  }) })
  const result = await tools.call('hot_compile', { profile: 'test' })
  assert.deepEqual(tools.calls, [['hotCompile', 'test-app', { profile: 'test', mode: 'classes' }]])
  assert.equal(result.ok, false)
  assert.equal(result.compileState.status, 'failed')
  assert.match(result.compileState.message, /失败 password=\[已隐藏\]/)
  const success = setup(t, { ...opts, compile: () => ({ status: 'ok', mode: 'classes', message: '编译完成' }) })
  assert.match((await success.call('hot_compile')).hint, /未确认.*热加载/)
  const failed = setup(t, { ...opts, compile: () => { throw new Error('编译失败 Authorization: Bearer hidden-value') } })
  await assert.rejects(() => failed.call('hot_compile'), /编译失败 Authorization: \[已隐藏\]$/)
})

test('hot compile refuses frontend, inactive, starting, compiling and unmonitored F9 instances', async t => {
  const running = { active: true, status: 'running' }
  for (const [framework, runtime, expected] of [
    ['frontend', running, /前端/],
    ['f10', { ...running, active: false }, /启动/],
    ['f9', { ...running, status: 'starting' }, /启动/],
    ['f10', { ...running, compiling: true }, /正在编译/],
    ['f9', { ...running, jrebel: false, hotloadReady: true }, /JRebel.*重启/],
    ['f9', { ...running, jrebel: true, hotloadReady: false }, /JRebel.*监控/],
  ]) {
    const tools = setup(t, { framework, runtime })
    await assert.rejects(() => tools.call('hot_compile'), expected)
    assert.deepEqual(tools.calls, [])
  }
  const tools = setup(t, { framework: 'f10', runtime: { ...running, profile: 'dev' } })
  for (const profile of [false, 'missing', 'test']) {
    await assert.rejects(() => tools.call('hot_compile', { profile }), /profile|依赖配置/)
  }
  assert.deepEqual(tools.calls, [])
})

test('a busy external port is reported with no start or stop', async t => {
  const tools = setup(t, { portBusy: true })
  const result = await tools.call('prepare')
  assert.equal(result.action, 'blocked_external_port')
  assert.equal(result.port, 8080)
  assert.deepEqual(tools.calls, [])
})

test('status limits log output and checks the DB only on request', async t => {
  const tools = setup(t, {
    runtime: { status: 'running', active: true, logs: ['older', 'ready', 'password=fake-value'] },
  })
  assert.equal((await tools.call('status')).logs, undefined)
  const status = await tools.call('status', { tailLogs: 2, checkDb: true })
  assert.deepEqual(status.logs, ['ready', 'password=[已隐藏]'])
  assert.equal(status.dbCheck.ok, true)
})

test('status errorOnly keeps Java traces across GC, redacts secrets and honors explicit zero and raw logs', async t => {
  const trace = ['ERROR save token=private', 'java.lang.IllegalStateException', '    at demo.Service.save(Service.java:12)',
    '    Suppressed: java.io.IOException: close', '        ... 1 more',
    'Caused by: java.lang.OutOfMemoryError: GC overhead limit exceeded', '    ... 2 common frames omitted']
  const logs = ['INFO before', ...trace.slice(0, 2), '[0.1s][info][gc] GC(4) Pause Young', ...trace.slice(2),
    'INFO after', '    at demo.Unrelated.run(Test.java:1)']
  const tools = setup(t, { runtime: { logs } })
  assert.equal(tools.definitions.get('epoint_runner_status').parameters.properties.errorOnly.type, 'boolean')
  const errors = ['ERROR save token=[已隐藏]', ...trace.slice(1)]
  assert.deepEqual((await tools.call('status', { errorOnly: true })).logs, errors)
  assert.deepEqual((await tools.call('status', { errorOnly: true, tailLogs: 2, waitSeconds: 1 })).logs, errors.slice(-2))
  assert.equal((await tools.call('status', { errorOnly: true, tailLogs: 0 })).logs, undefined)
  for (const args of [{}, { errorOnly: false }]) {
    assert.deepEqual((await tools.call('status', { ...args, tailLogs: 2 })).logs, logs.slice(-2))
  }
  await assert.rejects(() => tools.call('status', { errorOnly: 'true' }), /errorOnly/)
})

test('status errorOnly limits matching lines and total bytes even for oversized records', async t => {
  const logs = Array.from({ length: 210 }, (_, i) => 'ERROR ' + i)
  const tools = setup(t, { runtime: { logs } })
  assert.deepEqual((await tools.call('status', { errorOnly: true })).logs, logs.slice(-80))
  assert.deepEqual((await tools.call('status', { errorOnly: true, tailLogs: 200 })).logs, logs.slice(-200))
  logs.push(...Array(50).fill('ERROR ' + '错'.repeat(2000)), 'ERROR last')
  const result = await tools.call('status', { errorOnly: true })
  assert.equal(result.logs.at(-1), 'ERROR last')
  assert.ok(Buffer.byteLength(JSON.stringify(result.logs)) <= 16 * 1024)
  assert.equal(result.logsTruncated, true)
})

test('status waitSeconds validates arguments, returns early on ready/failed, and times out cleanly', async t => {
  const tools = setup(t)
  assert.equal(tools.definitions.get('epoint_runner_status').parameters.properties.waitSeconds.maximum, 120)
  for (const invalid of [-1, 121, 1.5, '5', true]) {
    await assert.rejects(() => tools.call('status', { waitSeconds: invalid }), /waitSeconds 必须是 0 到 120 的整数/)
  }

  const started = await tools.call('prepare')
  assert.equal(started.status, 'starting')
  const readyTimer = setTimeout(() => {
    tools.finish({ status: 'running', active: true, startedAt: 'now', logs: ['booted'] })
  }, 60)
  readyTimer.unref?.()
  const begin = Date.now()
  const ready = await tools.call('status', { waitSeconds: 120, tailLogs: 1 })
  assert.ok(Date.now() - begin < 2000)
  assert.equal(ready.status, 'running')
  assert.equal(ready.runId, started.runId)
  assert.deepEqual(ready.logs, ['booted'])

  const failTools = setup(t)
  await failTools.call('prepare')
  const failTimer = setTimeout(() => {
    failTools.fail(new Error('launch boom'))
  }, 60)
  failTimer.unref?.()
  const failedBegin = Date.now()
  const failed = await failTools.call('status', { waitSeconds: 120 })
  assert.ok(Date.now() - failedBegin < 2000)
  assert.equal(failed.status, 'failed')
  assert.equal(failed.error, 'launch boom')

  const pendingTools = setup(t)
  await pendingTools.call('prepare')
  const controller = new AbortController()
  const waiting = pendingTools.call('status', { waitSeconds: 120 }, controller.signal)
  setImmediate(() => controller.abort())
  await assert.rejects(waiting, /查询状态已取消/)
  const timedOut = await pendingTools.call('status', { waitSeconds: 1 })
  assert.equal(timedOut.status, 'starting')
  pendingTools.finish({ status: 'running', active: true, startedAt: 'later' })
})

test('allowRestart reads multi-app local.e2eApps by normalized module path', () => {
  const ws = 'C:\\Work\\Workspace'
  // 相对路径斜杠与大小写不敏感，命中 true
  assert.equal(resolveAllowAutoRestart(
    { e2eApps: { 'apps/Backend': { allowAutoRestart: true } } },
    { directory: 'c:/work/workspace/apps/backend', workspaceRoot: ws },
  ), true)
  // 命中 false 时直接返回 false，不串用其他应用
  assert.equal(resolveAllowAutoRestart(
    { e2eApps: { backend: { allowAutoRestart: false }, frontend: { allowAutoRestart: true } } },
    { directory: 'C:/Work/Workspace/backend', workspaceRoot: ws },
  ), false)
  // 完整路径不一致时仅匹配无路径前缀的纯模块名，不跨父目录串用同名模块授权
  assert.equal(resolveAllowAutoRestart(
    { e2eApps: { backend: { allowAutoRestart: true } } },
    { directory: 'C:/Work/Workspace/packages/backend', workspaceRoot: ws },
  ), true)
  assert.equal(resolveAllowAutoRestart(
    { e2eApps: { 'svc-a/web': { allowAutoRestart: true } } },
    { directory: 'C:/Work/Workspace/svc-b/web', workspaceRoot: ws },
  ), undefined)
  // 工作区根应用匹配 '.'
  assert.equal(resolveAllowAutoRestart(
    { e2eApps: { '.': { allowAutoRestart: true } } },
    { directory: 'C:\\Work\\Workspace', workspaceRoot: ws },
  ), true)
  // 未命中任何应用项时回退顶层 local.e2e
  assert.equal(resolveAllowAutoRestart(
    { e2eApps: {}, e2e: { allowAutoRestart: true } },
    { directory: 'C:/Work/Workspace/backend', workspaceRoot: ws },
  ), true)
  // 回退旧版 local.e2e；无配置时返回 undefined 以便继续查看上层
  assert.equal(resolveAllowAutoRestart({ e2e: { allowAutoRestart: true } }, { directory: 'C:/x', workspaceRoot: ws }), true)
  assert.equal(resolveAllowAutoRestart(null, { directory: 'C:/x', workspaceRoot: ws }), undefined)
})

test('allowRestart reads DEVFLOW_CONFIG_HOME project config for local.e2eApps', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-allow-restart-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const workspace = join(root, 'workspace')
  const backend = join(workspace, 'backend')
  const configHome = join(root, 'config-home')
  await Promise.all([
    mkdir(join(backend, '.devflow'), { recursive: true }),
    mkdir(join(configHome, 'projects'), { recursive: true }),
  ])
  await writeFile(join(backend, '.devflow', 'config.json'), JSON.stringify({ projectId: 'proj-1' }))
  await writeFile(join(configHome, 'projects', 'proj-1.json'), JSON.stringify({ e2eApps: { backend: { allowAutoRestart: true } } }))
  assert.equal(await resolveProjectAllowRestart(
    { directory: backend, workspaceRoot: workspace },
    { env: { DEVFLOW_CONFIG_HOME: configHome } },
  ), true)
  assert.equal(await resolveProjectAllowRestart(
    { directory: backend, workspaceRoot: workspace },
    { env: {} },
  ), false)
})

test('resolveRuntimeProject preserves workspaceRoot after refresh for allowAutoRestart hierarchy', async t => {
  const outerRoot = await mkdtemp(join(tmpdir(), 'dsh-tools-restart-'))
  t.after(() => rm(outerRoot, { recursive: true, force: true }))
  const ws = join(outerRoot, 'workspace')
  const backendDir = join(ws, 'backend')
  const launcher = join(outerRoot, 'gradle21.cmd')
  const settingsPath = join(outerRoot, 'settings.json')
  await Promise.all([
    mkdir(join(outerRoot, '.devflow'), { recursive: true }),
    mkdir(join(ws, '.devflow'), { recursive: true }),
    mkdir(join(backendDir, 'src', 'main', 'resources'), { recursive: true }),
  ])
  const port = await new Promise((resolve, reject) => {
    const probe = createServer()
    probe.once('error', reject)
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address()
      probe.close(err => (err ? reject(err) : resolve(address.port)))
    })
  })
  await Promise.all([
    writeFile(launcher, '@echo off\r\n'),
    writeFile(settingsPath, JSON.stringify({ f10: { gradleLauncher: launcher } })),
    // Unvalidated parent directory above workspace must never grant restart permission.
    writeFile(join(outerRoot, '.devflow', 'local.json'), JSON.stringify({ e2e: { allowAutoRestart: true } })),
    writeFile(join(ws, '.devflow', 'local.json'), JSON.stringify({ e2e: { allowAutoRestart: true } })),
    writeFile(join(backendDir, 'build.gradle.kts'), 'epointWebPackaging {\n  packageProfile.set("local-dev")\n}\n'),
    writeFile(join(backendDir, 'src', 'main', 'resources', 'application.properties'),
      `server.port=${port}\nserver.servlet.context-path=/epoint-web\n`),
  ])

  const definitions = new Map()
  const activeServers = new Set()
  let spawnCount = 0
  t.after(async () => {
    for (const s of activeServers) await new Promise(resolve => s.close(resolve))
  })
  apply({
    effect: callback => {
      const cleanup = callback()
      if (typeof cleanup === 'function') t.after(cleanup)
    },
    connection: { fetch: { register: () => {} } },
    sessions: { get: id => (id === 'session-id' ? { header: { cwd: ws } } : undefined) },
    workspaceRegistry: { list: () => [], get: () => undefined },
    tools: {
      register(definition) {
        definitions.set(definition.name, definition)
        return () => definitions.delete(definition.name)
      },
    },
    subprocess: {
      async spawnTerminal() {
        spawnCount++
        const output = new PassThrough()
        let exit
        const done = new Promise(resolve => { exit = resolve })
        const server = createServer(socket => socket.end())
        await new Promise((resolve, reject) => {
          server.once('error', reject)
          server.listen(port, '127.0.0.1', resolve)
        })
        activeServers.add(server)
        let closed = false
        const closeChild = async exitCode => {
          if (closed) return
          closed = true
          activeServers.delete(server)
          await new Promise(resolve => server.close(resolve))
          output.end()
          exit({ exitCode })
        }
        const timer = setTimeout(() => {
          if (!closed) output.write('Started FrameEsfApplication in 0.2 seconds\r\n')
        }, 30)
        timer.unref?.()
        return {
          output,
          done,
          exit: code => { void closeChild(code) },
          signalForeground: () => closeChild(130),
          terminate: () => closeChild(1),
        }
      },
    },
  }, {
    storePath: join(outerRoot, 'folders.json'),
    settingsPath,
    timingsPath: join(outerRoot, 'timings.json'),
  })

  const callTool = (name, args = {}) => definitions.get('epoint_runner_' + name)
    .execute({ projectDir: backendDir, ...args }, { agent: { id: 'session-id' } })

  const first = await callTool('prepare')
  assert.equal(first.action, 'started')
  const firstReady = await callTool('status', { waitSeconds: 5 })
  assert.equal(firstReady.status, 'running')
  assert.equal(spawnCount, 1)

  // Refresh in resolveRuntimeProject must keep workspaceRoot so workspace allowAutoRestart applies.
  const restarted = await callTool('prepare', { forceRestart: true })
  assert.equal(restarted.action, 'restarted')
  const secondReady = await callTool('status', { waitSeconds: 5 })
  assert.equal(secondReady.status, 'running')
  assert.equal(spawnCount, 2)

  // Module-level configuration takes precedence over workspace-level allowAutoRestart.
  await mkdir(join(backendDir, '.devflow'), { recursive: true })
  await writeFile(join(backendDir, '.devflow', 'local.json'), JSON.stringify({ e2e: { allowAutoRestart: false } }))
  const moduleDenied = await callTool('prepare', { forceRestart: true })
  assert.equal(moduleDenied.action, 'reused')
  assert.equal(spawnCount, 2)

  // Without module/workspace local.json, parent directory outside workspace is never scanned.
  await rm(join(backendDir, '.devflow'), { recursive: true, force: true })
  await rm(join(ws, '.devflow'), { recursive: true, force: true })
  const parentNotScanned = await callTool('prepare', { forceRestart: true })
  assert.equal(parentNotScanned.action, 'reused')
  assert.equal(spawnCount, 2)

  // Explicit workspace allowAutoRestart: false also refuses restart.
  await mkdir(join(ws, '.devflow'), { recursive: true })
  await writeFile(join(ws, '.devflow', 'local.json'), JSON.stringify({ e2e: { allowAutoRestart: false } }))
  const workspaceDenied = await callTool('prepare', { forceRestart: true })
  assert.equal(workspaceDenied.action, 'reused')
  assert.equal(spawnCount, 2)
})

async function freePort() {
  return new Promise((resolve, reject) => {
    const probe = createServer()
    probe.once('error', reject)
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address()
      probe.close(error => (error ? reject(error) : resolve(address.port)))
    })
  })
}

async function createF10RunnerFixture(t) {
  const outer = await mkdtemp(join(tmpdir(), 'dsh-tools-f10-'))
  t.after(() => rm(outer, { recursive: true, force: true }))
  const workspacePath = join(outer, 'dual app workspace')
  await mkdir(workspacePath, { recursive: true })
  const workspace = await realpath(workspacePath)
  const backend = join(workspace, 'backend')
  const frontend = join(workspace, 'frontend')
  const backendPort = await freePort()
  let frontendPort = await freePort()
  while (frontendPort === backendPort) frontendPort = await freePort()

  await Promise.all([
    mkdir(join(backend, 'gradle', 'package-profiles'), { recursive: true }),
    mkdir(join(backend, 'src', 'main', 'resources'), { recursive: true }),
    mkdir(join(frontend, 'src'), { recursive: true }),
  ])
  const gradleLauncher = join(outer, 'gradle-local.cmd')
  const pnpmLauncher = join(outer, 'pnpm-local.cmd')
  const settingsPath = join(outer, 'settings.json')
  await Promise.all([
    writeFile(gradleLauncher, '@echo off\r\n'),
    writeFile(pnpmLauncher, '@echo off\r\n'),
    writeFile(settingsPath, JSON.stringify({ f10: { gradleLauncher }, frontend: { pnpmBin: pnpmLauncher } })),
    writeFile(join(backend, 'build.gradle.kts'), [
      'epointWebPackaging {',
      '  packageProfile.set("local-dev")',
      '  mainClass.set("com.epoint.FrameEsfApplication")',
      '}',
    ].join('\n')),
    writeFile(join(backend, 'settings.gradle.kts'), 'rootProject.name = "backend"\n'),
    writeFile(join(backend, 'gradle', 'package-profiles', 'local-dev.gradle.kts'), ''),
    writeFile(join(backend, 'src', 'main', 'resources', 'application.properties'),
      `server.port=${backendPort}\nserver.servlet.context-path=/epoint-web\n`),
    writeFile(join(frontend, 'package.json'), JSON.stringify({
      name: 'frontend', private: true, scripts: { dev: 'vite --host' },
    })),
    writeFile(join(frontend, 'vite.config.js'), [
      'export default {',
      '  server: {',
      `    port: ${frontendPort},`,
      `    proxy: { '/api': { target: 'http://localhost:${backendPort}' } },`,
      '  },',
      '}',
    ].join('\n')),
    writeFile(join(frontend, 'src', 'config.js'), "const BASEPATH = '/';\n"),
    writeFile(join(workspace, 'pnpm-workspace.yaml'), "packages:\n  - 'frontend'\n"),
    writeFile(join(workspace, 'eui.config.json'), JSON.stringify({
      projects: { frontend: { adapter: 'frontend', path: 'frontend' } },
    })),
  ])

  const definitions = new Map()
  const activeServers = new Set()
  t.after(async () => {
    for (const server of activeServers) await new Promise(resolve => server.close(resolve))
  })
  apply({
    effect: callback => {
      const cleanup = callback()
      if (typeof cleanup === 'function') t.after(cleanup)
    },
    connection: { fetch: { register: () => {} } },
    sessions: { get: id => (id === 'session-id' ? { header: { cwd: workspace } } : undefined) },
    workspaceRegistry: { list: () => [], get: () => undefined },
    tools: {
      register(definition) {
        definitions.set(definition.name, definition)
        return () => definitions.delete(definition.name)
      },
    },
    subprocess: {
      async spawnTerminal(spec) {
        const isFrontend = spec.argv.includes('--strictPort')
        const port = isFrontend ? frontendPort : backendPort
        const output = new PassThrough()
        let exit
        const done = new Promise(resolve => { exit = resolve })
        const server = createServer(socket => socket.end())
        await new Promise((resolve, reject) => {
          server.once('error', reject)
          server.listen(port, '127.0.0.1', resolve)
        })
        activeServers.add(server)
        let closed = false
        const closeChild = async exitCode => {
          if (closed) return
          closed = true
          activeServers.delete(server)
          await new Promise(resolve => server.close(resolve))
          output.end()
          exit({ exitCode })
        }
        const timer = setTimeout(() => {
          if (closed) return
          output.write(isFrontend
            ? `  Local:   http://localhost:${frontendPort}/\r\n`
            : 'Started FrameEsfApplication in 0.2 seconds\r\n')
        }, 20)
        timer.unref?.()
        return {
          output,
          done,
          exit: code => { void closeChild(code) },
          signalForeground: () => closeChild(130),
          terminate: () => closeChild(1),
        }
      },
    },
  }, {
    storePath: join(outer, 'folders.json'),
    settingsPath,
    timingsPath: join(outer, 'timings.json'),
  })

  const call = (name, args = {}) => {
    const definition = definitions.get('epoint_runner_' + name)
    assert.ok(definition, '工具 ' + name + ' 未注册')
    return definition.execute(args, { agent: { id: 'session-id' } })
  }
  return { workspace, backend, frontend, backendPort, frontendPort, call }
}

test('lists F10 backend and frontend apps with ports, URLs, state and a split-start hint', async t => {
  const fixture = await createF10RunnerFixture(t)
  const results = [
    await fixture.call('list'),
    await fixture.call('list', { projectDir: fixture.workspace }),
  ]
  for (const result of results) {
    assert.deepEqual(result.apps.map(app => app.directory), [fixture.backend, fixture.frontend])
    const [backend, frontend] = result.apps
    assert.equal(backend.framework, 'f10')
    assert.equal(backend.groupPath, fixture.workspace)
    assert.equal(backend.port, fixture.backendPort)
    assert.equal(backend.url, `http://localhost:${fixture.backendPort}/epoint-web/`)
    assert.equal(backend.status, 'idle')
    assert.equal(backend.active, false)
    assert.equal(frontend.framework, 'frontend')
    assert.equal(frontend.groupPath, fixture.workspace)
    assert.equal(frontend.port, fixture.frontendPort)
    assert.equal(frontend.url, `http://localhost:${fixture.frontendPort}/`)
    assert.equal(frontend.status, 'idle')
    assert.equal(frontend.active, false)
    assert.equal(frontend.primaryFrontend, true)
    assert.equal(frontend.matchedBackendPort, fixture.backendPort)
    assert.match(result.hint, /epoint_runner_prepare/)
    assert.match(result.hint, /前端/)
  }
})

test('F10 backend prepare and status report the frontend companion, then stop warning once both run', async t => {
  const fixture = await createF10RunnerFixture(t)
  const prepared = await fixture.call('prepare', { projectDir: fixture.workspace })
  assert.equal(prepared.action, 'started')
  assert.equal(prepared.framework, 'f10')
  const companion = prepared.companionApps?.find(app => app.directory === fixture.frontend)
  assert.ok(companion)
  assert.equal(companion.framework, 'frontend')
  assert.equal(companion.port, fixture.frontendPort)
  assert.equal(companion.active, false)
  assert.match(prepared.hint, /前端.*epoint_runner_prepare/)

  const starting = await fixture.call('status', { projectDir: fixture.workspace })
  assert.equal(starting.status, 'starting')
  assert.ok(starting.companionApps?.some(app => app.directory === fixture.frontend && !app.active))
  assert.match(starting.hint, /前端/)

  const backendReady = await fixture.call('status', { projectDir: fixture.workspace, waitSeconds: 5 })
  assert.equal(backendReady.status, 'running')
  assert.match(backendReady.hint, /前端/)

  const frontendPrepared = await fixture.call('prepare', { projectDir: fixture.frontend })
  assert.equal(frontendPrepared.action, 'started')
  assert.equal(frontendPrepared.framework, 'frontend')
  assert.ok(frontendPrepared.companionApps?.some(app => app.directory === fixture.backend && app.active))
  assert.equal(frontendPrepared.hint, undefined)

  const frontendReady = await fixture.call('status', { projectDir: fixture.frontend, waitSeconds: 5 })
  assert.equal(frontendReady.status, 'running')
  assert.equal(frontendReady.url, `http://localhost:${fixture.frontendPort}/`)
  assert.equal(frontendReady.hint, undefined)

  const backendStatus = await fixture.call('status', { projectDir: fixture.workspace })
  assert.equal(backendStatus.status, 'running')
  assert.ok(backendStatus.companionApps?.some(app => app.directory === fixture.frontend && app.active))
  assert.equal(backendStatus.hint, undefined)

  const listed = await fixture.call('list')
  assert.ok(listed.apps.every(app => app.status === 'running' && app.active))
})

test('F10 frontend prepare and status warn while its backend companion is idle', async t => {
  const fixture = await createF10RunnerFixture(t)
  const prepared = await fixture.call('prepare', { projectDir: fixture.frontend })
  assert.equal(prepared.action, 'started')
  assert.equal(prepared.framework, 'frontend')
  const backend = prepared.companionApps?.find(app => app.directory === fixture.backend)
  assert.ok(backend)
  assert.equal(backend.active, false)
  assert.match(prepared.hint, /配套后端应用尚未启动/)

  const ready = await fixture.call('status', { projectDir: fixture.frontend, waitSeconds: 5 })
  assert.equal(ready.status, 'running')
  assert.match(ready.hint, /配套后端应用尚未启动/)
})

test('runner list rejects an application directory outside the current workspace', async t => {
  const fixture = await createF10RunnerFixture(t)
  const outside = await mkdtemp(join(tmpdir(), 'dsh-tools-outside-'))
  t.after(() => rm(outside, { recursive: true, force: true }))
  await assert.rejects(() => fixture.call('list', { projectDir: outside }), /超出当前 DSH 工作区/)
  await assert.rejects(() => fixture.call('list', { projectDir: 'relative-app' }), /绝对目录/)
})
