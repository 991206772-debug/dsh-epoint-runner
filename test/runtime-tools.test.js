import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { once } from 'node:events'
import { createServer } from 'node:net'
import { PassThrough } from 'node:stream'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createAppPrefsStore } from '../app-prefs.js'
import { createSettingsStore, groupKey } from '../settings.js'
import { registerRunnerTools } from '../runtime-tools.js'
import { apply as applyPlugin } from '../index.js'

const apply = (ctx, options) => applyPlugin(ctx, { ...options, runnerFactory: ({ local }) => local })

async function setup(t, framework, prefs, busy = false) {
  const root = await mkdtemp(join(tmpdir(), 'runner mcp-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const directory = join(root, 'app')
  const filePath = join(root, 'app-prefs.json')
  const project = { framework, directory, groupPath: root, port: 8080, url: 'http://localhost:8080/svc/', basePath: '/svc/', profiles: ['qa', 'dev'] }
  await createAppPrefsStore({ filePath, validate: false }).patch(directory, prefs, { project })
  const store = createAppPrefsStore({ filePath })
  const settings = createSettingsStore({ filePath: join(root, 'settings.json'), env: {} })
  await settings.saveGroup(root, { f9: { moduleSyncMode: 'parallel', jvmMemoryOptions: '-Xmx1g' } }, { validate: false })
  const ports = [], calls = []
  let prepare
  const ctx = { effect: fn => fn(), tools: { register: def => {
    if (def.name === 'epoint_runner_prepare') prepare = def.execute
  } } }
  registerRunnerTools(ctx, {
    resolveProject: async () => project,
    launchContext: async () => ({
      appPrefs: await store.get(directory), group: (await settings.load()).groups[groupKey(root)],
    }),
    runner: {
      list: () => [{ directory, active: false, port: 8080, url: project.url }], status: () => ({ status: 'idle', active: false }),
      portInUse: async port => { ports.push(port); return busy },
      start: (app, opts) => calls.push({ app, opts }),
    },
  })
  return { ports, calls, call: args => prepare({ projectDir: directory, ...args }, { agent: { id: 'session' } }) }
}

test('并发 MCP prepare 从磁盘继承工具链与组配置，共享一个启动且不挂起', async t => {
  const { calls, call } = await setup(t, 'f9', {
    debugEnabled: true, debugPort: 5123, customDebugPort: true, syncModules: false, startupProfile: 'qa',
    javaHome: 'app JDK', jrebel: false, jvmMemoryOptions: '', customVisitPath: '/ui',
  })
  const results = await Promise.all([call(), call()])
  assert.deepEqual(results.map(result => result.action).sort(), ['started', 'waiting'])
  assert.equal(results[0].runId, results[1].runId)
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0].opts, { profile: 'qa', syncModules: false, debug: true, debugPort: 5123, autoDebugPort: false,
    debugSuspend: false, javaHome: 'app JDK', jrebel: false, jvmMemoryOptions: '', moduleSyncMode: 'parallel' })
  assert.equal(calls[0].app.url, 'http://localhost:8080/svc/')
  assert.equal(results[0].url, 'http://localhost:8080/svc/')
})

test('MCP 前端预检、返回地址和实际启动端口一致，占用时拒绝启动', async t => {
  for (const busy of [false, true]) {
    const { call, calls, ports } = await setup(t, 'frontend', { customFrontendPort: true, frontendPort: 3010, customVisitPath: '/ui' }, busy)
    const result = await call()
    assert.deepEqual(ports, [3010])
    assert.equal(result.port, 3010)
    assert.equal(result.url, 'http://localhost:3010/svc/')
    assert.equal(result.action, busy ? 'blocked_external_port' : 'started')
    assert.equal(calls.length, busy ? 0 : 1)
    if (!busy) assert.deepEqual(calls[0].opts, { port: 3010 })
  }
})

