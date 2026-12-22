import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  parseJdbcUrl,
  parseProperties,
  readConfigFile,
  readStructuredConfig,
  replaceJdbcUrlHostPort,
  saveStructuredConfig,
  summarizeJdbcUrl,
  syncViteBackendUrl,
  testJdbcConnection,
  updatePomTomcatConfig,
  updatePropertiesText,
  writeConfigFile,
} from '../config.js'

test('仅替换 JDBC 地址，保留实例名、服务名、参数和相似主机', () => {
  for (const url of [
    'jdbc:mysql://db:1234/x?copy=db:1234', 'jdbc:oracle:thin:@//db:1234/svc',
    'jdbc:oracle:thin:@db:1234:ORCL', 'jdbc:sqlserver://db:1234;databaseName=test',
    'jdbc:dm://db:1234/db', 'jdbc:postgresql://db:1234/db?user=db',
  ]) {
    assert.equal(replaceJdbcUrlHostPort(url, 'DB:1234', 'new-db:2345'), url.replace('db:1234', 'new-db:2345'))
    assert.equal(replaceJdbcUrlHostPort(url, 'db', 'new-db'), url.replace('db:1234', 'new-db:1234'))
    for (const from of ['db:123', 'db:12345', 'd', 'other']) assert.equal(replaceJdbcUrlHostPort(url, from, 'new-db'), url)
  }
  for (const url of [
    'jdbc:oracle:thin:@(DESCRIPTION=(ADDRESS=(HOST=db)(PORT=1234))(CONNECT_DATA=(SID=db)))',
    'jdbc:sqlserver://;serverName=db;portNumber=1234;databaseName=db',
    'jdbc:sqlserver://db\\instance:1234;databaseName=db',
    'jdbc:mysql://address=(protocol=tcp)(host=db)(port=1234)/db',
  ]) {
    assert.equal(replaceJdbcUrlHostPort(url, 'db:1234', 'target:42'), url.replace(/\bdb\b/, 'target').replace('1234', '42'))
  }
  assert.equal(replaceJdbcUrlHostPort('jdbc:mysql://db/x', 'db', '[::1]:3307'), 'jdbc:mysql://[::1]:3307/x')
  for (const invalid of ['', 'host\n', 'host:0', 'host:65536', 'host:bad', 'bad host', 'host/db', 'db?x']) {
    assert.throws(() => replaceJdbcUrlHostPort('jdbc:mysql://db/x', 'db', invalid))
  }
})

test('结构化保存跳过等值属性和缺失的空项，只返回实际写入文件', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'config-diff-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const project = { framework: 'f10', directory }
  const res = 'src/main/resources/'
  await mkdir(join(directory, res), { recursive: true })
  const files = {
    [res + 'jdbc.properties']: 'url : jdbc:mysql://db/x\r\nusername : root\r\n',
    [res + 'application.properties']: 'server.port : 8080',
    [res + 'epointframe.properties']: 'redisSetting : cache',
    'gradle.properties': 'includeBuilds : yes',
  }
  for (const [name, content] of Object.entries(files)) {
    await writeFile(join(directory, name), content)
    await utimes(join(directory, name), 1, 1)
  }
  const payload = { jdbc: { url: 'jdbc:mysql://db/x', username: 'root', password: '' },
    application: { port: 8080 }, frame: { redisSetting: 'cache' }, gradle: { includeBuilds: 'yes' } }
  assert.deepEqual(await saveStructuredConfig(project, payload), { writtenFiles: [] })
  for (const name of Object.keys(files)) assert.equal((await stat(join(directory, name))).mtimeMs, 1000)
  payload.jdbc.url = 'jdbc:mysql://db/y'
  assert.deepEqual(await saveStructuredConfig(project, payload), { writtenFiles: [res + 'jdbc.properties'] })
  assert.equal(await readFile(join(directory, res, 'jdbc.properties'), 'utf8'), 'url=jdbc:mysql://db/y\r\nusername : root\r\n')
})

