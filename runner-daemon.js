import { AsyncLocalStorage } from 'node:async_hooks'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, rename, unlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { dirname, isAbsolute, resolve } from 'node:path'
import { promisify } from 'node:util'
import { channel, nonce, protocol, readOwner, scopeFor, version } from './daemon-channel.js'
import { mergeEnvironment } from './daemon-runtime.js'
import { createRunner, createTimingsStore } from './runner.js'
import { spawnWindowsTerminal } from './windows-terminal.js'

const [, , storeFile, settingsFile, timingsFile, pwsh] = process.argv
const scope = scopeFor(storeFile)
const owner = { pid: process.pid, instanceId: randomUUID(), token: nonce(), version, protocol }
const clients = new Set()
const sockets = new Set()
const locks = new Set()
const actions = new Map()
const context = new AsyncLocalStorage()
const timingsStore = createTimingsStore({ filePath: timingsFile })
const runner = createRunner({
  getEnvironment: () => context.getStore().environment,
  getBaseEnv: () => context.getStore().baseEnv,
  spawnTerminal: spec => spawnWindowsTerminal(spec, context.getStore().baseEnv, pwsh),
  timingsStore, stopGraceMs: 8000,
})
const supported = new Set(['start', 'startFrontend', 'restart', 'restartFrontend', 'stop', 'stopFrontend',
  'hotCompile', 'installFrontendDeps', 'clearLogs', 'appendStartupLog'])
let keepRunning = false
let retiring = false
let idleTimer
let announced = false

function busy() {
  return locks.size > 0 || runner.busy()
}

async function shutdown(stop) {
  retiring = true
  clearTimeout(idleTimer)
  if (stop) {
    await runner.dispose()
    await Promise.allSettled([...actions.values()].map(action => action.work))
  }
  if ((await readOwner(scope))?.instanceId === owner.instanceId) await unlink(scope.file)
  for (const socket of sockets) socket.destroy()
  server.close()
}

function checkIdle() {
  clearTimeout(idleTimer)
  if (retiring || clients.size) return
  idleTimer = setTimeout(() => {
    if (clients.size || retiring) return
    if (keepRunning && busy()) return checkIdle()
    void shutdown(!keepRunning)
  }, 3000)
}

function state() {
  const list = runner.list()
  return {
    list, busy: busy(),
    summaries: list.map(item => item.target === 'frontend' ? runner.statusFrontend(item.directory) : runner.status(item.directory)),
  }
}

function currentId(directory, target) {
  return runner.list().find(item => item.directory === directory && item.target === target)?.runId ?? null
}

async function perform(peer, request, id, signal) {
  const { method, project, options, target, runId, directory } = request
  if (!supported.has(method) || !isAbsolute(directory) || !['backend', 'frontend'].includes(target)) {
    throw new Error('无效的后台操作')
  }
  const check = () => {
    signal.throwIfAborted()
    if (currentId(directory, target) !== runId) throw new Error('项目运行状态已变化，请刷新后重试')
  }
  check()
  if (method === 'appendStartupLog') return runner.appendStartupLog(directory, request.text)
  if (method === 'clearLogs') { runner.clearLogs(directory, target); return }
  const stopping = method === 'stop' || method === 'stopFrontend'
  const key = JSON.stringify([directory.toLowerCase(), target])
  // Explicit stop can cancel a prebuild. Double start/restart must never queue behind one another.
  if (!stopping && locks.has(key)) throw new Error('该项目正在执行其他操作，请稍后重试')
  const lock = stopping ? id : key
  locks.add(lock)
  try {
    if (stopping) {
      if (!runId) return
      await runner[method](directory)
      return
    }
    if (project?.directory !== directory) throw new Error('启动目录不匹配')
    const launch = { ...options, signal }
    if (method === 'restart' && request.detach) {
      launch.beforeStop = async () => {
        await peer.call('detach', { id, runId }, 6000)
        check()
      }
    }
    const baseEnv = mergeEnvironment(request.baseEnv)
    await context.run({ baseEnv, environment: request.environment }, () => runner[method](project, launch))
  } finally {
    locks.delete(lock)
  }
}

