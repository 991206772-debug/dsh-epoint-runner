import assert from 'node:assert/strict'
import test from 'node:test'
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
  const launch = (action, app, options) => {
    calls.push([action, app.directory, options])
    return new Promise(resolve => { finish = resolve })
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
  return { call, calls, finish(nextState) { state = nextState; finish(nextState) } }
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
  const blocked = await debuggerAttached.call('prepare')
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
