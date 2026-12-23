import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { PassThrough } from 'node:stream'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { apply as applyPlugin } from '../index.js'

const apply = (ctx, options) => applyPlugin(ctx, { ...options, runnerFactory: ({ local }) => local })

async function setup(t, extraWorkspaces = [], options = {}) {
  const project = await mkdtemp(join(tmpdir(), 'dsh-f10-api-'))
  t.after(() => rm(project, { recursive: true, force: true }))
  await mkdir(join(project, 'src', 'main', 'resources'), { recursive: true })
  await writeFile(join(project, 'build.gradle.kts'), 'epointWebPackaging {\n  packageProfile.set("local-dev")\n}\n')
  await writeFile(join(project, 'src', 'main', 'resources', 'application.properties'), 'server.port=8380\nserver.servlet.context-path=/epoint-web\n')
  await writeFile(join(project, 'src', 'main', 'resources', 'jdbc.properties'), 'url=jdbc:mysql://127.0.0.1:3306/f10\nusername=root\npassword=secret-val\n')
  const workspace = { id: 'workspace-id', title: 'F10 开发', path: project }
  const allWorkspaces = [workspace, ...extraWorkspaces]
  const routes = new Map()
  apply({
    effect: callback => callback(),
    connection: {
      fetch: {
        register: route => {
          if (routes.has(route.path)) {
            throw new Error(`connection: exact Fetch route ${JSON.stringify(route.path)} is already registered`)
          }
          routes.set(route.path, { methods: new Set(route.methods), fetch: route.fetch })
        },
      },
    },
    sessions: { get: id => id === 'session-id' ? { header: { cwd: project } } : undefined },
    workspaceRegistry: { list: () => allWorkspaces, get: id => allWorkspaces.find(w => w.id === id) },
    subprocess: { spawnTerminal() { assert.fail('This request must not spawn a process') } },
  }, { storePath: join(project, 'folders.json'), ...options })
  const dispatch = (path, method) => request => {
    const entry = routes.get(path)
    if (!entry || !entry.methods.has(method)) return Promise.resolve(new Response('not found', { status: 404 }))
    return entry.fetch(request)
  }
  return { project, workspace, routes, dispatch }
}

