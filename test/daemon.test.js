import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { createConnection, createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { channel, nonce, readOwner, scopeFor } from '../daemon-channel.js'
import { createDaemonClient } from '../daemon-client.js'
import { launchEnvironment, resolveRuntime, standaloneEnv } from '../daemon-runtime.js'
import { createRunner } from '../runner.js'
import { spawnWindowsTerminal } from '../windows-terminal.js'

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'Runner 重连 '))
  const storeFile = join(root, 'folders.json')
  const files = { storeFile, settingsFile: join(root, 'settings.json'), timingsFile: join(root, 'timings.json') }
  const scope = scopeFor(storeFile)
  const clients = []
  const defaults = { keepRunningOnExit: true }
  function client(options = {}) {
    const local = createRunner({ spawnTerminal: () => assert.fail('unexpected local launch') })
    const settingsStore = { load: async () => ({ defaults }), inspect: async () => ({ settings: {}, effective: {}, resolved: {} }) }
    const c = createDaemonClient({ ...files, local, settingsStore, ...options })
    clients.push(c)
    return c
  }
  t.after(async () => {
    const owner = await readOwner(scope)
    if (owner?.pid === process.pid) await rm(scope.file)
    else if (owner) {
      const c = client()
      await c.refresh()
      defaults.keepRunningOnExit = false
      await c.settingsChanged()
    }
    await Promise.all(clients.map(c => c.dispose()))
    await until(async () => !(await readOwner(scope)), 25000)
    await rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 })
  })
  return { scope, root, client, files, defaults }
}

async function until(check, ms = 20000) {
  const deadline = Date.now() + ms
  while (!await check()) {
    if (Date.now() > deadline) assert.fail('timed out: ' + check)
    await delay(120)
  }
}

async function application(root, name) {
  const reservation = createServer().listen(0, '127.0.0.1')
  await once(reservation, 'listening')
  const port = reservation.address().port
  reservation.close()
  const directory = join(root, name)
  await mkdir(directory)
  const launcher = join(directory, '启动 app.cmd')
  await writeFile(launcher, '@echo off\r\nnode.exe server.cjs\r\n')
  await writeFile(join(directory, 'server.cjs'), [
    "const fs = require('node:fs')",
    "process.on('SIGINT', () => { fs.writeFileSync('stopped',String(process.pid));process.exit(0) })",
    "const server = require('http').createServer((req,res)=>{console.log('served '+req.url);res.end(String(process.pid))})",
    "server.listen(" + port + ",'127.0.0.1',()=>console.log('Started App in 1 second'))",
    'setTimeout(()=>process.exit(2),120000).unref()',
  ].join('\n'))
  return { directory, name, port, url: 'http://127.0.0.1:' + port, framework: 'f10', mainClass: 'App',
    f10: { toolchain: { gradleLauncher: launcher, gradleSource: 'project' } } }
}

async function pid(app, path = '/') {
  return (await fetch(app.url + path, { signal: AbortSignal.timeout(2000) })).text()
}

test('独立 Node 环境剥离宿主变量和包装脚本，不转发无关凭证', () => {
  const bin = join(tmpdir(), 'resources', 'runtime', 'bin')
  const tools = [join(tmpdir(), 'project node'), join(tmpdir(), 'tools')]
  const original = { Path: [bin, ...tools].join(';'), ELECTRON_RUN_AS_NODE: '1', DSH_DESKTOP_NODE_EXECUTABLE: 'host',
    DSH_TOKEN: 'private', SOME_KEY: 'value', MAVEN_OPTS: '-Xmx1g' }
  const env = standaloneEnv(original, process.execPath)
  assert.ok(!env.PATH.includes(bin))
  assert.deepEqual(env.PATH.split(';'), [...tools, dirname(process.execPath)])
  assert.equal(env.ELECTRON_RUN_AS_NODE, undefined)
  assert.equal(env.DSH_TOKEN, undefined)
  assert.equal(launchEnvironment(original, process.execPath).SOME_KEY, undefined)
  assert.equal(launchEnvironment(original, process.execPath).MAVEN_OPTS, '-Xmx1g')
  assert.equal(original.ELECTRON_RUN_AS_NODE, '1')
})

