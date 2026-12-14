import assert from 'node:assert/strict'
import fs, { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { computeFolderGroups, discoverProjects, inspectFrontendProject, inspectProject, isContainerWorkspace, parsePortArgs, readEuiDevPort } from '../project.js'

test('recognizes a direct F9 project without opening its filesystem root for discovery', async t => {
  const root = process.platform === 'win32' ? 'X:\\' : '/'
  const web = join(root, 'epoint-web')
  const pom = '<project><groupId>example</groupId><artifactId>epoint-web</artifactId><version>1</version>'
    + '<packaging>war</packaging><build><plugins><plugin><artifactId>tomcat7-maven-plugin</artifactId></plugin></plugins></build></project>'
  const absent = Object.assign(new Error('fixture path missing'), { code: 'ENOENT' })
  const readFileMock = t.mock.method(fs, 'readFile', async path => {
    if (path === join(web, 'pom.xml')) return pom
    throw absent
  })
  const accessMock = t.mock.method(fs, 'access', async () => { throw absent })
  const realpathMock = t.mock.method(fs, 'realpath', async path => path)
  const readdirMock = t.mock.method(fs, 'readdir', async () => [])
  syncBuiltinESMExports()
  try {
    const envContext = { effective: { f9: {} } }
    const [discovered] = await discoverProjects(web, { envContext })
    const inspected = await inspectProject(web, { workspaceRoot: web, envContext })
    assert.equal(discovered.framework, 'f9')
    assert.equal(inspected.framework, 'f9')
    assert.ok(readdirMock.mock.calls.every(call => call.arguments[0] !== root))
  } finally {
    for (const fn of [readFileMock, accessMock, realpathMock, readdirMock]) fn.mock.restore()
    syncBuiltinESMExports()
  }
})

async function fixture(t) {
  const workspace = await mkdtemp(join(tmpdir(), 'dsh-f10-test-'))
  t.after(() => rm(workspace, { recursive: true, force: true }))
  const root = join(workspace, 'epoint-web')
  await mkdir(join(root, 'gradle', 'package-profiles'), { recursive: true })
  await mkdir(join(root, 'src', 'main', 'resources'), { recursive: true })
  await writeFile(join(root, 'build.gradle.kts'), [
    'epointWebPackaging {',
    '  packageProfile.set("local-dev")',
    '  mainClass.set("com.epoint.FrameEsfApplication")',
    '}',
    'tasks.named<BootRun>("bootRun") { jvmArgs("arg") }',
  ].join('\n'))
  await writeFile(join(root, 'settings.gradle.kts'), 'rootProject.name = "epoint-web"')
  await writeFile(join(root, 'gradle', 'package-profiles', 'local-dev.gradle.kts'), '')
  await writeFile(join(root, 'gradle', 'package-profiles', 'online.gradle.kts'), '')
  await writeFile(join(root, 'gradle', 'package-profiles', 'Bad.gradle.kts'), '')
  return { workspace, root }
}

test('identifies an F10 Web root from a workspace and reads only startup settings', async t => {
  const { workspace, root } = await fixture(t)
  await writeFile(join(root, 'src', 'main', 'resources', 'application.properties'),
    'server.port=8380\nserver.servlet.context-path=/epoint-web\ndatabase.password=fixture-secret')
  await mkdir(join(workspace, 'legacy'))
  await writeFile(join(workspace, 'legacy', 'pom.xml'), '<project/>')
  const [project] = await discoverProjects(workspace)
  assert.deepEqual(await discoverProjects(root), [project])
  assert.deepEqual(project.profiles, ['local-dev', 'online'])
  assert.equal(project.defaultProfile, 'local-dev')
  assert.equal(project.name, 'epoint-web')
  assert.equal(project.url, 'http://localhost:8380/epoint-web/')
  assert.equal(project.hasBootRunJvmArgs, true)
  assert.doesNotMatch(JSON.stringify(project), /fixture-secret/)
})

test('discovers a convention-based F10 application alongside its Vite frontend', async t => {
  const workspace = await mkdtemp(join(tmpdir(), 'dsh f10 modules '))
  t.after(() => rm(workspace, { recursive: true, force: true }))
  const app = join(workspace, 'management-web')
  const resources = join(app, 'src', 'main', 'resources')
  const frontend = join(workspace, 'management-vue')
  const library = join(workspace, 'shared')
  await mkdir(resources, { recursive: true })
  await mkdir(frontend)
  await mkdir(library)
  await writeFile(join(workspace, 'settings.gradle.kts'), 'rootProject.name = "example"\ninclude("management-web", "shared")\n')
  await writeFile(join(workspace, 'build.gradle.kts'), 'allprojects { repositories { mavenLocal() } }\n')
  await writeFile(join(library, 'build.gradle.kts'), 'plugins { `java-library` }\n')
  await writeFile(join(app, 'build.gradle.kts'), [
    'import buildlogic.WebPackagingExtension',
    'plugins { id("example.spring-boot-app") }',
    'extensions.configure<WebPackagingExtension> {',
    '  mainClass.set("example.ManagementApplication")',
    '  packageProfile.set("online")',
    '}',
  ].join('\n'))
  await writeFile(join(resources, 'application.properties'), 'server.port=9085\nserver.servlet.context-path=/management\n')
  await writeFile(join(frontend, 'package.json'), JSON.stringify({ scripts: { dev: 'node scripts/cli.mjs dev' } }))
  await writeFile(join(frontend, 'vite.config.js'), 'export default {}\n')

  const envContext = { effective: { f10: {}, frontend: {} } }
  const projects = await discoverProjects(workspace, { envContext })
  assert.deepEqual(projects.map(({ framework, directory }) => [framework, directory]), [
    ['f10', app], ['frontend', frontend],
  ])
  const backend = await inspectProject(app, { envContext })
  assert.equal(backend?.framework, 'f10')
  assert.equal(backend.mainClass, 'example.ManagementApplication')
  assert.equal(backend.defaultProfile, 'online')
  assert.equal(backend.url, 'http://localhost:9085/management/')
  assert.equal(backend.hasBootRunJvmArgs, false)

  const logicDir = join(workspace, 'build-logic', 'src', 'main', 'kotlin')
  await mkdir(logicDir, { recursive: true })
  await writeFile(
    join(workspace, 'settings.gradle.kts'),
    'pluginManagement { includeBuild("build-logic") }\nrootProject.name = "example"\ninclude("management-web", "shared")\n',
  )
  await writeFile(
    join(logicDir, 'example.spring-boot-app.gradle.kts'),
    'tasks.withType<JavaExec>().matching { it.name == "bootRun" }.configureEach { jvmArgs("--add-opens=java.base/java.lang=ALL-UNNAMED") }\n',
  )
  const withConvention = await inspectProject(app, { envContext })
  assert.equal(withConvention?.hasBootRunJvmArgs, true)
})

test('does not invent a URL for dynamic ports or accept a redirected context path', async t => {
  const { root } = await fixture(t)
  const properties = join(root, 'src', 'main', 'resources', 'application.properties')
  await writeFile(properties, 'server.port=\${PORT:8380}\nserver.servlet.context-path=/epoint-web'.replace('\\$', '$'))
  assert.equal((await inspectProject(root)).port, null)
  await writeFile(properties, 'server.port=8380\nserver.servlet.context-path=//example.org')
  assert.equal((await inspectProject(root)).url, null)
})

test('extracts sanitized dbSummary, displayName and sibling vue-web frontend metadata without leaking password', async t => {
  const { workspace, root } = await fixture(t)
  await writeFile(join(root, 'src', 'main', 'resources', 'application.properties'),
    'server.port=8380\nserver.servlet.context-path=/epoint-web')
  await writeFile(join(root, 'src', 'main', 'resources', 'jdbc.properties'),
    'url=jdbc:mysql://192.0.2.10:3306/f10?useSSL=false\nusername=root\npassword=super-secret-pw\n')

  const vueDir = join(workspace, 'vue-web')
  await mkdir(join(vueDir, 'src'), { recursive: true })
  await writeFile(join(vueDir, 'package.json'), JSON.stringify({ name: 'vue-web', scripts: { dev: 'vite --host' } }))
  await writeFile(join(vueDir, 'vite.config.js'), "const BACKEND_SERVER_URL = 'http://localhost:9000';\n")
  await writeFile(join(vueDir, 'src', 'config.js'), "const BASEPATH = process.env.X || '/epoint-web/home/';\n")
  await writeFile(join(workspace, 'pnpm-workspace.yaml'), "packages:\n  - 'vue-web'\n")

  const [project] = await discoverProjects(workspace)
  assert.match(project.displayName, /\/ epoint-web$/)
  assert.equal(project.dbSummary?.label, 'MySQL · 192.0.2.10:3306/f10')
  assert.equal(project.frontend?.name, 'vue-web')
  assert.equal(project.frontend?.port, 5173)
  assert.equal(project.frontend?.url, 'http://localhost:5173/epoint-web/home/')
  assert.equal(project.frontend?.proxyMismatch, true)
  assert.equal(project.frontend?.depsInstalled, false)
  assert.equal(project.frontend?.installDirectory, await import('node:fs/promises').then(m => m.realpath(workspace)))
  assert.doesNotMatch(JSON.stringify(project), /super-secret-pw/)

  await mkdir(join(workspace, 'node_modules', '.bin'), { recursive: true })
  await writeFile(join(workspace, 'node_modules', '.bin', 'vite.cmd'), '@echo off\r\n')
  const [installedProject] = await discoverProjects(workspace)
  assert.equal(installedProject.frontend?.depsInstalled, true)
})

test('parses hotload flags, active includeBuildIfExists entries and multi-module classDirs', async t => {
  const { workspace, root } = await fixture(t)
  const libA = join(workspace, 'lib-a')
  const libB = join(workspace, 'lib-b')
  await mkdir(join(libA, 'sub-mod'), { recursive: true })
  await mkdir(libB, { recursive: true })
  await writeFile(join(libA, 'settings.gradle.kts'), 'rootProject.name = "lib-a"\n')
  await writeFile(join(libA, 'sub-mod', 'build.gradle.kts'), '')
  await writeFile(join(libB, 'settings.gradle.kts'), 'rootProject.name = "lib-b"\n')
  await writeFile(join(libB, 'build.gradle.kts'), '')

  await writeFile(join(root, 'settings.gradle.kts'), [
    'rootProject.name = "epoint-web"',
    '//includeBuildIfExists("../lib-ignored")',
    'includeBuildIfExists("../lib-a", "a:b" to ":sub-mod")',
    'includeBuildIfExists("../lib-b")',
  ].join('\n'))
  await writeFile(join(root, 'gradle.properties'), 'includeBuilds=lib-a\n')
  await writeFile(join(root, 'src', 'main', 'resources', 'epointframe.properties'),
    'hotload.dev.classfile.enabled=1\njarhotload.watch.enabled=1\njarhotload.watch.path=D:\\hotload\\jars\n')

  const [project] = await discoverProjects(workspace)
  assert.equal(project.hotload.classfileEnabled, true)
  assert.equal(project.hotload.jarWatchEnabled, true)
  assert.equal(project.hotload.jarWatchPath, 'D:\\hotload\\jars')
  assert.equal(project.hotload.includedBuilds.length, 1)
  assert.equal(project.hotload.includedBuilds[0].name, 'lib-a')
  assert.ok(project.hotload.classDirs.some(d => d.endsWith('epoint-web\\build\\classes\\java\\main') || d.endsWith('epoint-web/build/classes/java/main')))
  assert.ok(project.hotload.classDirs.some(d => d.endsWith('sub-mod\\build\\classes\\java\\main') || d.endsWith('sub-mod/build/classes/java/main')))
})

test('discovers F9 9.5+ WAR with aggregator parent POM and normal/micro profiles', async t => {
  const workspace = await mkdtemp(join(tmpdir(), 'dsh-f9-ai-'))
  t.after(() => rm(workspace, { recursive: true, force: true }))

  const parentDir = join(workspace, 'epoint-aiproject-parent')
  const commonDir = join(parentDir, 'epoint-aiproject-common')
  const apiDir = join(parentDir, 'epoint-aiproject-api')
  const serviceDir = join(parentDir, 'epoint-aiproject-service')
  const warDir = join(workspace, 'epoint-web-v9.5.0-sp3')

  await mkdir(commonDir, { recursive: true })
  await mkdir(apiDir, { recursive: true })
  await mkdir(serviceDir, { recursive: true })
  await mkdir(join(warDir, 'src', 'main', 'resources'), { recursive: true })
  await mkdir(join(warDir, 'src', 'main', 'webapp', 'WEB-INF'), { recursive: true })

  await writeFile(join(parentDir, 'pom.xml'), [
    '<project>',
    '  <groupId>com.epoint.frame</groupId>',
    '  <artifactId>epoint-aiproject-parent</artifactId>',
    '  <version>9.5.0-sp3</version>',
    '  <packaging>pom</packaging>',
    '  <modules>',
    '    <module>epoint-aiproject-common</module>',
    '    <module>epoint-aiproject-api</module>',
    '    <module>epoint-aiproject-service</module>',
    '    <module>../epoint-web-v9.5.0-sp3</module>',
    '  </modules>',
    '</project>',
  ].join('\n'))
  await writeFile(join(commonDir, 'pom.xml'),
    '<project><parent><groupId>com.epoint.frame</groupId><artifactId>epoint-aiproject-parent</artifactId><version>9.5.0-sp3</version></parent><artifactId>epoint-aiproject-common</artifactId>'
    + '<build><resources><resource><directory>src/main/resources</directory></resource></resources></build></project>')
  await writeFile(join(apiDir, 'pom.xml'),
    '<project><parent><groupId>com.epoint.frame</groupId><artifactId>epoint-aiproject-parent</artifactId><version>9.5.0-sp3</version></parent><artifactId>epoint-aiproject-api</artifactId><dependencies><dependency><groupId>com.epoint.frame</groupId><artifactId>epoint-aiproject-common</artifactId></dependency></dependencies>'
    + '<build><directory>${project.basedir}/build output</directory><outputDirectory>${project.build.directory}/java</outputDirectory><sourceDirectory>src/custom/java</sourceDirectory></build></project>')
  await writeFile(join(serviceDir, 'pom.xml'),
    '<project><parent><groupId>com.epoint.frame</groupId><artifactId>epoint-aiproject-parent</artifactId><version>9.5.0-sp3</version></parent><artifactId>epoint-aiproject-service</artifactId><dependencies><dependency><groupId>com.epoint.frame</groupId><artifactId>epoint-aiproject-api</artifactId></dependency></dependencies></project>')

  await writeFile(join(warDir, 'pom.xml'), [
    '<project>',
    '  <parent><groupId>com.epoint.frame</groupId><artifactId>epoint-frame-dependency</artifactId><version>9.5.0-sp3</version></parent>',
    '  <artifactId>epoint-web</artifactId>',
    '  <packaging>war</packaging>',
    '  <properties>',
    '    <maven.tomcat.port>8080</maven.tomcat.port>',
    '    <maven.tomcat.path>/${project.artifactId}</maven.tomcat.path>',
    '  </properties>',
    '  <dependencies>',
    '    <dependency><groupId>com.epoint.frame</groupId><artifactId>epoint-aiproject-service</artifactId></dependency>',
    '  </dependencies>',
    '  <profiles>',
    '    <!-- <profile><id>commented</id></profile> -->',
    '    <profile><id>normal</id><activation><activeByDefault>true</activeByDefault></activation><properties><bootClass>com.epoint.FrameWebApplication</bootClass></properties></profile>',
    '    <profile><id>micro</id><properties><bootClass>com.epoint.FrameWebServiceApplication</bootClass></properties></profile>',
    '  </profiles>',
    '  <build><plugins><plugin><groupId>org.apache.tomcat.maven</groupId><artifactId>tomcat7-maven-plugin</artifactId></plugin></plugins></build>',
    '</project>',
  ].join('\n'))
  await writeFile(join(warDir, 'src', 'main', 'webapp', 'WEB-INF', 'web.xml'),
    '<web-app><listener><listener-class>org.springframework.boot.legacy.context.web.SpringBootContextLoaderListener</listener-class></listener></web-app>')
  await writeFile(join(warDir, 'src', 'main', 'resources', 'jdbc.properties'),
    'url=jdbc:mysql://127.0.0.1:3306/guangxi_soa\npassword=f9-secret\n')

  const projects = await discoverProjects(workspace)
  assert.equal(projects.length, 1)
  const [p] = projects
  assert.equal(p.framework, 'f9')
  assert.equal(p.port, 8080)
  assert.equal(p.url, 'http://localhost:8080/epoint-web/')
  assert.deepEqual(p.profiles, ['micro', 'normal'])
  assert.equal(p.defaultProfile, 'normal')
  assert.equal(p.mainClass, 'com.epoint.FrameWebApplication')
  assert.equal(p.profileMainClasses.micro, 'com.epoint.FrameWebServiceApplication')
  const common = p.maven.relatedModules.find(module => module.directory === commonDir)
  const api = p.maven.relatedModules.find(module => module.directory === apiDir)
  assert.equal(common.version, '9.5.0-sp3')
  assert.equal(common.classesDirectory, join(commonDir, 'target', 'classes'))
  assert.equal(api.classesDirectory, join(apiDir, 'build output', 'java'))
  assert.equal(api.sourceDirectory, join(apiDir, 'src', 'custom', 'java'))
  assert.equal(p.maven.parentAggregator?.name, 'epoint-aiproject-parent')
  assert.deepEqual(p.maven.parentAggregator?.moduleArgs, [
    'epoint-aiproject-common',
    'epoint-aiproject-api',
    'epoint-aiproject-service',
  ])
  assert.deepEqual(p.maven.relatedModules.map(m => m.artifactId), [
    'epoint-aiproject-parent',
    'epoint-aiproject-common',
    'epoint-aiproject-api',
    'epoint-aiproject-service',
  ])
  assert.doesNotMatch(JSON.stringify(p), /f9-secret/)
})

test('includes a workspace root parent even when it is the only F9 build prerequisite', async t => {
  const workspace = await mkdtemp(join(tmpdir(), 'dsh-f9-root-parent-'))
  t.after(() => rm(workspace, { recursive: true, force: true }))
  const web = join(workspace, 'web')
  await mkdir(web)
  await writeFile(join(workspace, 'pom.xml'), `<project><groupId>example</groupId><artifactId>parent</artifactId>
    <version>1</version><packaging>pom</packaging><modules><module>web</module></modules></project>`)
  await writeFile(join(web, 'pom.xml'), `<project><parent><groupId>example</groupId><artifactId>parent</artifactId>
    <version>1</version><relativePath/></parent><artifactId>epoint-web</artifactId><packaging>war</packaging>
    <properties><maven.tomcat.port>8080</maven.tomcat.port></properties>
    <build><plugins><plugin><artifactId>tomcat7-maven-plugin</artifactId></plugin></plugins></build></project>`)

  const [project] = await discoverProjects(workspace)
  assert.equal(project?.framework, 'f9')
  assert.deepEqual(project.maven.relatedModules.map(mod => [mod.artifactId, mod.packaging]), [['parent', 'pom']])

  const container = join(workspace, '..')
  const siblingProject = { ...project, directory: join(container, 'sibling', 'web') }
  assert.equal(isContainerWorkspace([project, siblingProject], container).isContainerRoot, true)
})

test('discovers F9 module coordinates using inherited properties and the selected profile', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-f9-profile-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const writePom = async (name, body) => {
    const directory = join(root, name)
    await mkdir(directory, { recursive: true })
    await writeFile(join(directory, 'pom.xml'), `<project>${body}</project>`)
  }
  const parent = '<parent><groupId>example</groupId><artifactId>root</artifactId><version>1</version></parent>'
  const dependency = (group, artifact, scope = '') => `<dependency><groupId>${group}</groupId><artifactId>${artifact}</artifactId>${scope ? `<scope>${scope}</scope>` : ''}</dependency>`
  await writePom('', '<groupId>example</groupId><artifactId>root</artifactId><version>1</version><packaging>pom</packaging>'
    + '<properties><shared.name>shared</shared.name></properties>'
    + '<modules><module>web</module><module>shared</module><module>normal</module><module>micro</module><module>unused</module></modules>')
  await writePom('shared', parent + '<artifactId>shared</artifactId>')
  for (const id of ['normal', 'micro', 'unused']) await writePom(id, parent + `<artifactId>${id}</artifactId>`)
  await writePom('web', parent + '<artifactId>epoint-web</artifactId><packaging>war</packaging>'
    + '<build><plugins><plugin><artifactId>tomcat7-maven-plugin</artifactId></plugin></plugins></build>'
    + `<dependencies>${dependency('${project.groupId}', '${shared.name}')}</dependencies>`
    + `<dependencyManagement><dependencies>${dependency('example', 'unused')}</dependencies></dependencyManagement>`
    + `<profiles><profile><id>normal</id><activation><activeByDefault>true</activeByDefault></activation><dependencies>${dependency('${parent.groupId}', 'normal')}</dependencies></profile>`
    + `<profile><id>micro</id><properties><library>micro</library></properties><dependencies>${dependency('${project.parent.groupId}', '${library}')}${dependency('example', 'unused', 'test')}</dependencies></profile></profiles>`)
  const options = { envContext: { effective: { f9: {}, frontend: {} } } }
  const [app] = await discoverProjects(root, options)
  const names = topology => topology.relatedModules.map(module => module.name).sort()
  assert.deepEqual(names(app.maven), ['normal', 'root', 'shared'])
  assert.deepEqual(names(app.maven.profileTopologies.normal), names(app.maven))
  assert.deepEqual(names(app.maven.profileTopologies.micro), ['micro', 'root', 'shared'])
  assert.deepEqual(app.maven.profileTopologies.micro.parentAggregator.moduleArgs, ['micro', 'shared'])
  const direct = await inspectProject(join(root, 'web'), { ...options, workspaceRoot: root })
  assert.deepEqual(direct.maven.profileTopologies, app.maven.profileTopologies)
})