test('F10 workspace components are folders, while declared portals and unrelated Vite apps stay runnable', async t => {
  const root = await mkdtemp(join(tmpdir(), 'f10 suite-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const backend = join(root, 'server')
  const component = join(root, 'orders', 'widgets')
  const { dispatch } = await setup(t, [
    { id: 'widgets', title: 'widgets', path: component },
    { id: 'suite', title: 'suite', path: root },
  ])
  await mkdir(backend)
  await writeFile(join(backend, 'build.gradle.kts'), 'epointWebPackaging {}')
  await writeFile(join(backend, 'settings.gradle.kts'), 'includeBuildIfExists("../orders")')
  await writeFile(join(root, 'pnpm-workspace.yaml'), 'packages:\n  - shell\n  - orders/*\n  - other\n')
  await writeFile(join(root, 'eui.config.json'), JSON.stringify({ projects: {
    frontend: { path: 'shell', adapter: 'frontend' },
    portal: { path: 'orders/site', adapter: 'frontend' },
  } }))
  for (const name of ['shell', 'orders/widgets', 'orders/site', 'other']) {
    await mkdir(join(root, name), { recursive: true })
    await writeFile(join(root, name, 'package.json'), JSON.stringify({
      name: '@suite/' + name.split('/').pop(), scripts: { dev: 'vite' },
      dependencies: name === 'shell' ? { '@suite/widgets': 'workspace:*', '@suite/site': 'workspace:*', '@suite/other': '^1.0.0' } : {},
    }))
  }
  await writeFile(join(root, 'orders', 'settings.gradle.kts'), 'rootProject.name = "orders"')
  const state = dispatch('/api/f10-runner/state', 'GET')
  const { projects, folders } = await (await state(new Request('http://localhost/api/f10-runner/state?workspace=suite'))).json()
  assert.deepEqual(projects.map(p => p.name).sort(), ['other', 'server', 'shell', 'site'])
  assert.equal(folders[0].appDirs.length, 4)
  assert.equal(projects.find(p => p.name === 'server').hotload.includedBuilds[0].name, 'orders')
  assert.deepEqual(projects.find(p => p.name === 'shell').f10Frontend, {
    primary: true, modules: [{ name: 'widgets', directory: component }],
  })
  assert.equal(projects.find(p => p.name === 'site').f10Frontend.primary, false)
  const action = dispatch('/api/f10-runner/action', 'POST')
  const response = await action(new Request('http://localhost/api/f10-runner/action', {
    method: 'POST', headers: { 'X-F10-Action': '1' },
    body: JSON.stringify({ workspace: 'suite', project: component, action: 'start' }),
  }))
  assert.equal(response.status, 404)
  const all = await (await state(new Request('http://localhost/api/f10-runner/state'))).json()
  assert.ok(!all.projects.some(p => p.directory === component), 'overlapping workspaces must not re-add a module as an app')
})

test('standalone sidebar can select a registered workspace without a chat session', async t => {
  const { workspace, dispatch } = await setup(t)
  const state = dispatch('/api/f10-runner/state', 'GET')
  const empty = await state(new Request('http://localhost/api/f10-runner/state'))
  const emptyBody = await empty.json()
  assert.deepEqual(emptyBody.workspaces, [workspace])
  assert.equal(emptyBody.projects.length, 1)
  assert.doesNotMatch(JSON.stringify(emptyBody), /secret-val/)
  const selected = await state(new Request('http://localhost/api/f10-runner/state?workspace=workspace-id'))
  const selectedBody = await selected.json()
  assert.equal(selectedBody.projects.length, 1)
  assert.equal(selectedBody.runtime.status, 'idle')
})

test('compact state refreshes the full scoped catalog after settings, preferences, config and visibility edits', async t => {
  const { project, dispatch } = await setup(t, [], { env: {} })
  const workspace = 'workspace-id'
  const state = async params => {
    const request = new Request('http://localhost/?' + new URLSearchParams({ workspace, ...params }))
    const res = await dispatch('/api/f10-runner/state', 'GET')(request)
    assert.equal(res.status, 200)
    return res.json()
  }
  const full = await state()
  assert.match(full.catalogVersion, /^[0-9a-f]{32}$/)
  for (const key of ['workspaces', 'folders', 'hiddenFolders', 'hiddenApps', 'projects', 'selected', 'runtime',
    'debugSummary', 'frontendRuntime', 'activeRuns', 'systemMetrics', 'envSummary', 'groupSettings', 'appPrefs', 'configFilesMap']) {
    assert.ok(Object.hasOwn(full, key), key)
  }
  assert.equal((await state({ catalogVersion: full.catalogVersion })).projects[0].directory, project)
  const first = await state({ mode: 'compact' })
  assert.equal(first.compact, false)
  assert.equal(first.catalogVersion, full.catalogVersion)
  assert.deepEqual(first.projects, full.projects)
  const poll = { mode: 'compact', catalogVersion: first.catalogVersion }
  assert.equal((await state(poll)).compact, true)
  assert.equal((await state({ ...poll, session: 'session-id' })).compact, false)
  async function edit(path, body) {
    const res = await dispatch('/api/f10-runner/' + path, 'POST')(new Request('http://localhost/', {
      method: 'POST', headers: { 'X-F10-Action': '1' }, body: JSON.stringify({ workspace, ...body }),
    }))
    assert.equal(res.status, 200, await res.text())
    const next = await state(poll)
    assert.equal(next.compact, false, path)
    assert.notEqual(next.catalogVersion, poll.catalogVersion, path)
    assert.ok(next.configFilesMap && next.projects && next.folders)
    poll.catalogVersion = next.catalogVersion
    assert.equal((await state(poll)).compact, true, path)
    return next
  }
  assert.equal((await edit('settings', { defaults: { debugPort: 5123 } })).envSummary.defaultDebugPort, 5123)
  const group = await edit('group-settings', { folderPath: project, startup: { stages: [[project]] } })
  assert.deepEqual(Object.values(group.groupSettings)[0].startup.stages, [[project]])
  const prefs = await edit('app-prefs', { directory: project, patch: { debugEnabled: false }, expectedRevision: 0 })
  assert.equal(prefs.appPrefs[project].debugEnabled, false)
  assert.equal((await edit('config', { project, application: { port: '8499' } })).projects[0].port, 8499)
  const configured = await edit('config', { project, mode: 'raw', file: 'rabbitmq.properties', content: 'queue=orders' })
  assert.doesNotMatch(JSON.stringify(configured), /queue=orders/)
  const beforeHide = poll.catalogVersion
  const hidden = await edit('folders', { action: 'remove-app', path: project })
  assert.equal(hidden.hiddenApps[0].path, project)
  assert.equal(hidden.selected, null)
  assert.deepEqual(hidden.appPrefs, {})
  const restored = await edit('folders', { action: 'restore-app', path: project })
  assert.equal(restored.projects[0].directory, project)
  assert.equal(restored.catalogVersion, beforeHide)
  assert.equal((await edit('folders', { action: 'remove', path: project })).hiddenFolders[0].path, project)
  assert.equal((await edit('folders', { action: 'restore', path: project })).selected, project)
})

test('a local application.properties edit invalidates a warm compact snapshot on the next poll', async t => {
  const { project, dispatch } = await setup(t, [], { env: {} })
  const state = async version => (await dispatch('/api/f10-runner/state', 'GET')(
    new Request('http://localhost/?workspace=workspace-id&mode=compact&catalogVersion=' + version))).json()
  const snapshot = await state('')
  assert.equal((await state(snapshot.catalogVersion)).compact, true)
  await writeFile(join(project, 'src/main/resources/application.properties'), 'server.port=8319\n')
  const changed = await state(snapshot.catalogVersion)
  assert.equal(changed.compact, false)
  assert.equal(changed.projects[0].port, 8319)
  assert.notEqual(changed.catalogVersion, snapshot.catalogVersion)
  assert.equal((await state(changed.catalogVersion)).compact, true)
})

test('session lookup stays scoped and action rejects a missing user-action header', async t => {
  const { dispatch } = await setup(t)
  const state = dispatch('/api/f10-runner/state', 'GET')
  const scoped = await state(new Request('http://localhost/api/f10-runner/state?session=session-id'))
  assert.equal((await scoped.json()).projects.length, 1)
  const unknown = await state(new Request('http://localhost/api/f10-runner/state?session=unknown&workspace=workspace-id'))
  assert.equal(unknown.status, 404)
  const action = dispatch('/api/f10-runner/action', 'POST')
  const blocked = await action(new Request('http://localhost/api/f10-runner/action', { method: 'POST' }))
  assert.equal(blocked.status, 403)
})

test('应用偏好接口校验范围、版本及迁移，状态与导入响应均按工作区过滤', async t => {
  const other = await mkdtemp(join(tmpdir(), 'runner other-'))
  t.after(() => rm(other, { recursive: true, force: true }))
  await writeFile(join(other, 'pom.xml'), '<project><artifactId>epoint-web</artifactId><packaging>war</packaging>'
    + '<properties><maven.tomcat.port>8090</maven.tomcat.port></properties>'
    + '<build><plugins><plugin><artifactId>tomcat7-maven-plugin</artifactId></plugin></plugins></build></project>')
  const filePath = join(other, 'isolated', 'app-prefs.json')
  const { project, dispatch } = await setup(t, [{ id: 'other', path: other, title: 'other' }], { env: {}, appPrefsPath: filePath })
  const post = (body, suffix = '', auth = true) => {
    const path = '/api/f10-runner/app-prefs' + suffix
    return dispatch(path, 'POST')(new Request('http://localhost' + path, {
      method: 'POST', headers: auth ? { 'X-F10-Action': '1' } : {}, body: JSON.stringify({ workspace: 'workspace-id', ...body }),
    }))
  }
  const state = async workspace => (await dispatch('/api/f10-runner/state', 'GET')(
    new Request('http://localhost/api/f10-runner/state?workspace=' + workspace))).json()
  for (const route of ['', '/import']) assert.equal((await post({}, route, false)).status, 403)
  assert.equal((await post({ directory: other, patch: { debugEnabled: true } })).status, 404)
  for (const patch of [{ debugPort: 0 }, { startupProfile: 'unknown' }, { profile: 'unknown' }, { jrebel: true }, { customVisitPath: 'javascript:alert(1)' }]) {
    assert.equal((await post({ directory: project, patch })).status, 400)
  }
  for (const patch of [{ moduleSyncMode: 'bad' }, { jvmMemoryOptions: '-Dunsafe' }, { mavenBin: 'missing\nfile' }]) {
    const res = await post({ workspace: 'other', directory: other, patch })
    assert.equal(res.status, 400, await res.text())
  }
  const save = { workspace: 'other', directory: other, patch: { syncModules: false, jvmMemoryOptions: '' }, expectedRevision: 0 }
  const saved = await post(save)
  const record = await saved.json()
  assert.equal(saved.status, 200, record.error)
  assert.equal(record.revision, 1)
  assert.equal((await post(save)).status, 409)
  assert.deepEqual((await state('workspace-id')).appPrefs, {})
  assert.deepEqual((await state('other')).appPrefs, { [other]: record.prefs })
  const mavenBin = join(project, 'mvn.cmd')
  const mavenSettings = join(project, 'settings.xml')
  await writeFile(mavenBin, '')
  await writeFile(mavenSettings, '')
  const payload = { projectPrefs: { [project]: { debugEnabled: false, customVisitPath: 'home', debugPort: 70000 },
    [other]: { syncModules: true }, unseen: { debugEnabled: true } }, f9Defaults: { mavenBin, javaHome: join(project, 'missing') } }
  const result = await (await post(payload, '/import')).json()
  assert.deepEqual(result.imported, [project])
  assert.deepEqual(result.skipped, [other, 'unseen'])
  assert.deepEqual(result.errors.map(e => e.field), ['debugPort', 'javaHome'])
  assert.deepEqual(Object.keys(result.appPrefs), [project])
  assert.equal(result.appPrefs[project].customVisitPath, '/home')
  assert.equal(result.appPrefs[project].debugEnabled, false)
  payload.f9Defaults = { mavenBin: mavenSettings, mavenSettings }
  assert.deepEqual((await (await post(payload, '/import')).json()).imported, [])
  const settings = JSON.parse(await readFile(join(project, 'settings.json')))
  assert.equal(settings.f9.mavenBin, mavenBin)
  assert.equal(settings.f9.mavenSettings, mavenSettings)
  assert.equal(settings.f9.javaHome, '')
  assert.equal(Object.keys(JSON.parse(await readFile(filePath)).apps).length, 2)
  assert.equal((await state('other')).appPrefs[other].syncModules, false)
})

test('config GET/POST, check-db and clear-logs work within workspace scope', async t => {
  const { project, dispatch } = await setup(t)
  const getConfig = dispatch('/api/f10-runner/config', 'GET')
  const postConfig = dispatch('/api/f10-runner/config', 'POST')
  const checkDb = dispatch('/api/f10-runner/check-db', 'POST')
  const postAction = dispatch('/api/f10-runner/action', 'POST')

  const cfgRes = await getConfig(new Request(`http://localhost/api/f10-runner/config?workspace=workspace-id&project=${encodeURIComponent(project)}`))
  const cfgBody = await cfgRes.json()
  assert.equal(cfgBody.jdbc.username, 'root')
  assert.equal(cfgBody.application.port, '8380')

  const blockedSave = await postConfig(new Request('http://localhost/api/f10-runner/config', { method: 'POST', body: '{}' }))
  assert.equal(blockedSave.status, 403)

  const saveRes = await postConfig(new Request('http://localhost/api/f10-runner/config', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-F10-Action': '1' },
    body: JSON.stringify({
      workspace: 'workspace-id',
      project,
      jdbc: { url: 'jdbc:mysql://127.0.0.1:3306/f10_new', password: 'pw2' },
      application: { port: '8388', contextPath: '/epoint-web' },
    }),
  }))
  assert.equal(saveRes.status, 200)
  const savedBody = await saveRes.json()
  assert.equal(savedBody.project.port, 8388)
  assert.deepEqual(savedBody.writtenFiles, ['src/main/resources/jdbc.properties', 'src/main/resources/application.properties'])
  const jdbcFile = await readFile(join(project, 'src', 'main', 'resources', 'jdbc.properties'), 'utf8')
  assert.match(jdbcFile, /url=jdbc:mysql:\/\/127\.0\.0\.1:3306\/f10_new/)

  const rawForbidden = await postConfig(new Request('http://localhost/api/f10-runner/config', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-F10-Action': '1' },
    body: JSON.stringify({ mode: 'raw', workspace: 'workspace-id', project, file: '../evil', content: 'x' }),
  }))
  assert.equal(rawForbidden.status, 400)

  const tcp = createServer(s => s.end())
  await new Promise(resolve => tcp.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => tcp.close(resolve)))
  const dbRes = await checkDb(new Request('http://localhost/api/f10-runner/check-db', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-F10-Action': '1' },
    body: JSON.stringify({ workspace: 'workspace-id', project, url: `jdbc:mysql://127.0.0.1:${tcp.address().port}/f10` }),
  }))
  assert.equal((await dbRes.json()).ok, true)

  const clearRes = await postAction(new Request('http://localhost/api/f10-runner/action', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-F10-Action': '1' },
    body: JSON.stringify({ action: 'clear-logs', target: 'backend', workspace: 'workspace-id', project }),
  }))
  assert.equal(clearRes.status, 200)

  const blockedCompile = await postAction(new Request('http://localhost/api/f10-runner/action', {
    method: 'POST',
    body: JSON.stringify({ action: 'hot-compile', workspace: 'workspace-id', project }),
  }))
  assert.equal(blockedCompile.status, 403)

  const jarNoWatch = await postAction(new Request('http://localhost/api/f10-runner/action', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-F10-Action': '1' },
    body: JSON.stringify({ action: 'hot-deploy-jar', workspace: 'workspace-id', project }),
  }))
  assert.equal(jarNoWatch.status, 400)

  const blockedInstall = await postAction(new Request('http://localhost/api/f10-runner/action', {
    method: 'POST',
    body: JSON.stringify({ action: 'install', target: 'frontend', workspace: 'workspace-id', project }),
  }))
  assert.equal(blockedInstall.status, 403)
})