test('同目录按 storeFile 隔离，缺少独立 Node 使用注入终端并随 DSH 退出', async t => {
  const { client, scope, root } = await fixture(t)
  assert.notEqual(scope.pipe, scopeFor(join(root, 'other.json')).pipe)
  assert.equal((await resolveRuntime('', { PATH: '' })).node, undefined)
  let disposed = false
  const local = { busy: () => false, start: () => 'in-process', dispose: () => { disposed = true } }
  const c = client({ local, detect: async () => ({ message: '没有独立 Node' }) })
  await c.refresh()
  assert.equal(c.background().mode, 'local')
  assert.equal(await c.start({ directory: root }), 'in-process')
  assert.equal(await readOwner(scope), null)
  await c.dispose()
  assert.ok(disposed)
})

const windows = { skip: process.platform !== 'win32', timeout: 120000 }

test('没有后台时重启明确提示先启动，停止仍可重复执行', async t => {
  const { client, root } = await fixture(t)
  const c = client({ detect: async () => ({ node: process.execPath }) })
  await assert.rejects(c.restart({ directory: root }), /请先启动项目/)
  await assert.rejects(c.restartFrontend({ directory: root }), /请先启动前端/)
  await c.stop(root)
})

async function staleOwner(scope) {
  const owner = { pid: process.pid, instanceId: nonce(), token: nonce(), protocol: 1 }
  await mkdir(scope.directory, { recursive: true })
  await writeFile(scope.file, JSON.stringify(owner))
  return owner
}

test('旧 PID 被复用且管道不存在时恢复待命或本地模式，启动后替换旧记录并释放配置目录', windows, async t => {
  const { client, scope, root } = await fixture(t)
  const old = await staleOwner(scope)
  const local = client({ detect: async () => ({ message: '没有独立 Node' }) })
  await local.refresh()
  assert.equal(local.background().mode, 'local')
  const c = client()
  await c.refresh()
  assert.equal(c.background().mode, 'ready')
  const app = await application(root, '恢复启动')
  await c.start(app)
  await until(async () => { await c.refresh(); return c.status(app.directory).status === 'running' })
  const owner = await readOwner(scope)
  assert.notEqual(owner.instanceId, old.instanceId)
  assert.notEqual(owner.pid, process.pid)
  await c.stop(app.directory)
  await rename(root, root + '-moved')
  await rename(root + '-moved', root)
})

test('管道已连接但握手超时，不把存活的后台当作过期记录', windows, async t => {
  const { client, scope } = await fixture(t)
  const owner = await staleOwner(scope)
  const server = createServer(socket => socket.resume())
  t.after(() => server.close())
  server.listen(scope.pipe)
  await once(server, 'listening')
  const c = client({ detect: async () => ({ node: process.execPath }) })
  await assert.rejects(c.refresh(), /后台重连中/)
  assert.equal(c.background().mode, 'reconnecting')
  assert.equal((await readOwner(scope)).instanceId, owner.instanceId)
})

test('升级模式保存偏好时断线仍更新本地状态，忙碌时不覆盖失联后台', windows, async t => {
  const { client, scope, defaults, root } = await fixture(t)
  const owner = await staleOwner(scope)
  const preferences = []
  let busy = true
  let connected
  const server = createServer(socket => {
    connected = socket
    const peer = channel(socket, owner, true, async (method, data) => {
      if (method === 'hello') return { protocol: 1, version: '0.0.1', busy }
      if (method === 'state') return { list: [], summaries: [], busy }
      if (method === 'preferences') {
        preferences.push(data.keepRunningOnExit)
        if (preferences.length === 3) socket.destroy()
      }
    })
    peer.ready.catch(() => socket.destroy())
  })
  t.after(() => server.close())
  server.listen(scope.pipe)
  await once(server, 'listening')
  const c = client({ detect: async () => ({ node: process.execPath }) })
  await c.refresh()
  assert.equal(c.background().mode, 'upgrade')
  defaults.keepRunningOnExit = false
  await c.settingsChanged()
  assert.equal(c.background().mode, 'upgrade')
  assert.equal(c.background().keepRunning, false)
  defaults.keepRunningOnExit = true
  await c.settingsChanged()
  assert.equal(c.background().keepRunning, true)
  server.close()
  await once(server, 'close')
  await assert.rejects(c.start({ directory: root }), /后台已中断/)
  assert.equal((await readOwner(scope)).instanceId, owner.instanceId)
  server.listen(scope.pipe)
  await once(server, 'listening')
  await c.refresh()
  assert.deepEqual(preferences, [true, false, true, true])
  busy = false
  await c.refresh()
  connected.destroy()
  await new Promise(resolve => server.close(resolve))
  await until(() => c.background().mode === 'reconnecting')
  await assert.rejects(c.restart({ directory: root }), /后台重连中/)
  await assert.rejects(c.restartFrontend({ directory: root }), /后台重连中/)
})