test('parseProperties and updatePropertiesText preserve comments, CRLF and ordering', () => {
  const original = [
    '# mysql sample',
    '#url=jdbc:mysql://192.168.1.1:3306/old',
    'url=jdbc:mysql://192.0.2.10:3306/f10',
    'username=root',
    'password:secret',
    '',
  ].join('\r\n')

  assert.deepEqual(parseProperties(original), {
    url: 'jdbc:mysql://192.0.2.10:3306/f10',
    username: 'root',
    password: 'secret',
  })

  const updated = updatePropertiesText(original, {
    url: 'jdbc:mysql://127.0.0.1:3306/f10_dev',
    maxActive: '50',
  })

  assert.ok(updated.includes('\r\n'))
  assert.ok(updated.includes('#url=jdbc:mysql://192.168.1.1:3306/old\r\n'))
  assert.ok(updated.includes('url=jdbc:mysql://127.0.0.1:3306/f10_dev\r\n'))
  assert.ok(updated.includes('password:secret\r\n'))
  assert.ok(updated.endsWith('maxActive=50\r\n'))

  assert.throws(() => updatePropertiesText(original, { url: 'bad\nline' }), /换行符/)
})

test('parseJdbcUrl and summarizeJdbcUrl handle MySQL, IPv6, Oracle, SQLServer and DM', () => {
  assert.deepEqual(summarizeJdbcUrl('jdbc:mysql://192.0.2.10:3306/f10?useSSL=false'), {
    type: 'mysql',
    host: '192.0.2.10',
    port: 3306,
    database: 'f10',
    label: 'MySQL · 192.0.2.10:3306/f10',
  })
  assert.deepEqual(parseJdbcUrl('jdbc:mysql://address=(protocol=tcp)(host=::1)(port=3307)/epointf9'), {
    type: 'mysql',
    host: '::1',
    port: 3307,
    database: 'epointf9',
  })
  assert.deepEqual(parseJdbcUrl('jdbc:oracle:thin:@192.168.1.10:1521:orcl'), {
    type: 'oracle',
    host: '192.168.1.10',
    port: 1521,
    database: 'orcl',
  })
  assert.deepEqual(parseJdbcUrl('jdbc:oracle:thin:@(DESCRIPTION=(ADDRESS=(PROTOCOL=tcp)(HOST=::1)(PORT=1522))(CONNECT_DATA=(SERVICE_NAME=orcl)))'), {
    type: 'oracle',
    host: '::1',
    port: 1522,
    database: 'orcl',
  })
  assert.deepEqual(parseJdbcUrl('jdbc:sqlserver://192.168.1.20\\SQL2008;databaseName=ceshi9_5'), {
    type: 'sqlserver',
    host: '192.168.1.20',
    port: 1433,
    database: 'ceshi9_5',
  })
  assert.deepEqual(parseJdbcUrl('jdbc:dm://192.168.1.30:5236/EPOINT'), {
    type: 'dm',
    host: '192.168.1.30',
    port: 5236,
    database: 'EPOINT',
  })
  assert.equal(summarizeJdbcUrl(''), null)
})

test('testJdbcConnection verifies real TCP connectivity and connection failures', async t => {
  const server = createServer(socket => socket.end())
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  const { port } = server.address()

  const okResult = await testJdbcConnection(`jdbc:mysql://127.0.0.1:${port}/f10`, 2000)
  assert.equal(okResult.ok, true)
  assert.equal(okResult.port, port)

  const unusedServer = createServer()
  await new Promise(resolve => unusedServer.listen(0, '127.0.0.1', resolve))
  const closedPort = unusedServer.address().port
  await new Promise(resolve => unusedServer.close(resolve))

  const failResult = await testJdbcConnection(`jdbc:mysql://127.0.0.1:${closedPort}/f10`, 1000)
  assert.equal(failResult.ok, false)
})