test('finds a common F9 reactor across nested aggregation branches and selects only related sources', async t => {
  const workspace = await mkdtemp(join(tmpdir(), 'dsh-f9-nested-reactor-'))
  t.after(() => rm(workspace, { recursive: true, force: true }))
  const coordinate = id => '<groupId>com.epoint.demo</groupId><artifactId>' + id + '</artifactId><version>1</version>'
  async function writePom(path, name, packaging, { parent, modules = [], dependencies = [], extra = '' } = {}) {
    const dir = join(workspace, ...path.split('/'))
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'pom.xml'), '<project><modelVersion>4.0.0</modelVersion>'
      + (parent ? '<parent>' + coordinate(parent) + '</parent>' : '')
      + coordinate(name) + '<packaging>' + packaging + '</packaging>'
      + (modules.length ? '<modules>' + modules.map(module => '<module>' + module + '</module>').join('') + '</modules>' : '')
      + (dependencies.length ? '<dependencies>' + dependencies.map(dep => '<dependency>' + coordinate(dep) + '</dependency>').join('') + '</dependencies>' : '')
      + extra + '</project>')
  }

  await writePom('', 'bridge-reactor', 'pom', { modules: ['common', 'components', 'web'] })
  await writePom('common', 'ds-common', 'jar')
  await writePom('components', 'components', 'pom', { modules: ['asset suite', 'bidcheck'] })
  for (const [name, branch] of [['asset', 'asset suite'], ['bidcheck', 'bidcheck']]) {
    const dir = 'components/' + branch
    const parent = name + '-parent'
    await writePom(dir, parent, 'pom', { modules: ['api', 'service', 'other'] })
    await writePom(dir + '/api', name + '-api', 'jar', { parent, dependencies: ['ds-common'] })
    await writePom(dir + '/service', name + '-service', 'jar', { parent, dependencies: [name + '-api'] })
    await writePom(dir + '/other', name + '-other', 'jar', { parent })
  }
  await writePom('web', 'bridge-web', 'war', {
    dependencies: ['asset-service', 'bidcheck-service'],
    extra: '<build><plugins><plugin><artifactId>tomcat7-maven-plugin</artifactId></plugin></plugins></build>',
  })

  const options = { envContext: { effective: { f9: {} } } }
  const [app] = await discoverProjects(workspace, options)
  assert.equal(app.maven.parentAggregator, null)
  assert.deepEqual(app.maven.syncReactor, {
    directory: await fs.realpath(workspace),
    moduleArgs: [
      'common', 'components/asset suite/api', 'components/asset suite/service',
      'components/bidcheck/api', 'components/bidcheck/service',
    ],
  })
  const [direct] = await discoverProjects(join(workspace, 'web'), options)
  assert.deepEqual(direct.maven.syncReactor, app.maven.syncReactor)

  await writePom('components/asset suite', 'asset-parent', 'pom', {
    modules: ['api', 'service', 'other'], dependencies: ['ds-common'],
  })
  const [withParentDependency] = await discoverProjects(workspace, options)
  assert.equal(withParentDependency.maven.syncReactor, undefined)
  assert.ok(withParentDependency.maven.relatedModules.findIndex(module => module.name === 'ds-common')
    < withParentDependency.maven.relatedModules.findIndex(module => module.name === 'asset-parent'))

  await writePom('components/asset suite', 'asset-parent', 'pom', { modules: ['api', 'service', 'other'] })
  await writePom('components', 'components', 'pom', { modules: ['asset suite'] })
  const [withoutCommonReactor] = await discoverProjects(workspace, options)
  assert.equal(withoutCommonReactor.maven.syncReactor, undefined)
  assert.ok(withoutCommonReactor.maven.relatedModules.some(module => module.name === 'bidcheck-service'))
})