test('adds an F9 WAR with inherited Tomcat and saves overrides in its child POM', async t => {
  const { project, dispatch } = await setup(t)
  const parentDir = join(project, 'maven parent')
  const web = join(parentDir, 'web')
  const parentPom = join(parentDir, 'pom.xml')
  const parent = '<project><groupId>com.epoint.test</groupId><artifactId>web-parent</artifactId>'
    + '<version>1</version><packaging>pom</packaging><build><plugins><plugin>'
    + '<groupId>org.apache.tomcat.maven</groupId><artifactId>tomcat7-maven-plugin</artifactId>'
    + '<configuration><port>8182</port><path>/before</path></configuration>'
    + '</plugin></plugins></build></project>'
  await mkdir(web, { recursive: true })
  await writeFile(parentPom, parent)
  await writeFile(join(web, 'pom.xml'), '<project><parent><groupId>com.epoint.test</groupId>'
    + '<artifactId>web-parent</artifactId><version>1</version></parent>'
    + '<artifactId>inherited-web</artifactId><packaging>war</packaging></project>')
  const post = (route, data) => dispatch('/api/f10-runner/' + route, 'POST')(new Request('http://localhost/api/f10-runner/' + route, {
    method: 'POST', headers: { 'X-F10-Action': '1', 'Content-Type': 'application/json' }, body: JSON.stringify(data),
  }))

  const added = await post('folders', { action: 'add', path: web })
  assert.equal(added.status, 200)
  const { folderPath, appCount } = await added.json()
  assert.equal(appCount, 1)
  const saved = await post('config', { project: folderPath, application: { port: '8183', contextPath: '/after' } })
  assert.equal(saved.status, 200)
  assert.equal((await saved.json()).project.url, 'http://localhost:8183/after/')
  assert.equal(await readFile(parentPom, 'utf8'), parent)
})