test('syncViteBackendUrl and raw file whitelist protect project files', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-f10-cfg-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const webDir = join(root, 'epoint-web')
  const vueDir = join(root, 'vue-web')
  await mkdir(join(webDir, 'src', 'main', 'resources'), { recursive: true })
  await mkdir(vueDir, { recursive: true })
  await writeFile(join(vueDir, 'vite.config.js'), "const BACKEND_SERVER_URL = 'http://localhost:8380';\nexport default {}\n")

  await syncViteBackendUrl(vueDir, 'http://localhost:8399')
  const viteText = await readFile(join(vueDir, 'vite.config.js'), 'utf8')
  assert.match(viteText, /BACKEND_SERVER_URL = 'http:\/\/localhost:8399'/)

  const project = { directory: webDir }
  await writeConfigFile(project, 'jdbc.properties', 'url=jdbc:mysql://127.0.0.1:3306/db\n')
  const readBack = await readConfigFile(project, 'jdbc.properties')
  assert.equal(readBack.content, 'url=jdbc:mysql://127.0.0.1:3306/db\n')
  await assert.rejects(readConfigFile(project, '../secret.txt'), /不支持编辑该配置文件/)
  await assert.rejects(writeConfigFile(project, 'build.gradle.kts', 'x'), /不支持编辑该配置文件/)
})

test('readStructuredConfig and saveStructuredConfig preserve jarhotload settings', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-f10-jarcfg-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await mkdir(join(root, 'src', 'main', 'resources'), { recursive: true })
  await writeFile(join(root, 'src', 'main', 'resources', 'epointframe.properties'),
    '# hotload\nhotload.dev.classfile.enabled=1\njarhotload.watch.enabled=0\nhotload.watch.path=old\n')

  const project = { directory: root, profiles: ['local-dev'], defaultProfile: 'local-dev' }
  const before = await readStructuredConfig(project)
  assert.equal(before.frame.hotloadDevClassfile, '1')
  assert.equal(before.frame.jarHotloadEnabled, '0')
  assert.deepEqual(await saveStructuredConfig(project, before), { writtenFiles: [] })

  await saveStructuredConfig(project, {
    frame: { jarHotloadEnabled: '1', jarHotloadWatchPath: 'D:\\hotload\\jars' },
  })
  const after = await readStructuredConfig(project)
  assert.equal(after.frame.jarHotloadEnabled, '1')
  assert.equal(after.frame.jarHotloadWatchPath, 'D:\\hotload\\jars')
  const raw = await readFile(join(root, 'src', 'main', 'resources', 'epointframe.properties'), 'utf8')
  assert.match(raw, /# hotload/)
  assert.match(raw, /jarhotload\.watch\.path=D:\\hotload\\jars/)
})

test('updatePomTomcatConfig updates both properties-style and plugin-style pom.xml while ignoring comments', () => {
  const propsPom = [
    '<project>',
    '  <properties>',
    '    <!-- <maven.tomcat.port>9999</maven.tomcat.port> -->',
    '    <maven.tomcat.port>8080</maven.tomcat.port>',
    '    <maven.tomcat.path>/${project.artifactId}</maven.tomcat.path>',
    '  </properties>',
    '  <build><plugins><plugin><artifactId>tomcat7-maven-plugin</artifactId><configuration><url>http://localhost:${maven.tomcat.port}/</url></configuration></plugin></plugins></build>',
    '</project>',
  ].join('\r\n')
  const updatedProps = updatePomTomcatConfig(propsPom, { port: '8088', contextPath: '/demo' })
  assert.match(updatedProps, /<!-- <maven\.tomcat\.port>9999<\/maven\.tomcat\.port> -->/)
  assert.match(updatedProps, /<maven\.tomcat\.port>8088<\/maven\.tomcat\.port>/)
  assert.match(updatedProps, /<maven\.tomcat\.path>\/demo<\/maven\.tomcat\.path>/)

  const pluginPom = [
    '<project>',
    '  <build><plugins><plugin><artifactId>tomcat7-maven-plugin</artifactId>',
    '    <!-- <configuration><port>9999</port></configuration> -->',
    '    <configuration><path>/${project.artifactId}</path><port>8070</port><url>http://localhost:8070/</url></configuration>',
    '  </plugin></plugins></build>',
    '</project>',
  ].join('\n')
  const updatedPlugin = updatePomTomcatConfig(pluginPom, { port: '8099', contextPath: '/zwdt' })
  assert.match(updatedPlugin, /<!-- <configuration><port>9999<\/port><\/configuration> -->/)
  assert.match(updatedPlugin, /<port>8099<\/port>/)
  assert.match(updatedPlugin, /<url>http:\/\/localhost:8099\/<\/url>/)
  assert.match(updatedPlugin, /<path>\/zwdt<\/path>/)
})