test('discovers F9 WARs using the parent POM in the configured local Maven repository', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-f9-parent-repo-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const workspace = join(root, 'workspace')
  const repository = join(root, 'custom Maven repository')
  const parentDir = join(repository, 'com', 'epoint', 'test', 'web-parent', '1')
  const settings = join(root, 'project-settings.xml')
  const defaultSettings = join(root, 'global-settings.xml')
  const tomcat = '<build><plugins><plugin><groupId>org.apache.tomcat.maven</groupId>'
    + '<artifactId>tomcat7-maven-plugin</artifactId><version>2.2</version>'
    + '<configuration><port>${maven.tomcat.port}</port><path>${site.prefix}/${project.artifactId}</path></configuration>'
    + '</plugin></plugins></build>'
  await mkdir(parentDir, { recursive: true })
  await mkdir(join(workspace, '.devflow'), { recursive: true })
  await writeFile(join(parentDir, 'web-parent-1.pom'), '<project><groupId>com.epoint.test</groupId>'
    + '<artifactId>web-parent</artifactId><version>1</version><packaging>pom</packaging>'
    + '<properties><maven.tomcat.port>8180</maven.tomcat.port><site.prefix>/bridge</site.prefix></properties>'
    + tomcat + '</project>')
  await writeFile(settings, '<settings><localRepository>' + repository + '</localRepository></settings>')
  await writeFile(defaultSettings, '<settings><localRepository>' + join(root, 'unused-repo') + '</localRepository></settings>')
  await writeFile(join(workspace, '.devflow', 'local.json'), JSON.stringify({ mavenSettings: settings }))
  await writeFile(join(workspace, 'pom.xml'), '<project><groupId>com.epoint.test</groupId>'
    + '<artifactId>web-parent</artifactId><version>1</version><packaging>pom</packaging></project>')

  for (const [name, extra] of [
    ['bidder', '<properties><maven.tomcat.port>8181</maven.tomcat.port></properties>'],
    ['frame', ''],
  ]) {
    const web = join(workspace, name)
    await mkdir(web)
    await writeFile(join(web, 'pom.xml'), '<project><parent><groupId>com.epoint.test</groupId>'
      + '<artifactId>web-parent</artifactId><version>1</version><relativePath/></parent>'
      + '<artifactId>' + name + '</artifactId><packaging>war</packaging>' + extra + '</project>')
  }
  for (const [name, port] of [['workflow', 8180], ['workflow-new', 8190]]) {
    const web = join(workspace, name)
    await mkdir(web)
    await writeFile(join(web, 'pom.xml'), '<project><groupId>com.epoint.test</groupId><artifactId>' + name
      + '</artifactId><version>1</version><packaging>war</packaging><properties><maven.tomcat.port>' + port
      + '</maven.tomcat.port><site.prefix>/direct</site.prefix></properties>' + tomcat + '</project>')
  }

  const envContext = { effective: { f9: { mavenSettings: defaultSettings } }, settings: { f9: { mavenSettings: defaultSettings } } }
  const realReadFile = fs.readFile
  const read = t.mock.method(fs, 'readFile', realReadFile)
  const expectedParent = join(parentDir, 'web-parent-1.pom')
  syncBuiltinESMExports()
  let projects
  try {
    projects = await discoverProjects(workspace, { envContext })
    assert.equal(read.mock.calls.filter(call => call.arguments[0] === expectedParent).length, 1)
  } finally {
    read.mock.restore()
    syncBuiltinESMExports()
  }
  assert.deepEqual(projects.map(project => [project.name, project.port, project.contextPath]), [
    ['bidder', 8181, '/bridge/bidder/'], ['frame', 8180, '/bridge/frame/'],
    ['workflow', 8180, '/direct/workflow/'], ['workflow-new', 8190, '/direct/workflow-new/'],
  ])
  for (const app of projects.slice(0, 2)) {
    assert.equal(app.maven.tomcat7Inherited, true)
    assert.equal(app.maven.toolchain.mavenSettings, settings)
    const [direct] = await discoverProjects(app.directory, { envContext })
    assert.equal(direct.url, app.url)
    const inspected = await inspectProject(app.directory, { workspaceRoot: workspace, envContext })
    assert.equal(inspected.url, app.url)
  }
})

