import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { createRunner, createTimingsStore } from '../runner.js'
import { createStateBuilder } from '../state.js'
import { createWorkspaceManager } from '../workspace.js'

const settingsStore = { inspect: async () => ({ settings: { groups: {} }, effective: {}, resolved: {} }) }

async function workspaceFixture(t, listRuns = () => []) {
  const root = await mkdtemp(join(tmpdir(), 'state workspace '))
  t.after(() => rm(root, { recursive: true, force: true }))
  const roots = ['first', 'second'].map(id => ({ id, title: id, path: join(root, id) }))
  for (const { path } of roots) {
    await mkdir(join(path, 'src/main/resources'), { recursive: true })
    await writeFile(join(path, 'build.gradle.kts'), 'epointWebPackaging {\n  packageProfile.set("dev")\n}')
    await writeFile(join(path, 'src/main/resources/application.properties'), 'server.port=8091\n')
  }
  const ctx = {
    sessions: { get: id => id === 'local' ? { header: { cwd: roots[0].path } } : null },
    workspaceRegistry: { list: () => roots, get: id => roots.find(item => item.id === id) },
  }
  const manager = createWorkspaceManager({ ctx, storeFile: join(root, 'folders.json'), settingsStore, listRuns })
  return { manager, first: roots[0].path, second: roots[1].path }
}

test('workspace discovery caches by root, invalidates only affected roots and enforces session scope', async t => {
  const { manager, first, second } = await workspaceFixture(t)
  const { getWorkspaceProjects, invalidateCache, resolveScopedProjects, findProjectInScope } = manager
  const a = await getWorkspaceProjects(first)
  const b = await getWorkspaceProjects(second)
  assert.equal(await getWorkspaceProjects(first), a)
  invalidateCache(first)
  assert.notEqual(await getWorkspaceProjects(first), a)
  assert.equal(await getWorkspaceProjects(second), b)
  assert.notEqual(await getWorkspaceProjects(second, true), b)
  const session = await resolveScopedProjects('local', 'second')
  assert.deepEqual(session.projects.map(p => p.directory), [first])
  assert.equal((await findProjectInScope('local', null, second)).status, 404)
  assert.equal((await findProjectInScope(null, 'second', first)).status, 404)
  await assert.rejects(manager.resolveRuntimeProject('local', second), /超出/)
  await assert.rejects(manager.checkLocation({ workspaceRoot: first, directory: second }), /超出/)
  assert.equal((await resolveScopedProjects(null, null)).projects.length, 2)
  await manager.updateFolders({ action: 'remove-app', paths: [first, first + '/', first.toUpperCase()] })
  assert.deepEqual((await resolveScopedProjects(null, null)).projects.map(p => p.directory), [second])
  assert.deepEqual((await resolveScopedProjects('local')).projects.map(p => p.directory), [first])
})