function accept(socket) {
  if (retiring || !announced) return socket.destroy()
  sockets.add(socket)
  let compatible = false
  const peer = channel(socket, owner, true, async (method, data, id) => {
    if (retiring) throw new Error('后台正在切换版本，请稍后重试')
    if (method === 'hello') {
      if (data.settingsFile !== settingsFile || data.timingsFile !== timingsFile) throw new Error('后台配置路径不一致')
      compatible = data.protocol === protocol
      clients.add(socket)
      clearTimeout(idleTimer)
      return { protocol, version, busy: busy() }
    }
    if (!clients.has(socket)) throw new Error('请先连接后台')
    if (method === 'retire') {
      if (busy()) return false
      retiring = true
      setImmediate(() => void shutdown(false))
      return true
    }
    if (method === 'preferences' && compatible) {
      keepRunning = data.keepRunningOnExit === true
      return
    }
    if (method === 'state') return state()
    if (method === 'logs') {
      const { directory, cursor, frontCursor } = data
      const page = ({ logs, logCursor, logKeep }) => ({ logs, logCursor, logKeep })
      return {
        main: page(runner.status(directory, true, cursor)),
        front: data.front ? page(runner.statusFrontend(directory, true, frontCursor)) : null,
      }
    }
    if (method === 'cancel' && actions.get(data.id)?.socket === socket) {
      actions.get(data.id).controller.abort()
      return
    }
    if (method !== 'action' || (!compatible && !['stop', 'stopFrontend'].includes(data.method))) {
      throw new Error('后台版本不支持此操作，请先停止旧版服务')
    }
    if (!actions.has(id)) {
      const controller = new AbortController()
      const entry = { socket, controller }
      actions.set(id, entry)
      entry.work = perform(peer, data, id, controller.signal).finally(() => {
        entry.finished = true
        entry.socket = null
        for (const [key, item] of actions) {
          if (actions.size <= 256) break
          if (item.finished) actions.delete(key)
        }
      })
    }
    return actions.get(id).work
  })
  peer.ready.catch(() => socket.destroy())
  socket.once('close', () => {
    sockets.delete(socket)
    if (clients.delete(socket)) checkIdle()
  })
}

// Windows file mode bits do not protect secrets. Set an inheritable DACL before creating the metadata.
async function publish() {
  await mkdir(dirname(scope.directory), { recursive: true })
  const acl = [
    "$ErrorActionPreference='Stop'",
    '$dir=[IO.Directory]::CreateDirectory($env:RUNNER_PRIVATE_DIR)',
    'if ($dir.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw "Invalid state directory" }',
    '$sid=[Security.Principal.WindowsIdentity]::GetCurrent().User',
    '$acl=[Security.AccessControl.DirectorySecurity]::new()',
    '$acl.SetAccessRuleProtection($true,$false)',
    "$acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid,'FullControl','ContainerInherit,ObjectInherit','None','Allow'))",
    '[IO.FileSystemAclExtensions]::SetAccessControl($dir,$acl)',
  ].join('\n')
  await promisify(execFile)(pwsh, ['-NoProfile', '-NonInteractive', '-Command', acl], {
    windowsHide: true, timeout: 15000, env: { ...process.env, RUNNER_PRIVATE_DIR: scope.directory },
  })
  await timingsStore.load()
  const temp = resolve(scope.directory, owner.instanceId + '.tmp')
  await writeFile(temp, JSON.stringify(owner), { flag: 'wx' })
  // Allow authenticated connections before the metadata becomes visible to waiting clients.
  announced = true
  await rename(temp, scope.file)
  checkIdle()
}

const server = createServer(accept)
server.on('error', error => {
  if (error.code !== 'EADDRINUSE' && error.code !== 'EACCES') throw error
  process.exitCode = 2
})
server.listen({ path: scope.pipe, exclusive: true }, () => {
  publish().catch(() => { announced = false; server.close(); process.exitCode = 1 })
})