test('resolves the F9 relative parent chain and only uses matching, inherited Tomcat declarations', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-f9-parent-relative-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const web = join(root, 'web')
  const base = join(root, 'shared configuration')
  await mkdir(web)
  await mkdir(base)
  const plugin = '<build><plugins><plugin><groupId>org.apache.tomcat.maven</groupId>'
    + '<artifactId>tomcat7-maven-plugin</artifactId><configuration><port>8190</port>'
    + '<path>/${project.artifactId}</path></configuration></plugin></plugins></build>'
  const project = (artifact, inner) => '<project><groupId>com.epoint.test</groupId><artifactId>' + artifact
    + '</artifactId><version>1</version><packaging>pom</packaging>' + inner + '</project>'
  const parent = artifact => '<parent><groupId>com.epoint.test</groupId><artifactId>' + artifact
    + '</artifactId><version>1</version>'
  const parentPom = join(root, 'pom.xml')
  const basePom = join(base, 'pom.xml')
  const envContext = { effective: { f9: {} } }
  await writeFile(parentPom, project('parent', parent('base') + '<relativePath>shared configuration</relativePath></parent>'))
  await writeFile(join(web, 'pom.xml'), '<project>' + parent('parent') + '</parent>'
    + '<artifactId>epoint-child</artifactId><packaging>war</packaging></project>')
  await writeFile(basePom, project('base', plugin))

  const [app] = await discoverProjects(root, { envContext })
  assert.equal(app?.url, 'http://localhost:8190/epoint-child/')
  await writeFile(basePom, project('different-parent', plugin))
  assert.deepEqual(await discoverProjects(root, { envContext }), [])
  await writeFile(basePom, project('base', plugin.replace('<configuration>', '<inherited>false</inherited><configuration>')))
  assert.deepEqual(await discoverProjects(root, { envContext }), [])
})