test('Windows 复合命令首尾含引号时完整传递中文路径、末尾参数和项目 PATH', windows, async t => {
  const { root } = await fixture(t)
  const chcp = join(root, '设置 编码.cmd')
  await writeFile(chcp, '@"%SystemRoot%\\System32\\chcp.com" %*\r\n')
  const script = join(root, '测试 参数.cjs')
  await writeFile(script, 'console.log(JSON.stringify([process.argv[2],process.env.PATH]))')
  const argument = '最后 一个参数'
  const argv = ['cmd.exe', '/d', '/v:off', '/c', chcp, '65001', '>nul', '&&', process.execPath, script, argument]
  const terminal = spawnWindowsTerminal({ argv, cwd: root, env: { Path: root } }, { ...process.env, PATH: 'old' },
    (await resolveRuntime('', process.env)).pwsh)
  t.after(() => terminal.terminate())
  let output = ''
  terminal.output.setEncoding('utf8').on('data', text => { output += text })
  assert.equal((await terminal.done).exitCode, 0, output)
  const [actual, path] = JSON.parse(output)
  assert.equal(actual, argument)
  // 商店版 pwsh 可能在 PATH 前添加自己的安装目录。
  assert.ok(path.split(';').includes(root))
  assert.ok(!path.split(';').includes('old'))
})

test('真实 Windows 宿主退出后 PID 不变，重连补日志、隔离停止、拒绝过期操作、空闲切版', windows, async t => {
  const { client, scope, root, files } = await fixture(t)
  const a = await application(root, '项目 A')
  const b = await application(root, '项目 B')
  const source = [
    "import {createDaemonClient} from '" + new URL('../daemon-client.js', import.meta.url).href + "'",
    "import {createRunner} from '" + new URL('../runner.js', import.meta.url).href + "'",
    'const [files,apps]=JSON.parse(process.argv[1])',
    'const settingsStore={load:async()=>({defaults:{keepRunningOnExit:true}}),inspect:async()=>({effective:{},settings:{},resolved:{}})}',
    'const c=createDaemonClient({...files,local:createRunner({}),settingsStore})',
    'try {',
    'await Promise.all(apps.map(app=>c.start(app)))',
    'for(let i=0;i<180;i++){await c.refresh();if(c.list().every(item=>item.status==="running"))break;await new Promise(r=>setTimeout(r,120))}',
    'const ids=await Promise.all(apps.map(app=>fetch(app.url).then(r=>r.text())))',
    'console.log(JSON.stringify([ids,(await c.logPages(apps[0].directory,"","",false)).main.logCursor]))',
    '}finally{await c.dispose()}',
  ].join('\n')
  const host = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', source, JSON.stringify([files, [a, b]])],
    { cwd: root, windowsHide: true, timeout: 45000 })
  const [[first, second], cursor] = JSON.parse(host.stdout)
  const owner = await readOwner(scope)
  await delay(3300)
  assert.equal(await pid(a, '/offline'), first)
  assert.equal(await pid(b), second)
  const socket = createConnection(scope.pipe)
  const wrong = channel(socket, { ...owner, token: nonce() }, false)
  await assert.rejects(wrong.ready, /重连/)
  const c = client()
  await c.refresh()
  assert.equal(c.status(a.directory).status, 'running')
  await c.refresh(a.directory)
  const full = c.status(a.directory, true)
  assert.ok(full.logCursor)
  assert.equal(full.logKeep, 0)
  const page = await c.logPages(a.directory, cursor, '', false)
  assert.ok(page.main.logKeep > 0)
  assert.ok(page.main.logs.includes('served /offline'))
  assert.equal(c.status(a.directory).lastTiming.runCount, 1)
  const other = client()
  await other.refresh()
  await assert.rejects(c.restart(a, { beforeStop: async () => { throw new Error('拒绝断开') } }), /拒绝断开/)
  assert.equal(await pid(a), first)
  let detached = 0
  await c.restart(a, { beforeStop: async () => { detached++ } })
  assert.equal(detached, 1)
  await until(async () => { await c.refresh(); return c.status(a.directory).status === 'running' })
  const next = await pid(a)
  assert.notEqual(next, first)
  await assert.rejects(other.stop(a.directory), /状态已变化/)
  assert.equal(await pid(a), next)
  await c.stop(a.directory)
  assert.equal(await readFile(join(a.directory, 'stopped'), 'utf8'), next)
  await assert.rejects(pid(a))
  assert.equal(await pid(b), second)
  const newer = client({ pluginVersion: '999.0.0' })
  await newer.refresh()
  assert.equal(newer.background().mode, 'upgrade')
  const incompatible = client({ protocolVersion: 999 })
  await incompatible.refresh()
  await assert.rejects(incompatible.start(a), /后台版本/)
  assert.equal((await readOwner(scope)).instanceId, owner.instanceId)
  await incompatible.stop(b.directory)
  assert.equal(await readFile(join(b.directory, 'stopped'), 'utf8'), second)
  await until(async () => { await newer.refresh(); return !(await readOwner(scope)) })
  await until(() => {
    try { process.kill(owner.pid, 0); return false } catch (error) { return error.code === 'ESRCH' }
  })
  await assert.rejects(pid(b))
})