test('compact state polls every project once, retries readiness for a non-selected app and keeps log cursors', async t => {
  let listening = false
  const processes = []
  const timingsStore = createTimingsStore()
  const runner = createRunner({
    timingsStore, checkLauncher: async () => {}, checkFrontendLauncher: async () => {},
    portBusy: async () => false, listening: async () => listening,
    async spawnTerminal() {
      const output = new PassThrough()
      processes.push(output)
      const { promise: done, resolve } = Promise.withResolvers()
      const stop = async () => { output.end(); resolve({ exitCode: 0 }) }
      return { output, done, signalForeground: stop, terminate: stop }
    },
  })
  t.after(() => runner.dispose())
  const { manager, first, second } = await workspaceFixture(t, runner.list)
  const [firstApp] = await manager.getWorkspaceProjects(first)
  const [secondApp] = await manager.getWorkspaceProjects(second)
  const a = { ...firstApp, frontend: { directory: join(first, 'ui'), name: 'ui', port: 5173 } }
  const b = { ...secondApp, port: 8092 }
  await runner.start(a)
  await runner.startFrontend(a)
  await runner.start(b)
  const calls = []
  const count = key => (...args) => {
    calls.push([key, args[0]])
    return runner[key](...args)
  }
  const buildState = createStateBuilder({
    async resolveScopedProjects(...args) {
      const scope = await manager.resolveScopedProjects(...args)
      return { ...scope, projects: [{ ...scope.projects[0], ...a }, { ...scope.projects[1], ...b }] }
    },
    settingsStore, timingsStore,
    runner: { ...runner, status: count('status'), statusFrontend: count('statusFrontend') },
    debuggerManager: { summary: () => ({ connected: false }) },
    systemMonitor: { sampleMetrics: () => ({ cpuPercent: 11 }) },
    appPrefsStore: { getScoped: async () => ({}) },
  })
  const query = new URLSearchParams({ project: first, logCursor: '', frontendLogCursor: '' })
  const full = await buildState(query)
  assert.equal(full.selected, first)
  assert.equal(full.projects.length, 2)
  assert.equal(full.projects[0].runtime.logs, undefined)
  assert.equal(calls.length, 3)
  query.set('mode', 'compact')
  query.set('catalogVersion', full.catalogVersion)
  query.set('logCursor', full.runtime.logCursor)
  query.set('frontendLogCursor', full.frontendRuntime.logCursor)
  processes[0].write('backend delta\n')
  processes[1].write('frontend delta\n')
  processes[2].write('Started FrameEsfApplication in 1 second\n')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(runner.list().find(run => run.directory === second).status, 'starting')
  listening = true
  calls.length = 0
  const compact = await buildState(query)
  assert.equal(compact.compact, true)
  assert.equal(compact.catalogVersion, full.catalogVersion)
  assert.deepEqual(calls, [['status', first], ['statusFrontend', first], ['status', second]])
  assert.deepEqual(compact.runtime.logs, ['backend delta'])
  assert.deepEqual(compact.frontendRuntime.logs, ['frontend delta'])
  assert.equal(compact.runtime.logKeep, full.runtime.logs.length)
  assert.notEqual(compact.runtime.logCursor, full.runtime.logCursor)
  assert.equal(compact.projectSummaries[first].runtime.logs, undefined)
  assert.equal(compact.projectSummaries[first].frontendRuntime.logCursor, undefined)
  assert.equal(compact.systemMetrics.cpuPercent, 11)
  assert.equal(compact.debugSummary.connected, false)
  assert.equal(compact.activeRuns.length, 3)
  for (const key of ['projects', 'folders', 'workspaces', 'hiddenFolders', 'hiddenApps', 'envSummary', 'groupSettings', 'appPrefs', 'configFilesMap']) {
    assert.equal(Object.hasOwn(compact, key), false, key)
  }
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(runner.list().find(run => run.directory === second).status, 'running')
  assert.equal(timingsStore.get(second).runCount, 1)
  const next = await buildState(query)
  assert.equal(next.projectSummaries[second].runtime.status, 'running')
  const folder = next.folderActivity.find(item => item.path === second)
  assert.equal(folder.activeCount, 1)
  assert.ok(folder.events.some(event => event.appDir === second && event.text.includes('已就绪')))
  const bytes = data => Buffer.byteLength(JSON.stringify(data))
  const baseline = await buildState(new URLSearchParams({ ...Object.fromEntries(query), mode: 'full' }))
  t.diagnostic('state bytes, full ' + bytes(baseline) + ', compact ' + bytes(next))
  assert.ok(bytes(next) < bytes(baseline) * 0.8)
  query.set('project', second)
  const switched = await buildState(query)
  assert.equal(switched.compact, true)
  assert.equal(switched.selected, second)
  assert.equal(switched.frontendRuntime, null)
  assert.equal(switched.runtime.logKeep, 0)
  assert.equal(switched.runtime.logs.at(-1), 'Started FrameEsfApplication in 1 second')
})