test('discovers F9 9.3.4 legacy WAR with plugin port, nested folders, and topological loose jars', async t => {
  const workspace = await mkdtemp(join(tmpdir(), 'dsh-f9-legacy-'))
  t.after(() => rm(workspace, { recursive: true, force: true }))

  const nestedGroup = join(workspace, '7.11（升级专用）网厅')
  const apiDir = join(nestedGroup, 'epoint-web-zwdt-qh-api')
  const implDir = join(nestedGroup, 'epoint-web-zwdt-qh-impl')
  const qhDir = join(nestedGroup, 'epoint-web-zwdt-qh')
  const warDir = join(nestedGroup, 'epoint-web-qhzwdt')

  await mkdir(apiDir, { recursive: true })
  await mkdir(implDir, { recursive: true })
  await mkdir(qhDir, { recursive: true })
  await mkdir(join(warDir, 'src', 'main', 'webapp', 'WEB-INF'), { recursive: true })

  await writeFile(join(apiDir, 'pom.xml'),
    '<project><groupId>epoint.qh</groupId><artifactId>epoint-web-zwdt-qh-api</artifactId><version>0.0.1</version></project>')
  await writeFile(join(implDir, 'pom.xml'),
    '<project><groupId>epoint.qh</groupId><artifactId>epoint-web-zwdt-qh-impl</artifactId><version>0.0.1</version><dependencies><dependency><groupId>epoint.qh</groupId><artifactId>epoint-web-zwdt-qh-api</artifactId></dependency></dependencies></project>')
  await writeFile(join(qhDir, 'pom.xml'),
    '<project><groupId>epoint.qh</groupId><artifactId>epoint-web-zwdt-qh</artifactId><version>0.0.1</version><dependencies><dependency><groupId>epoint.qh</groupId><artifactId>epoint-web-zwdt-qh-impl</artifactId></dependency></dependencies></project>')
  await writeFile(join(warDir, 'pom.xml'), [
    '<project>',
    '  <groupId>com.epoint.qhzwfw</groupId>',
    '  <artifactId>epoint-web-qhzwdt</artifactId>',
    '  <packaging>war</packaging>',
    '  <dependencies>',
    '    <dependency><groupId>epoint.qh</groupId><artifactId>epoint-web-zwdt-qh</artifactId></dependency>',
    '  </dependencies>',
    '  <build><plugins><plugin>',
    '    <groupId>org.apache.tomcat.maven</groupId><artifactId>tomcat7-maven-plugin</artifactId>',
    '    <!-- <configuration><port>9999</port></configuration> -->',
    '    <configuration><path>/${project.artifactId}</path><port>8070</port><url>http://localhost:8070/</url></configuration>',
    '  </plugin></plugins></build>',
    '</project>',
  ].join('\n'))
  await writeFile(join(warDir, 'src', 'main', 'webapp', 'WEB-INF', 'web.xml'),
    '<web-app><context-param><param-name>contextConfigLocation</param-name><param-value>classpath:spring/appcontext.xml</param-value></context-param><listener><listener-class>org.springframework.web.context.ContextLoaderListener</listener-class></listener></web-app>')

  const [p] = await discoverProjects(workspace)
  assert.equal(p.framework, 'f9')
  assert.equal(p.displayName, '7.11（升级专用）网厅 / epoint-web-qhzwdt')
  assert.equal(p.port, 8070)
  assert.equal(p.url, 'http://localhost:8070/epoint-web-qhzwdt/')
  assert.equal(p.mainClass, null)
  assert.equal(p.maven.tomcatPortSource, 'plugin')
  assert.equal(p.maven.hasApplicationProps, false)
  assert.equal(p.maven.parentAggregator, null)
  assert.deepEqual(p.maven.relatedModules.map(m => m.artifactId), [
    'epoint-web-zwdt-qh-api',
    'epoint-web-zwdt-qh-impl',
    'epoint-web-zwdt-qh',
  ])
})

test('discovers cross-directory F9 dependencies including BOM parent pom', async t => {
  const workspace = await mkdtemp(join(tmpdir(), 'dsh-f9-cross-'))
  t.after(() => rm(workspace, { recursive: true, force: true }))

  const bomDir = join(workspace, '事项中心', 'epoint-zwfwbase-dependencies')
  const warDir = join(workspace, '事项中心', 'epoint-zwfwbase-web')
  const libDir = join(workspace, 'epoint-zwfw-nomanwindow')
  await mkdir(bomDir, { recursive: true })
  await mkdir(warDir, { recursive: true })
  await mkdir(libDir, { recursive: true })

  await writeFile(join(bomDir, 'pom.xml'),
    '<project><groupId>com.epoint.zwfwbase</groupId><artifactId>epoint-zwfwbase-dependencies</artifactId><version>5.0</version><packaging>pom</packaging></project>')
  await writeFile(join(libDir, 'pom.xml'),
    '<project><groupId>com.epoint.zwfw</groupId><artifactId>epoint-zwfw-nomanwindow</artifactId><version>1.0</version></project>')
  await writeFile(join(warDir, 'pom.xml'), [
    '<project>',
    '  <parent><groupId>com.epoint.zwfwbase</groupId><artifactId>epoint-zwfwbase-dependencies</artifactId><version>5.0</version></parent>',
    '  <artifactId>epoint-zwfwbase-web</artifactId>',
    '  <packaging>war</packaging>',
    '  <properties><maven.tomcat.port>8081</maven.tomcat.port><maven.tomcat.path>/${project.artifactId}</maven.tomcat.path></properties>',
    '  <dependencies><dependency><groupId>com.epoint.zwfw</groupId><artifactId>epoint-zwfw-nomanwindow</artifactId></dependency></dependencies>',
    '  <build><plugins><plugin><groupId>org.apache.tomcat.maven</groupId><artifactId>tomcat7-maven-plugin</artifactId></plugin></plugins></build>',
    '</project>',
  ].join('\n'))

  const [p] = await discoverProjects(workspace)
  assert.equal(p.displayName, '事项中心 / epoint-zwfwbase-web')
  assert.equal(p.port, 8081)
  assert.deepEqual(p.maven.relatedModules.map(m => m.artifactId).sort(), [
    'epoint-zwfw-nomanwindow',
    'epoint-zwfwbase-dependencies',
  ])
})