test('默认配置随最后一个客户端退出自动停服并退出后台', windows, async t => {
  const { client, scope, root, defaults } = await fixture(t)
  defaults.keepRunningOnExit = false
  const a = await application(root, '默认关闭')
  const c = client()
  await c.start(a)
  await until(async () => { await c.refresh(); return c.status(a.directory).status === 'running' })
  assert.equal(c.background().keepRunning, false)
  const original = await pid(a)
  const owner = await readOwner(scope)
  await c.dispose()
  await until(async () => !(await readOwner(scope)))
  await until(() => {
    try { process.kill(owner.pid, 0); return false } catch (error) { return error.code === 'ESRCH' }
  })
  assert.equal(await readFile(join(a.directory, 'stopped'), 'utf8'), original)
  await assert.rejects(pid(a))
})

test('失联期间拒绝启动，关闭保持运行只在最后一个客户端退出后停服', windows, async t => {
  const { client, scope, root, defaults } = await fixture(t)
  const a = await application(root, '断联')
  const first = client()
  await first.start(a)
  await until(async () => { await first.refresh(); return first.status(a.directory).status === 'running' })
  const original = await pid(a)
  const second = client()
  await second.refresh()
  const owner = await readOwner(scope)
  await writeFile(scope.file, JSON.stringify({ ...owner, token: nonce() }))
  try {
    const broken = client()
    await assert.rejects(broken.refresh(), /重连/)
    assert.equal(broken.background().mode, 'reconnecting')
    await assert.rejects(broken.start(a), /重连/)
    assert.equal(await pid(a), original)
  } finally { await writeFile(scope.file, JSON.stringify(owner)) }
  defaults.keepRunningOnExit = false
  await first.settingsChanged()
  await first.dispose()
  await delay(3400)
  assert.equal(await pid(a), original)
  await second.dispose()
  await until(async () => !(await readOwner(scope)))
  await until(() => {
    try { process.kill(owner.pid, 0); return false } catch (error) { return error.code === 'ESRCH' }
  })
  assert.equal(await readFile(join(a.directory, 'stopped'), 'utf8'), original)
  await assert.rejects(pid(a))
})

test('插件卸载期间立即中止后台启动等待，不依赖 daemon.json 的 protocol 字段', windows, async t => {
  const { client, scope, root, defaults } = await fixture(t)
  const owner = { pid: process.pid, instanceId: nonce(), token: nonce() }
  await mkdir(scope.directory, { recursive: true })
  await writeFile(scope.file, JSON.stringify(owner))
  const received = []
  const server = createServer(socket => {
    const peer = channel(socket, owner, true, async (method, data) => {
      if (method === 'hello') return { protocol: 1, version: '999.0.0', busy: false }
      if (method === 'state') return { list: [], summaries: [], busy: false }
      if (method === 'preferences') received.push(data.keepRunningOnExit)
    })
    peer.ready.catch(() => socket.destroy())
  })
  t.after(() => server.close())
  server.listen(scope.pipe)
  await once(server, 'listening')
  const c = client({ detect: async () => ({ node: process.execPath }) })
  await c.refresh()
  defaults.keepRunningOnExit = false
  await c.settingsChanged()
  assert.deepEqual(received, [true, false])
  await c.dispose()

  // 保持命名管道被占用但无 daemon.json，子进程以 exitCode=2 退出，验证 dispose 后立即中止 launch 等待。
  await rm(scope.file)
  const slow = client({
    detect: async () => ({ node: process.execPath, pwsh: (await resolveRuntime('', process.env)).pwsh }),
  })
  const started = Date.now()
  const launching = slow.start({ directory: root })
  await delay(150)
  await slow.dispose()
  await assert.rejects(launching, /插件正在关闭/)
  assert.ok(Date.now() - started < 5000)
})