test('F9 config whitelist allows pom.xml without creating application.properties on legacy projects', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-f9-cfg-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await mkdir(join(root, 'src', 'main', 'resources'), { recursive: true })
  await writeFile(join(root, 'pom.xml'),
    '<project><artifactId>epoint-web-zwdt</artifactId><packaging>war</packaging><build><plugins><plugin><artifactId>tomcat7-maven-plugin</artifactId><configuration><path>/epoint-web-zwdt</path><port>8070</port><url>http://localhost:8070/</url></configuration></plugin></plugins></build></project>')
  await writeFile(join(root, 'src', 'main', 'resources', 'epointframe.properties'), 'Workflow_Cache_Enable=1\n')

  const f9Project = {
    framework: 'f9',
    directory: root,
    port: 8070,
    contextPath: '/epoint-web-zwdt/',
    profiles: [],
    defaultProfile: null,
    maven: { hasApplicationProps: false, hasApplicationMicroProps: false, hasRebelXml: false, tomcatPortSource: 'plugin', tomcatPathSource: 'plugin' },
  }

  const cfg = await readStructuredConfig(f9Project)
  assert.equal(cfg.framework, 'f9')
  assert.equal(cfg.application.port, '8070')
  assert.ok(cfg.files.some(f => f.id === 'pom.xml' && f.exists))

  await saveStructuredConfig(f9Project, {
    application: { port: '8075', contextPath: '/zwdt-new', name: '', scanPackages: '' },
    frame: { workflowCacheEnable: '0' },
  })

  const pomAfter = await readFile(join(root, 'pom.xml'), 'utf8')
  assert.match(pomAfter, /<port>8075<\/port>/)
  assert.match(pomAfter, /<path>\/zwdt-new<\/path>/)
  await assert.rejects(readFile(join(root, 'src', 'main', 'resources', 'application.properties'), 'utf8'), /ENOENT/)
  const rawPom = await readConfigFile(f9Project, 'pom.xml')
  assert.match(rawPom.content, /<port>8075<\/port>/)
})

test('frontend structured config and whitelist support vite.config.ts and BACKEND_SERVER_URL updates', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-fe-cfg-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'kiosk', scripts: { dev: 'vite' } }))
  await writeFile(join(root, 'vite.config.ts'), "const BACKEND_SERVER_URL = 'http://localhost:8080';\nexport default { server: { port: 5174 } }\n")

  const feProject = {
    framework: 'frontend',
    directory: root,
    port: 5174,
    basePath: '/',
    url: 'http://localhost:5174/',
    web: {
      packageManager: 'pnpm',
      bundler: 'vite',
      devScript: 'dev',
      installDirectory: root,
      viteConfigFile: 'vite.config.ts',
    },
  }

  const cfg = await readStructuredConfig(feProject)
  assert.equal(cfg.framework, 'frontend')
  assert.equal(cfg.frontend.backendServerUrl, 'http://localhost:8080')
  assert.equal(cfg.frontend.hasBackendUrlVar, true)
  assert.ok(cfg.files.some(f => f.id === 'vite.config.ts' && f.exists))

  await saveStructuredConfig(feProject, {
    frontend: { backendServerUrl: 'http://localhost:8089' },
  })
  const rawTs = await readConfigFile(feProject, 'vite.config.ts')
  assert.match(rawTs.content, /BACKEND_SERVER_URL = 'http:\/\/localhost:8089'/)
  await assert.rejects(readConfigFile(feProject, 'pom.xml'), /不支持编辑该配置文件/)
})