test('discovers generic Vite/Vue frontends with pm detection and respects container vs project grouping', async t => {
  const container = await mkdtemp(join(tmpdir(), 'dsh-container-'))
  t.after(() => rm(container, { recursive: true, force: true }))

  // 容器根目录下的 1 个直接 WAR + 2 个多级项目 + 1 个无关独立前端
  const rootWar = join(container, 'root-war')
  await mkdir(rootWar, { recursive: true })
  await writeFile(join(rootWar, 'pom.xml'),
    '<project><artifactId>root-war</artifactId><packaging>war</packaging><properties><maven.tomcat.port>8050</maven.tomcat.port></properties><build><plugins><plugin><artifactId>tomcat7-maven-plugin</artifactId></plugin></plugins></build></project>')

  const p953 = join(container, 'proj-a', 'epoint-web')
  const feA = join(container, 'proj-a', 'custom-fe')
  await mkdir(join(p953, 'src', 'main', 'resources'), { recursive: true })
  await mkdir(feA, { recursive: true })
  await writeFile(join(p953, 'build.gradle.kts'), 'epointWebPackaging {\n  packageProfile.set("local-dev")\n}\n')
  await writeFile(join(p953, 'src', 'main', 'resources', 'application.properties'), 'server.port=8380\nserver.servlet.context-path=/epoint-web\n')
  await writeFile(join(feA, 'package.json'), JSON.stringify({ name: 'custom-fe', scripts: { dev: 'vite' } }))
  await writeFile(join(feA, 'vite.config.ts'), "const BACKEND_SERVER_URL = 'http://localhost:8380';\nexport default { server: { port: 5174 } }\n")
  await writeFile(join(feA, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n')

  const pYc = join(container, 'demo-suite', '事项中心', 'zwfw-web')
  const feYc = join(container, 'demo-suite', '政务', 'h5-vue')
  const modYc = join(container, 'demo-suite', 'shared-mod')
  await mkdir(pYc, { recursive: true })
  await mkdir(feYc, { recursive: true })
  await mkdir(modYc, { recursive: true })
  await writeFile(join(modYc, 'pom.xml'), '<project><groupId>com.ep</groupId><artifactId>shared-mod</artifactId><version>1.0</version></project>')
  await writeFile(join(pYc, 'pom.xml'),
    '<project><groupId>com.epoint.zwfw</groupId><artifactId>zwfw-web</artifactId><packaging>war</packaging><properties><maven.tomcat.port>8081</maven.tomcat.port></properties><dependencies><dependency><groupId>com.ep</groupId><artifactId>shared-mod</artifactId></dependency></dependencies><build><plugins><plugin><artifactId>tomcat7-maven-plugin</artifactId></plugin></plugins></build></project>')
  await writeFile(join(feYc, 'package.json'), JSON.stringify({ name: 'h5-vue', scripts: { dev: 'vite --host 127.0.0.1 --port 5175 --strictPort' } }))
  await writeFile(join(feYc, 'vite.config.js'), 'export default {}\n')
  await writeFile(join(feYc, 'package-lock.json'), '{}')

  // 无关纯前端 & 非 Web Node 项目在容器级扫描时应被过滤
  const miscFe = join(container, 'knowledge', 'docs-web')
  await mkdir(miscFe, { recursive: true })
  await writeFile(join(miscFe, 'package.json'), JSON.stringify({ name: 'docs-web', scripts: { dev: 'vite' } }))
  await writeFile(join(miscFe, 'vite.config.js'), 'export default {}\n')

  const list = await discoverProjects(container)
  assert.ok(list.some(p => p.framework === 'frontend' && p.name === 'custom-fe' && p.web?.packageManager === 'pnpm' && p.port === 5174))
  assert.ok(list.some(p => p.framework === 'frontend' && p.name === 'h5-vue' && p.web?.packageManager === 'npm' && p.port === 5175))
  assert.equal(list.some(p => p.name === 'docs-web'), false)

  const containerGroup = computeFolderGroups(list, container)
  assert.equal(containerGroup.isContainerRoot, true)
  assert.equal(containerGroup.byDir.get(list.find(p => p.name === 'h5-vue').directory)?.groupName, 'demo-suite')
  assert.equal(containerGroup.byDir.get(list.find(p => p.name === 'h5-vue').directory)?.subPath, '政务')

  // 单独打开 demo-suite 时因为存在根共享模块 shared-mod，整体保留为单个 demo-suite 组
  const ycList = await discoverProjects(join(container, 'demo-suite'))
  const ycGroup = computeFolderGroups(ycList, join(container, 'demo-suite'))
  assert.equal(ycGroup.isContainerRoot, false)
  assert.equal(ycGroup.byDir.get(ycList.find(p => p.name === 'h5-vue').directory)?.groupName, 'demo-suite')

  // 单独打开纯前端目录时能识别，非 Web 脚本则忽略
  const standaloneFe = await inspectFrontendProject(miscFe)
  assert.equal(standaloneFe?.framework, 'frontend')
  const nonWeb = join(container, 'cli-tool')
  await mkdir(nonWeb, { recursive: true })
  await writeFile(join(nonWeb, 'package.json'), JSON.stringify({ name: 'cli', scripts: { dev: 'node index.js' } }))
  assert.equal(await inspectFrontendProject(nonWeb), null)
})

test('ignores Vite/Vue frontends nested inside or alongside a pom.xml Maven project', async t => {
  const ws = await mkdtemp(join(tmpdir(), 'dsh-fe-maven-'))
  t.after(() => rm(ws, { recursive: true, force: true }))

  const warDir = join(ws, 'zwbg-soa')
  const nestedJarMod = join(ws, 'zwbg-soa-weknora')
  const nestedH5 = join(nestedJarMod, 'h5-vue')
  const selfPomFe = join(ws, 'epoint-wrxq-kiosk')
  const realFe = join(ws, 'standalone-web')

  await mkdir(warDir, { recursive: true })
  await mkdir(nestedH5, { recursive: true })
  await mkdir(selfPomFe, { recursive: true })
  await mkdir(realFe, { recursive: true })

  await writeFile(join(warDir, 'pom.xml'),
    '<project><groupId>com.epoint.zwbg</groupId><artifactId>zwbg-soa</artifactId><packaging>war</packaging><properties><maven.tomcat.port>8089</maven.tomcat.port></properties><build><plugins><plugin><artifactId>tomcat7-maven-plugin</artifactId></plugin></plugins></build></project>')
  await writeFile(join(nestedJarMod, 'pom.xml'), '<project><artifactId>zwbg-soa-weknora</artifactId><packaging>jar</packaging></project>')
  await writeFile(join(nestedH5, 'package.json'), JSON.stringify({ name: 'h5-vue', scripts: { dev: 'vite' } }))
  await writeFile(join(nestedH5, 'vite.config.js'), 'export default { server: { port: 5175 } }\n')

  await writeFile(join(selfPomFe, 'pom.xml'), '<project><artifactId>epoint-wrxq-kiosk</artifactId><packaging>jar</packaging></project>')
  await writeFile(join(selfPomFe, 'package.json'), JSON.stringify({ name: 'epoint-wrxq-kiosk', scripts: { dev: 'vite' } }))
  await writeFile(join(selfPomFe, 'vite.config.js'), 'export default { server: { port: 5173 } }\n')

  await writeFile(join(realFe, 'package.json'), JSON.stringify({ name: 'standalone-web', scripts: { dev: 'vite' } }))
  await writeFile(join(realFe, 'vite.config.js'), 'export default { server: { port: 5174 } }\n')

  assert.equal(await inspectFrontendProject(nestedH5), null)
  assert.equal(await inspectFrontendProject(selfPomFe), null)
  assert.equal((await inspectFrontendProject(realFe))?.framework, 'frontend')

  const list = await discoverProjects(ws)
  assert.deepEqual(list.map(p => p.name).sort(), ['standalone-web', 'zwbg-soa'])
})

test('detects sibling vue-web package manager instead of hardcoding pnpm and applies settings priority for F9', async t => {
  const ws = await mkdtemp(join(tmpdir(), 'dsh-fe-pm-'))
  t.after(() => rm(ws, { recursive: true, force: true }))

  const f9Dir = join(ws, 'epoint-web')
  const vueDir = join(ws, 'vue-web')
  const globalJdk8 = join(ws, 'global-jdk8')
  const localJdk8 = join(ws, 'local-jdk8')
  const mvnDir = join(ws, 'maven')

  await mkdir(join(f9Dir, 'src', 'main', 'resources'), { recursive: true })
  await mkdir(vueDir, { recursive: true })
  await mkdir(join(globalJdk8, 'bin'), { recursive: true })
  await mkdir(join(localJdk8, 'bin'), { recursive: true })
  await mkdir(join(mvnDir, 'bin'), { recursive: true })

  await writeFile(join(globalJdk8, 'bin', 'java.exe'), '')
  await writeFile(join(globalJdk8, 'release'), 'JAVA_VERSION="1.8.0_301"\n')
  await writeFile(join(localJdk8, 'bin', 'java.exe'), '')
  await writeFile(join(localJdk8, 'release'), 'JAVA_VERSION="1.8.0_401"\n')
  await writeFile(join(mvnDir, 'bin', 'mvn.bat'), '@echo off\r\n')

  await writeFile(join(f9Dir, 'pom.xml'),
    '<project><artifactId>epoint-web</artifactId><packaging>war</packaging><build><plugins><plugin><artifactId>tomcat7-maven-plugin</artifactId></plugin></plugins></build></project>')
  await writeFile(join(vueDir, 'package.json'), JSON.stringify({ name: 'vue-web', scripts: { dev: 'vite' } }))
  await writeFile(join(vueDir, 'vite.config.ts'), 'export default { server: { port: 5178 } }\n')
  await writeFile(join(vueDir, 'package-lock.json'), '{}')

  const [pGlobal] = await discoverProjects(ws, {
    settings: {
      f9: {
        javaHome: globalJdk8,
        mavenBin: join(mvnDir, 'bin', 'mvn.bat'),
      },
    },
  })
  assert.equal(pGlobal.frontend?.packageManager, 'npm')
  assert.ok(/npm/i.test(pGlobal.frontend?.launcher || ''))
  assert.equal(pGlobal.maven.toolchain.javaHome, globalJdk8)
  assert.equal(pGlobal.maven.toolchain.mavenBin, join(mvnDir, 'bin', 'mvn.bat'))

  // 项目级 .devflow/local.json 优先级高于全局配置
  await mkdir(join(ws, '.devflow'), { recursive: true })
  await writeFile(join(ws, '.devflow', 'local.json'), JSON.stringify({ javaHome: localJdk8 }))
  const [pLocal] = await discoverProjects(ws, {
    settings: {
      f9: {
        javaHome: globalJdk8,
        mavenBin: join(mvnDir, 'bin', 'mvn.bat'),
      },
    },
  })
  assert.equal(pLocal.maven.toolchain.javaHome, localJdk8)
})

test('detects F10 Gradle wrapper and project-level gradle.properties org.gradle.java.home prior to global defaults', async t => {
  const ws = await mkdtemp(join(tmpdir(), 'dsh-f10-local-hints-'))
  t.after(() => rm(ws, { recursive: true, force: true }))

  const f10Dir = join(ws, 'epoint-web')
  const jdk21Dir = join(ws, 'jdk-21.0.11')
  const wrapperBat = join(f10Dir, 'gradlew.bat')
  await mkdir(join(f10Dir, 'src', 'main', 'resources'), { recursive: true })
  await mkdir(join(jdk21Dir, 'bin'), { recursive: true })
  await writeFile(join(jdk21Dir, 'bin', 'java.exe'), '')
  await writeFile(join(jdk21Dir, 'release'), 'JAVA_VERSION="21.0.11"\n')
  await writeFile(join(f10Dir, 'build.gradle.kts'), 'epointWebPackaging {\n  packageProfile.set("local-dev")\n}\n')
  await writeFile(join(f10Dir, 'settings.gradle.kts'), 'rootProject.name = "epoint-web"\n')
  await writeFile(wrapperBat, '@echo off\r\n')
  await writeFile(join(f10Dir, 'gradle.properties'), `org.gradle.java.home=${jdk21Dir.replace(/\\/g, '/')}\r\n`)

  const [proj] = await discoverProjects(ws, {
    envContext: {
      settings: { f10: { gradleLauncher: '', javaHome: '' } },
      resolved: { f10: { gradleLauncher: { status: 'missing', source: 'none' }, javaHome: { status: 'missing', source: 'none' } } },
      effective: { f10: { gradleLauncher: '', javaHome: '' }, frontend: {} },
    },
  })
  assert.equal(proj.framework, 'f10')
  assert.equal(proj.f10.toolchain.gradleLauncher, wrapperBat)
  assert.equal(proj.f10.toolchain.gradleSource, 'wrapper')
  assert.equal(proj.f10.toolchain.javaHome, jdk21Dir)
})

test('F10 project discovery requires version metadata for a suggested JDK', async t => {
  const { workspace, root } = await fixture(t)
  const suggestedJdk = join(workspace, 'jdk-21')
  await mkdir(join(suggestedJdk, 'bin'), { recursive: true })
  await writeFile(join(suggestedJdk, 'bin', 'java.exe'), '')
  await writeFile(join(root, 'gradle.properties'), `org.gradle.java.home=${suggestedJdk.replace(/\\/g, '/')}\n`)

  const [proj] = await discoverProjects(workspace, {
    envContext: { effective: { f10: {}, frontend: {} } },
  })
  assert.equal(proj.f10.toolchain.javaHome, '')
})

test('F10 discovery prefers explicit Gradle settings over a wrapper', async t => {
  const { workspace, root } = await fixture(t)
  const manualLauncher = join(workspace, 'configured Gradle.cmd')
  const projectLauncher = join(workspace, 'project Gradle.cmd')
  await Promise.all([
    writeFile(join(root, 'gradlew.bat'), '@echo off'),
    writeFile(manualLauncher, '@echo off'),
    writeFile(projectLauncher, '@echo off'),
  ])
  const envContext = {
    resolved: { f10: { gradleLauncher: { source: 'manual', status: 'manual' } } },
    effective: { f10: { gradleLauncher: manualLauncher }, frontend: {} },
  }
  const [globalProject] = await discoverProjects(workspace, { envContext })
  assert.equal(globalProject.f10.toolchain.gradleLauncher, manualLauncher)
  assert.equal(globalProject.f10.toolchain.gradleSource, 'manual')

  await mkdir(join(root, '.devflow'))
  await writeFile(join(root, '.devflow', 'local.json'), JSON.stringify({ gradleLauncher: projectLauncher }))
  const [overriddenProject] = await discoverProjects(workspace, { envContext })
  assert.equal(overriddenProject.f10.toolchain.gradleLauncher, projectLauncher)
  assert.equal(overriddenProject.f10.toolchain.gradleSource, 'project')
})

test('parsePortArgs handles all port flag forms, last-wins duplicates, and invalid diagnostics', () => {
  assert.deepEqual(parsePortArgs(['--host', '--port', '5174']), { present: true, port: 5174, rawValue: '5174', diagnostic: null })
  assert.deepEqual(parsePortArgs(['--port=5175']), { present: true, port: 5175, rawValue: '5175', diagnostic: null })
  assert.deepEqual(parsePortArgs(['-p', '5176']), { present: true, port: 5176, rawValue: '5176', diagnostic: null })
  assert.deepEqual(parsePortArgs(['-p=5177']), { present: true, port: 5177, rawValue: '5177', diagnostic: null })
  assert.deepEqual(parsePortArgs(['--port', '"5178"']), { present: true, port: 5178, rawValue: '"5178"', diagnostic: null })
  assert.deepEqual(parsePortArgs(['--port', '5173', '--port=5174', '-p', '5179']), { present: true, port: 5179, rawValue: '5179', diagnostic: null })
  assert.deepEqual(parsePortArgs(['--host', '0.0.0.0', '--strictPort']), { present: false, port: null, rawValue: null, diagnostic: null })

  const invalidLast = parsePortArgs(['--port', '5174', '--port=70000'])
  assert.equal(invalidLast.present, true)
  assert.equal(invalidLast.port, null)
  assert.match(invalidLast.diagnostic, /70000/)

  const missingVal = parsePortArgs(['--host', '-p'])
  assert.equal(missingVal.present, true)
  assert.equal(missingVal.port, null)
  assert.match(missingVal.diagnostic, /缺少/)
})

test('readEuiDevPort and frontend discovery enforce eui.config > scripts > bundler > default priority without climbing outside workspace', async t => {
  const outer = await mkdtemp(join(tmpdir(), 'dsh-eui-port-'))
  t.after(() => rm(outer, { recursive: true, force: true }))

  // Outer eui.config.json outside workspaceRoot must never be read
  await writeFile(join(outer, 'eui.config.json'), JSON.stringify({
    projects: { leaked: { adapter: 'frontend', path: 'ws/frontend', dev: { args: ['--port', '5999'] } } },
  }))

  const ws = join(outer, 'ws')
  const backend = join(ws, 'epoint-web')
  const fe = join(ws, 'frontend')
  const otherFe = join(ws, 'other-fe')
  const vueWeb = join(ws, 'vue-web')
  await Promise.all([
    mkdir(join(backend, 'src', 'main', 'resources'), { recursive: true }),
    mkdir(fe, { recursive: true }),
    mkdir(otherFe, { recursive: true }),
    mkdir(join(vueWeb, 'src'), { recursive: true }),
  ])
  await writeFile(join(backend, 'build.gradle.kts'), 'epointWebPackaging {}\n')
  await writeFile(join(backend, 'src', 'main', 'resources', 'application.properties'), 'server.port=8380\n')
  await writeFile(join(ws, 'pnpm-workspace.yaml'), "packages:\n  - 'frontend'\n  - 'other-fe'\n")
  await writeFile(join(ws, 'eui.config.json'), '\uFEFF' + JSON.stringify({
    projects: {
      frontend: { adapter: 'frontend', path: './frontend', dev: { args: ['--host', '--port=5173', '--port', '5174'] } },
      legacyVue: { adapter: 'frontend', path: 'vue-web', dev: { args: ['-p=5184'] } },
    },
  }))

  // 1) eui.config.json 5174 overrides scripts.dev (5179) and vite.config.js (5178)
  await writeFile(join(fe, 'package.json'), JSON.stringify({ name: 'frontend', scripts: { dev: 'vite --port 5179' } }))
  await writeFile(join(fe, 'vite.config.js'), 'export default { server: { port: 5178 } }\n')
  // 2) unmatched other-fe uses scripts.dev (5176) over vite.config.js (5178)
  await writeFile(join(otherFe, 'package.json'), JSON.stringify({ name: 'other-fe', scripts: { dev: 'vite -p=5176' } }))
  await writeFile(join(otherFe, 'vite.config.js'), 'export default { server: { port: 5178 } }\n')
  // 3) legacy vue-web inside backend also honors workspace eui.config.json (5184)
  await writeFile(join(vueWeb, 'package.json'), JSON.stringify({ name: 'vue-web', scripts: { dev: 'vite' } }))
  await writeFile(join(vueWeb, 'vite.config.js'), 'export default { server: { port: 5173 } }\n')
  await writeFile(join(vueWeb, 'src', 'config.js'), "const BASEPATH = '/epoint-web/home/';\n")

  // Standalone readEuiDevPort without workspaceRoot must not climb into outer
  assert.equal((await readEuiDevPort(fe, '')).present, false)
  assert.equal((await readEuiDevPort(fe, ws)).port, 5174)

  const projects = await discoverProjects(ws, { envContext: { effective: { f10: {}, frontend: {} } } })
  const feProj = projects.find(p => p.directory.endsWith('frontend'))
  const otherProj = projects.find(p => p.directory.endsWith('other-fe'))
  const backendProj = projects.find(p => p.framework === 'f10')
  assert.equal(feProj.port, 5174)
  assert.equal(feProj.portSource, 'eui-config')
  assert.equal(feProj.url, 'http://localhost:5174/')
  assert.equal(otherProj.port, 5176)
  assert.equal(otherProj.portSource, 'package-script')
  assert.equal(backendProj.frontend?.port, 5184)
  assert.equal(backendProj.frontend?.portSource, 'eui-config')

  // Priority 5 & 6: vite.config.js -> framework default (5173 / 8080)
  await writeFile(join(otherFe, 'package.json'), JSON.stringify({ name: 'other-fe', scripts: { dev: 'vite' } }))
  assert.equal((await inspectFrontendProject(otherFe, { workspaceRoot: ws })).port, 5178)
  await writeFile(join(otherFe, 'vite.config.js'), 'export default {}\n')
  assert.equal((await inspectFrontendProject(otherFe, { workspaceRoot: ws })).port, 5173)

  // Invalid port in eui.config.json records clear diagnostic and does NOT silently fall back to 5173
  await writeFile(join(ws, 'eui.config.json'), JSON.stringify({
    projects: { frontend: { adapter: 'frontend', path: './frontend', dev: { args: ['--port', '99999'] } } },
  }))
  const brokenFe = await inspectFrontendProject(fe, { workspaceRoot: ws })
  assert.equal(brokenFe.port, null)
  assert.equal(brokenFe.url, null)
  assert.match(brokenFe.portDiagnostic, /99999/)
})