test('discovers F9 via API, updates pom.xml, and accepts authorized one-time dependency refresh', async t => {
  const ws = await mkdtemp(join(tmpdir(), 'dsh-f9-api-'))
  t.after(() => rm(ws, { recursive: true, force: true }))
  const inheritedMavenOpts = process.env.MAVEN_OPTS
  process.env.MAVEN_OPTS = '-Xms512m -Xmx2048m'
  t.after(() => {
    if (inheritedMavenOpts === undefined) delete process.env.MAVEN_OPTS
    else process.env.MAVEN_OPTS = inheritedMavenOpts
  })
  const warDir = join(ws, 'epoint-web-v9.5.0-sp3')
  await mkdir(join(warDir, 'src', 'main', 'resources'), { recursive: true })
  await writeFile(join(warDir, 'pom.xml'), [
    '<project>',
    '  <parent><groupId>com.epoint.frame</groupId><artifactId>epoint-frame-dependency</artifactId><version>9.5.0-sp3</version></parent>',
    '  <artifactId>epoint-web</artifactId>',
    '  <packaging>war</packaging>',
    '  <properties><maven.tomcat.port>8080</maven.tomcat.port><maven.tomcat.path>/${project.artifactId}</maven.tomcat.path></properties>',
    '  <build><plugins><plugin><groupId>org.apache.tomcat.maven</groupId><artifactId>tomcat7-maven-plugin</artifactId></plugin></plugins></build>',
    '  <profiles><profile><id>micro</id><dependencies><dependency><groupId>${project.groupId}</groupId><artifactId>micro-lib</artifactId></dependency></dependencies></profile></profiles>',
    '</project>',
  ].join('\n'))
  await writeFile(join(warDir, 'src', 'main', 'resources', 'jdbc.properties'), 'url=jdbc:mysql://127.0.0.1:3306/f9\nusername=sa\npassword=secret-f9\n')
  await mkdir(join(ws, 'micro-lib'))
  await writeFile(join(ws, 'micro-lib', 'pom.xml'), '<project><groupId>com.epoint.frame</groupId><artifactId>micro-lib</artifactId><version>1</version></project>')

  const workspace = { id: 'f9-ws', title: 'F9 开发', path: ws }
  const routes = new Map()
  const commands = []
  const mavenEnvs = []
  apply({
    effect: callback => callback(),
    connection: { fetch: { register: route => routes.set(route.path, { methods: new Set(route.methods), fetch: route.fetch }) } },
    sessions: { get: id => id === 'web-only' ? { header: { cwd: warDir } } : undefined },
    workspaceRegistry: { list: () => [workspace], get: id => (id === 'f9-ws' ? workspace : undefined) },
    subprocess: { async spawnTerminal({ argv, env }) {
      commands.push(argv)
      mavenEnvs.push(env)
      const output = new PassThrough()
      output.end()
      return { output, done: Promise.resolve({ exitCode: 0 }) }
    } },
  }, { storePath: join(ws, 'folders.json') })
  const call = (path, method, init) => {
    const pathname = new URL(path, 'http://localhost').pathname
    return routes.get(pathname).fetch(new Request('http://localhost' + path, { method, ...init }))
  }

  const stateRes = await call('/api/f10-runner/state?workspace=f9-ws', 'GET')
  const stateBody = await stateRes.json()
  assert.equal(stateBody.projects.length, 1)
  assert.equal(stateBody.projects[0].framework, 'f9')
  assert.equal(stateBody.projects[0].port, 8080)
  assert.deepEqual(stateBody.projects[0].maven.relatedModules, [])
  assert.deepEqual(stateBody.projects[0].maven.profileTopologies.micro.relatedModules.map(mod => mod.name), ['micro-lib'])
  assert.doesNotMatch(JSON.stringify(stateBody), /secret-f9/)

  const projectPath = stateBody.projects[0].directory
  const jvmMemoryOptions = '-Xms2048m -Xmx4096m -XX:MetaspaceSize=512m'
  const saveRes = await call('/api/f10-runner/config', 'POST', {
    headers: { 'Content-Type': 'application/json', 'X-F10-Action': '1' },
    body: JSON.stringify({
      workspace: 'f9-ws',
      project: projectPath,
      application: { port: '8086', contextPath: '/f9-app' },
      jvmMemoryOptions,
    }),
  })
  assert.equal(saveRes.status, 200)
  const savedBody = await saveRes.json()
  assert.equal(savedBody.project.port, 8086)
  assert.equal(savedBody.project.url, 'http://localhost:8086/f9-app/')
  const savedPom = await readFile(join(warDir, 'pom.xml'), 'utf8')
  assert.doesNotMatch(savedPom, /MetaspaceSize/)
  const invalidMemory = await call('/api/f10-runner/config', 'POST', {
    headers: { 'Content-Type': 'application/json', 'X-F10-Action': '1' },
    body: JSON.stringify({
      workspace: 'f9-ws', project: projectPath,
      application: { port: '8087' }, jvmMemoryOptions: '-Xms3072m',
    }),
  })
  assert.equal(invalidMemory.status, 400)
  assert.match((await invalidMemory.json()).error, /启动时的堆.*3072.*堆上限.*2048/)
  assert.equal(await readFile(join(warDir, 'pom.xml'), 'utf8'), savedPom)

  const blockedSync = await call('/api/f10-runner/action', 'POST', {
    body: JSON.stringify({ action: 'sync-modules', workspace: 'f9-ws', project: projectPath }),
  })
  assert.equal(blockedSync.status, 403)
  assert.equal(commands.length, 0)

  const javaHome = join(ws, 'test JDK')
  const mavenBin = join(ws, 'test Maven', 'bin', 'mvn.cmd')
  await mkdir(join(javaHome, 'bin'), { recursive: true })
  await mkdir(join(ws, 'test Maven', 'bin'), { recursive: true })
  await writeFile(join(javaHome, 'bin', 'java.exe'), '')
  await writeFile(join(javaHome, 'release'), 'JAVA_VERSION="1.8.0_402"')
  await writeFile(mavenBin, '')
  const groupSave = await call('/api/f10-runner/group-settings', 'POST', {
    headers: { 'X-F10-Action': '1' },
    body: JSON.stringify({
      folderPath: stateBody.projects[0].groupPath,
      f9: { javaHome, mavenBin, jvmMemoryOptions: '-Xmx768m' },
    }),
  })
  assert.equal(groupSave.status, 200)
  const start = await call('/api/f10-runner/action', 'POST', {
    headers: { 'Content-Type': 'application/json', 'X-F10-Action': '1' },
    body: JSON.stringify({
      action: 'start', workspace: 'f9-ws', project: projectPath, profile: '', mavenBin,
      javaHome: join(ws, 'missing JDK'), updateSnapshots: true,
    }),
  })
  assert.equal(start.status, 200)
  const rejected = await start.json()
  assert.equal(rejected.runtime.status, 'failed')
  assert.equal(rejected.updateSnapshotsApplied, false)
  assert.equal(commands.length, 0)
  for (const updateSnapshots of [true, undefined, 'true']) {
    const sync = await call('/api/f10-runner/action', 'POST', {
      headers: { 'Content-Type': 'application/json', 'X-F10-Action': '1' },
      body: JSON.stringify({ action: 'sync-modules', workspace: 'f9-ws', project: projectPath, updateSnapshots }),
    })
    assert.equal(sync.status, 200)
    assert.equal((await sync.json()).updateSnapshotsApplied, updateSnapshots === true ? true : undefined)
    assert.equal(mavenEnvs.at(-1).JAVA_HOME, javaHome)
  }
  assert.deepEqual(commands.map(argv => argv.includes('-U')), [true, false, false])

  const mavenAction = (action, fields) => call('/api/f10-runner/action', 'POST', {
    headers: { 'Content-Type': 'application/json', 'X-F10-Action': '1' },
    body: JSON.stringify({ action, workspace: 'f9-ws', project: projectPath, javaHome, mavenBin, ...fields }),
  })
  const badProfile = await mavenAction('clean-modules', { profile: 'missing' })
  assert.equal(badProfile.status, 400)
  assert.match((await badProfile.json()).error, /没有这个依赖配置/)
  const scopedSync = await mavenAction('sync-modules', { profile: 'micro' })
  assert.equal((await scopedSync.json()).runtime.compileState.status, 'ok')
  assert.deepEqual(commands.slice(-2).map(argv => argv.slice(argv.indexOf('-B') + 1)), [
    ['-nsu', 'install', '-DskipTests'], ['-Pmicro', 'compile'],
  ])
  const commandCount = commands.length
  const staleClean = await mavenAction('clean-modules', { profile: 'micro', expectedModules: [] })
  assert.equal(staleClean.status, 400)
  assert.match((await staleClean.json()).error, /重新确认清理范围/)
  assert.equal(commands.length, commandCount)
  const clean = await mavenAction('clean-modules', {
    profile: 'micro', updateSnapshots: true,
    expectedModules: stateBody.projects[0].maven.profileTopologies.micro.relatedModules.map(mod => mod.directory),
  })
  const cleaned = await clean.json()
  assert.equal(cleaned.runtime.compileState.mode, 'clean')
  assert.equal(cleaned.runtime.compileState.status, 'ok')
  assert.equal(cleaned.runtime.active, false)
  assert.deepEqual(commands.slice(-2).map(argv => argv.slice(argv.indexOf('-B') + 1)), [
    ['-U', 'clean', 'install', '-DskipTests'], ['-Pmicro', '-U', 'clean', 'compile'],
  ])

  await writeFile(join(ws, 'pom.xml'), '<project><groupId>com.epoint.frame</groupId><artifactId>epoint-frame-dependency</artifactId><version>9.5.0-sp3</version><packaging>pom</packaging></project>')
  const direct = await (await call('/api/f10-runner/state?session=web-only', 'GET')).json()
  assert.deepEqual(direct.projects[0].maven.relatedModules.map(mod => mod.artifactId), ['epoint-frame-dependency'])
  const beforeSync = commands.length
  const sync = await call('/api/f10-runner/action', 'POST', {
    headers: { 'Content-Type': 'application/json', 'X-F10-Action': '1' },
    body: JSON.stringify({ session: 'web-only', action: 'sync-modules', project: projectPath, javaHome, mavenBin }),
  })
  assert.equal((await sync.json()).runtime.compileState.status, 'ok')
  assert.deepEqual(commands.slice(beforeSync).map(argv => argv.find(arg => ['compile', 'install'].includes(arg))), ['install', 'compile'])

  const statePath = '/api/f10-runner/state?session=web-only'
  const full = (await (await call(statePath, 'GET')).json()).runtime
  const first = (await (await call(statePath + '&logCursor=', 'GET')).json()).runtime
  assert.ok(full.logs.length)
  assert.deepEqual(first.logs, full.logs)
  const next = (await (await call(statePath + '&logCursor=' + encodeURIComponent(first.logCursor), 'GET')).json()).runtime
  assert.deepEqual(next.logs, [])
  assert.equal(next.logKeep, full.logs.length)

  const coord = name => '<groupId>com.epoint.frame</groupId><artifactId>' + name + '</artifactId><version>9.5.0-sp3</version>'
  const modules = ['api', 'service']
  await writeFile(join(ws, 'pom.xml'), '<project>' + coord('epoint-frame-dependency') + '<packaging>pom</packaging>'
    + '<modules><module>api</module><module>service</module></modules></project>')
  for (const module of modules) {
    await mkdir(join(ws, module))
    await writeFile(join(ws, module, 'pom.xml'), '<project><parent>' + coord('epoint-frame-dependency')
      + '</parent><artifactId>' + module + '</artifactId></project>')
  }
  const appPom = join(warDir, 'pom.xml')
  await writeFile(appPom, (await readFile(appPom, 'utf8')).replace('</project>',
    '<dependencies>' + modules.map(module => '<dependency>' + coord(module) + '</dependency>').join('') + '</dependencies></project>'))
  await call(statePath + '&refresh=1', 'GET')
  const beforeParallel = commands.length
  const parallel = await call('/api/f10-runner/action', 'POST', {
    headers: { 'Content-Type': 'application/json', 'X-F10-Action': '1' },
    body: JSON.stringify({ session: 'web-only', action: 'sync-modules', moduleSyncMode: 'parallel', project: projectPath, javaHome, mavenBin }),
  })
  assert.equal((await parallel.json()).runtime.compileState.status, 'ok')
  const parallelCommands = commands.slice(beforeParallel)
  assert.equal(parallelCommands.length, 3)
  assert.ok(parallelCommands[0].includes('-N'))
  assert.deepEqual(parallelCommands[1].slice(-6), ['-pl', 'api,service', '-T', '2', 'install', '-DskipTests'])
  assert.ok(parallelCommands[2].includes('compile') && !parallelCommands[2].includes('-T'))
  const memoryStart = await call('/api/f10-runner/action', 'POST', {
    headers: { 'Content-Type': 'application/json', 'X-F10-Action': '1' },
    body: JSON.stringify({
      workspace: 'f9-ws', project: projectPath, action: 'start', profile: '', javaHome, mavenBin,
      syncModules: false, jvmMemoryOptions,
    }),
  })
  assert.equal(memoryStart.status, 200)
  assert.ok(commands.at(-1).includes('tomcat7:run'))
  assert.ok(mavenEnvs.at(-1).MAVEN_OPTS.includes(jvmMemoryOptions))
  const queued = await call('/api/f10-runner/action', 'POST', {
    headers: { 'X-F10-Action': '1' },
    body: JSON.stringify({
      action: 'start-folder', folderPath: stateBody.projects[0].groupPath, workspace: 'f9-ws',
      stages: [[{ directory: projectPath, options: { syncModules: false } }]],
    }),
  })
  assert.equal(queued.status, 200)
  assert.equal((await queued.json()).appCount, 1)
  for (let i = 0; i < 100 && !mavenEnvs.at(-1).MAVEN_OPTS.includes('-Xmx768m'); i++) {
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  assert.ok(mavenEnvs.at(-1).MAVEN_OPTS.includes('-Xmx768m'))
  assert.equal(mavenEnvs.at(-1).JAVA_HOME, javaHome)
})

test('folders API add/remove/restore, stop-folder, and frontend config work cleanly', async t => {
  const ws = await mkdtemp(join(tmpdir(), 'dsh-folders-ws-'))
  const extraDir = await mkdtemp(join(tmpdir(), 'dsh-folders-extra-'))
  const emptyDir = await mkdtemp(join(tmpdir(), 'dsh-folders-empty-'))
  const storePath = join(ws, 'folders.json')
  t.after(() => rm(ws, { recursive: true, force: true }))
  t.after(() => rm(extraDir, { recursive: true, force: true }))
  t.after(() => rm(emptyDir, { recursive: true, force: true }))

  const projDir = join(ws, 'proj-a', 'epoint-web')
  const sibFeDir = join(ws, 'proj-a', 'vue-web')
  await mkdir(join(projDir, 'src', 'main', 'resources'), { recursive: true })
  await mkdir(sibFeDir, { recursive: true })
  await writeFile(join(projDir, 'build.gradle.kts'), 'epointWebPackaging {\n  packageProfile.set("local-dev")\n}\n')
  await writeFile(join(projDir, 'src', 'main', 'resources', 'application.properties'), 'server.port=8380\nserver.servlet.context-path=/epoint-web\n')
  await writeFile(join(sibFeDir, 'package.json'), JSON.stringify({ name: 'vue-web', scripts: { dev: 'vite' } }))
  await writeFile(join(sibFeDir, 'vite.config.js'), "const BACKEND_SERVER_URL = 'http://localhost:9000';\nexport default {}\n")

  await writeFile(join(extraDir, 'package.json'), JSON.stringify({ name: 'kiosk', scripts: { dev: 'vite' } }))
  await writeFile(join(extraDir, 'vite.config.ts'), "const BACKEND_SERVER_URL = 'http://localhost:8081';\nexport default { server: { port: 5179 } }\n")

  const workspace = { id: 'main-ws', title: '主工作区', path: ws }
  const routes = new Map()
  apply({
    effect: callback => callback(),
    connection: { fetch: { register: route => routes.set(route.path, { methods: new Set(route.methods), fetch: route.fetch }) } },
    sessions: { get: () => undefined },
    workspaceRegistry: { list: () => [workspace], get: id => (id === 'main-ws' ? workspace : undefined) },
    subprocess: { spawnTerminal() { assert.fail('This request must not spawn a process') } },
  }, { storePath })

  const call = (path, method, init) => {
    const pathname = new URL(path, 'http://localhost').pathname
    return routes.get(pathname).fetch(new Request('http://localhost' + path, { method, ...init }))
  }

  // 初始 state 返回 folders 且检测到同组前端 proxyMismatch
  const st1 = await (await call('/api/f10-runner/state', 'GET')).json()
  assert.equal(st1.folders.length, 1)
  const feApp = st1.projects.find(p => p.framework === 'frontend')
  assert.equal(feApp?.web?.proxyMismatch, true)
  assert.equal(feApp?.web?.matchedBackendPort, 8380)

  // 添加空目录应被拒绝
  const badAdd = await call('/api/f10-runner/folders', 'POST', {
    headers: { 'Content-Type': 'application/json', 'X-F10-Action': '1' },
    body: JSON.stringify({ action: 'add', path: emptyDir }),
  })
  assert.equal(badAdd.status, 400)

  // 添加自定义纯前端目录成功
  const okAdd = await call('/api/f10-runner/folders', 'POST', {
    headers: { 'Content-Type': 'application/json', 'X-F10-Action': '1' },
    body: JSON.stringify({ action: 'add', path: extraDir }),
  })
  assert.equal(okAdd.status, 200)
  const st2 = await (await call('/api/f10-runner/state', 'GET')).json()
  assert.equal(st2.folders.length, 2)
  assert.ok(st2.projects.some(p => p.directory.toLowerCase() === extraDir.toLowerCase() || p.name === 'kiosk'))

  // 测试 frontend /config 读取与修改 BACKEND_SERVER_URL
  const kioskProj = st2.projects.find(p => p.framework === 'frontend' && p.port === 5179)
  const feCfg = await (await call(`/api/f10-runner/config?project=${encodeURIComponent(kioskProj.directory)}`, 'GET')).json()
  assert.equal(feCfg.framework, 'frontend')
  assert.equal(feCfg.frontend.backendServerUrl, 'http://localhost:8081')
  const feSave = await call('/api/f10-runner/config', 'POST', {
    headers: { 'Content-Type': 'application/json', 'X-F10-Action': '1' },
    body: JSON.stringify({ project: kioskProj.directory, frontend: { backendServerUrl: 'http://localhost:8089' } }),
  })
  assert.equal(feSave.status, 200)
  assert.match(await readFile(join(extraDir, 'vite.config.ts'), 'utf8'), /http:\/\/localhost:8089/)

  // 移出扫描文件夹进入 hiddenFolders，再恢复
  const scannedFolderPath = st1.folders[0].path
  const rmRes = await call('/api/f10-runner/folders', 'POST', {
    headers: { 'Content-Type': 'application/json', 'X-F10-Action': '1' },
    body: JSON.stringify({ action: 'remove', path: scannedFolderPath }),
  })
  assert.equal(rmRes.status, 200)
  const st3 = await (await call('/api/f10-runner/state', 'GET')).json()
  assert.equal(st3.hiddenFolders.length, 1)

  const restoreRes = await call('/api/f10-runner/folders', 'POST', {
    headers: { 'Content-Type': 'application/json', 'X-F10-Action': '1' },
    body: JSON.stringify({ action: 'restore', path: scannedFolderPath }),
  })
  assert.equal(restoreRes.status, 200)
  const st4 = await (await call('/api/f10-runner/state', 'GET')).json()
  assert.equal(st4.hiddenFolders.length, 0)
  assert.equal(st4.folders.length, 2)

  // stop-folder 在无运行进程时安全返回 0
  const stopRes = await (await call('/api/f10-runner/action', 'POST', {
    headers: { 'Content-Type': 'application/json', 'X-F10-Action': '1' },
    body: JSON.stringify({ action: 'stop-folder', folderPath: scannedFolderPath }),
  })).json()
  assert.equal(stopRes.stoppedCount, 0)
})

test('组设置、配置摘要、批量换库、打开目录和整组启动均按接口限定范围', async t => {
  const opened = []
  const { project, dispatch } = await setup(t, [], { openDirFn: path => opened.push(path) })
  const post = (path, body, authorized = true) => dispatch('/api/f10-runner/' + path, 'POST')(new Request('http://localhost/', {
    method: 'POST', headers: authorized ? { 'X-F10-Action': '1' } : {},
    body: JSON.stringify({ workspace: 'workspace-id', folderPath: project, ...body }),
  }))
  const get = async path => (await dispatch('/api/f10-runner/' + path, 'GET')(new Request(
    'http://localhost/?workspace=workspace-id&folderPath=' + encodeURIComponent(project)))).json()
  for (const route of ['open-dir', 'group-settings', 'group-config', 'action']) {
    assert.equal((await post(route, {}, false)).status, 403)
  }
  assert.equal((await post('open-dir', { path: join(project, 'src') })).status, 400)
  assert.equal((await post('open-dir', { path: project })).status, 200)
  assert.deepEqual(opened, [project])
  assert.equal((await post('group-settings', { f9: { jvmMemoryOptions: '-Dinvalid' } })).status, 400)
  const group = await (await post('group-settings', { startup: { stages: [[project]] } })).json()
  assert.equal(group.groupKey, project.toLowerCase())
  assert.deepEqual(group.groupSettings, group.settings.groups[group.groupKey])
  assert.ok(group.resolved.f9)
  await post('settings', { defaults: { debugPort: 5511 } })
  assert.deepEqual((await get('state')).groupSettings[group.groupKey].startup.stages, [[project]])
  const summary = await get('group-config')
  assert.equal(summary.apps[0].jdbcSummary.host, '127.0.0.1')
  assert.doesNotMatch(JSON.stringify(summary), /secret-val/)
  const change = { mode: 'replace-db-host', fromHostPort: '127.0.0.1', toHostPort: 'db:3307' }
  assert.equal((await post('group-config', { ...change, toHostPort: 'db\nx' })).status, 400)
  assert.equal((await post('group-config', { ...change, directories: ['other'] })).status, 400)
  const changed = await (await post('group-config', change)).json()
  assert.equal(changed.updated[0].newUrl, 'jdbc:mysql://db:3307/f10')
  assert.equal(changed.apps[0].jdbcUrl, changed.updated[0].newUrl)
  assert.deepEqual((await (await post('group-config', change)).json()).updated, [])
  const app = { mode: 'update-app', project, port: 8415, redisSetting: 'cache' }
  const updated = await (await post('group-config', app)).json()
  assert.equal(updated.apps[0].port, 8415)
  assert.equal(updated.apps[0].redisSetting, 'cache')
  assert.equal(updated.writtenFiles.length, 2)
  assert.deepEqual((await (await post('group-config', app)).json()).writtenFiles, [])
  assert.equal((await post('action', { action: 'start-folder', stages: [[{ directory: 'other' }]] })).status, 400)
  const server = createServer()
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  await post('group-config', { ...app, port: server.address().port })
  const blocked = await post('action', { action: 'restart-folder' })
  assert.equal(blocked.status, 400)
  assert.match((await blocked.json()).error, new RegExp(String(server.address().port)))
})

test('容器工作区只补充组内唯一的 F9 依赖，保留已有提示，启动和重启均校验请求连线', async t => {
  const root = await mkdtemp(join(tmpdir(), 'f9-groups-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const { dispatch } = await setup(t, [{ id: 'groups', path: root, title: 'groups' }])
  async function app(group, name, context, port) {
    const dir = join(root, group, name)
    const resources = join(dir, 'src/main/resources')
    await mkdir(resources, { recursive: true })
    await writeFile(join(dir, 'pom.xml'), '<project><groupId>com.epoint</groupId><artifactId>' + name +
      '</artifactId><packaging>war</packaging><properties><maven.tomcat.port>' + port +
      '</maven.tomcat.port><maven.tomcat.path>/' + context + '</maven.tomcat.path></properties>' +
      '<build><plugins><plugin><artifactId>tomcat7-maven-plugin</artifactId></plugin></plugins></build></project>')
    if (context === 'web') {
      await writeFile(join(resources, 'EpointSSOClient.properties'), 'serverUrl=http://localhost:18101/auth')
      await writeFile(join(resources, 'application.properties'), 'catalogService=http://localhost:18102/catalog\nnestedService=http://localhost:18106/parent/child')
    }
    return dir
  }
  const web = await app('one', 'web1', 'web', 18100)
  const auth = await app('one', 'auth1', 'auth', 18101)
  const catalog = await app('one', 'catalog', 'catalog', 18102)
  const other = await app('two', 'web2', 'web', 18103)
  await app('two', 'auth2', 'auth', 18104)
  await app('two', 'duplicate', 'auth', 18105)
  await app('one', 'parent', 'parent', 18106)
  await app('two', 'child', 'parent/child', 18107)
  const state = dispatch('/api/f10-runner/state', 'GET')
  const { projects } = await (await state(new Request('http://localhost/?workspace=groups'))).json()
  const hints = dir => projects.find(p => p.directory === dir).startupHints || []
  assert.deepEqual(hints(web).map(h => h.directory).sort(), [auth, catalog].sort())
  assert.deepEqual(hints(other).map(h => h.directory), [catalog])
  for (const action of ['start-folder', 'restart-folder']) {
    const response = await dispatch('/api/f10-runner/action', 'POST')(new Request('http://localhost/', {
      method: 'POST', headers: { 'X-F10-Action': '1' },
      body: JSON.stringify({ workspace: 'groups', folderPath: join(root, 'one'), action,
        edges: [{ from: web, to: auth }, { from: auth, to: web }] }),
    }))
    assert.equal(response.status, 400)
    assert.match((await response.json()).error, /启动依赖存在循环/)
  }
})

test('F9 action validates startup dependencies in the selected workspace before launching', async t => {
  const root = await mkdtemp(join(tmpdir(), 'f9-chain-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const { dispatch } = await setup(t, [{ id: 'chain', path: root, title: 'chain' }])
  const project = join(root, 'web')
  await mkdir(project)
  await writeFile(join(project, 'pom.xml'),
    '<project><groupId>com.epoint.test</groupId><artifactId>web</artifactId><packaging>war</packaging><build><plugins><plugin><artifactId>tomcat7-maven-plugin</artifactId></plugin></plugins></build></project>')
  const foreign = join(tmpdir(), 'foreign')
  const action = dispatch('/api/f10-runner/action', 'POST')
  const response = await action(new Request('http://localhost/api/f10-runner/action', {
    method: 'POST', headers: { 'X-F10-Action': '1' },
    body: JSON.stringify({
      project, workspace: 'chain', action: 'start', profile: '', javaHome: join(root, 'missing JDK'),
      f9Startup: [{ directory: project, dependsOn: [foreign] }, { directory: foreign, dependsOn: [] }],
    }),
  }))
  assert.equal(response.status, 400)
  assert.match((await response.json()).error, /工作区/)
})

test('F9 关联启动通过面板接口传递应用自身选项，模拟 Maven 失败可在日志里定位前置应用', async t => {
  const root = await mkdtemp(join(tmpdir(), 'f9-api-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const workspace = { id: 'apps', path: root, title: 'apps' }
  const { dispatch } = await setup(t, [workspace])
  const [target, dependency] = await Promise.all(['target-app', 'prerequisite'].map(async (name, i) => {
    const dir = join(root, name)
    await mkdir(dir)
    await writeFile(join(dir, 'pom.xml'), '<project><groupId>com.epoint.test</groupId><artifactId>' + name
      + '</artifactId><packaging>war</packaging><properties><maven.tomcat.port>' + (32156 + i)
      + '</maven.tomcat.port></properties><build><plugins><plugin><artifactId>tomcat7-maven-plugin</artifactId></plugin></plugins></build></project>')
    return dir
  }))
  const response = await dispatch('/api/f10-runner/action', 'POST')(new Request('http://localhost/api/f10-runner/action', {
    method: 'POST', headers: { 'X-F10-Action': '1' },
    body: JSON.stringify({
      project: target, workspace: 'apps', action: 'start', profile: '',
      f9Startup: [
        { directory: target, dependsOn: [dependency] },
        { directory: dependency, dependsOn: [], options: { mavenBin: join(root, 'missing Maven', 'mvn.cmd') } },
      ],
    }),
  }))
  const started = await response.json()
  assert.equal(response.status, 200, started.error)
  assert.equal(started.runtime.status, 'starting')
  assert.match(started.runtime.startupMessage, /prerequisite/)
  const state = dispatch('/api/f10-runner/state', 'GET')
  let result
  for (let attempt = 0; attempt < 40; attempt++) {
    result = await (await state(new Request('http://localhost/api/f10-runner/state?workspace=apps&project=' + encodeURIComponent(target)))).json()
    if (!result.runtime.active) break
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  assert.equal(result.runtime.status, 'failed')
  assert.match(result.runtime.error, /prerequisite/)
  assert.match(result.runtime.logs.join('\n'), /prerequisite/)
  assert.equal(result.activeRuns.length, 0)
})

test('remove-app hides individual apps, drops empty folders, and restore-app/all brings them back', async t => {
  const ws = await mkdtemp(join(tmpdir(), 'dsh-f10-hideapp-'))
  const storeDir = await mkdtemp(join(tmpdir(), 'dsh-f10-hideapp-store-'))
  const storePath = join(storeDir, 'folders.json')
  t.after(() => Promise.all([
    rm(ws, { recursive: true, force: true }),
    rm(storeDir, { recursive: true, force: true }),
  ]))

  const appA = join(ws, 'app-a')
  const appB = join(ws, 'app-b')
  await mkdir(appA, { recursive: true })
  await mkdir(appB, { recursive: true })
  await writeFile(join(appA, 'pom.xml'),
    '<project><groupId>com.epoint.test</groupId><artifactId>app-a</artifactId><packaging>war</packaging><properties><maven.tomcat.port>8090</maven.tomcat.port></properties><build><plugins><plugin><artifactId>tomcat7-maven-plugin</artifactId></plugin></plugins></build></project>')
  await writeFile(join(appB, 'pom.xml'),
    '<project><groupId>com.epoint.test</groupId><artifactId>app-b</artifactId><packaging>war</packaging><properties><maven.tomcat.port>8093</maven.tomcat.port></properties><build><plugins><plugin><artifactId>tomcat7-maven-plugin</artifactId></plugin></plugins></build></project>')

  const workspace = { id: 'ws-hideapp', title: 'hideapp', path: ws }
  const routes = new Map()
  apply({
    effect: callback => callback(),
    connection: { fetch: { register: route => routes.set(route.path, { methods: new Set(route.methods), fetch: route.fetch }) } },
    sessions: { get: () => undefined },
    workspaceRegistry: { list: () => [workspace], get: id => (id === 'ws-hideapp' ? workspace : undefined) },
    subprocess: { spawnTerminal() { assert.fail('must not spawn process') } },
  }, { storePath })

  const call = (path, method, init) => {
    const pathname = new URL(path, 'http://localhost').pathname
    return routes.get(pathname).fetch(new Request('http://localhost' + path, { method, ...init }))
  }

  const st1 = await (await call('/api/f10-runner/state', 'GET')).json()
  assert.equal(st1.folders.length, 1)
  assert.equal(st1.folders[0].appDirs.length, 2)
  assert.equal(st1.hiddenApps.length, 0)
  const prefs = await call('/api/f10-runner/app-prefs', 'POST', {
    headers: { 'X-F10-Action': '1' },
    body: JSON.stringify({ directory: appB, patch: { jrebel: false } }),
  })
  assert.equal(prefs.status, 200)

  // 移出 app-b
  const rmB = await call('/api/f10-runner/folders', 'POST', {
    headers: { 'Content-Type': 'application/json', 'X-F10-Action': '1' },
    body: JSON.stringify({ action: 'remove-app', path: appB }),
  })
  assert.equal(rmB.status, 200)
  const st2 = await (await call('/api/f10-runner/state', 'GET')).json()
  assert.equal(st2.folders.length, 1)
  assert.deepEqual(st2.folders[0].appDirs, [appA])
  assert.equal(st2.hiddenApps.length, 1)
  assert.equal(st2.hiddenApps[0].name, 'app-b')
  assert.deepEqual(st2.appPrefs, {})

  // 再移出最后一个 app-a 后不再保留空壳文件夹
  const rmA = await call('/api/f10-runner/folders', 'POST', {
    headers: { 'Content-Type': 'application/json', 'X-F10-Action': '1' },
    body: JSON.stringify({ action: 'remove-app', path: appA }),
  })
  assert.equal(rmA.status, 200)
  const st3 = await (await call('/api/f10-runner/state', 'GET')).json()
  assert.equal(st3.folders.length, 0)
  assert.equal(st3.projects.length, 0)
  assert.equal(st3.hiddenApps.length, 2)

  // 单个恢复 app-a
  const resA = await call('/api/f10-runner/folders', 'POST', {
    headers: { 'Content-Type': 'application/json', 'X-F10-Action': '1' },
    body: JSON.stringify({ action: 'restore-app', path: appA }),
  })
  assert.equal(resA.status, 200)
  const st4 = await (await call('/api/f10-runner/state', 'GET')).json()
  assert.equal(st4.folders.length, 1)
  assert.deepEqual(st4.folders[0].appDirs, [appA])
  assert.equal(st4.hiddenApps.length, 1)

  // restore all 一并恢复所有文件夹与单应用
  const resAll = await call('/api/f10-runner/folders', 'POST', {
    headers: { 'Content-Type': 'application/json', 'X-F10-Action': '1' },
    body: JSON.stringify({ action: 'restore', all: true }),
  })
  assert.equal(resAll.status, 200)
  const st5 = await (await call('/api/f10-runner/state', 'GET')).json()
  assert.equal(st5.folders.length, 1)
  assert.equal(st5.folders[0].appDirs.length, 2)
  assert.equal(st5.hiddenApps.length, 0)
  assert.equal(st5.appPrefs[appB].jrebel, false)
})

test('debugger HTTP endpoints list/read java sources, manage preset breakpoints, and guard action header', async t => {
  const { project, dispatch } = await setup(t)
  const call = (path, method, init) => {
    const pathname = new URL(path, 'http://localhost').pathname
    return dispatch(pathname, method)(new Request('http://localhost' + path, { method, ...init }))
  }
  await mkdir(join(project, 'src', 'main', 'java', 'com', 'demo'), { recursive: true })
  await writeFile(join(project, 'src', 'main', 'java', 'com', 'demo', 'HelloAction.java'), [
    'package com.demo;',
    'public class HelloAction {',
    '  public String index() {',
    '    return "ok";',
    '  }',
    '}',
  ].join('\n'))

  const stateRes = await call(`/api/f10-runner/debug/state?project=${encodeURIComponent(project)}`, 'GET')
  assert.equal(stateRes.status, 200)
  const stateJson = await stateRes.json()
  assert.equal(stateJson.debug.connected, false)
  assert.deepEqual(stateJson.debug.breakpoints, [])

  const listRes = await call(`/api/f10-runner/debug/sources?project=${encodeURIComponent(project)}&q=hello`, 'GET')
  assert.equal(listRes.status, 200)
  const listJson = await listRes.json()
  assert.equal(listJson.files.length, 1)
  assert.equal(listJson.files[0].fqcn, 'com.demo.HelloAction')

  const treeRes = await call(`/api/f10-runner/debug/sources?project=${encodeURIComponent(project)}&mode=tree`, 'GET')
  assert.equal(treeRes.status, 200)
  const treeJson = await treeRes.json()
  assert.equal(treeJson.modules.length, 1)
  assert.equal(treeJson.initialModule?.packages?.[0]?.packageName, 'com.demo')

  const fileRes = await call(
    `/api/f10-runner/debug/sources?project=${encodeURIComponent(project)}&file=${encodeURIComponent('com/demo/HelloAction.java')}`,
    'GET',
  )
  assert.equal(fileRes.status, 200)
  const fileJson = await fileRes.json()
  assert.equal(fileJson.lines.length, 6)

  const traversalRes = await call(
    `/api/f10-runner/debug/sources?project=${encodeURIComponent(project)}&file=${encodeURIComponent('../build.gradle.kts')}`,
    'GET',
  )
  assert.equal(traversalRes.status, 400)

  const unauthRes = await call('/api/f10-runner/debug/action', 'POST', {
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'set-breakpoint', project, className: 'com.demo.HelloAction', line: 4 }),
  })
  assert.equal(unauthRes.status, 403)

  const addBpRes = await call('/api/f10-runner/debug/action', 'POST', {
    headers: { 'Content-Type': 'application/json', 'X-F10-Action': '1' },
    body: JSON.stringify({
      action: 'set-breakpoint',
      project,
      className: 'com.demo.HelloAction',
      line: 4,
      relativePath: 'com/demo/HelloAction.java',
    }),
  })
  assert.equal(addBpRes.status, 200)
  const addBpJson = await addBpRes.json()
  assert.equal(addBpJson.debug.breakpoints.length, 1)

  const appStateRes = await call(`/api/f10-runner/state?project=${encodeURIComponent(project)}`, 'GET')
  const appStateJson = await appStateRes.json()
  assert.equal(appStateJson.debugSummary.breakpointCount, 1)

  const clearBpRes = await call('/api/f10-runner/debug/action', 'POST', {
    headers: { 'Content-Type': 'application/json', 'X-F10-Action': '1' },
    body: JSON.stringify({ action: 'clear-breakpoints', project }),
  })
  assert.equal(clearBpRes.status, 200)
  assert.equal((await clearBpRes.json()).debug.breakpoints.length, 0)
})

test('settings HTTP endpoints probe, validate, persist settings.json, and populate /state envSummary & configFilesMap', async t => {
  const { project, dispatch } = await setup(t)
  const call = (path, method, init) => {
    const pathname = new URL(path, 'http://localhost').pathname
    return dispatch(pathname, method)(new Request('http://localhost' + path, { method, ...init }))
  }

  const stateRes = await call('/api/f10-runner/state', 'GET')
  assert.equal(stateRes.status, 200)
  const stateBody = await stateRes.json()
  assert.ok(stateBody.envSummary)
  assert.equal(stateBody.envSummary.defaultDebugPort, 5005)
  assert.ok(Array.isArray(stateBody.configFilesMap?.f10))
  assert.ok(stateBody.configFilesMap.f10.some(f => f.id === 'jdbc.properties'))

  const getSettingsRes = await call('/api/f10-runner/settings', 'GET')
  assert.equal(getSettingsRes.status, 200)
  const settingsBody = await getSettingsRes.json()
  assert.ok(settingsBody.storePath.endsWith('settings.json'))
  assert.ok(settingsBody.resolved?.f10?.gradleLauncher)

  // 无操作头拒绝保存
  const blockedPost = await call('/api/f10-runner/settings', 'POST', {
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ defaults: { debugPort: 5011 } }),
  })
  assert.equal(blockedPost.status, 403)

  // 非法路径应校验拦截
  const badPathPost = await call('/api/f10-runner/settings', 'POST', {
    headers: { 'Content-Type': 'application/json', 'X-F10-Action': '1' },
    body: JSON.stringify({ f10: { gradleLauncher: join(project, 'missing-gradle.cmd') } }),
  })
  assert.equal(badPathPost.status, 400)

  // 有效自定义启动脚本与默认端口保存成功，并在 /state 中生效
  const customLauncher = join(project, 'custom-gradle21.cmd')
  await writeFile(customLauncher, '@echo off\r\n')
  const okPost = await call('/api/f10-runner/settings', 'POST', {
    headers: { 'Content-Type': 'application/json', 'X-F10-Action': '1' },
    body: JSON.stringify({
      f10: { gradleLauncher: customLauncher },
      defaults: { debugPort: 5012 },
    }),
  })
  assert.equal(okPost.status, 200)
  const okBody = await okPost.json()
  assert.equal(okBody.resolved.f10.gradleLauncher.status, 'manual')
  assert.equal(okBody.effective.f10.gradleLauncher, customLauncher)
  assert.equal(okBody.effective.defaults.debugPort, 5012)

  const stateAfter = await (await call('/api/f10-runner/state', 'GET')).json()
  assert.equal(stateAfter.envSummary.defaultDebugPort, 5012)
  assert.equal(stateAfter.envSummary.f10.gradleLauncher, customLauncher)
  assert.equal(stateAfter.projects[0].f10?.toolchain?.gradleLauncher, customLauncher)

  // patchDefaults 局部切换 keepRunningOnExit 不破坏已保存的工具路径和端口
  const patchPost = await call('/api/f10-runner/settings', 'POST', {
    headers: { 'Content-Type': 'application/json', 'X-F10-Action': '1' },
    body: JSON.stringify({ patchDefaults: { keepRunningOnExit: true } }),
  })
  assert.equal(patchPost.status, 200)
  const patchBody = await patchPost.json()
  assert.equal(patchBody.settings.defaults.keepRunningOnExit, true)
  assert.equal(patchBody.settings.defaults.debugPort, 5012)
  assert.equal(patchBody.settings.f10.gradleLauncher, customLauncher)
})

test('envSummary missingItems includes affected app names when a required tool is missing', async t => {
  const ws = await mkdtemp(join(tmpdir(), 'dsh-env-missing-'))
  t.after(() => rm(ws, { recursive: true, force: true }))
  const feDir = join(ws, 'legacy-yarn-web')
  await mkdir(feDir, { recursive: true })
  await writeFile(join(feDir, 'package.json'), JSON.stringify({ name: 'legacy-yarn-web', scripts: { dev: 'vite' } }))
  await writeFile(join(feDir, 'vite.config.js'), 'export default {}\n')
  await writeFile(join(feDir, 'yarn.lock'), '')

  const workspace = { id: 'yarn-ws', title: 'Yarn 测试', path: ws }
  const routes = new Map()
  apply({
    effect: callback => callback(),
    connection: { fetch: { register: route => routes.set(route.path, { methods: new Set(route.methods), fetch: route.fetch }) } },
    sessions: { get: () => undefined },
    workspaceRegistry: { list: () => [workspace], get: id => (id === 'yarn-ws' ? workspace : undefined) },
    subprocess: { spawnTerminal() { assert.fail('must not spawn process') } },
  }, { storePath: join(ws, 'folders.json'), env: { PATH: '' } })

  const stateRes = await routes.get('/api/f10-runner/state').fetch(new Request('http://localhost/api/f10-runner/state?workspace=yarn-ws'))
  const stateBody = await stateRes.json()
  const yarnMissing = stateBody.envSummary.missingItems.find(m => m.key === 'frontend.yarnBin')
  assert.ok(yarnMissing)
  assert.ok(yarnMissing.apps.some(name => name.includes('legacy-yarn-web')))
})

test('settings/scan endpoint guards action header, returns shallow scan candidates, and project wrapper avoids false missing alarm', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-scan-api-'))
  t.after(() => rm(root, { recursive: true, force: true }))

  const ws = join(root, 'ws')
  const f10Dir = join(ws, 'epoint-web')
  const customToolDir = join(root, 'CustomTools')
  const customJdk21 = join(customToolDir, 'Java', 'jdk-21.0.11_10')
  const customLauncher = join(customToolDir, 'gradle21.cmd')

  await Promise.all([
    mkdir(join(f10Dir, 'src', 'main', 'resources'), { recursive: true }),
    mkdir(join(customJdk21, 'bin'), { recursive: true }),
  ])
  await Promise.all([
    writeFile(join(f10Dir, 'build.gradle.kts'), 'epointWebPackaging {\n  packageProfile.set("local-dev")\n}\n'),
    writeFile(join(f10Dir, 'settings.gradle.kts'), 'rootProject.name = "epoint-web"\n'),
    writeFile(join(customJdk21, 'bin', 'java.exe'), ''),
    writeFile(join(customJdk21, 'release'), 'JAVA_VERSION="21.0.11"\n'),
    writeFile(customLauncher, '@echo off\r\nset "JAVA_HOME=%~dp0Java\\jdk-21.0.11_10"\r\n'),
  ])

  const workspace = { id: 'f10-ws', title: 'F10 工作区', path: ws }
  const routes = new Map()
  apply({
    effect: callback => callback(),
    connection: { fetch: { register: route => routes.set(route.path, { methods: new Set(route.methods), fetch: route.fetch }) } },
    sessions: { get: () => undefined },
    workspaceRegistry: { list: () => [workspace], get: id => (id === 'f10-ws' ? workspace : undefined) },
    subprocess: { spawnTerminal() { assert.fail('must not spawn process') } },
  }, { storePath: join(ws, 'folders.json'), env: { PATH: '' }, scanRoots: [root] })

  const stateRes = await routes.get('/api/f10-runner/state').fetch(new Request('http://localhost/api/f10-runner/state?workspace=f10-ws'))
  const stateBody = await stateRes.json()
  assert.ok(stateBody.envSummary.missingItems.some(m => m.key === 'f10.gradleLauncher'))

  const forbidden = await routes.get('/api/f10-runner/settings/scan').fetch(
    new Request('http://localhost/api/f10-runner/settings/scan', { method: 'POST', body: '{}' }),
  )
  assert.equal(forbidden.status, 403)

  const scanRes = await routes.get('/api/f10-runner/settings/scan').fetch(
    new Request('http://localhost/api/f10-runner/settings/scan', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-F10-Action': '1' },
      body: '{}',
    }),
  )
  assert.equal(scanRes.status, 200)
  const scanBody = await scanRes.json()
  assert.equal(scanBody.f10Gradle[0]?.path, customLauncher)
  assert.equal(scanBody.f10Gradle[0]?.deducedJavaHome, customJdk21)
})

test('system monitor HTTP endpoints report metrics, scan external port conflicts, and enforce action header on kill-port', async t => {
  const ws = await mkdtemp(join(tmpdir(), 'dsh-f10-sysmon-'))
  t.after(() => rm(ws, { recursive: true, force: true }))
  const appDir = join(ws, 'epoint-web')
  await mkdir(join(appDir, 'src', 'main', 'resources'), { recursive: true })
  await writeFile(join(appDir, 'build.gradle.kts'), 'epointWebPackaging {\n  packageProfile.set("local-dev")\n}\n')
  await writeFile(join(appDir, 'src', 'main', 'resources', 'application.properties'), 'server.port=8380\nserver.servlet.context-path=/epoint-web\n')

  let occupied = true
  let cpuStep = 0
  const routes = new Map()
  apply({
    effect: callback => callback(),
    connection: { fetch: { register: route => routes.set(route.path, { methods: new Set(route.methods), fetch: route.fetch }) } },
    sessions: { get: () => undefined },
    workspaceRegistry: { list: () => [{ id: 'ws-mon', title: 'Monitor', path: ws }], get: id => (id === 'ws-mon' ? { id: 'ws-mon', title: 'Monitor', path: ws } : undefined) },
    subprocess: { spawnTerminal() { assert.fail('must not spawn terminal') } },
  }, {
    storePath: join(ws, 'folders.json'),
    monitorOptions: {
      platform: 'win32',
      metricsWindowMs: 0,
      osModule: {
        cpus: () => (cpuStep++ === 0
          ? [{ times: { user: 100, nice: 0, sys: 0, irq: 0, idle: 900 } }]
          : [{ times: { user: 200, nice: 0, sys: 0, irq: 0, idle: 900 } }]),
        totalmem: () => 8 * 1024 * 1024 * 1024,
        freemem: () => 6 * 1024 * 1024 * 1024,
      },
      async execFileFn(cmd) {
        if (cmd === 'netstat.exe') {
          return { stdout: occupied ? '  TCP    0.0.0.0:8380    0.0.0.0:0    LISTENING    18420\r\n' : '' }
        }
        if (cmd === 'tasklist.exe') {
          return { stdout: '"java.exe","18420","Console","1","150,000 K"\r\n' }
        }
        if (cmd === 'taskkill.exe') {
          occupied = false
          return { stdout: 'SUCCESS\r\n' }
        }
        throw new Error('unexpected ' + cmd)
      },
    },
  })

  const stateRes = await routes.get('/api/f10-runner/state').fetch(new Request('http://localhost/api/f10-runner/state?workspace=ws-mon'))
  const stateJson = await stateRes.json()
  assert.equal(stateJson.systemMetrics.memPercent, 25)
  assert.ok(typeof stateJson.systemMetrics.cpuPercent === 'number')

  const metricsRes = await routes.get('/api/f10-runner/system/metrics').fetch(new Request('http://localhost/api/f10-runner/system/metrics?force=1'))
  assert.equal(metricsRes.status, 200)
  assert.equal((await metricsRes.json()).memPercent, 25)

  const portsRes = await routes.get('/api/f10-runner/system/ports').fetch(new Request('http://localhost/api/f10-runner/system/ports?workspace=ws-mon'))
  assert.equal(portsRes.status, 200)
  const portsJson = await portsRes.json()
  assert.equal(portsJson.summary.conflictCount, 1)
  const c8380 = portsJson.ports.find(p => p.port === 8380)
  assert.equal(c8380.state, 'conflict')
  assert.equal(c8380.conflictPid, 18420)

  const unauthKill = await routes.get('/api/f10-runner/system/kill-port').fetch(new Request('http://localhost/api/f10-runner/system/kill-port', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pid: 18420, port: 8380 }),
  }))
  assert.equal(unauthKill.status, 403)

  const okKill = await routes.get('/api/f10-runner/system/kill-port').fetch(new Request('http://localhost/api/f10-runner/system/kill-port', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-F10-Action': '1' },
    body: JSON.stringify({ pid: 18420, port: 8380 }),
  }))
  assert.equal(okKill.status, 200)
  const okKillJson = await okKill.json()
  assert.equal(okKillJson.killed, true)
  assert.equal(okKillJson.processName, 'java.exe')

  const portsAfter = await (await routes.get('/api/f10-runner/system/ports').fetch(
    new Request('http://localhost/api/f10-runner/system/ports?workspace=ws-mon&refresh=1'),
  )).json()
  assert.equal(portsAfter.summary.conflictCount, 0)
})

