import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { discoverProjects } from '../project.js'

async function suite(t) {
  const root = await mkdtemp(join(tmpdir(), 'f9 routing '))
  t.after(() => rm(root, { recursive: true, force: true }))
  const app = async (name, port, files = {}, context = name) => {
    const directory = join(root, name)
    const res = join(directory, 'src', 'main', 'resources')
    await mkdir(res, { recursive: true })
    await writeFile(join(directory, 'pom.xml'), '<project><groupId>com.epoint</groupId><artifactId>' + name +
      '</artifactId><packaging>war</packaging><properties><maven.tomcat.port>' + port +
      '</maven.tomcat.port><maven.tomcat.path>/' + context + '</maven.tomcat.path></properties>' +
      '<build><plugins><plugin><artifactId>tomcat7-maven-plugin</artifactId></plugin></plugins></build></project>')
    for (const [file, contents] of Object.entries(files)) await writeFile(join(res, file + '.properties'), contents)
    return { directory, port, name, contextPath: '/' + context, framework: 'f9' }
  }
  const discover = () => discoverProjects(root, { envContext: { effective: { f9: {} } } })
  return { root, app, discover }
}

test('F9 suggests the actual local service chain, ignoring callbacks, external URLs, comments and self references', async t => {
  const { app, discover } = await suite(t)
  const soa = await app('directory', 18505, { epointframe: 'enableSoaFlag=1\neform_serverurl=http://localhost:18501/catalog' })
  const base = await app('catalog', 18501, { epointframe: 'SOAAddress=http://localhost/directory/rest/organization?token=hidden' })
  const web = await app('counter', 18580, {
    application: 'orgacenterservice=http://localhost/catalog\ntaskcenterservice=http://127.0.0.1/catalog\nunusedservice=http://remote.invalid/directory\n#otherService=http://localhost/directory\nselfservice=http://localhost/counter',
  })
  const apps = await discover()
  const hints = item => apps.find(p => p.name === item.name).startupHints || []
  assert.deepEqual(hints(web).map(h => h.directory), [base.directory])
  assert.deepEqual(hints(base).map(h => h.directory), [soa.directory])
  assert.deepEqual(hints(soa), [])
  assert.doesNotMatch(JSON.stringify(hints(base)), /hidden|token/)
  await app('second', 18504, {}, 'directory')
  assert.deepEqual((await discover()).find(p => p.name === base.name).startupHints || [], [])
})

test('身份宝仅识别本机 HTTP 服务，排除客户端、回调、凭据和外部地址', async t => {
  const { app, discover } = await suite(t)
  const sso = await app('identity', 18101)
  const server = await app('auth', 18102)
  const ipv6 = await app('login', 18103)
  await app('ignored', 18104)
  await app('web', 18105, { EpointSSOClient: [
    'ssoUrl=http://localhost:18101/identity/login?token=secret',
    'authServer=http://127.0.0.1:18102/auth',
    'SSOAddress=http://[::1]:18103/login',
    ...['Client', 'local', 'callback', 'redirect', 'return', 'LOGOUT'].map(key => key + 'Server=http://localhost:18104/ignored'),
    'baseUrl=http://localhost:18104/ignored', 'ssoBad=https://localhost:18104/ignored',
    'ssoRemote=http://example.org:18104/ignored', 'ssoUser=http://user@localhost:18104/ignored',
    'ssoPassword=http://:secret@localhost:18104/ignored', 'ssoMalformed=http:localhost:18104/ignored',
  ].join('\n') })
  const hints = (await discover()).find(p => p.name === 'web').startupHints
  assert.deepEqual(hints.map(h => h.directory), [sso.directory, server.directory, ipv6.directory])
  assert.match(hints[0].reason, /ssoUrl/)
  assert.doesNotMatch(JSON.stringify(hints), /token|secret/)
})

test('F9 checks the local proxy for the selected context, and rechecks at launch even after a config change', async t => {
  const { verifyF9Route, attachF9StartupHints } = await import('../f9-routing.js')
  const { app } = await suite(t)
  const base = await app('catalog', 18501)
  const web = await app('counter', 18580, { application: 'taskcenterservice=http://localhost/catalog/rest' })
  const nginx = port => 'http { upstream services { server localhost:' + port + '; } server { listen 80;\n' +
    '# location /catalog { proxy_pass http://unused; }\n location /catalog { proxy_pass http://services; }\n' +
    'location /catalog-v2 { proxy_pass http://localhost:18531; } } }'
  const options = { config: nginx(18502) }
  await attachF9StartupHints([base, web], options)
  assert.match(web.startupHints[0].warning, /18502.*18501/)
  await assert.rejects(verifyF9Route(web, base, options), /18502.*18501/)
  await verifyF9Route(web, base, { config: nginx(18501) })
  await verifyF9Route(web, base, { config: nginx(18502).replace('listen 80;', 'listen 8888;') })
  await verifyF9Route(web, base, { config: nginx(18502).replaceAll('/catalog ', '/other ') })
  await writeFile(join(web.directory, 'src/main/resources/application.properties'), 'taskcenterservice=http://localhost:18501/catalog')
  await verifyF9Route(web, base, options)
})
