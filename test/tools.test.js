import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { apply } from '../index.js'
import { registerRunnerTools } from '../runtime-tools.js'

function setup(t, { runtime = {}, allowRestart = false, isDebugging = false, portBusy = false } = {}) {
  const project = {
    directory: 'test-app', name: 'Test app', framework: 'f9',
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
    },
    resolveProject: async (session, dir) => {
      assert.equal(session, 'session-id')
      assert.equal(dir, project.directory)
      return project
    },
    allowRestart: async () => allowRestart,
    isDebugging: async () => isDebugging,
    checkDb: async () => ({ ok: true, latencyMs: 2 }),
  })
  const call = (name, options = {}) => definitions.get('epoint_runner_' + name)
    .execute({ projectDir: project.directory, ...options }, { agent: { id: 'session-id' } })
  return {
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
  assert.deepEqual(tools.calls, [['start', 'test-app', { profile: 'test', syncModules: true }]])
  assert.equal((await tools.call('status')).status, 'starting')
  tools.finish({ status: 'running', active: true, startedAt: 'now' })
  await new Promise(resolve => setImmediate(resolve))
  const status = await tools.call('status')
  assert.equal(status.status, 'running')
  assert.equal(status.url, 'http://localhost:8080/test')
  assert.equal(status.runId, first.runId)
})

test('a running instance is restarted only with its project permission', async t => {
  const runtime = { status: 'running', active: true, startedAt: 'previous' }
  const denied = setup(t, { runtime })
  const reused = await denied.call('prepare')
  assert.equal(reused.action, 'reused')
  assert.equal(reused.versionVerified, false)
  assert.deepEqual(denied.calls, [])

  const allowed = setup(t, { runtime, allowRestart: true })
  const result = await allowed.call('prepare')
  assert.equal(result.action, 'restarted')
  assert.equal((await allowed.call('status')).status, 'starting')
  assert.deepEqual(allowed.calls, [['restart', 'test-app', { syncModules: true }]])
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

test('status waitSeconds validates arguments, returns early on ready/failed, and times out cleanly', async t => {
  const tools = setup(t)
  for (const invalid of [-1, 31, 1.5, '5', true]) {
    await assert.rejects(() => tools.call('status', { waitSeconds: invalid }), /waitSeconds 必须是 0 到 30 的整数/)
  }

  const started = await tools.call('prepare')
  assert.equal(started.status, 'starting')
  const readyTimer = setTimeout(() => {
    tools.finish({ status: 'running', active: true, startedAt: 'now', logs: ['booted'] })
  }, 60)
  readyTimer.unref?.()
  const begin = Date.now()
  const ready = await tools.call('status', { waitSeconds: 5, tailLogs: 1 })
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
  const failed = await failTools.call('status', { waitSeconds: 5 })
  assert.ok(Date.now() - failedBegin < 2000)
  assert.equal(failed.status, 'failed')
  assert.equal(failed.error, 'launch boom')

  const pendingTools = setup(t)
  await pendingTools.call('prepare')
  const timedOut = await pendingTools.call('status', { waitSeconds: 1 })
  assert.equal(timedOut.status, 'starting')
  pendingTools.finish({ status: 'running', active: true, startedAt: 'later' })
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