test('eui.config.json port 5174 stays consistent across state listing, port scan, pre-start refresh, and launch', async t => {
  const ws = await mkdtemp(join(tmpdir(), 'dsh-f10-eui-consistent-'))
  t.after(() => rm(ws, { recursive: true, force: true }))
  const fe = join(ws, 'frontend')
  await mkdir(fe, { recursive: true })
  await writeFile(join(ws, 'pnpm-workspace.yaml'), "packages:\n  - 'frontend'\n")
  await writeFile(join(ws, 'eui.config.json'), JSON.stringify({
    projects: { frontend: { adapter: 'frontend', path: './frontend', dev: { args: ['--port', '5174'] } } },
  }))
  await writeFile(join(fe, 'package.json'), JSON.stringify({ name: 'frontend', scripts: { dev: 'vite' } }))
  await writeFile(join(fe, 'vite.config.js'), 'export default {}\n')

  const launched = []
  const routes = new Map()
  const tools = new Map()
  apply({
    effect: cb => cb(),
    connection: { fetch: { register: r => routes.set(r.path, { methods: new Set(r.methods), fetch: r.fetch }) } },
    sessions: { get: id => (id === 'sess-eui' ? { header: { cwd: ws } } : undefined) },
    workspaceRegistry: { list: () => [{ id: 'ws-eui', title: 'EUI', path: ws }], get: id => (id === 'ws-eui' ? { id: 'ws-eui', title: 'EUI', path: ws } : undefined) },
    tools: { register: def => { tools.set(def.name, def); return () => tools.delete(def.name) } },
    subprocess: {
      async spawnTerminal(spec) {
        launched.push(spec)
        const output = new PassThrough()
        let exit
        const done = new Promise(resolve => { exit = resolve })
        return {
          output, done,
          exit(code = 0) { output.end(); exit({ exitCode: code }) },
          async signalForeground() { output.end(); exit({ exitCode: 130 }) },
          async terminate() { output.end(); exit({ exitCode: 1 }) },
        }
      },
    },
  }, {
    storePath: join(ws, 'folders.json'),
    monitorOptions: {
      platform: 'win32',
      execFileFn: async () => ({ stdout: '' }),
    },
  })

  // 1) State listing & epoint_runner_list report 5174
  const stateJson = await (await routes.get('/api/f10-runner/state').fetch(
    new Request('http://localhost/api/f10-runner/state?workspace=ws-eui'),
  )).json()
  const listedFe = stateJson.projects.find(p => p.framework === 'frontend')
  assert.equal(listedFe.port, 5174)
  assert.equal(listedFe.url, 'http://localhost:5174/')

  const toolList = await tools.get('epoint_runner_list').execute({}, { agent: { id: 'sess-eui' } })
  assert.equal(toolList.apps[0].port, 5174)

  // 2) System port scan reports 5174
  const portsJson = await (await routes.get('/api/f10-runner/system/ports').fetch(
    new Request('http://localhost/api/f10-runner/system/ports?workspace=ws-eui'),
  )).json()
  assert.ok(portsJson.ports.some(p => p.port === 5174 && p.role === 'frontend'))

  // 3) Pre-launch re-read (/action without explicit port) launches on 5174 (if win32); also verify explicit port override
  if (process.platform === 'win32') {
    const startRes = await routes.get('/api/f10-runner/action').fetch(new Request('http://localhost/api/f10-runner/action', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-F10-Action': '1' },
      body: JSON.stringify({ workspace: 'ws-eui', project: listedFe.directory, action: 'start' }),
    }))
    assert.equal(startRes.status, 200)
    const startBody = await startRes.json()
    assert.equal(startBody.runtime.port, 5174)
    assert.deepEqual(launched[0].argv.slice(-4), ['dev', '--port', '5174', '--strictPort'])

    await routes.get('/api/f10-runner/action').fetch(new Request('http://localhost/api/f10-runner/action', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-F10-Action': '1' },
      body: JSON.stringify({ workspace: 'ws-eui', project: listedFe.directory, action: 'stop' }),
    }))
  }
})