test('插件重新加载后，单应用、MCP 和文件夹从同一个文件生成 Maven 启动参数', async t => {
  const root = await mkdtemp(join(tmpdir(), 'runner reload-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const directory = join(root, 'epoint-web')
  const javaHome = join(root, 'sample JDK')
  const mavenBin = join(root, 'sample Maven', 'mvn.cmd')
  const appPrefsPath = join(root, 'prefs', 'app-prefs.json')
  const server = createServer().listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address()
  await new Promise(resolve => server.close(resolve))
  await mkdir(directory)
  await mkdir(join(javaHome, 'bin'), { recursive: true })
  await mkdir(join(root, 'sample Maven'))
  await writeFile(join(javaHome, 'bin', 'java.exe'), '')
  await writeFile(join(javaHome, 'release'), 'JAVA_VERSION="1.8.0_402"')
  await writeFile(mavenBin, '')
  await writeFile(join(directory, 'pom.xml'), '<project><artifactId>epoint-web</artifactId><packaging>war</packaging>'
    + '<properties><maven.tomcat.port>' + port + '</maven.tomcat.port></properties>'
    + '<profiles><profile><id>qa</id></profile></profiles>'
    + '<build><plugins><plugin><artifactId>tomcat7-maven-plugin</artifactId></plugin></plugins></build></project>')
  const oldOpts = process.env.MAVEN_OPTS
  process.env.MAVEN_OPTS = '-Xms128m -Xmx512m'
  t.after(() => {
    if (oldOpts === undefined) delete process.env.MAVEN_OPTS
    else process.env.MAVEN_OPTS = oldOpts
  })
  function plugin() {
    const routes = new Map(), tools = new Map(), launches = []
    const workspace = { id: 'suite', path: root, title: 'suite' }
    apply({
      effect(callback) { const cleanup = callback(); if (typeof cleanup === 'function') t.after(cleanup) },
      sessions: { get: () => ({ header: { cwd: root } }) },
      workspaceRegistry: { list: () => [workspace], get: () => workspace },
      connection: { fetch: { register(route) { routes.set(route.path, route.fetch) } } },
      tools: { register(tool) { tools.set(tool.name, tool.execute) } },
      subprocess: { async spawnTerminal(spec) {
        launches.push(spec)
        const output = new PassThrough()
        output.end()
        return { output, done: Promise.resolve({ exitCode: 0 }) }
      } },
    }, { env: {}, storePath: join(root, 'folders.json'), settingsPath: join(root, 'settings.json'),
      timingsPath: join(root, 'timings.json'), appPrefsPath })
    const post = async (path, body) => {
      const response = await routes.get('/api/f10-runner/' + path)(new Request('http://localhost/' + path, {
        method: 'POST', headers: { 'X-F10-Action': '1' }, body: JSON.stringify({ session: 'session', ...body }),
      }))
      const data = await response.json()
      assert.equal(response.status, 200, data.error)
      return data
    }
    return { post, launches, prepare: () => tools.get('epoint_runner_prepare')({ projectDir: directory }, { agent: { id: 'session' } }) }
  }
  const save = plugin()
  await save.post('app-prefs', { directory, expectedRevision: 0, patch: {
    javaHome, mavenBin, startupProfile: 'qa', syncModules: false, jvmMemoryOptions: '-Xmx768m', debugEnabled: false,
  } })
  for (const action of ['start', 'prepare', 'start-folder']) {
    const instance = plugin()
    if (action === 'prepare') assert.equal((await instance.prepare()).action, 'started')
    else if (action === 'start') await instance.post('action', { action, project: directory })
    else await instance.post('action', { action, folderPath: root })
    for (let i = 0; i < 100 && !instance.launches.length; i++) await new Promise(resolve => setTimeout(resolve, 10))
    assert.equal(instance.launches.length, 1, action)
    const [{ argv, env }] = instance.launches
    assert.equal(env.JAVA_HOME, javaHome)
    assert.match(env.MAVEN_OPTS, /-Xmx768m/)
    for (const arg of [mavenBin, '-Pqa', 'tomcat7:run']) assert.ok(argv.includes(arg), arg)
  }
})
